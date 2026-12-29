package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type electionRunnerFunc func(context.Context, leaderCallbacks) error

func (f electionRunnerFunc) Run(ctx context.Context, callbacks leaderCallbacks) error {
	return f(ctx, callbacks)
}

func validLeaderConfig() Config {
	return Config{
		LeaderElectionEnabled:       true,
		LeaderElectionLeaseName:     "log-ingester",
		LeaderElectionNamespace:     "kube-startup-cpu-boost-system",
		LeaderElectionIdentity:      "log-ingester-abc123",
		LeaderElectionLeaseDuration: 15 * time.Second,
		LeaderElectionRenewDeadline: 10 * time.Second,
		LeaderElectionRetryPeriod:   2 * time.Second,
	}
}

func TestValidateLeaderElectionConfig(t *testing.T) {
	if err := validateLeaderElectionConfig(validLeaderConfig()); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}

	tests := []struct {
		name   string
		mutate func(*Config)
		want   string
	}{
		{
			name: "invalid lease name",
			mutate: func(cfg *Config) {
				cfg.LeaderElectionLeaseName = "Not_Valid"
			},
			want: "LEADER_ELECTION_LEASE_NAME",
		},
		{
			name: "empty identity",
			mutate: func(cfg *Config) {
				cfg.LeaderElectionIdentity = " "
			},
			want: "LEADER_ELECTION_IDENTITY",
		},
		{
			name: "lease not greater than renew",
			mutate: func(cfg *Config) {
				cfg.LeaderElectionLeaseDuration = 10 * time.Second
			},
			want: "LEASE_DURATION must be greater",
		},
		{
			name: "renew too close to retry",
			mutate: func(cfg *Config) {
				cfg.LeaderElectionRetryPeriod = 9 * time.Second
			},
			want: "multiplied by 1.2",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			cfg := validLeaderConfig()
			test.mutate(&cfg)
			err := validateLeaderElectionConfig(cfg)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("validate error = %v, want substring %q", err, test.want)
			}
		})
	}
}

func TestDisabledLeaderElectionDoesNotRequireLeaseSettings(t *testing.T) {
	cfg := Config{LeaderElectionEnabled: false}
	if err := validateLeaderElectionConfig(cfg); err != nil {
		t.Fatalf("disabled leader election rejected: %v", err)
	}
}

func TestFollowerIsReadyWithoutStartingLeaderWork(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newRuntimeState("candidate-a")
	var sessions atomic.Int32
	participating := make(chan struct{})
	runner := electionRunnerFunc(func(ctx context.Context, callbacks leaderCallbacks) error {
		callbacks.OnNewLeader("candidate-b")
		close(participating)
		<-ctx.Done()
		return nil
	})

	result := make(chan error, 1)
	go func() {
		result <- runWithLeaderElection(ctx, runner, state, func(context.Context) error {
			sessions.Add(1)
			return nil
		})
	}()
	<-participating
	if got := sessions.Load(); got != 0 {
		t.Fatalf("leader sessions = %d, want 0", got)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	newHealthHandler(state).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("follower readiness status = %d, want 200", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), `"leader":false`) ||
		!strings.Contains(recorder.Body.String(), `"observedLeader":"candidate-b"`) {
		t.Fatalf("unexpected readiness response: %s", recorder.Body.String())
	}

	cancel()
	if err := <-result; err != nil {
		t.Fatalf("runWithLeaderElection: %v", err)
	}
}

func TestCandidateIsNotReadyBeforeLeaseParticipation(t *testing.T) {
	state := newRuntimeState("candidate-a")
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	newHealthHandler(state).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("candidate readiness status = %d, want 503", recorder.Code)
	}
}

func TestLeadershipLossStopsSessionAndWaitsForDrain(t *testing.T) {
	state := newRuntimeState("candidate-a")
	sessionStarted := make(chan struct{})
	drainStarted := make(chan struct{})
	releaseDrain := make(chan struct{})
	runner := electionRunnerFunc(func(ctx context.Context, callbacks leaderCallbacks) error {
		leaderCtx, cancelLeader := context.WithCancel(ctx)
		go callbacks.OnStartedLeading(leaderCtx)
		<-sessionStarted
		cancelLeader()
		callbacks.OnStoppedLeading()
		return errLeadershipLost
	})

	result := make(chan error, 1)
	go func() {
		result <- runWithLeaderElection(context.Background(), runner, state, func(ctx context.Context) error {
			close(sessionStarted)
			<-ctx.Done()
			close(drainStarted)
			<-releaseDrain
			return nil
		})
	}()

	select {
	case <-drainStarted:
	case <-time.After(time.Second):
		t.Fatal("leader session did not observe leadership cancellation")
	}
	select {
	case err := <-result:
		t.Fatalf("run returned before leader drain completed: %v", err)
	case <-time.After(30 * time.Millisecond):
	}

	close(releaseDrain)
	select {
	case err := <-result:
		if !errors.Is(err, errLeadershipLost) {
			t.Fatalf("run error = %v, want leadership lost", err)
		}
	case <-time.After(time.Second):
		t.Fatal("run did not return after drain completed")
	}
	if state.leading.Load() {
		t.Fatal("state still reports leader after leadership loss")
	}
}

func TestUnexpectedLeaderSessionStopCancelsElection(t *testing.T) {
	state := newRuntimeState("candidate-a")
	runner := electionRunnerFunc(func(ctx context.Context, callbacks leaderCallbacks) error {
		go callbacks.OnStartedLeading(ctx)
		<-ctx.Done()
		callbacks.OnStoppedLeading()
		return nil
	})

	err := runWithLeaderElection(context.Background(), runner, state, func(context.Context) error {
		return nil
	})
	if !errors.Is(err, errLeaderSessionStopped) {
		t.Fatalf("run error = %v, want unexpected session stop", err)
	}
}

func TestStoppedRuntimeIsNotReady(t *testing.T) {
	state := newRuntimeState("candidate-a")
	state.stop()
	state.setParticipating()
	state.setLeading(true)
	recorder := httptest.NewRecorder()
	newHealthHandler(state).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("stopped readiness status = %d, want 503", recorder.Code)
	}
	if state.leading.Load() {
		t.Fatal("late callback revived leading state")
	}
}

func TestDefaultLeaderIdentityIsBoundedAndNonEmpty(t *testing.T) {
	identity := defaultLeaderElectionIdentity()
	if identity == "" || len(identity) > 128 {
		t.Fatalf("default identity length=%d value=%q", len(identity), identity)
	}
}
