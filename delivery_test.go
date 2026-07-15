package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type httpDoerFunc func(*http.Request) (*http.Response, error)

func (f httpDoerFunc) Do(req *http.Request) (*http.Response, error) {
	return f(req)
}

func testBoostEvent() *BoostEvent {
	return &BoostEvent{
		EventUID:  "kscb:v1:test-event",
		BoostName: "boost-a",
		Namespace: "workloads",
		Pod:       "pod-a",
		Container: "app",
		EventType: "increase",
		Timestamp: "2026-07-15T04:00:00Z",
	}
}

func testDashboardSender(url string, client *http.Client, retries int) *dashboardSender {
	return &dashboardSender{
		url:            url,
		timeout:        time.Second,
		maxRetries:     retries,
		retryBaseDelay: time.Nanosecond,
		client:         client,
		now:            time.Now,
	}
}

func TestNewDashboardSenderAcceptsServiceURL(t *testing.T) {
	cfg := Config{
		DashboardURL:            "http://boost-dashboard:80/api/boost-events",
		DashboardTimeout:        10 * time.Second,
		DashboardWorkers:        2,
		DashboardMaxRetries:     3,
		DashboardRetryBaseDelay: 500 * time.Millisecond,
	}
	sender, err := newDashboardSender(cfg)
	if err != nil {
		t.Fatalf("newDashboardSender: %v", err)
	}
	sender.CloseIdleConnections()
}

func TestEventUIDIsStableAndSourceSpecific(t *testing.T) {
	raw := `{"logger":"boost","message":"pod resources reverted","time":"2026-07-15T04:00:00Z"}`
	first := eventUID("controller-ns", "source-pod-uid-1", "manager", raw)
	second := eventUID("controller-ns", "source-pod-uid-1", "manager", raw)
	if first == "" || first != second {
		t.Fatalf("event UID is not deterministic: %q vs %q", first, second)
	}
	if first == eventUID("controller-ns", "source-pod-uid-2", "manager", raw) {
		t.Fatal("event UID must change when the source pod UID changes")
	}
	if !strings.HasPrefix(first, "kscb:v1:") {
		t.Fatalf("event UID %q has no version prefix", first)
	}
}

func TestDashboardSenderRetriesTransientResponses(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt := attempts.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/api/boost-events" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		if got := r.Header.Get("Content-Type"); got != "application/json" {
			t.Errorf("Content-Type = %q", got)
		}
		var ev BoostEvent
		if err := json.NewDecoder(r.Body).Decode(&ev); err != nil {
			t.Errorf("decode payload: %v", err)
		}
		if ev.EventUID != "kscb:v1:test-event" {
			t.Errorf("EventUID = %q", ev.EventUID)
		}

		switch attempt {
		case 1:
			http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
		case 2:
			http.Error(w, "slow down", http.StatusTooManyRequests)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer server.Close()

	sender := testDashboardSender(server.URL+"/api/boost-events", server.Client(), 3)
	if err := sender.Send(context.Background(), testBoostEvent()); err != nil {
		t.Fatalf("Send returned error: %v", err)
	}
	if got := attempts.Load(); got != 3 {
		t.Fatalf("attempts = %d, want 3", got)
	}
}

func TestDashboardSenderDoesNotRetryPermanentClientErrors(t *testing.T) {
	for _, status := range []int{
		http.StatusBadRequest,
		http.StatusUnauthorized,
		http.StatusForbidden,
		http.StatusNotFound,
		http.StatusUnprocessableEntity,
	} {
		t.Run(fmt.Sprintf("status_%d", status), func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				attempts.Add(1)
				http.Error(w, "permanent problem", status)
			}))
			defer server.Close()

			sender := testDashboardSender(server.URL, server.Client(), 3)
			err := sender.Send(context.Background(), testBoostEvent())
			if err == nil || !strings.Contains(err.Error(), "permanent problem") {
				t.Fatalf("unexpected error: %v", err)
			}
			if got := attempts.Load(); got != 1 {
				t.Fatalf("attempts = %d, want 1", got)
			}
		})
	}
}

func TestDashboardSenderStopsAfterConfiguredRetries(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attempts.Add(1)
		http.Error(w, "still unavailable", http.StatusServiceUnavailable)
	}))
	defer server.Close()

	sender := testDashboardSender(server.URL, server.Client(), 2)
	err := sender.Send(context.Background(), testBoostEvent())
	if err == nil || !strings.Contains(err.Error(), "after 3 attempts") {
		t.Fatalf("unexpected error: %v", err)
	}
	if got := attempts.Load(); got != 3 {
		t.Fatalf("attempts = %d, want 3", got)
	}
}

func TestDashboardSenderKeepsTransientEventUntilRecovery(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if attempts.Add(1) <= 4 {
			http.Error(w, "still unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	sender := testDashboardSender(server.URL, server.Client(), 1)
	sender.retryTransientForever = true
	if err := sender.Send(context.Background(), testBoostEvent()); err != nil {
		t.Fatalf("Send returned error: %v", err)
	}
	if got := attempts.Load(); got != 5 {
		t.Fatalf("attempts = %d, want 5", got)
	}
}

func TestDashboardSenderUsesFreshContextForEachAttempt(t *testing.T) {
	var attempts atomic.Int32
	sender := &dashboardSender{
		url:            "http://boost-dashboard/api/boost-events",
		timeout:        10 * time.Millisecond,
		maxRetries:     1,
		retryBaseDelay: time.Nanosecond,
		now:            time.Now,
		client: httpDoerFunc(func(req *http.Request) (*http.Response, error) {
			if attempts.Add(1) == 1 {
				<-req.Context().Done()
				return nil, req.Context().Err()
			}
			if err := req.Context().Err(); err != nil {
				t.Fatalf("retry started with an expired context: %v", err)
			}
			return &http.Response{
				StatusCode: http.StatusNoContent,
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader("")),
			}, nil
		}),
	}

	if err := sender.Send(context.Background(), testBoostEvent()); err != nil {
		t.Fatalf("Send returned error: %v", err)
	}
	if got := attempts.Load(); got != 2 {
		t.Fatalf("attempts = %d, want 2", got)
	}
}

func TestDashboardSenderCancellationStopsRetries(t *testing.T) {
	var attempts atomic.Int32
	requestStarted := make(chan struct{})
	sender := &dashboardSender{
		url:            "http://boost-dashboard/api/boost-events",
		timeout:        time.Second,
		maxRetries:     5,
		retryBaseDelay: time.Nanosecond,
		now:            time.Now,
		client: httpDoerFunc(func(req *http.Request) (*http.Response, error) {
			attempts.Add(1)
			close(requestStarted)
			<-req.Context().Done()
			return nil, req.Context().Err()
		}),
	}

	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		result <- sender.Send(ctx, testBoostEvent())
	}()
	<-requestStarted
	cancel()

	select {
	case err := <-result:
		if err != context.Canceled {
			t.Fatalf("Send error = %v, want context.Canceled", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Send did not stop after cancellation")
	}
	if got := attempts.Load(); got != 1 {
		t.Fatalf("attempts = %d, want 1", got)
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 7, 15, 4, 0, 0, 0, time.UTC)
	if got := parseRetryAfter("7", now); got != 7*time.Second {
		t.Fatalf("numeric Retry-After = %s", got)
	}
	if got := parseRetryAfter(now.Add(12*time.Second).Format(http.TimeFormat), now); got != 12*time.Second {
		t.Fatalf("date Retry-After = %s", got)
	}
	if got := parseRetryAfter("invalid", now); got != 0 {
		t.Fatalf("invalid Retry-After = %s", got)
	}
}

type blockingDelivery struct {
	active  atomic.Int32
	maximum atomic.Int32
	started chan struct{}
	release chan struct{}
}

func (d *blockingDelivery) Send(ctx context.Context, _ *BoostEvent) error {
	active := d.active.Add(1)
	defer d.active.Add(-1)
	for {
		maximum := d.maximum.Load()
		if active <= maximum || d.maximum.CompareAndSwap(maximum, active) {
			break
		}
	}
	d.started <- struct{}{}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-d.release:
		return nil
	}
}

func TestDispatcherBoundsConcurrency(t *testing.T) {
	delivery := &blockingDelivery{
		started: make(chan struct{}, 6),
		release: make(chan struct{}),
	}
	dispatcher := newEventDispatcher(3, 6, delivery)
	dispatcher.Start()

	for i := 0; i < 6; i++ {
		ev := testBoostEvent()
		ev.EventUID = fmt.Sprintf("event-%d", i)
		if err := dispatcher.Enqueue(context.Background(), ev); err != nil {
			t.Fatalf("Enqueue: %v", err)
		}
	}
	for i := 0; i < 3; i++ {
		select {
		case <-delivery.started:
		case <-time.After(time.Second):
			t.Fatal("workers did not start")
		}
	}
	if got := delivery.maximum.Load(); got != 3 {
		t.Fatalf("maximum concurrency = %d, want 3", got)
	}

	close(delivery.release)
	if err := dispatcher.Close(time.Second); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

func TestDispatcherAppliesBackpressure(t *testing.T) {
	delivery := &blockingDelivery{
		started: make(chan struct{}, 3),
		release: make(chan struct{}),
	}
	dispatcher := newEventDispatcher(1, 1, delivery)
	dispatcher.Start()

	if err := dispatcher.Enqueue(context.Background(), testBoostEvent()); err != nil {
		t.Fatalf("first Enqueue: %v", err)
	}
	select {
	case <-delivery.started:
	case <-time.After(time.Second):
		t.Fatal("worker did not start")
	}
	if err := dispatcher.Enqueue(context.Background(), testBoostEvent()); err != nil {
		t.Fatalf("second Enqueue: %v", err)
	}

	thirdResult := make(chan error, 1)
	go func() {
		thirdResult <- dispatcher.Enqueue(context.Background(), testBoostEvent())
	}()
	select {
	case err := <-thirdResult:
		t.Fatalf("third Enqueue returned before capacity was available: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	close(delivery.release)
	select {
	case err := <-thirdResult:
		if err != nil {
			t.Fatalf("third Enqueue: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("third Enqueue remained blocked")
	}
	if err := dispatcher.Close(time.Second); err != nil {
		t.Fatalf("Close: %v", err)
	}
}
