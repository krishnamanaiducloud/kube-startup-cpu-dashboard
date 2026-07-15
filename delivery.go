package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxRetryDelay = 30 * time.Second

type httpDoer interface {
	Do(*http.Request) (*http.Response, error)
}

type eventDelivery interface {
	Send(context.Context, *BoostEvent) error
}

type dashboardHTTPError struct {
	StatusCode int
	Body       string
	RetryAfter time.Duration
}

func (e *dashboardHTTPError) Error() string {
	if e.Body == "" {
		return fmt.Sprintf("dashboard returned HTTP %d", e.StatusCode)
	}
	return fmt.Sprintf("dashboard returned HTTP %d: %s", e.StatusCode, e.Body)
}

type dashboardSender struct {
	url                   string
	timeout               time.Duration
	maxRetries            int
	retryTransientForever bool
	retryBaseDelay        time.Duration
	client                httpDoer
	now                   func() time.Time
}

func newDashboardSender(cfg Config) (*dashboardSender, error) {
	parsed, err := url.ParseRequestURI(cfg.DashboardURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, fmt.Errorf("invalid DASHBOARD_URL %q", cfg.DashboardURL)
	}

	dialTimeout := cfg.DashboardTimeout
	if dialTimeout > 5*time.Second {
		dialTimeout = 5 * time.Second
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = (&net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
	}).DialContext
	transport.MaxIdleConns = cfg.DashboardWorkers * 2
	transport.MaxIdleConnsPerHost = cfg.DashboardWorkers
	transport.MaxConnsPerHost = cfg.DashboardWorkers
	transport.IdleConnTimeout = 90 * time.Second
	transport.TLSHandshakeTimeout = dialTimeout
	transport.ResponseHeaderTimeout = cfg.DashboardTimeout

	return &dashboardSender{
		url:                   cfg.DashboardURL,
		timeout:               cfg.DashboardTimeout,
		maxRetries:            cfg.DashboardMaxRetries,
		retryTransientForever: cfg.DashboardRetryTransientForever,
		retryBaseDelay:        cfg.DashboardRetryBaseDelay,
		client:                &http.Client{Transport: transport},
		now:                   time.Now,
	}, nil
}

func (s *dashboardSender) CloseIdleConnections() {
	if client, ok := s.client.(*http.Client); ok {
		client.CloseIdleConnections()
	}
}

func (s *dashboardSender) Send(ctx context.Context, ev *BoostEvent) error {
	payload, err := json.Marshal(ev)
	if err != nil {
		return fmt.Errorf("marshal event: %w", err)
	}

	totalAttempts := s.maxRetries + 1
	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}

		attemptCtx, cancel := context.WithTimeout(ctx, s.timeout)
		err := s.sendOnce(attemptCtx, payload)
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		retryable, retryAfter := retryDetails(err)
		if !retryable {
			return fmt.Errorf("permanent delivery failure for event %s: %w", ev.EventUID, err)
		}
		if !s.retryTransientForever && attempt >= totalAttempts {
			return fmt.Errorf("delivery failed for event %s after %d attempts: %w", ev.EventUID, totalAttempts, err)
		}

		delay := retryBackoff(s.retryBaseDelay, attempt-1, ev.EventUID)
		if retryAfter > delay {
			delay = retryAfter
		}
		if delay > maxRetryDelay {
			delay = maxRetryDelay
		}
		if s.retryTransientForever {
			log.Printf(
				"WARN: dashboard delivery failed event_uid=%s attempt=%d retry_in=%s: %v",
				ev.EventUID, attempt, delay, err,
			)
		} else {
			log.Printf(
				"WARN: dashboard delivery failed event_uid=%s attempt=%d/%d retry_in=%s: %v",
				ev.EventUID, attempt, totalAttempts, delay, err,
			)
		}
		if err := waitForRetry(ctx, delay); err != nil {
			return err
		}
	}
}

func (s *dashboardSender) sendOnce(ctx context.Context, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), s.now())
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return &dashboardHTTPError{
		StatusCode: resp.StatusCode,
		Body:       strings.TrimSpace(string(body)),
		RetryAfter: retryAfter,
	}
}

func retryDetails(err error) (bool, time.Duration) {
	var responseErr *dashboardHTTPError
	if !errors.As(err, &responseErr) {
		return true, 0
	}

	status := responseErr.StatusCode
	retryable := status == http.StatusRequestTimeout ||
		status == http.StatusTooEarly ||
		status == http.StatusTooManyRequests ||
		status >= http.StatusInternalServerError
	return retryable, responseErr.RetryAfter
}

func parseRetryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
		if seconds <= 0 {
			return 0
		}
		if seconds > int64(maxRetryDelay/time.Second) {
			return maxRetryDelay
		}
		return time.Duration(seconds) * time.Second
	}
	if retryAt, err := http.ParseTime(value); err == nil && retryAt.After(now) {
		return retryAt.Sub(now)
	}
	return 0
}

func retryBackoff(base time.Duration, retry int, eventUID string) time.Duration {
	delay := base
	if delay > maxRetryDelay {
		delay = maxRetryDelay
	}
	for i := 0; i < retry && delay < maxRetryDelay; i++ {
		delay *= 2
		if delay > maxRetryDelay {
			delay = maxRetryDelay
		}
	}

	span := delay / 5
	if span <= 0 {
		return delay
	}
	seed := sha256.Sum256([]byte(fmt.Sprintf("%s:%d", eventUID, retry)))
	width := uint64(2*span + 1)
	offset := time.Duration(int64(binary.BigEndian.Uint64(seed[:8])%width) - int64(span))
	return delay + offset
}

func waitForRetry(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func eventUID(sourceNamespace, sourcePodUID, sourceContainer, rawLine string) string {
	hasher := sha256.New()
	var length [8]byte
	for _, part := range []string{
		"kscb-log-event-v1",
		sourceNamespace,
		sourcePodUID,
		sourceContainer,
		rawLine,
	} {
		binary.BigEndian.PutUint64(length[:], uint64(len(part)))
		_, _ = hasher.Write(length[:])
		_, _ = io.WriteString(hasher, part)
	}
	return "kscb:v1:" + hex.EncodeToString(hasher.Sum(nil))
}

func validateBoostEvent(ev *BoostEvent) error {
	missing := make([]string, 0, 5)
	if ev.BoostName == "" {
		missing = append(missing, "boostName")
	}
	if ev.Namespace == "" {
		missing = append(missing, "namespace")
	}
	if ev.Pod == "" {
		missing = append(missing, "pod")
	}
	if ev.Container == "" {
		missing = append(missing, "container")
	}
	if ev.EventType != "increase" && ev.EventType != "revert" {
		missing = append(missing, "eventType")
	}
	if len(missing) > 0 {
		return fmt.Errorf("missing or invalid fields: %s", strings.Join(missing, ", "))
	}
	return nil
}

type eventDispatcher struct {
	queue     chan *BoostEvent
	delivery  eventDelivery
	workers   int
	ctx       context.Context
	cancel    context.CancelFunc
	startOnce sync.Once
	closeOnce sync.Once
	wg        sync.WaitGroup
}

func newEventDispatcher(workers, queueSize int, delivery eventDelivery) *eventDispatcher {
	ctx, cancel := context.WithCancel(context.Background())
	return &eventDispatcher{
		queue:    make(chan *BoostEvent, queueSize),
		delivery: delivery,
		workers:  workers,
		ctx:      ctx,
		cancel:   cancel,
	}
}

func (d *eventDispatcher) Start() {
	d.startOnce.Do(func() {
		for worker := 0; worker < d.workers; worker++ {
			d.wg.Add(1)
			go d.runWorker()
		}
	})
}

func (d *eventDispatcher) runWorker() {
	defer d.wg.Done()
	for {
		select {
		case <-d.ctx.Done():
			return
		case ev, ok := <-d.queue:
			if !ok {
				return
			}
			if err := d.delivery.Send(d.ctx, ev); err != nil {
				log.Printf("ERROR: sending event event_uid=%s queue_depth=%d: %v", ev.EventUID, len(d.queue), err)
			}
		}
	}
}

func (d *eventDispatcher) Enqueue(ctx context.Context, ev *BoostEvent) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case d.queue <- ev:
		return nil
	}
}

func (d *eventDispatcher) Close(timeout time.Duration) error {
	d.closeOnce.Do(func() { close(d.queue) })
	done := make(chan struct{})
	go func() {
		d.wg.Wait()
		close(done)
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		d.cancel()
		return nil
	case <-timer.C:
		d.cancel()
		<-done
		return fmt.Errorf("timed out after %s draining %d queued events", timeout, len(d.queue))
	}
}
