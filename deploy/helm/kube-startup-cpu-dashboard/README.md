# Kube Startup CPU Dashboard

This chart installs the ingester and dashboard as two Deployments using one application image. It records searchable per-pod boost history and CPU requests and limits before and after each event. Use a separate observer to measure startup latency.

[Google's kube-startup-cpu-boost](https://github.com/google/kube-startup-cpu-boost) is an external prerequisite. The ingester needs access to the controller's structured JSON logs. The application reads workload metadata across namespaces and only reads logs in the controller namespace. It uses a Lease in the release namespace.

## First install on a fresh cluster

Install both components for a new database.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.1.0 -n kube-startup-cpu-boost-system --wait
```

The default controller namespace follows the release. Set `controller.namespace` when they differ. Match `controller.labelSelector` and `controller.container` to the running controller. The installer needs permission to create a ClusterRole and binding, namespace Roles and bindings for both components, and to inspect Pods, Deployments, StatefulSets and PVCs for storage checks. The dashboard does not mount a service account token.

Install one release per application namespace. The existing `boost-dashboard` and `startup-boost-dashboard` Services both use port 80. Public exposure is disabled by default.

```sh
kubectl -n kube-startup-cpu-boost-system port-forward svc/boost-dashboard 8080:80
```

## Storage and migration

| Choice | Dashboard | Data | Default retention |
| --- | --- | --- | --- |
| New SQLite | 1 replica, Recreate | Retained 10 GiB ReadWriteOnce PVC named `<release>-sqlite` | 30 days |
| SQLite with `database.sqlite.existingClaim` | 1 replica, Recreate | Existing claim, outside Helm ownership | Deletion disabled |
| `database.mode=postgres` | RollingUpdate, 3 replicas by default, minimum 2 | External database via `database.postgres.existingSecret` | Deletion disabled |

For a new PVC, use the default StorageClass or set `database.sqlite.storageClass`. Check that the storage supports SQLite file locks and grants the admitted user write access. Helm marks its generated claim with `helm.sh/resource-policy: keep`. This protects against routine Helm removal only. Namespace deletion, manual PVC deletion, storage failure and the volume reclaim policy can still destroy data. Keep verified backups.

### Moving an existing installation

1. Record the namespace, backend, PVC or Secret name, retention policy, event totals and latest event IDs. Back up the database and verify a restore independently. Use a consistent SQLite backup or quiesced snapshot. A copy of the live database file alone can omit journal data.
2. Pause automated reconciliation of the old workloads. Drain and stop the old ingester, scale the old dashboard to zero, and wait for all writer Pods to exit. Check the old StatefulSet retains claims when scaled down and when deleted **before** scaling. If storage is ephemeral or claim retention is unsafe, stop the migration and secure the data first.
3. Keep the original storage and credentials. Resolve the ownership of legacy Services and any optional Route or Istio objects with the cluster operator before cutover. Save their manifests for rollback and retire only conflicting stateless objects. Never remove the whole previous Kustomization, the namespace, the Secret or the PVC. Avoid force replacement and automatic ownership takeover.
4. Use the original namespace. For the standard legacy SQLite installation, set `database.sqlite.existingClaim=data-startup-boost-dashboard-0`. For PostgreSQL, set `database.mode=postgres` and `database.postgres.existingSecret=startup-boost-dashboard-postgres` or the actual original Secret name. Verify its `DATABASE_URL` still points to the correct database. The chart does not transfer data between backends.
5. Keep deletion disabled with `dashboard.retentionDays=0` until row counts, recent event IDs and historical queries match the backup. Restore the previous policy explicitly after verifying the cutover. Do not run both ingesters during verification. For rollback, stop the new workloads before restarting the previous ones, and verify database schema compatibility or restore the backup separately.

### Reinstalls and upgrades

After uninstalling a release with managed storage, reinstall with `database.sqlite.existingClaim=<previous-release>-sqlite`. This references the kept PVC without adopting it. Preserve this selection on subsequent upgrades. A read-only init container checks the existing database and `boosts` table on explicit reuse and SQLite upgrades. Missing, empty or unreadable storage prevents startup.

Connected Helm installs and upgrades check for known legacy workloads, retained claims, conflicting writers, missing claims, backend changes and claim ownership changes. Offline templates cannot inspect cluster state. The checks do not replace backups, external writer coordination or review of Secret contents. Bare manifests applied by a separate tool can bypass Helm lookups. Do not scale SQLite manually or attach another writer, even on the same node.

## Platform profiles

Pass one file with `-f profiles/<name>.yaml` and review storage and controller settings for your cluster.

- `kubernetes` and `rancher` use standard resources and an internal Service.
- `kind` expects a preloaded image, a working default StorageClass and one ingester replica.
- `openshift` leaves UID and group assignment to the namespace SCC. Verify that the PVC is writable with the assigned identity.
- `openshift-route` adds an authenticated Route and an OAuth2 Proxy sidecar. Supply the existing OIDC Secret and callback URL described in the profile. The public path is `/boost-dashboard`.
- `istio` requires an existing TLS Gateway, sidecar injection, mesh mTLS and a RequestAuthentication policy that verifies the browser JWT. Set the hosts, gateway, ingress namespace and trust domain in the profile.

The Route and Istio profiles are mutually exclusive. Their NetworkPolicies assume trusted clients in the application namespace. Rendering a profile checks the templates only. Validate cluster-specific admission, storage, RBAC and networking on each target.

## License

Copyright 2026 Mohankrishna Podile

[Apache License 2.0](https://github.com/krishnamanaiducloud/kube-startup-cpu-dashboard/blob/main/LICENSE). Google distributes its booster separately under its own license.
