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
| `CORS_ORIGINS` | empty | Comma-separated browser origins allowed by application-level CORS. Same-origin requests do not need it. |
| `RETENTION_DAYS` | `30` | Delete older events; `0` disables retention. |
| `RETENTION_INTERVAL_HOURS` | `6` | Retention check interval. |

Size the external PostgreSQL server for up to `replicas * PGPOOL_MAX`
dashboard connections, in addition to its other clients.

## SQLite: persistent singleton

The dashboard stores SQLite data in `/data/boost-metrics.db`. In Kubernetes,
`/data` must be backed by persistent storage; otherwise the database uses the
container's ephemeral filesystem and inserts can fail with `SQLITE_FULL`.

The production and debug image builds compile `sqlite3@6.0.1` against Alpine's
system SQLite instead of using the module's bundled SQLite 3.52.0. The Alpine
3.24 package is currently SQLite 3.53.2. Each image build requires SQLite
3.53.0 or newer, rejects the withdrawn 3.52.0 engine, and verifies that the
native addon is dynamically linked to `libsqlite3.so.0`. Application startup
also rejects any SQLite engine that is not strictly newer than 3.50.2.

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

The image declares UID/GID `1001:0`; the SQLite manifest intentionally runs it
as `1001:1001` and uses `fsGroup: 1001` to make a standard Kubernetes PVC
writable. On OpenShift clusters whose restricted SCC assigns an arbitrary UID,
omit fixed `runAsUser`, `runAsGroup`, and `fsGroup` values and let the SCC assign
allowed values, then verify `/data` is writable as the admitted identity.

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

`vs.yaml` is intentionally not part of either Kustomization because Istio is
optional and the VirtualService belongs to `istio-system`. Replace its domain,
gateway, path, and CORS origin placeholders before applying it. Its destination
uses the `startup-boost-dashboard` compatibility Service. The example exposes
only `GET` and `OPTIONS`; ingestion remains internal through `boost-dashboard`.
The application has no built-in user authentication, so configure request
authentication and authorization at the gateway before exposing dashboard
data outside a trusted network.

On OpenShift, either mode can instead be exposed through the canonical Service:

```sh
oc -n kube-startup-cpu-boost-system expose service/boost-dashboard
```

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
