// log-ingester/main.go
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

//
// =========================
// CONFIG
// =========================
//

type Config struct {
	KSCBNamespace           string
	ControllerLabelSelector string
	ControllerContainer     string

	DashboardURL                   string
	DashboardTimeout               time.Duration
	DashboardWorkers               int
	DashboardQueueSize             int
	DashboardMaxRetries            int
	DashboardRetryTransientForever bool
	DashboardRetryBaseDelay        time.Duration
	ShutdownTimeout                time.Duration

	ListInterval time.Duration
	LogLookback  time.Duration

	TLSEnabled bool
	TLSPort    string
	TLSCertDir string

	PodNamespace string

	LeaderElectionEnabled       bool
	LeaderElectionLeaseName     string
	LeaderElectionNamespace     string
	LeaderElectionIdentity      string
	LeaderElectionLeaseDuration time.Duration
	LeaderElectionRenewDeadline time.Duration
	LeaderElectionRetryPeriod   time.Duration
}

func getEnv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envBool(key string, def bool) bool {
	v := strings.ToLower(strings.TrimSpace(getEnv(key, "")))
	switch v {
	case "":
		return def
	case "1", "true", "yes":
		return true
	case "0", "false", "no":
		return false
	default:
		log.Printf("WARN: %s=%q must be a boolean, using default %t", key, v, def)
		return def
	}
}

func envDuration(key, def string) time.Duration {
	v := getEnv(key, "")
	if v == "" {
		d, _ := time.ParseDuration(def)
		return d
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		log.Printf("WARN: invalid duration %s=%q, using default %s", key, v, def)
		d, _ = time.ParseDuration(def)
	}
	return d
}

func envPositiveDuration(key, def string) time.Duration {
	d := envDuration(key, def)
	if d > 0 {
		return d
	}
	fallback, _ := time.ParseDuration(def)
	log.Printf("WARN: %s must be positive, using default %s", key, def)
	return fallback
}

func envNonNegativeDuration(key, def string) time.Duration {
	d := envDuration(key, def)
	if d >= 0 {
		return d
	}
	fallback, _ := time.ParseDuration(def)
	log.Printf("WARN: %s must not be negative, using default %s", key, def)
	return fallback
}

func envInt(key string, def, min int) int {
	raw := getEnv(key, "")
	if raw == "" {
		return def
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < min {
		log.Printf("WARN: %s=%q must be an integer >= %d, using default %d", key, raw, min, def)
		return def
	}
	return value
}

func loadConfig() Config {
	leaderIdentity := strings.TrimSpace(getEnv("LEADER_ELECTION_IDENTITY", ""))
	if leaderIdentity == "" {
		leaderIdentity = defaultLeaderElectionIdentity()
	}

	cfg := Config{
		KSCBNamespace:           getEnv("KSCB_NAMESPACE", "kube-startup-cpu-boost-system"),
		ControllerLabelSelector: getEnv("KSCB_CONTROLLER_LABEL_SELECTOR", "control-plane=controller-manager"),
		ControllerContainer:     getEnv("KSCB_CONTROLLER_CONTAINER", "manager"),

		DashboardURL:                   getEnv("DASHBOARD_URL", "http://boost-dashboard:80/api/boost-events"),
		DashboardTimeout:               envPositiveDuration("DASHBOARD_TIMEOUT", "10s"),
		DashboardWorkers:               envInt("DASHBOARD_WORKERS", 2, 1),
		DashboardQueueSize:             envInt("DASHBOARD_QUEUE_SIZE", 1000, 1),
		DashboardMaxRetries:            envInt("DASHBOARD_MAX_RETRIES", 3, 0),
		DashboardRetryTransientForever: envBool("DASHBOARD_RETRY_TRANSIENT_FOREVER", true),
		DashboardRetryBaseDelay:        envPositiveDuration("DASHBOARD_RETRY_BASE_DELAY", "500ms"),
		ShutdownTimeout:                envPositiveDuration("SHUTDOWN_TIMEOUT", "45s"),

		ListInterval: envPositiveDuration("POD_LIST_INTERVAL", "15s"),
		LogLookback:  envNonNegativeDuration("LOG_LOOKBACK", "5m"),

		TLSEnabled: envBool("TLS_ENABLED", true),
		TLSPort:    getEnv("TLS_PORT", "8443"),
		TLSCertDir: getEnv("TLS_CERT_DIR", "/certs"),

		PodNamespace: getEnv("POD_NAMESPACE", ""),

		LeaderElectionEnabled:       envBool("LEADER_ELECTION_ENABLED", true),
		LeaderElectionLeaseName:     getEnv("LEADER_ELECTION_LEASE_NAME", "log-ingester"),
		LeaderElectionNamespace:     getEnv("LEADER_ELECTION_NAMESPACE", ""),
		LeaderElectionIdentity:      leaderIdentity,
		LeaderElectionLeaseDuration: envPositiveDuration("LEADER_ELECTION_LEASE_DURATION", "15s"),
		LeaderElectionRenewDeadline: envPositiveDuration("LEADER_ELECTION_RENEW_DEADLINE", "10s"),
		LeaderElectionRetryPeriod:   envPositiveDuration("LEADER_ELECTION_RETRY_PERIOD", "2s"),
	}

	if cfg.PodNamespace == "" {
		data, err := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/namespace")
		if err == nil {
			cfg.PodNamespace = strings.TrimSpace(string(data))
		} else {
			cfg.PodNamespace = "default"
		}
	}
	if cfg.LeaderElectionNamespace == "" {
		cfg.LeaderElectionNamespace = cfg.PodNamespace
	}

	return cfg
}

//
// =========================
// MODEL
// =========================
//

type BoostEvent struct {
	EventUID          string `json:"eventUid"`
	BoostName         string `json:"boostName"`
	Namespace         string `json:"namespace"`
	Pod               string `json:"pod"`
	Container         string `json:"container"`
	EventType         string `json:"eventType"` // increase | revert
	CPURequestsBefore string `json:"cpuRequestsBefore,omitempty"`
	CPULimitsBefore   string `json:"cpuLimitsBefore,omitempty"`
	CPURequestsAfter  string `json:"cpuRequestsAfter,omitempty"`
	CPULimitsAfter    string `json:"cpuLimitsAfter,omitempty"`
	Source            string `json:"source,omitempty"`
	PodUID            string `json:"podUid,omitempty"`
	NodeName          string `json:"nodeName,omitempty"`
	OwnerKind         string `json:"ownerKind,omitempty"`
	OwnerName         string `json:"ownerName,omitempty"`
	PodPhase          string `json:"podPhase,omitempty"`
	Image             string `json:"image,omitempty"`
	BoostTimestamp    string `json:"boostTimestamp,omitempty"`
	Timestamp         string `json:"timestamp"`
}

//
// =========================
// LOG PARSER
// =========================
//

// Maps <removed> to unlimited.
func normalizeLimit(val string) string {
	if val == "" || val == "<removed>" {
		return "unlimited"
	}
	return val
}

func stringField(raw map[string]interface{}, key string) string {
	value, ok := raw[key]
	if !ok || value == nil {
		return ""
	}
	result := strings.TrimSpace(fmt.Sprint(value))
	if result == "<nil>" {
		return ""
	}
	return result
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func extractObjectName(raw map[string]interface{}) string {
	objRaw, ok := raw["object"]
	if !ok {
		return ""
	}
	obj, ok := objRaw.(map[string]interface{})
	if !ok {
		return ""
	}
	return stringField(obj, "name")
}

func extractObjectNamespace(raw map[string]interface{}) string {
	objRaw, ok := raw["object"]
	if !ok {
		return ""
	}
	obj, ok := objRaw.(map[string]interface{})
	if !ok {
		return ""
	}
	return stringField(obj, "namespace")
}

func parseLogLine(line string) *BoostEvent {
	line = strings.TrimSpace(line)
	if line == "" || !strings.HasPrefix(line, "{") {
		return nil
	}

	var raw map[string]interface{}
	if err := json.Unmarshal([]byte(line), &raw); err != nil {
		return nil
	}

	logger := stringField(raw, "logger")
	// controller-runtime's JSON encoder uses "msg" by default, while older
	// kube-startup-cpu-boost configurations used "message".
	msg := strings.ToLower(firstNonEmpty(stringField(raw, "message"), stringField(raw, "msg")))

	//
	// ---- INCREASE EVENT ----
	//
	if (strings.Contains(logger, "boost-pod-webhook") || strings.Contains(logger, "admission.boost")) &&
		strings.Contains(msg, "increased") {

		podName := extractObjectName(raw)

		ts := firstNonEmpty(stringField(raw, "time"), stringField(raw, "timestamp"), stringField(raw, "ts"))
		if ts == "" {
			ts = time.Now().UTC().Format(time.RFC3339)
		}

		return &BoostEvent{
			EventType:         "increase",
			BoostName:         firstNonEmpty(stringField(raw, "boost"), stringField(raw, "name")),
			Namespace:         firstNonEmpty(stringField(raw, "namespace"), extractObjectNamespace(raw)),
			Pod:               podName,
			Container:         stringField(raw, "container"),
			CPURequestsBefore: stringField(raw, "cpuRequests"),
			CPULimitsBefore:   stringField(raw, "cpuLimits"),
			CPURequestsAfter:  stringField(raw, "newCpuRequests"),
			CPULimitsAfter:    normalizeLimit(stringField(raw, "newCpuLimits")),
			Timestamp:         ts,
		}
	}

	//
	// ---- REVERT EVENT ----
	//
	if (strings.Contains(logger, "boost-manager") ||
		strings.Contains(logger, "boost")) &&
		strings.Contains(msg, "reverted successfully") {

		ts := firstNonEmpty(stringField(raw, "time"), stringField(raw, "timestamp"), stringField(raw, "ts"))
		if ts == "" {
			ts = time.Now().UTC().Format(time.RFC3339)
		}

		return &BoostEvent{
			EventType: "revert",
			BoostName: firstNonEmpty(stringField(raw, "boost"), stringField(raw, "name")),
			Namespace: stringField(raw, "namespace"),
			Pod:       stringField(raw, "pod"),
			Container: firstNonEmpty(stringField(raw, "container"), "*"),
			Timestamp: ts,
		}
	}

	return nil
}

//
// =========================
// HEALTH SERVER
// =========================
//

func newHealthHandler(state *runtimeState) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/readyz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		status := http.StatusOK
		if !state.ready.Load() {
			status = http.StatusServiceUnavailable
		}
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":             state.ready.Load(),
			"leader":         state.leading.Load(),
			"identity":       state.identity,
			"observedLeader": state.observedLeader.Load().(string),
		})
	})
	return mux
}

func startHealthServer(cfg Config, state *runtimeState) *http.Server {
	server := &http.Server{
		Addr:              ":" + cfg.TLSPort,
		Handler:           newHealthHandler(state),
		ReadHeaderTimeout: 5 * time.Second,
	}

	cert := filepath.Join(cfg.TLSCertDir, "tls.crt")
	key := filepath.Join(cfg.TLSCertDir, "tls.key")

	go func() {
		var err error
		if cfg.TLSEnabled {
			log.Printf("Starting HTTPS health server on %s using certs in %s", server.Addr, cfg.TLSCertDir)
			err = server.ListenAndServeTLS(cert, key)
		} else {
			log.Printf("Starting HTTP health server on %s (TLS disabled)", server.Addr)
			err = server.ListenAndServe()
		}

		if err != nil && err != http.ErrServerClosed {
			log.Printf("health server error: %v", err)
		}
	}()
	return server
}

//
// =========================
// LOG TAILER
// =========================
//

type logTailer struct {
	cfg        Config
	client     kubernetes.Interface
	dispatcher *eventDispatcher
	mu         sync.Mutex
	running    map[string]struct{}
	wg         sync.WaitGroup
	eventMu    sync.Mutex
	increases  map[string]BoostEvent
	// increaseAssignments makes admission-log enrichment replay-safe, while
	// claimedIncreasePods prevents a burst of pod creates from being attributed
	// to the first boosted pod that becomes visible through the API.
	increaseAssignments map[string]string
	claimedIncreasePods map[string]string
}

func newLogTailer(cfg Config, client kubernetes.Interface, dispatcher *eventDispatcher) *logTailer {
	return &logTailer{
		cfg:                 cfg,
		client:              client,
		dispatcher:          dispatcher,
		running:             make(map[string]struct{}),
		increases:           make(map[string]BoostEvent),
		increaseAssignments: make(map[string]string),
		claimedIncreasePods: make(map[string]string),
	}
}

func podReady(pod *corev1.Pod) bool {
	for _, c := range pod.Status.Conditions {
		if c.Type == corev1.PodReady && c.Status == corev1.ConditionTrue {
			return true
		}
	}
	return false
}

func (t *logTailer) run(ctx context.Context) {
	t.scanAndAttach(ctx)
	ticker := time.NewTicker(t.cfg.ListInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			t.wg.Wait()
			return
		case <-ticker.C:
			t.scanAndAttach(ctx)
		}
	}
}

func (t *logTailer) scanAndAttach(ctx context.Context) {
	selector, err := labels.Parse(t.cfg.ControllerLabelSelector)
	if err != nil {
		log.Printf("ERROR: invalid label selector %q: %v", t.cfg.ControllerLabelSelector, err)
		return
	}

	pods, err := t.client.CoreV1().Pods(t.cfg.KSCBNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: selector.String(),
	})
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("ERROR: listing controller pods: %v", err)
		}
		return
	}

	for _, pod := range pods.Items {
		if pod.Status.Phase != corev1.PodRunning || !podReady(&pod) {
			continue
		}

		name := pod.Name

		t.mu.Lock()
		if _, ok := t.running[name]; ok {
			t.mu.Unlock()
			continue
		}
		t.running[name] = struct{}{}
		t.mu.Unlock()

		t.wg.Add(1)
		go func(podName, podUID string) {
			defer t.wg.Done()
			t.tailPodLogs(ctx, podName, podUID)
		}(name, string(pod.UID))
	}
}

func buildPodLogOptions(container string, lookback time.Duration) *corev1.PodLogOptions {
	opts := &corev1.PodLogOptions{
		Follow:    true,
		Container: container,
	}
	if lookback > 0 {
		seconds := int64(lookback / time.Second)
		if lookback%time.Second != 0 {
			seconds++
		}
		opts.SinceSeconds = &seconds
	} else {
		noHistory := int64(0)
		opts.TailLines = &noHistory
	}
	return opts
}

func (t *logTailer) tailPodLogs(ctx context.Context, podName, podUID string) {
	log.Printf("Attaching to logs of pod %s/%s", t.cfg.KSCBNamespace, podName)

	defer func() {
		t.mu.Lock()
		delete(t.running, podName)
		t.mu.Unlock()
	}()

	opts := buildPodLogOptions(t.cfg.ControllerContainer, t.cfg.LogLookback)

	req := t.client.CoreV1().Pods(t.cfg.KSCBNamespace).GetLogs(podName, opts)
	stream, err := req.Stream(ctx)
	if err != nil {
		log.Printf("ERROR: opening log stream for %s: %v", podName, err)
		return
	}
	defer stream.Close()

	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 0, 64*1024), 1*1024*1024)

	for scanner.Scan() {
		line := scanner.Text()
		ev := parseLogLine(line)
		if ev == nil {
			continue
		}

		if ev.Namespace == "" {
			ev.Namespace = t.cfg.KSCBNamespace
		}
		if ev.Timestamp == "" {
			ev.Timestamp = time.Now().UTC().Format(time.RFC3339)
		}
		// Increase logs from current controller versions do not contain the
		// generated Pod name. Compute their stable identity before enrichment so
		// retries and log replays resolve to the same Pod.
		ev.EventUID = eventUID(t.cfg.KSCBNamespace, podUID, t.cfg.ControllerContainer, line+"\x00"+ev.Container)
		for _, enriched := range t.enrichEvent(ctx, ev) {
			if enriched.Container != ev.Container {
				enriched.EventUID = eventUID(t.cfg.KSCBNamespace, podUID, t.cfg.ControllerContainer, line+"\x00"+enriched.Container)
			}
			if err := validateBoostEvent(enriched); err != nil {
				log.Printf("WARN: ignoring malformed event from %s/%s: %v", t.cfg.KSCBNamespace, podName, err)
				continue
			}
			if err := t.dispatcher.Enqueue(ctx, enriched); err != nil {
				return
			}
		}
	}

	if err := scanner.Err(); err != nil && ctx.Err() == nil {
		log.Printf("ERROR: log scanner error for %s: %v", podName, err)
	}
}

//
// =========================
// MAIN
// =========================
//

func main() {
	if err := run(); err != nil {
		log.Fatalf("log-ingester stopped: %v", err)
	}
}

func run() error {
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	cfg := loadConfig()
	if err := validateLeaderElectionConfig(cfg); err != nil {
		return fmt.Errorf("invalid leader-election configuration: %w", err)
	}
	log.Printf(
		"Starting log-ingester in ns=%s watching controller ns=%s dashboard=%s workers=%d queue=%d timeout=%s retries=%d lookback=%s leader_election=%t lease=%s/%s identity=%s",
		cfg.PodNamespace,
		cfg.KSCBNamespace,
		cfg.DashboardURL,
		cfg.DashboardWorkers,
		cfg.DashboardQueueSize,
		cfg.DashboardTimeout,
		cfg.DashboardMaxRetries,
		cfg.LogLookback,
		cfg.LeaderElectionEnabled,
		cfg.LeaderElectionNamespace,
		cfg.LeaderElectionLeaseName,
		cfg.LeaderElectionIdentity,
	)

	restCfg, err := rest.InClusterConfig()
	if err != nil {
		return fmt.Errorf("create in-cluster config: %w", err)
	}

	client, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return fmt.Errorf("create Kubernetes client: %w", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	state := newRuntimeState(cfg.LeaderElectionIdentity)
	defer state.stop()

	sender, err := newDashboardSender(cfg)
	if err != nil {
		return fmt.Errorf("configure dashboard client: %w", err)
	}
	defer sender.CloseIdleConnections()

	healthServer := startHealthServer(cfg, state)
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := healthServer.Shutdown(shutdownCtx); err != nil {
			log.Printf("ERROR: shutting down health server: %v", err)
		}
	}()
	go func() {
		<-ctx.Done()
		state.stop()
	}()

	runLeaderSession := func(leaderCtx context.Context) error {
		dispatcher := newEventDispatcher(cfg.DashboardWorkers, cfg.DashboardQueueSize, sender)
		dispatcher.Start()

		tailer := newLogTailer(cfg, client, dispatcher)
		tailer.run(leaderCtx)

		log.Printf("Leader work stopped; draining queued dashboard events for up to %s", cfg.ShutdownTimeout)
		if err := dispatcher.Close(cfg.ShutdownTimeout); err != nil {
			return err
		}
		return nil
	}

	if !cfg.LeaderElectionEnabled {
		log.Printf("WARN: leader election disabled; every replica will tail and send the same events")
		return runWithoutLeaderElection(ctx, state, runLeaderSession)
	}

	election := newKubernetesLeaderElection(cfg, client)
	return runWithLeaderElection(ctx, election, state, runLeaderSession)
}
