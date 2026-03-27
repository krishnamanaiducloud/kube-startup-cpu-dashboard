# log-ingester

A lightweight Kubernetes service that runs **in the same namespace** as the
[kube-startup-cpu-boost](https://github.com/google/kube-startup-cpu-boost)
controller manager (`kube-startup-cpu-boost-controller-manager`). It tails
the controller's logs, parses boost lifecycle events, and forwards them to a
dashboard API in real time.

---

## How It Works

```
┌──────────────────────────────────────────────────────────────────────────┐
│  Namespace: kube-startup-cpu-boost-system                                │
│                                                                          │
│  ┌──────────────────────────────────┐   ┌──────────────────────────┐    │
│  │  kube-startup-cpu-boost-         │   │  log-ingester            │    │
│  │  controller-manager pod          │   │                          │    │
│  │  (container: manager)            │──►│  1. List & tail pods     │    │
│  │                                  │   │  2. Parse JSON log lines │    │
│  └──────────────────────────────────┘   │  3. POST boost events    │    │
│                                         └────────────┬─────────────┘    │
│                                                      │ HTTP POST         │
│                                         ┌────────────▼─────────────┐    │
│                                         │  boost-dashboard API      │    │
│                                         │  /api/boost-events        │    │
│                                         └──────────────────────────┘    │
└──────────────────────────────────────────────────────────────────────────┘
```

1. On startup, the ingester connects to the Kubernetes API using the pod's
   in-cluster service account credentials.
2. Every `POD_LIST_INTERVAL` seconds it lists all pods in `KSCB_NAMESPACE`
   that match `KSCB_CONTROLLER_LABEL_SELECTOR`.
3. For each running and ready pod a goroutine is spawned that streams the
   container logs (`follow=true`) with a 1 MB scanner buffer.
4. Each JSON log line is inspected for two event types:

   | Event | Logger pattern | Message pattern |
   |---|---|---|
   | `increase` | `boost-pod-webhook` | contains `increased` |
   | `revert` | `boost-manager` / `boost` | contains `revert` |

5. Matched events are serialised and `POST`ed to `DASHBOARD_URL` with a
   5-second context timeout.
6. A lightweight health server (`/healthz → 200 OK`) runs on `TLS_PORT`.

---

## Configuration

All configuration is done through environment variables.

| Variable | Default | Description |
|---|---|---|
| `KSCB_NAMESPACE` | `kube-startup-cpu-boost-system` | Namespace where the boost controller runs — must match the log-ingester's own namespace |
| `KSCB_CONTROLLER_LABEL_SELECTOR` | `control-plane=controller-manager` | Label selector used to find controller pods |
| `KSCB_CONTROLLER_CONTAINER` | `manager` | Container name whose logs are tailed |
| `DASHBOARD_URL` | `http://boost-dashboard:80/api/boost-events` | Endpoint that receives parsed boost events |
| `POD_LIST_INTERVAL` | `15s` | How often to scan for new controller pods (Go duration string) |
| `TLS_ENABLED` | `true` | Enable HTTPS on the health server (`true` / `false` / `1` / `0`) |
| `TLS_PORT` | `8443` | Port for the health endpoint |
| `TLS_CERT_DIR` | `/certs` | Directory containing `tls.crt` and `tls.key` |
| `POD_NAMESPACE` | *(auto-detected)* | Own pod namespace; auto-read from the service account token file — should equal `KSCB_NAMESPACE` |

---

## Event Payload

Both event types are sent as JSON `POST` bodies to `DASHBOARD_URL`.

### `increase`
```json
{
  "boostName":         "my-boost",
  "namespace":         "default",
  "pod":               "my-app-abc123",
  "container":         "app",
  "eventType":         "increase",
  "cpuRequestsBefore": "250m",
  "cpuLimitsBefore":   "500m",
  "cpuRequestsAfter":  "1000m",
  "cpuLimitsAfter":    "unlimited",
  "timestamp":         "2026-03-26T23:00:00Z"
}
```

### `revert`
```json
{
  "boostName":  "my-boost",
  "namespace":  "default",
  "pod":        "my-app-abc123",
  "container":  "app",
  "eventType":  "revert",
  "timestamp":  "2026-03-26T23:01:00Z"
}
```

> CPU limit values reported as `<removed>` in the controller logs are
> normalised to `"unlimited"`.

---

## Health Endpoint

| Path | Method | Response |
|---|---|---|
| `/healthz` | `GET` | `200 OK` — plain text `ok` |

When `TLS_ENABLED=true` (default) the server listens over HTTPS on
`TLS_PORT` using `TLS_CERT_DIR/tls.crt` and `TLS_CERT_DIR/tls.key`.

---

## Building

### Prerequisites

- Go 1.26+
- Docker (for image builds)

### Local binary (host OS)

```bash
go build -trimpath -ldflags="-s -w" -o log-ingester .
```

> Running `go build` on Windows produces `log-ingester.exe`. This is a
> native Windows binary used only for local testing; the Docker build always
> cross-compiles a static Linux amd64 binary via `GOOS=linux GOARCH=amd64`.

### Container image

```bash
docker build -t log-ingester:latest .
```

The Dockerfile uses a two-stage build:

| Stage | Base image |
|---|---|
| Build | `golang:1.26.1-alpine3.23` |
| Runtime | `alpine:3.23.3` |

The final image runs as non-root `UID 1001` and contains only the static
binary plus CA certificates.

---

## Kubernetes / OpenShift Deployment

### Required RBAC

Because the log-ingester and the controller manager run in the **same
namespace**, a namespace-scoped `Role` + `RoleBinding` is sufficient — no
cluster-wide permissions are needed.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: log-ingester
  namespace: kube-startup-cpu-boost-system
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "watch"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: log-ingester
  namespace: kube-startup-cpu-boost-system
subjects:
  - kind: ServiceAccount
    name: log-ingester
    namespace: kube-startup-cpu-boost-system
roleRef:
  kind: Role
  name: log-ingester
  apiGroup: rbac.authorization.k8s.io
```

### OpenShift Notes

- The image runs as **UID `1001`** (numeric), satisfying the `restricted`
  Security Context Constraint (SCC) which forbids named users.
- Directories `/certs` and `/opt/app` are owned `1001:0` with `chmod g=u`,
  allowing the arbitrary UID injected by OpenShift to read/write them via
  the preserved GID `0`.
- If your cluster uses a custom SCC, ensure `runAsUser` is set to
  `MustRunAsNonRoot` or specifies UID `1001`.

### TLS Certificates

Mount a Kubernetes TLS Secret to `/certs` (or `TLS_CERT_DIR`) so the health
server can start:

```yaml
volumes:
  - name: tls
    secret:
      secretName: log-ingester-tls
volumeMounts:
  - name: tls
    mountPath: /certs
    readOnly: true
```

On OpenShift you can provision the secret automatically using a
`service.beta.openshift.io/serving-cert-secret-name` annotation on the
`Service` object.

---

## Dependencies

| Package | Version | Purpose |
|---|---|---|
| `k8s.io/client-go` | `v0.35.3` | Kubernetes API client & log streaming |
| `k8s.io/api` | `v0.35.3` | Kubernetes API types |
| `k8s.io/apimachinery` | `v0.35.3` | Label selectors, meta types |

---

## License

Apache 2.0 — see [LICENSE](LICENSE).
