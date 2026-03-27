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
        "path/filepath"
        "strings"
        "sync"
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

        DashboardURL string

        ListInterval time.Duration

        TLSEnabled bool
        TLSPort    string
        TLSCertDir string

        PodNamespace string
}

func getEnv(key, def string) string {
        if v := os.Getenv(key); v != "" {
                return v
        }
        return def
}

func envBool(key string, def bool) bool {
        v := strings.ToLower(getEnv(key, ""))
        if v == "" {
                return def
        }
        return v == "1" || v == "true" || v == "yes"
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

func loadConfig() Config {
        cfg := Config{
                KSCBNamespace:           getEnv("KSCB_NAMESPACE", "kube-startup-cpu-boost-system"),
                ControllerLabelSelector: getEnv("KSCB_CONTROLLER_LABEL_SELECTOR", "control-plane=controller-manager"),
                ControllerContainer:     getEnv("KSCB_CONTROLLER_CONTAINER", "manager"),

                DashboardURL: getEnv("DASHBOARD_URL", "http://boost-dashboard:80/api/boost-events"),

                ListInterval: envDuration("POD_LIST_INTERVAL", "15s"),

                TLSEnabled: envBool("TLS_ENABLED", true),
                TLSPort:    getEnv("TLS_PORT", "8443"),
                TLSCertDir: getEnv("TLS_CERT_DIR", "/certs"),

                PodNamespace: getEnv("POD_NAMESPACE", ""),
        }

        if cfg.PodNamespace == "" {
                data, err := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/namespace")
                if err == nil {
                        cfg.PodNamespace = strings.TrimSpace(string(data))
                } else {
                        cfg.PodNamespace = "default"
                }
        }

        return cfg
}

//
// =========================
// MODEL
// =========================
//

type BoostEvent struct {
        BoostName         string `json:"boostName"`
        Namespace         string `json:"namespace"`
        Pod               string `json:"pod"`
        Container         string `json:"container"`
        EventType         string `json:"eventType"` // increase | revert
        CPURequestsBefore string `json:"cpuRequestsBefore,omitempty"`
        CPULimitsBefore   string `json:"cpuLimitsBefore,omitempty"`
        CPURequestsAfter  string `json:"cpuRequestsAfter,omitempty"`
        CPULimitsAfter    string `json:"cpuLimitsAfter,omitempty"`
        Timestamp         string `json:"timestamp"`
}

//
// =========================
// LOG PARSER
// =========================
//

// Maps <removed> → unlimited
func normalizeLimit(val string) string {
        if val == "" || val == "<removed>" {
                return "unlimited"
        }
        return val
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
        return fmt.Sprint(obj["name"])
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

        logger := fmt.Sprint(raw["logger"])
        msg := strings.ToLower(fmt.Sprint(raw["message"]))

        //
        // ---- INCREASE EVENT ----
        //
        if strings.Contains(logger, "boost-pod-webhook") &&
                strings.Contains(msg, "increased") {

                podName := extractObjectName(raw)
                if podName == "" {
                        podName = fmt.Sprint(raw["requestID"])
                }

                ts := fmt.Sprint(raw["time"])
                if ts == "" {
                        ts = time.Now().UTC().Format(time.RFC3339)
                }

                return &BoostEvent{
                        EventType:         "increase",
                        BoostName:         fmt.Sprint(raw["boost"]),
                        Namespace:         fmt.Sprint(raw["namespace"]),
                        Pod:               podName,
                        Container:         fmt.Sprint(raw["container"]),
                        CPURequestsBefore: fmt.Sprint(raw["cpuRequests"]),
                        CPULimitsBefore:   fmt.Sprint(raw["cpuLimits"]),
                        CPURequestsAfter:  fmt.Sprint(raw["newCpuRequests"]),
                        CPULimitsAfter:    normalizeLimit(fmt.Sprint(raw["newCpuLimits"])),
                        Timestamp:         ts,
                }
        }

        //
        // ---- REVERT EVENT ----
        //
        if (strings.Contains(logger, "boost-manager") ||
                strings.Contains(logger, "boost")) &&
                strings.Contains(msg, "revert") {

                ts := fmt.Sprint(raw["time"])
                if ts == "" {
                        ts = time.Now().UTC().Format(time.RFC3339)
                }

                return &BoostEvent{
                        EventType: "revert",
                        BoostName: fmt.Sprint(raw["boost"]),
                        Namespace: fmt.Sprint(raw["namespace"]),
                        Pod:       fmt.Sprint(raw["pod"]),
                        Container: fmt.Sprint(raw["container"]),
                        Timestamp: ts,
                }
        }

        return nil
}

//
// =========================
// DASHBOARD HTTP CLIENT
// =========================
//

func sendToDashboard(ctx context.Context, cfg Config, ev *BoostEvent) error {
        body, err := json.Marshal(ev)
        if err != nil {
                return err
        }

        req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.DashboardURL, strings.NewReader(string(body)))
        if err != nil {
                return err
        }
        req.Header.Set("Content-Type", "application/json")

        resp, err := http.DefaultClient.Do(req)
        if err != nil {
                return err
        }
        defer resp.Body.Close()

        if resp.StatusCode >= 300 {
                return fmt.Errorf("dashboard returned %d", resp.StatusCode)
        }

        return nil
}

//
// =========================
// HEALTH SERVER
// =========================
//

func startHealthServer(cfg Config) {
        mux := http.NewServeMux()
        mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
                w.WriteHeader(http.StatusOK)
                _, _ = w.Write([]byte("ok"))
        })

        addr := ":" + cfg.TLSPort
        cert := filepath.Join(cfg.TLSCertDir, "tls.crt")
        key := filepath.Join(cfg.TLSCertDir, "tls.key")

        go func() {
                var err error
                if cfg.TLSEnabled {
                        log.Printf("Starting HTTPS health server on %s using certs in %s", addr, cfg.TLSCertDir)
                        err = http.ListenAndServeTLS(addr, cert, key, mux)
                } else {
                        log.Printf("Starting HTTP health server on %s (TLS disabled)", addr)
                        err = http.ListenAndServe(addr, mux)
                }

                if err != nil {
                        log.Printf("health server error: %v", err)
                }
        }()
}

//
// =========================
// LOG TAILER
// =========================
//

type logTailer struct {
        cfg     Config
        client  *kubernetes.Clientset
        mu      sync.Mutex
        running map[string]struct{}
}

func newLogTailer(cfg Config, client *kubernetes.Clientset) *logTailer {
        return &logTailer{
                cfg:     cfg,
                client:  client,
                running: make(map[string]struct{}),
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
        for {
                select {
                case <-ctx.Done():
                        return
                default:
                }

                t.scanAndAttach(ctx)
                time.Sleep(t.cfg.ListInterval)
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
                log.Printf("ERROR: listing controller pods: %v", err)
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

                go t.tailPodLogs(ctx, name)
        }
}

func (t *logTailer) tailPodLogs(ctx context.Context, podName string) {
        log.Printf("Attaching to logs of pod %s/%s", t.cfg.KSCBNamespace, podName)

        defer func() {
                t.mu.Lock()
                delete(t.running, podName)
                t.mu.Unlock()
        }()

        opts := &corev1.PodLogOptions{
                Follow:    true,
                Container: t.cfg.ControllerContainer,
        }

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

                go func(e *BoostEvent) {
                        ctxPost, cancel := context.WithTimeout(context.Background(), 5*time.Second)
                        defer cancel()

                        if err := sendToDashboard(ctxPost, t.cfg, e); err != nil {
                                log.Printf("ERROR: sending event: %v", err)
                        }
                }(ev)
        }

        if err := scanner.Err(); err != nil {
                log.Printf("ERROR: log scanner error for %s: %v", podName, err)
        }
}

//
// =========================
// MAIN
// =========================
//

func main() {
        log.SetFlags(log.LstdFlags | log.Lmicroseconds)

        cfg := loadConfig()
        log.Printf("Starting log-ingester in ns=%s watching controller ns=%s dashboard=%s",
                cfg.PodNamespace, cfg.KSCBNamespace, cfg.DashboardURL)

        restCfg, err := rest.InClusterConfig()
        if err != nil {
                log.Fatalf("Failed to create in-cluster config: %v", err)
        }

        client, err := kubernetes.NewForConfig(restCfg)
        if err != nil {
                log.Fatalf("Failed to create k8s client: %v", err)
        }

        ctx, cancel := context.WithCancel(context.Background())
        defer cancel()

        startHealthServer(cfg)

        tailer := newLogTailer(cfg, client)
        tailer.run(ctx)
}