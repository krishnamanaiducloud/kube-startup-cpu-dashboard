# Startup CPU Boost Dashboard

The dashboard has two database modes. The HTTP API and UI are identical in
both modes.

| Mode | Selection | Kubernetes workload | Supported replicas |
|---|---|---|---|
| SQLite | `DATABASE_URL` is unset or empty | `k8s/statefulset.yaml` with a PVC | Exactly one |
| PostgreSQL | `DATABASE_URL` is a PostgreSQL URL | `k8s/postgres-ha/deployment.yaml` | One or more active pods |

SQLite remains the zero-configuration default. PostgreSQL uses a connection
pool and is the supported mode for high availability or horizontal scaling.
The application runs backend-specific, versioned migrations before accepting
traffic.

Both Kubernetes modes deploy into `kube-startup-cpu-boost-system` and expose
the canonical in-cluster Service `boost-dashboard`. The log ingester endpoint
remains:

```text
http://boost-dashboard:80/api/boost-events
```

`startup-boost-dashboard` is also created as a compatibility/ingress alias.
From another namespace, use
`boost-dashboard.kube-startup-cpu-boost-system.svc.cluster.local`.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | empty | A PostgreSQL connection URL. Any non-empty value selects PostgreSQL. Treat it as a secret. |
| `DATA_DIR` | `/data` | SQLite database directory; ignored by PostgreSQL. |
| `SQLITE_TMPDIR` | `$DATA_DIR/tmp` | SQLite temporary-file directory. |
| `SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite lock wait timeout. This does not make shared-file SQLite HA-safe. |
| `PGPOOL_MAX` | `10` | Maximum PostgreSQL connections per dashboard pod. |
| `PG_IDLE_TIMEOUT_MS` | `30000` | Idle pooled-connection timeout. |
| `PG_CONNECTION_TIMEOUT_MS` | `5000` | PostgreSQL connection acquisition timeout. |
| `JSON_BODY_LIMIT` | `64kb` | Maximum JSON request-body size accepted by the API. |
| `MAX_EXPORT_ROWS` | `10000` | Maximum rows returned by one JSON or CSV export. |
| `MAX_API_ROWS` | `200` | Hard upper bound for one paginated events response. |
| `DEFAULT_API_ROWS` | `100` | Default events page size; capped by `MAX_API_ROWS`. |
| `BASE_PATH` | `/` | Valid URL path prefix such as `/boost-dashboard`; applies to the UI, static assets, and browser API. `APP_BASE_PATH` remains a compatibility alias. |
| `CORS_ORIGINS` | empty | Comma-separated browser origins allowed by application-level CORS. Same-origin requests do not need it. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window used by the in-memory API limiters. The SQLite deployment is a singleton, so one store covers the service. |
| `READ_RATE_LIMIT_MAX` | `600` | Browser/API reads allowed per client IP per window. |
| `INGEST_RATE_LIMIT_MAX` | `12000` | Event writes allowed per client IP per window. This intentionally permits log-ingester startup bursts while remaining bounded. |
| `UI_REFRESH_INTERVAL_MS` | `30000` | Automatic browser refresh interval; values below five seconds are raised to five seconds. Polling pauses while the page is hidden. |
| `TRUST_PROXY_HOPS` | `0` | Number of trusted reverse-proxy hops used to derive client IPs. The OpenShift Route overlay sets this to `1`; do not enable trust for untrusted direct traffic. |
| `RETENTION_DAYS` | `30` | Delete older events; `0` disables retention. |
| `RETENTION_INTERVAL_HOURS` | `6` | Retention check interval. |

Size the external PostgreSQL server for up to `replicas * PGPOOL_MAX`
dashboard connections, in addition to its other clients.

## SQLite: persistent singleton

The dashboard stores SQLite data in `/data/boost-metrics.db`. In Kubernetes,
`/data` must be backed by persistent storage; otherwise the database uses the
container's ephemeral filesystem and inserts can fail with `SQLITE_FULL`.

The production and debug image builds compile `sqlite3@6.0.1` against Wolfi's
system SQLite instead of using the module's bundled SQLite 3.52.0. Each image
build requires SQLite
3.53.0 or newer, rejects the withdrawn 3.52.0 engine, and verifies that the
native addon is dynamically linked to `libsqlite3.so.0`. Application startup
also rejects any SQLite engine that is not strictly newer than 3.50.2.
`prebuild-install` is needed only while installing `sqlite3`; after the verified
source build completes, that EOL helper is removed and is not shipped in the
runtime image.

The build-only APK download stage verifies a signed repository index, resolves
exact package versions, and installs them offline. Download tools, the package
repository, and its cache are not copied into either final runtime image.

The `v18` production/debug release refreshes the digest-pinned Chainguard images,
npm 12.2.1 build tooling, and dependency locks (Express 5.3.0, undici 8.12.3,
body-parser 2.4.0 and ip-address 10.7.4 for CVE-2026-111181 and CVE-2026-111997).
It also aligns the pagination controls, keeps timeline axis ticks on whole
event counts, and tidies the phone layout: full-width filters and actions,
an even three-item navigation row, and two-column summary cards. Both builds verify the installed
Wolfi glibc package satisfies `glibc>=2.44-r8`. The production runtime starts
explicitly with `node server.js`; native SQLite remains source-built and linked
to the patched system library, with no compiler or npm copied into runtime.

[`k8s/statefulset.yaml`](k8s/statefulset.yaml) creates one dashboard pod and a
10 GiB `ReadWriteOnce` PVC from a `volumeClaimTemplate`. The whole `/data`
directory is mounted so the database, rollback journal, and temporary files all
use the PVC.

1. Build and push the image, then update `spec.template.spec.containers[0].image`
   in the manifest to its registry location. Use an immutable version tag or
   digest. If you intentionally reuse the `prod` tag, change
   `imagePullPolicy` to `Always`.
2. Run `kubectl get storageclass`. Leave `storageClassName` omitted to use the
   default StorageClass, or uncomment it and enter an existing class name.
3. Apply and verify the singleton:

   ```sh
   kubectl apply -k k8s
   kubectl -n kube-startup-cpu-boost-system rollout status statefulset/startup-boost-dashboard
   kubectl -n kube-startup-cpu-boost-system get pod,pvc -l app.kubernetes.io/instance=sqlite
   kubectl -n kube-startup-cpu-boost-system get svc boost-dashboard startup-boost-dashboard
   ```

4. Confirm that `/data` is the PVC filesystem and is writable:

   ```sh
   kubectl -n kube-startup-cpu-boost-system exec startup-boost-dashboard-0 -- sh -c 'id; df -h /data; df -i /data; touch /data/.write-test && rm /data/.write-test; ls -lah /data'
   ```

The expected claim name for ordinal zero is
`data-startup-boost-dashboard-0`. A `Pending` claim usually means the selected
StorageClass does not exist, is not the default, or cannot provision a volume.
With a `WaitForFirstConsumer` StorageClass, `Pending` can be expected until the
pod is scheduled.

If a StatefulSet with this name already exists, merge `DATA_DIR`,
`SQLITE_TMPDIR`, `volumeMounts`, and `volumeClaimTemplates` into its source
manifest instead of applying this file as-is. Adding a claim template to an
existing StatefulSet can require recreating the StatefulSet controller. Back
up the current database first; do not delete the only pod while its data exists
solely in the container filesystem.

Keep this StatefulSet at one replica. Every StatefulSet ordinal gets a
different PVC and therefore a different database. The Service would distribute
writes and reads among those unrelated databases. Changing the volume to RWX
and sharing one SQLite file is also not supported: cross-node network
filesystems do not provide a portable locking and durability foundation for
concurrent SQLite writers. Service session affinity does not fix either design.

The explicit `Retain` policy protects generated claims from StatefulSet
deletion and scale-down. It is not a backup and does not protect against
someone deleting the PVC or against the StorageClass's PV reclaim policy. Use
CSI snapshots or database backups appropriate to your cluster.

### If the SQLite PVC is already full

Check both blocks and inodes before resizing:

```sh
kubectl -n kube-startup-cpu-boost-system exec startup-boost-dashboard-0 -- df -h /data
kubectl -n kube-startup-cpu-boost-system exec startup-boost-dashboard-0 -- df -i /data
kubectl -n kube-startup-cpu-boost-system exec startup-boost-dashboard-0 -- sh -c 'du -ak /data | sort -n | tail -20'
kubectl -n kube-startup-cpu-boost-system get pvc data-startup-boost-dashboard-0 -o wide
```

Take a backup or CSI snapshot, then check that the claim's StorageClass has
`allowVolumeExpansion: true`. Increase `spec.resources.requests.storage` on the
existing PVC with
`kubectl -n kube-startup-cpu-boost-system edit pvc data-startup-boost-dashboard-0`,
or edit [`k8s/pvc-resize-patch.example`](k8s/pvc-resize-patch.example) and run:

```sh
kubectl -n kube-startup-cpu-boost-system patch pvc data-startup-boost-dashboard-0 --type merge --patch-file k8s/pvc-resize-patch.example
kubectl -n kube-startup-cpu-boost-system get pvc data-startup-boost-dashboard-0 --watch
kubectl -n kube-startup-cpu-boost-system describe pvc data-startup-boost-dashboard-0
```

Also update the size in the source claim template for future ordinals. Changing
only the live StatefulSet's `volumeClaimTemplates` does not resize existing
claims and is normally rejected because that field is immutable. If the
filesystem reports `FileSystemResizePending`, gracefully recreate the ordinal
pod after the storage backend finishes expanding. If the StorageClass cannot
expand, provision a larger claim and restore a consistent backup while the
writer is stopped.

If `/data` is not currently a PVC, back up `boost-metrics.db` before replacing
the pod. Mounting a new volume over `/data` hides the database stored in the old
container layer. Use SQLite's online backup facility. A raw file copy is safe
only after all writers, including the retention job, are stopped and SQLite is
closed; copying only a live `.db` file can omit rollback-journal state.

The image declares UID/GID `1001:0` and makes application/data paths writable
to group `0`. The standard Kubernetes manifest uses explicit UID/GID and
`fsGroup` settings for predictable PVC ownership. The OpenShift overlay removes
those fixed IDs so the restricted SCC can assign an arbitrary UID and permitted
supplemental group; verify `/data` is writable as the admitted identity.

If the cluster is old enough not to recognize
`persistentVolumeClaimRetentionPolicy`, remove that field; the traditional
StatefulSet behavior also retains claims when the StatefulSet is deleted.

## PostgreSQL: active-active dashboard pods

[`k8s/postgres-ha`](k8s/postgres-ha) is an example for an external PostgreSQL
database. It has no dashboard PVC and starts three replicas by default. Change
the replica count freely once the external database and connection limits are
sized appropriately.

The PostgreSQL role needs permission to create and alter the dashboard tables
and indexes. At startup, every replica attempts migrations inside a transaction
protected by a PostgreSQL advisory lock; only one replica applies a pending
migration and the others continue after it commits. Event retries are
deduplicated by a partial unique index and
`ON CONFLICT (event_uid) DO NOTHING`.

Create the URL Secret without committing it:

```sh
kubectl -n kube-startup-cpu-boost-system create secret generic startup-boost-dashboard-postgres \
  --from-literal=DATABASE_URL='postgresql://dashboard:password@postgres.example.com:5432/boost_dashboard?sslmode=require'
```

Alternatively, copy and securely edit
[`k8s/postgres-ha/secret.example.yaml`](k8s/postgres-ha/secret.example.yaml),
then apply that copy. The example Secret is deliberately excluded from the
Kustomization.

Update the image in `k8s/postgres-ha/deployment.yaml`, then deploy:

```sh
kubectl apply -k k8s/postgres-ha
kubectl -n kube-startup-cpu-boost-system rollout status deployment/startup-boost-dashboard
kubectl -n kube-startup-cpu-boost-system get pod -l app.kubernetes.io/instance=postgres-ha
kubectl -n kube-startup-cpu-boost-system get endpointslice -l kubernetes.io/service-name=boost-dashboard
```

The SQLite StatefulSet and PostgreSQL Deployment are alternative modes, not a
combined deployment. Before switching an existing installation, take a
consistent SQLite backup and migrate its data to PostgreSQL. Then stop/remove
the SQLite workload before applying the PostgreSQL resources. The retained PVC
is not imported automatically.

Each PostgreSQL replica schedules retention independently. A transaction-level
advisory try-lock prevents concurrent delete transactions. Replicas that begin
after the lock owner finishes can perform a harmless second scan, so this
guarantees correctness rather than strict once-per-interval scheduling.

The HA example includes a PodDisruptionBudget and best-effort hostname spread.
It intentionally omits fixed user and group IDs so an OpenShift restricted SCC
can assign them. PostgreSQL availability, backups, failover, and TLS remain the
responsibility of the external database service.

## Istio and OpenShift exposure

The `istio/virtualservice.yaml` overlay demonstrates `/boost-dashboard` prefix routing without
rewriting the prefix. Replace its domain, gateway and CORS origin, configure a
matching OIDC `RequestAuthentication`, then apply it with `oc apply -k istio`.
It explicitly requests sidecar injection and denies browser traffic without a
validated request principal. The example exposes only `GET` and `OPTIONS`;
ingestion remains internal through `boost-dashboard`. A compatibility POST at
`/api/boost-events` remains available internally when `BASE_PATH` is set so an
existing log-ingester configuration does not break during rollout.
The Istio policy permits that POST only from the mesh identity
`cluster.local/ns/kube-startup-cpu-boost-system/sa/log-ingester`; inject the
log-ingester into the mesh and update the trust domain, namespace, or account
when they differ.

For the production SQLite deployment on OpenShift, first replace the example
image repository in `openshift/kustomization.yaml` with an immutable image
tag or digest, then render and apply the overlay:

```sh
oc kustomize openshift
oc apply -k openshift
oc -n kube-startup-cpu-boost-system rollout status statefulset/startup-boost-dashboard
oc -n kube-startup-cpu-boost-system get route/startup-boost-dashboard
```

The overlay retains exactly one SQLite pod and its `ReadWriteOnce` PVC, removes
fixed user/group IDs for restricted SCC admission, configures
`BASE_PATH=/boost-dashboard`, uses prefixed probes, and adds an edge-TLS Route
plus an ingress NetworkPolicy. The Route reaches only the bundled
`oauth2-proxy` v7.15.3 sidecar; it cannot bypass OIDC to the dashboard port.
Register an OIDC callback at `/boost-dashboard/oauth2/callback`, then create
`boost-dashboard-oauth` from a secret manager using the required keys shown in
`openshift/oauth2-proxy-secret.example.yaml`. Use the same random cookie secret
for all replicas. The policy preserves same-namespace direct access for
log-ingester and allows the `openshift-ingress` namespace to reach only the
proxy port. If your router namespace/label differs, update that selector.

The dashboard remains a singleton because SQLite has one writer and one PVC.
That does not prevent the controller, log ingester, or other stateless
components from running multiple replicas when their own leader-election or
deduplication rules permit it. Scaling the dashboard itself requires moving its
database mode to PostgreSQL; leader election or Service affinity cannot make a
shared SQLite file horizontally safe.

## UI behavior

The dependency-free browser UI works at `/` or the configured `BASE_PATH` and
uses relative, same-origin APIs. Reads are paginated and report the total match
count; summary, table, chart page and exports use the same range, namespace and
search filters. A custom `from` or `to` timestamp replaces the preset range.
Refreshes are serialized, an obsolete request is aborted, and a failed refresh
keeps the last successful data visible with a stale warning. The visual canvas
timeline has a keyboard-operable table alternative.

Responses include a request ID and Helmet security headers. API responses are
`no-store`; static assets use one-hour revalidation caching. The UI contains no
inline scripts or event handlers, allowing a restrictive self-only CSP.

## Tests

The default suite exercises migrations, CRUD, event deduplication, retention,
the SQLite HTTP API contract, PostgreSQL placeholder conversion, pooled-adapter
behavior, migration locking, rollback, and retention locking without requiring
external services:

```sh
npm test
npm run check
npm run check:sqlite-version
```

To include the real PostgreSQL integration test, point `TEST_DATABASE_URL` at a
disposable test database. The test creates/migrates dashboard tables and cleans
up its event row:

```sh
TEST_DATABASE_URL='postgresql://dashboard:password@localhost:5432/boost_dashboard_test' npm test
```
