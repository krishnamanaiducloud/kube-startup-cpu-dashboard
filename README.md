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
2. Each replica competes for a Kubernetes Lease. Followers remain healthy and
   ready, but only the elected leader starts log streams and delivery workers.
3. The leader lists all pods in `KSCB_NAMESPACE` every `POD_LIST_INTERVAL`
   that match `KSCB_CONTROLLER_LABEL_SELECTOR`.
4. For each running and ready pod a goroutine is spawned that streams the
   container logs (`follow=true`) with a 1 MB scanner buffer. Initial and
   reconnected streams are limited by `LOG_LOOKBACK` rather than replaying the
   complete container history.
5. Each JSON log line is inspected for two event types:

   | Event | Logger pattern | Message pattern |
   |---|---|---|
   | `increase` | `boost-pod-webhook` | contains `increased` |
   | `revert` | `boost-manager` / `boost` | contains `revert` |

6. Matched events receive a deterministic `eventUid`, enter a bounded queue,
   and are `POST`ed to `DASHBOARD_URL` by a fixed number of workers. Transient
   failures are retried with exponential backoff and jitter.
7. A lightweight health server (`/healthz` and `/readyz`) runs on `TLS_PORT`.

---

## Configuration

All configuration is done through environment variables.

| Variable | Default | Description |
|---|---|---|
| `KSCB_NAMESPACE` | `kube-startup-cpu-boost-system` | Namespace where the boost controller runs — must match the log-ingester's own namespace |
| `KSCB_CONTROLLER_LABEL_SELECTOR` | `control-plane=controller-manager` | Label selector used to find controller pods |
| `KSCB_CONTROLLER_CONTAINER` | `manager` | Container name whose logs are tailed |
| `DASHBOARD_URL` | `http://boost-dashboard:80/api/boost-events` | Endpoint that receives parsed boost events |
| `DASHBOARD_TIMEOUT` | `10s` | Timeout for each individual HTTP attempt |
| `DASHBOARD_WORKERS` | `2` | Maximum number of simultaneous dashboard requests |
| `DASHBOARD_QUEUE_SIZE` | `1000` | In-memory event queue capacity; a full queue applies backpressure to the log stream |
| `DASHBOARD_MAX_RETRIES` | `3` | Additional attempts when `DASHBOARD_RETRY_TRANSIENT_FOREVER=false`; `3` means at most 4 total attempts |
| `DASHBOARD_RETRY_TRANSIENT_FOREVER` | `true` | Keep retrying transport errors and HTTP `408`, `425`, `429`, or `5xx` responses while the leader session is alive |
| `DASHBOARD_RETRY_BASE_DELAY` | `500ms` | Initial retry delay; subsequent delays use capped exponential backoff and jitter |
| `POD_LIST_INTERVAL` | `15s` | How often to scan for new controller pods (Go duration string) |
| `LOG_LOOKBACK` | `5m` | Amount of recent log history read on attach/reconnect; use `0s` to follow only new lines |
| `SHUTDOWN_TIMEOUT` | `45s` | Maximum time spent draining queued events after SIGTERM/SIGINT or leadership loss |
| `LEADER_ELECTION_ENABLED` | `true` | Use a Kubernetes Lease so exactly one replica tails logs; disabling this is safe only with one replica |
| `LEADER_ELECTION_LEASE_NAME` | `log-ingester` | DNS-compatible Lease resource name |
| `LEADER_ELECTION_NAMESPACE` | `POD_NAMESPACE` | Namespace containing the Lease; RBAC must grant Lease access there |
| `LEADER_ELECTION_IDENTITY` | pod hostname plus random suffix | Unique candidate identity; the manifest uses the pod name |
| `LEADER_ELECTION_LEASE_DURATION` | `15s` | Time without a successful renewal before another candidate can acquire leadership |
| `LEADER_ELECTION_RENEW_DEADLINE` | `10s` | Maximum renewal retry window before the leader stops leading |
| `LEADER_ELECTION_RETRY_PERIOD` | `2s` | Delay between Lease acquisition and renewal attempts |
| `TLS_ENABLED` | `true` | Enable HTTPS on the health server (`true` / `false` / `1` / `0`) |
| `TLS_PORT` | `8443` | Port for the health endpoint |
| `TLS_CERT_DIR` | `/certs` | Directory containing `tls.crt` and `tls.key` |
| `POD_NAMESPACE` | *(auto-detected)* | Own pod namespace; auto-read from the service account token file — should equal `KSCB_NAMESPACE` |

---

## Event Payload

Both event types are sent as JSON `POST` bodies to `DASHBOARD_URL`.

The `eventUid` is a stable SHA-256 identifier derived from the source
controller pod UID, namespace, container, and exact log line. It makes retries
and reconnect lookback safe with the dashboard's unique SQLite index. A request
timeout is ambiguous—the dashboard may have committed the row before the
client stopped waiting—so retrying without this identifier can create
duplicates.

### `increase`
```json
{
  "eventUid":          "kscb:v1:<sha256>",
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
  "eventUid":   "kscb:v1:<sha256>",
  "boostName":  "my-boost",
  "namespace":  "default",
  "pod":        "my-app-abc123",
  "container":  "*",
  "eventType":  "revert",
  "timestamp":  "2026-03-26T23:01:00Z"
}
```

Revert logs are pod-level and do not identify a single container, so the
ingester sends `"container": "*"` for those events.

### Delivery guarantees

- Ordinary client errors such as HTTP `400`, `401`, `403`, `404`, and `422`
  are permanent and are not retried.
- The queue is bounded and blocks log ingestion when full instead of creating
  unlimited goroutines or silently dropping events.
- Transient delivery failures are retried without advancing that worker, so a
  live stream applies bounded backpressure instead of dropping an event after
  a short outage. Permanent `4xx` responses are logged and dropped.
- The queue is memory-only. A forced ingester termination before the queue
  drains, loss of the source controller logs, or an outage that outlasts the
  configured lookback across failover can still lose events. A persistent
  outbox would be required for durable delivery.
- During the first rollout, recent rows previously written without an
  `eventUid` cannot be deduplicated against the new IDs. Avoid overlapping old
  and new ingester replicas if one-time duplicates matter.
- Leader election prevents steady-state duplicate streams for any replica
  count. On leadership loss, the old leader cancels all log streams and drains
  its bounded queue while a replacement replays `LOG_LOOKBACK`; `eventUid`
  makes the bounded delivery overlap idempotent.
- The leader does not voluntarily clear the Lease on cancellation. This avoids
  handing leadership to a successor before the old log streams have observed
  cancellation; clean failover can therefore take up to the lease duration.

> CPU limit values reported as `<removed>` in the controller logs are
> normalised to `"unlimited"`.

---

## Health Endpoint

| Path | Method | Response |
|---|---|---|
| `/healthz` | `GET` | `200 OK` — process liveness for leaders and followers |
| `/readyz` | `GET` | `200 OK` with role/leader JSON while participating; followers are intentionally ready |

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
> native Windows binary used only for local testing; the Docker build produces
> a static Linux binary for the requested target architecture (amd64 by default).

### Container image

```bash
docker build -t mohankrishna999/log-ingester:0.1.25 .
```

The Dockerfile uses three stages. Each base is pinned to its verified
multi-platform image digest:

| Stage | Base image |
|---|---|
| Build | Digest-pinned `cgr.dev/chainguard/go` |
| Permissions preparation | Digest-pinned `cgr.dev/chainguard/wolfi-base` |
| Runtime | Digest-pinned `cgr.dev/chainguard/static` |

The final image runs as non-root and contains only the static binary, prepared
writable directories, and CA certificates.

---

## Kubernetes / OpenShift Deployment

### Production manifests

The [`k8s`](k8s) directory contains a ServiceAccount, namespace-scoped RBAC,
two-replica Deployment, and PodDisruptionBudget. It enables Lease election,
uses pod names as unique candidate identities, spreads candidates across zones
and nodes when possible, and exposes HTTP probes without publishing a Service.

1. Replace `log-ingester:prod` in [`k8s/deployment.yaml`](k8s/deployment.yaml)
   with an immutable registry tag or image digest.
2. If necessary, change `namespace` in
   [`k8s/kustomization.yaml`](k8s/kustomization.yaml). The controller, RBAC,
   Lease, and ingester are expected in that namespace.
3. Confirm `DASHBOARD_URL` matches the dashboard Service, then deploy:

   ```sh
   kubectl apply -k k8s
   kubectl -n kube-startup-cpu-boost-system rollout status deployment/log-ingester
   kubectl -n kube-startup-cpu-boost-system get pods,lease,pdb -l app.kubernetes.io/name=log-ingester
   kubectl -n kube-startup-cpu-boost-system get lease log-ingester -o yaml
   ```

The manifest defaults to two candidates. Scale to any positive number without
creating additional active tailers:

```sh
kubectl -n kube-startup-cpu-boost-system scale deployment/log-ingester --replicas=3
```

Only one candidate performs ingestion; additional replicas improve failover,
not throughput. Keep `LEADER_ELECTION_IDENTITY` unique for every replica. Do
not disable election on a multi-replica Deployment.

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
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    verbs: ["get", "list", "watch", "create", "update", "patch"]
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

- The manifest does not set a fixed UID, allowing OpenShift's `restricted-v2`
  Security Context Constraint to assign a UID from the namespace range.
- Directories `/certs` and `/opt/app` are group `0` writable, allowing the
  arbitrary UID injected by OpenShift to use them without an `anyuid` SCC.
- The container and pod security contexts require non-root execution, drop all
  Linux capabilities, disable privilege escalation, and use RuntimeDefault
  seccomp.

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
| `k8s.io/client-go` | `v0.37.2` | Kubernetes API client & log streaming |
| `k8s.io/api` | `v0.37.2` | Kubernetes API types |
| `k8s.io/apimachinery` | `v0.37.2` | Label selectors, meta types |

The `0.1.25` image build uses Go 1.27.3 and pins current Chainguard base
image digests (current Wolfi packages). Its Go modules are already the newest
releases: Kubernetes client libraries v0.37.2 and `golang.org/x/net` v0.62.0 with
the matching `x/sys`, `x/term` and `x/text` releases. The production executable is built with `CGO_ENABLED=0` and
runs in the static image, so it does not install or depend on glibc. The
shell-capable `0.1.25-debug` runtime requires glibc 2.44-r8 or newer and fails
its build if that minimum is not met. Both images keep the non-root UID and
OpenShift group-0 directory permissions.

The debug build resolves a signed APK index against its pinned base, downloads
the selected packages with TLS-verified GNU wget in a build-only stage, and
installs the exact transaction offline with normal APK signature validation.
Download tooling and package archives are not copied into the runtime image.

Kubernetes dependencies are aligned to the latest stable client release.
Generated pseudo-version dependencies remain those selected by that release;
they are not upgraded to unreleased upstream Git commits. Stable patch
updates to CBOR and JSON reference/pointer libraries are recorded in `go.sum`.

---

## License

Apache 2.0 — see [LICENSE](LICENSE).
