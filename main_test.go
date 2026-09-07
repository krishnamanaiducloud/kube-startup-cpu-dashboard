package main

import (
	"testing"
	"time"
)

func TestBuildPodLogOptions(t *testing.T) {
	tests := []struct {
		name            string
		lookback        time.Duration
		wantSince       int64
		wantTail        int64
		expectSince     bool
		expectTailLines bool
	}{
		{
			name:        "five minute lookback",
			lookback:    5 * time.Minute,
			wantSince:   300,
			expectSince: true,
		},
		{
			name:        "fractional seconds round up",
			lookback:    1500 * time.Millisecond,
			wantSince:   2,
			expectSince: true,
		},
		{
			name:            "zero means new logs only",
			lookback:        0,
			wantTail:        0,
			expectTailLines: true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			opts := buildPodLogOptions("manager", test.lookback)
			if !opts.Follow || opts.Container != "manager" {
				t.Fatalf("unexpected base options: %#v", opts)
			}
			if test.expectSince {
				if opts.SinceSeconds == nil || *opts.SinceSeconds != test.wantSince {
					t.Fatalf("SinceSeconds = %v, want %d", opts.SinceSeconds, test.wantSince)
				}
				if opts.TailLines != nil {
					t.Fatalf("TailLines must be nil when SinceSeconds is used")
				}
			}
			if test.expectTailLines {
				if opts.TailLines == nil || *opts.TailLines != test.wantTail {
					t.Fatalf("TailLines = %v, want %d", opts.TailLines, test.wantTail)
				}
				if opts.SinceSeconds != nil {
					t.Fatalf("SinceSeconds must be nil when TailLines is used")
				}
			}
		})
	}
}

func TestParseRevertUsesActualFieldsAndPodLevelContainer(t *testing.T) {
	line := `{"logger":"boost","message":"pod resources reverted successfully","name":"boost-a","namespace":"workloads","pod":"pod-a","time":"2026-07-15T04:00:00Z"}`
	ev := parseLogLine(line)
	if ev == nil {
		t.Fatal("expected revert event")
	}
	if ev.BoostName != "boost-a" {
		t.Fatalf("BoostName = %q, want boost-a", ev.BoostName)
	}
	if ev.Container != "*" {
		t.Fatalf("Container = %q, want pod-level marker *", ev.Container)
	}
	if ev.Namespace != "workloads" || ev.Pod != "pod-a" || ev.EventType != "revert" {
		t.Fatalf("unexpected event: %#v", ev)
	}
}

func TestParseIncreaseSupportsLatestStructuredLog(t *testing.T) {
	line := `{"logger":"admission.boost","message":"calculated increased container resources","name":"boost-a","object":{"name":"pod-a","namespace":"workloads"},"container":"app","cpuRequests":"100m","cpuLimits":"200m","newCpuRequests":"500m","newCpuLimits":"<removed>","time":"2026-07-15T04:00:00Z"}`
	ev := parseLogLine(line)
	if ev == nil {
		t.Fatal("expected increase event")
	}
	if ev.Namespace != "workloads" || ev.Pod != "pod-a" || ev.Container != "app" ||
		ev.CPURequestsBefore != "100m" || ev.CPURequestsAfter != "500m" || ev.CPULimitsAfter != "unlimited" {
		t.Fatalf("unexpected event: %#v", ev)
	}
}

func TestParseAdmissionIncreaseDoesNotUseRequestIDAsPodName(t *testing.T) {
	line := `{"severity":"info","time":"2026-09-07T20:28:25Z","logger":"admission.boost","message":"calculated increased container resources","object":{"name":"","namespace":"dev-app-nexus"},"namespace":"dev-app-nexus","name":"","resource":{"group":"","version":"v1","resource":"pods"},"user":"system:serviceaccount:kube-system:replicaset-controller","requestID":"ac7588ab-92e4-4c82-9b26-880d016e6158","name":"startup-cpu-boost","namespace":"dev-app-nexus","container":"nexus-executor","cpuRequests":"15m","cpuLimits":"500m","newCpuRequests":"800m","newCpuLimits":"1"}`
	ev := parseLogLine(line)
	if ev == nil {
		t.Fatal("expected increase event")
	}
	if ev.Pod != "" || ev.Container != "nexus-executor" || ev.Namespace != "dev-app-nexus" ||
		ev.BoostName != "startup-cpu-boost" || ev.CPURequestsBefore != "15m" ||
		ev.CPULimitsBefore != "500m" || ev.CPURequestsAfter != "800m" || ev.CPULimitsAfter != "1" {
		t.Fatalf("unexpected admission event: %#v", ev)
	}
}

func TestParseRevertSupportsControllerRuntimeMsgField(t *testing.T) {
	line := `{"logger":"boost","msg":"pod resources reverted successfully","name":"boost-a","namespace":"workloads","pod":"pod-a","ts":"2026-07-15T04:00:00Z"}`
	ev := parseLogLine(line)
	if ev == nil {
		t.Fatal("expected revert event")
	}
	if ev.BoostName != "boost-a" || ev.Namespace != "workloads" || ev.Pod != "pod-a" || ev.EventType != "revert" {
		t.Fatalf("unexpected event: %#v", ev)
	}
}

func TestParseRevertIgnoresIntermediateControllerLogWithoutPod(t *testing.T) {
	line := `{"logger":"boost","msg":"reverting pod resources","name":"boost-a","namespace":"workloads","ts":"2026-07-15T04:00:00Z"}`
	if ev := parseLogLine(line); ev != nil {
		t.Fatalf("intermediate log must not become an event: %#v", ev)
	}
}

func TestStringFieldDoesNotReturnNilMarker(t *testing.T) {
	raw := map[string]interface{}{
		"missingValue": nil,
		"number":       float64(42),
	}
	if got := stringField(raw, "missing"); got != "" {
		t.Fatalf("missing field = %q, want empty", got)
	}
	if got := stringField(raw, "missingValue"); got != "" {
		t.Fatalf("nil field = %q, want empty", got)
	}
	if got := stringField(raw, "number"); got != "42" {
		t.Fatalf("number field = %q, want 42", got)
	}
}

func TestLoadConfigDeliverySettings(t *testing.T) {
	t.Setenv("POD_NAMESPACE", "kube-startup-cpu-boost-system")
	t.Setenv("DASHBOARD_URL", "http://boost-dashboard:80/api/boost-events")
	t.Setenv("DASHBOARD_TIMEOUT", "12s")
	t.Setenv("DASHBOARD_WORKERS", "3")
	t.Setenv("DASHBOARD_QUEUE_SIZE", "250")
	t.Setenv("DASHBOARD_MAX_RETRIES", "2")
	t.Setenv("DASHBOARD_RETRY_TRANSIENT_FOREVER", "false")
	t.Setenv("DASHBOARD_RETRY_BASE_DELAY", "250ms")
	t.Setenv("LOG_LOOKBACK", "90s")
	t.Setenv("SHUTDOWN_TIMEOUT", "20s")
	t.Setenv("LEADER_ELECTION_ENABLED", "true")
	t.Setenv("LEADER_ELECTION_LEASE_NAME", "test-log-ingester")
	t.Setenv("LEADER_ELECTION_NAMESPACE", "election-system")
	t.Setenv("LEADER_ELECTION_IDENTITY", "test-pod-1")
	t.Setenv("LEADER_ELECTION_LEASE_DURATION", "18s")
	t.Setenv("LEADER_ELECTION_RENEW_DEADLINE", "12s")
	t.Setenv("LEADER_ELECTION_RETRY_PERIOD", "3s")

	cfg := loadConfig()
	if cfg.DashboardURL != "http://boost-dashboard:80/api/boost-events" ||
		cfg.DashboardTimeout != 12*time.Second ||
		cfg.DashboardWorkers != 3 ||
		cfg.DashboardQueueSize != 250 ||
		cfg.DashboardMaxRetries != 2 ||
		cfg.DashboardRetryTransientForever ||
		cfg.DashboardRetryBaseDelay != 250*time.Millisecond ||
		cfg.LogLookback != 90*time.Second ||
		cfg.ShutdownTimeout != 20*time.Second ||
		!cfg.LeaderElectionEnabled ||
		cfg.LeaderElectionLeaseName != "test-log-ingester" ||
		cfg.LeaderElectionNamespace != "election-system" ||
		cfg.LeaderElectionIdentity != "test-pod-1" ||
		cfg.LeaderElectionLeaseDuration != 18*time.Second ||
		cfg.LeaderElectionRenewDeadline != 12*time.Second ||
		cfg.LeaderElectionRetryPeriod != 3*time.Second {
		t.Fatalf("unexpected config: %#v", cfg)
	}
}

func TestLoadConfigRetriesTransientFailuresByDefault(t *testing.T) {
	t.Setenv("POD_NAMESPACE", "workload-system")
	t.Setenv("LEADER_ELECTION_IDENTITY", "test-pod")
	t.Setenv("DASHBOARD_RETRY_TRANSIENT_FOREVER", "")

	if cfg := loadConfig(); !cfg.DashboardRetryTransientForever {
		t.Fatal("transient dashboard retry-until-success default is disabled")
	}
}

func TestLoadConfigDefaultsElectionNamespaceToPodNamespace(t *testing.T) {
	t.Setenv("POD_NAMESPACE", "workload-system")
	t.Setenv("LEADER_ELECTION_NAMESPACE", "")
	t.Setenv("LEADER_ELECTION_IDENTITY", "test-pod")

	cfg := loadConfig()
	if cfg.LeaderElectionNamespace != "workload-system" {
		t.Fatalf("leader-election namespace = %q, want workload-system", cfg.LeaderElectionNamespace)
	}
}

func TestInvalidLeaderElectionBooleanKeepsSafeDefault(t *testing.T) {
	t.Setenv("POD_NAMESPACE", "workload-system")
	t.Setenv("LEADER_ELECTION_ENABLED", "tru")
	t.Setenv("LEADER_ELECTION_IDENTITY", "test-pod")

	if cfg := loadConfig(); !cfg.LeaderElectionEnabled {
		t.Fatal("invalid LEADER_ELECTION_ENABLED disabled leader election")
	}
}
