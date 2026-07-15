package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/leaderelection"
	"k8s.io/client-go/tools/leaderelection/resourcelock"
)

var (
	errLeadershipLost       = errors.New("leadership lost")
	errLeaderSessionStopped = errors.New("leader session stopped while leadership was still held")
)

type leaderCallbacks struct {
	OnStartedLeading func(context.Context)
	OnStoppedLeading func()
	OnNewLeader      func(string)
}

type leaderElectionRunner interface {
	Run(context.Context, leaderCallbacks) error
}

type kubernetesLeaderElection struct {
	cfg    Config
	client kubernetes.Interface
}

func newKubernetesLeaderElection(cfg Config, client kubernetes.Interface) *kubernetesLeaderElection {
	return &kubernetesLeaderElection{cfg: cfg, client: client}
}

func (e *kubernetesLeaderElection) Run(ctx context.Context, callbacks leaderCallbacks) error {
	lock, err := resourcelock.NewWithLabels(
		resourcelock.LeasesResourceLock,
		e.cfg.LeaderElectionNamespace,
		e.cfg.LeaderElectionLeaseName,
		e.client.CoreV1(),
		e.client.CoordinationV1(),
		resourcelock.ResourceLockConfig{Identity: e.cfg.LeaderElectionIdentity},
		map[string]string{"app.kubernetes.io/name": "log-ingester"},
	)
	if err != nil {
		return fmt.Errorf("create leader-election lease lock: %w", err)
	}

	elector, err := leaderelection.NewLeaderElector(leaderelection.LeaderElectionConfig{
		Lock:            lock,
		LeaseDuration:   e.cfg.LeaderElectionLeaseDuration,
		RenewDeadline:   e.cfg.LeaderElectionRenewDeadline,
		RetryPeriod:     e.cfg.LeaderElectionRetryPeriod,
		ReleaseOnCancel: false,
		Name:            e.cfg.LeaderElectionLeaseName,
		Callbacks: leaderelection.LeaderCallbacks{
			OnStartedLeading: callbacks.OnStartedLeading,
			OnStoppedLeading: callbacks.OnStoppedLeading,
			OnNewLeader:      callbacks.OnNewLeader,
		},
	})
	if err != nil {
		return fmt.Errorf("configure leader election: %w", err)
	}

	elector.Run(ctx)
	if ctx.Err() != nil {
		return nil
	}
	return errLeadershipLost
}

type runtimeState struct {
	ready          atomic.Bool
	leading        atomic.Bool
	stopped        atomic.Bool
	observedLeader atomic.Value
	identity       string
}

func newRuntimeState(identity string) *runtimeState {
	state := &runtimeState{identity: identity}
	state.observedLeader.Store("")
	return state
}

func (s *runtimeState) setParticipating() {
	if s.stopped.Load() {
		return
	}
	s.ready.Store(true)
	if s.stopped.Load() {
		s.ready.Store(false)
	}
}

func (s *runtimeState) setLeading(leading bool) {
	if leading && s.stopped.Load() {
		return
	}
	s.leading.Store(leading)
	if leading && s.stopped.Load() {
		s.leading.Store(false)
	}
}

func (s *runtimeState) setObservedLeader(identity string) {
	s.observedLeader.Store(identity)
}

func (s *runtimeState) stop() {
	s.stopped.Store(true)
	s.ready.Store(false)
	s.leading.Store(false)
}

type leaderSessionCoordinator struct {
	mu               sync.Mutex
	stopped          bool
	started          bool
	done             chan error
	run              func(context.Context) error
	onUnexpectedStop context.CancelFunc
	state            *runtimeState
}

func newLeaderSessionCoordinator(
	run func(context.Context) error,
	onUnexpectedStop context.CancelFunc,
	state *runtimeState,
) *leaderSessionCoordinator {
	return &leaderSessionCoordinator{
		done:             make(chan error, 1),
		run:              run,
		onUnexpectedStop: onUnexpectedStop,
		state:            state,
	}
}

// start is called by client-go in its leadership callback goroutine. The
// stopped check makes a callback that is scheduled after election shutdown a
// no-op, while still allowing stopAndWait to wait for an already running
// session without a sync.WaitGroup Add/Wait race.
func (c *leaderSessionCoordinator) start(ctx context.Context) {
	c.mu.Lock()
	if c.stopped || c.started {
		c.mu.Unlock()
		return
	}
	c.started = true
	c.mu.Unlock()

	c.state.setLeading(true)
	c.state.setParticipating()
	log.Printf("Leadership acquired; starting controller log streams")
	err := c.run(ctx)
	c.state.setLeading(false)

	// A normal leadership loss or process shutdown cancels the callback
	// context. If work stops while that context is still live, stop renewing the
	// lease so another candidate can take over.
	if ctx.Err() == nil {
		c.onUnexpectedStop()
	}
	c.done <- err
	close(c.done)
}

func (c *leaderSessionCoordinator) stopAndWait() error {
	c.mu.Lock()
	c.stopped = true
	started := c.started
	c.mu.Unlock()
	if !started {
		return nil
	}
	return <-c.done
}

func runWithLeaderElection(
	ctx context.Context,
	runner leaderElectionRunner,
	state *runtimeState,
	runLeaderSession func(context.Context) error,
) error {
	electionCtx, cancelElection := context.WithCancel(ctx)
	defer cancelElection()

	coordinator := newLeaderSessionCoordinator(runLeaderSession, cancelElection, state)
	err := runner.Run(electionCtx, leaderCallbacks{
		OnStartedLeading: coordinator.start,
		OnStoppedLeading: func() {
			state.stop()
			if ctx.Err() == nil {
				log.Printf("Leadership stopped; waiting for leader work to finish")
			}
		},
		OnNewLeader: func(identity string) {
			state.setParticipating()
			state.setObservedLeader(identity)
			if identity == state.identity {
				log.Printf("Observed this instance as leader identity=%s", identity)
			} else {
				log.Printf("Observed leader identity=%s; remaining standby", identity)
			}
		},
	})
	state.stop()
	cancelElection()
	sessionErr := coordinator.stopAndWait()

	if sessionErr != nil {
		return errors.Join(err, fmt.Errorf("leader session: %w", sessionErr))
	}
	if err != nil {
		return err
	}
	if ctx.Err() == nil {
		return errLeaderSessionStopped
	}
	return nil
}

func runWithoutLeaderElection(
	ctx context.Context,
	state *runtimeState,
	runLeaderSession func(context.Context) error,
) error {
	state.setParticipating()
	state.setLeading(true)
	state.setObservedLeader(state.identity)
	defer state.setLeading(false)
	return runLeaderSession(ctx)
}

func validateLeaderElectionConfig(cfg Config) error {
	if !cfg.LeaderElectionEnabled {
		return nil
	}

	var problems []string
	if errs := validation.IsDNS1123Subdomain(cfg.LeaderElectionLeaseName); len(errs) > 0 {
		problems = append(problems, fmt.Sprintf("LEADER_ELECTION_LEASE_NAME: %s", strings.Join(errs, ", ")))
	}
	if errs := validation.IsDNS1123Label(cfg.LeaderElectionNamespace); len(errs) > 0 {
		problems = append(problems, fmt.Sprintf("LEADER_ELECTION_NAMESPACE: %s", strings.Join(errs, ", ")))
	}
	identity := strings.TrimSpace(cfg.LeaderElectionIdentity)
	if identity == "" {
		problems = append(problems, "LEADER_ELECTION_IDENTITY must not be empty")
	} else if len(identity) > 128 {
		problems = append(problems, "LEADER_ELECTION_IDENTITY must be at most 128 bytes")
	} else if strings.ContainsAny(identity, "\r\n\x00") {
		problems = append(problems, "LEADER_ELECTION_IDENTITY must not contain control characters")
	}
	if cfg.LeaderElectionLeaseDuration <= cfg.LeaderElectionRenewDeadline {
		problems = append(problems, "LEADER_ELECTION_LEASE_DURATION must be greater than LEADER_ELECTION_RENEW_DEADLINE")
	}
	minimumRenew := time.Duration(leaderelection.JitterFactor * float64(cfg.LeaderElectionRetryPeriod))
	if cfg.LeaderElectionRenewDeadline <= minimumRenew {
		problems = append(problems, "LEADER_ELECTION_RENEW_DEADLINE must be greater than LEADER_ELECTION_RETRY_PERIOD multiplied by 1.2")
	}
	if cfg.LeaderElectionLeaseDuration < time.Second {
		problems = append(problems, "LEADER_ELECTION_LEASE_DURATION must be at least 1s")
	}
	if cfg.LeaderElectionRenewDeadline < time.Second {
		problems = append(problems, "LEADER_ELECTION_RENEW_DEADLINE must be at least 1s")
	}
	if cfg.LeaderElectionRetryPeriod <= 0 {
		problems = append(problems, "LEADER_ELECTION_RETRY_PERIOD must be positive")
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	return nil
}

func defaultLeaderElectionIdentity() string {
	hostname, _ := osHostname()
	hostname = strings.TrimSpace(hostname)
	if hostname == "" {
		hostname = "log-ingester"
	}

	random := make([]byte, 8)
	if _, err := rand.Read(random); err != nil {
		return fmt.Sprintf("%s-%d", hostname, time.Now().UnixNano())
	}
	suffix := hex.EncodeToString(random)
	maxHostname := 128 - len(suffix) - 1
	if len(hostname) > maxHostname {
		hostname = hostname[:maxHostname]
	}
	return hostname + "-" + suffix
}

var osHostname = func() (string, error) {
	return os.Hostname()
}
