# Kube Startup CPU Dashboard

Dashboard and persistent metrics history for Google kube-startup-cpu-boost events

Search a pod's boost history by namespace, name, workload or container. Inspect CPU requests and limits before and after an increase or revert, follow the event timeline, and export JSON or CSV.

[Google's kube-startup-cpu-boost](https://github.com/google/kube-startup-cpu-boost) applies and reverts CPU boosts. This project preserves the individual events from its controller logs. A boost can end on a timer or a pod condition. Its duration alone cannot tell you whether the application started faster.

## How it works

```mermaid
flowchart LR
  G["Google booster controller logs"] --> I["Go ingester"]
  K["Kubernetes pod metadata"] --> I
  I -->|POST /api/boost-events| D["Node.js dashboard"]
  D --> S[("SQLite PVC or PostgreSQL")]
  U["Browser"] -->|Private Service| D
```

One image provides two Deployments. The elected ingester follows structured controller logs and enriches each event with Kubernetes metadata. The dashboard stores events, serves the API and presents searchable history. The two components share a [JSON Schema](internal/events/boost-event.schema.json).

## Install

The [installation guide packaged for Artifact Hub](deploy/helm/kube-startup-cpu-dashboard/README.md) covers Kubernetes, Kind, Rancher, OpenShift, optional Route and Istio, restricted namespaces, administrator-managed RBAC, default-deny networks, PostgreSQL and upgrade checks. Use the OpenShift instructions for namespace-assigned UIDs. The chart can restrict workload metadata access by namespace. This does not filter events in the Google controller logs.

Use a Kubernetes cluster with OCI-capable Helm 3 or 4, kubectl and a writable StorageClass for SQLite, or supply an external PostgreSQL database. The release image targets Linux amd64. The chart grants the ingester controller log access, Lease coordination and workload reads. Workload reads default to cluster-wide and can be scoped to selected namespaces. Administrators can provision these grants separately.

Install the Google booster separately if it is absent. For a fresh compatible cluster, the experiment used version v0.21.8. Review the [upstream requirements](https://github.com/google/kube-startup-cpu-boost#installation) for in-place CPU resizing and admission before installing.

```sh
kubectl apply -f https://github.com/google/kube-startup-cpu-boost/releases/download/v0.21.8/manifests.yaml
kubectl -n kube-startup-cpu-boost-system rollout status deployment/kube-startup-cpu-boost-controller-manager
```

For a new database, install the dashboard and ingester together.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.1.1 -n cpu-history --create-namespace --set controller.namespace=kube-startup-cpu-boost-system --set networkPolicy.enabled=true --wait
```

If a dashboard or retained volume already exists, follow the [storage migration guide](deploy/helm/kube-startup-cpu-dashboard/README.md#storage-and-migration) first. Install one release per application namespace. The default Service is private. Forward it and open [the dashboard](http://127.0.0.1:8080).

```sh
kubectl -n cpu-history port-forward svc/boost-dashboard 8080:80
```

## Production and development images

[GitHub source](https://github.com/krishnamanaiducloud/kube-startup-cpu-dashboard) · [Docker Hub](https://hub.docker.com/r/mohankrishna999/kube-startup-cpu-dashboard)

| Linux amd64 image | Use |
| --- | --- |
| `docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.1.1` | Chart default. Shell-free runtime containing Node.js, native SQLite, CA certificates, time zone and ICU data, shared libraries, the Go ingester and launcher. |
| `docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.1.1-dev` | **Development only. Never deploy this image in production.** Adds BusyBox including sh, ps and wget, plus a SQLite CLI linked to the application's patched library. |

Both select `dashboard` by default or accept `ingester` as the only argument. Both carry application version 0.1.1. Production has no shell, package manager, compiler or Node build toolchain. The database needs a writable volume at `/data`. The temporary directory and HOME are `/tmp`. No passwd entry is required. Run these commands to pull the images and inspect the development tools.

```sh
docker pull docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.1.1
docker pull docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.1.1-dev
docker run --rm --entrypoint /bin/sh docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.1.1-dev -c 'ps && sqlite3 --version'
```

## Configuration

| Value | Default | Purpose |
| --- | --- | --- |
| `controller.namespace` | Release namespace | Namespace of the Google controller |
| `controller.labelSelector` | `control-plane=controller-manager` | Select controller pods |
| `controller.container` | `manager` | Select the structured log stream |
| `database.mode` | `sqlite` | SQLite uses one writer with Recreate. PostgreSQL permits rolling upgrades. |
| `database.sqlite.size` | `10Gi` | Size of the retained ReadWriteOnce claim |
| `database.sqlite.existingClaim` | Empty | Reuse a verified PVC outside Helm ownership |
| `database.postgres.existingSecret` | Empty | Secret containing the external database URL under `DATABASE_URL` |
| `database.postgres.replicas` | `3` | Dashboard replicas in PostgreSQL mode, minimum two |
| `dashboard.retentionDays` | Automatic | 30 days on new managed SQLite storage. Deletion is disabled for existing claims and PostgreSQL by default. Set 0 to disable. |
| `ingester.replicas` | `2` | A Lease selects the active reader |
| `image.pullPolicy` | `IfNotPresent` | The Kind preload profile uses Never |
| `platform` | `kubernetes` | OpenShift delegates UID and group selection to namespace policy |
| `rbac.create` | `true` | Install access rules and bindings. Set false only after administrator provisioning. |
| `rbac.scope` | `cluster` | Use `namespaces` and `rbac.workloadNamespaces` to limit pod and owner reads. |
| `rbac.openShiftSCC` | Empty | Optional namespaced use of an existing restricted-v2 or restricted-v3 SCC |
| `networkPolicy.enabled` | `false` | Limit ingress to the ingester and selected proxy or gateway on enforcing CNIs |
| `networkPolicy.restrictEgress` | `false` | Use explicit `ingesterEgress` and `dashboardEgress` destinations |

See [values.yaml](deploy/helm/kube-startup-cpu-dashboard/values.yaml) and [platform profiles](deploy/helm/kube-startup-cpu-dashboard/profiles/) for Rancher, Kind, Kubernetes, OpenShift and Istio. Use the OpenShift profile when the cluster assigns arbitrary UIDs. Validate admission, storage permissions and network access on your cluster. Protect browser and ingestion endpoints with authenticated access before exposing them.

## Try an event in Kind

On a fresh Kind cluster with the prerequisites and chart installed, run these commands from the repository root. The sample policy increases requests and limits by 50% until the pod is Ready.

```sh
kubectl apply -f deploy/kind/01-policy.yaml
kubectl apply -f deploy/kind/02-workload.yaml
kubectl -n startup-cpu-demo wait --for=condition=Ready pod/boost-sample --timeout=180s
```

Search for `boost-sample` in the dashboard. Expect an increase from 100m/200m to 150m/300m and a revert. This demo verifies event capture.

## Controlled startup experiment

On December 29, 2026, a separate in-cluster observer timed the pod creation request through the first completed HTTP 200 on a monotonic clock. The experiment used single-node Kind on WSL, preloaded images, a warm cache, matched probes, 256 MiB/512 MiB memory and randomized OFF/ON pairs. Google’s booster temporarily increased both the CPU request and limit by 50%. Main comparisons used 24 pairs per workload and Holm-adjusted two-sided paired randomization tests.

| Workload | Base request / limit | Pairs | Median OFF | Median ON | Change | Paired p |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| JVM Spring Boot | 100m / 200m | 24 | 21.558 s | 13.192 s | −38.81% | 3.58e-7 adjusted |
| Python FastAPI | 100m / 200m | 24 | 2.617 s | 1.829 s | −30.08% | 3.58e-7 adjusted |
| JVM sensitivity, exploratory | 250m / 500m | 12 | 7.747 s | 5.193 s | −32.98% | 0.000488 unadjusted |

**Go initialization remains unproven.** Across 24 pairs at 100m/200m, the end-to-end medians were 701.09 ms OFF and 601.80 ms ON. That gap spans about one 100 ms polling interval. The observer saw the pod IP earlier with boosting, and 46 of 48 first eligible requests succeeded. The observer could not see when those applications became ready before the first request.

The dashboard captured all 182 expected events across the warm-ups and measured trials. Each of 91 ON pods produced an increase and a revert. OFF pods produced none. These results depend on the tested images, resource limits and host load. They do not predict a production speedup. The dashboard records boost history. Reproducing the latency measurement requires an independent HTTP observer.

## Upgrade and uninstall

Back up the database and verify a restore before upgrading. Preserve the namespace, backend, claim, retention policy and Secret. Follow the [upgrade instructions](deploy/helm/kube-startup-cpu-dashboard/README.md#upgrade-and-uninstall) to prepare history-values.yaml. Replace cpu-history with your existing namespace in all commands. Older releases may be in kube-startup-cpu-boost-system.

```sh
helm upgrade history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.1.1 -n cpu-history --reset-values -f history-values.yaml --wait
helm status history -n cpu-history
```

To remove the two Deployments, run the following separately.

```sh
helm uninstall history -n cpu-history
```

The managed PVC is retained. Reinstall with `--set database.sqlite.existingClaim=history-sqlite` to reuse it, preserving the original retention setting explicitly. Namespace or PVC deletion can destroy data. External PostgreSQL and the separately installed booster remain under your control.

## Operational limits

The ingester retries delivery from a bounded in-memory queue. Log rotation or an outage longer than the replay window can leave gaps. Missing controller fields can limit event correlation. SQLite supports a single writer and needs working filesystem locks. Use PostgreSQL for multiple dashboard replicas. Read [security and scan notes](SECURITY-SCAN-NOTES.md) before distribution.

## Development

Build the production image first. The development build inherits that local image, including its entrypoint and health check. Use a clean checkout and pass the same revision to both builds.

```sh
REVISION=$(git rev-parse HEAD)
IMAGE=mohankrishna999/kube-startup-cpu-dashboard
docker buildx build --platform linux/amd64 --load --build-arg REVISION="$REVISION" -t "$IMAGE:0.1.1" .
docker buildx build --platform linux/amd64 --load --build-arg REVISION="$REVISION" -f Dockerfile.dev -t "$IMAGE:0.1.1-dev" .
```


```sh
node internal/events/generate.js --check
go test -mod=readonly ./...
python3 deploy/tests/test_chart.py
(cd cmd/dashboard && npm ci && npm run check)
```

Chart tests need PyYAML and Helm. The native SQLite binding needs a compatible Node.js build environment. Set `TEST_DATABASE_URL` only for a disposable PostgreSQL test database. Integration tests migrate that database and skip when the variable is absent.

## License

Copyright 2026 Mohankrishna Podile

Kube Startup CPU Dashboard is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for third-party attributions. Google's kube-startup-cpu-boost is a separate Google project distributed under [its own license](https://github.com/google/kube-startup-cpu-boost/blob/main/LICENSE).

## Local release signing

Use [the release public key](https://raw.githubusercontent.com/krishnamanaiducloud/kube-startup-cpu-dashboard/main/cosign.pub) to verify signatures from this signing identity.
The fingerprint is the uppercase SHA-256 of the DER SubjectPublicKeyInfo.
It is `F5633256A9BA53D76A1C9C73FC408ACD46565C94CFCB9154910EE0B15AD53F92`. A chart annotation alone cannot establish a signature.

After the product tests, scans and local installation checks, review both
OCI manifest digests against the build evidence. Use Python 3.10+, PyYAML,
OpenSSL, ORAS and Cosign 3 in a trusted local terminal. Set `COSIGN_KEY`
to the path of the encrypted private key outside Git. Use the same version
for the chart, appVersion and production image. Preserve existing tags.
The following step is mandatory for a release to succeed.

```sh
python3 scripts/sign_release.py "$VERSION" "$IMAGE_DIGEST" "$CHART_DIGEST" || exit 1
python3 scripts/sign_release.py --verify-only "$VERSION" "$IMAGE_DIGEST" "$CHART_DIGEST" || exit 1
```

Before uploading, use `--preflight` with the same arguments to check the version, key and signing inputs. Publish only unused tags. Confirm the anonymous installation after signing.

The first command prompts locally and publishes legacy Cosign signatures by
digest. Both commands check the tag bindings, public key, Helm layer and
verified signatures. Stop on any failure. Never overwrite a release to retry
signing. For older releases with independent version numbers, verify the
exact manifest references from the release record directly.

```sh
cosign verify --new-bundle-format=false --key cosign.pub "docker.io/mohankrishna999/kube-startup-cpu-dashboard@$IMAGE_DIGEST"
cosign verify --new-bundle-format=false --key cosign.pub "ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard@$CHART_DIGEST"
```
