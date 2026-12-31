# Kube Startup CPU Dashboard

Search persistent per-pod CPU boost history, inspect request and limit changes, and export individual increase and revert events. [Google's kube-startup-cpu-boost](https://github.com/google/kube-startup-cpu-boost) performs the boost. This chart installs the Go ingester and Node.js dashboard. It does not install or grant permissions to Google's controller. Event duration alone does not measure startup speed.

**Release 0.2.0** uses chart, application and image version `0.2.0`. The image targets Linux amd64. Use an OCI-capable Helm client. The chart was tested with Helm 3.22.2 and 4.3.3. The commands below use a POSIX shell. Choose **one** install path. Existing users should go to [upgrade and uninstall](#upgrade-and-uninstall) first.

## Quick install

If the Google controller is already running in `kube-startup-cpu-boost-system` and a default storage class is available, install into a separate application namespace.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --create-namespace --set controller.namespace=kube-startup-cpu-boost-system \
  --set networkPolicy.enabled=true --wait --timeout 5m
kubectl -n cpu-history port-forward svc/boost-dashboard 8080:80
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). Leave the forwarding command running. Use a separate terminal for other commands. The private Service has no built-in login. Limit access to the namespace and to port-forward permissions. For OpenShift use the [OpenShift instructions](#openshift) instead.

## Production and development images

[GitHub source](https://github.com/krishnamanaiducloud/kube-startup-cpu-dashboard) · [Docker Hub](https://hub.docker.com/r/mohankrishna999/kube-startup-cpu-dashboard)

| Linux amd64 image | Use |
| --- | --- |
| `docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.2.0` | Chart default. Shell-free runtime containing Node.js, native SQLite, CA certificates, time zone and ICU data, shared libraries, the Go ingester and launcher. |
| `docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.2.0-dev` | **Development only. Never deploy this image in production.** Adds Dash (sh), procps (ps) and GNU Wget2 (wget), plus a SQLite CLI linked to the application's patched library. |

Both select `dashboard` by default or accept `ingester` as the only argument. Both carry application version 0.2.0. Production has no shell, package manager, compiler or Node build toolchain. The database needs a writable volume at `/data`. The temporary directory and HOME are `/tmp`. No passwd entry is required. Run these commands to pull the images and inspect the development tools.

```sh
docker pull docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.2.0
docker pull docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.2.0-dev
docker run --rm --entrypoint /bin/sh docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.2.0-dev -c 'ps && sqlite3 --version'
```

## Check the cluster first

| Environment | Select this path | What must already work |
| --- | --- | --- |
| Kubernetes and managed clusters | Quick install or the Kubernetes command below | Compatible booster, Linux amd64, RBAC, PVC or PostgreSQL |
| Kind | [Kind](#kind) | Docker, a compatible node image and a functioning default storage class |
| Rancher, RKE2 or K3s | [Rancher](#rancher) | Downstream cluster context, project namespace, access across the selected namespaces |
| OpenShift | [OpenShift](#openshift) | Approved Google controller, restricted SCC admission, writable storage for the assigned identity |
| Default-deny or limited RBAC | [Restricted environments](#restricted-environments) | An administrator to grant the listed access, and cluster-specific API and DNS destinations |

The dashboard needs to reach its database. The ingester needs the Kubernetes API, DNS and the dashboard. The nodes need registry access or approved mirrors. Helm needs GHCR access from the installation host. In private registries, create the pull Secret in the application namespace first and set `imagePullSecrets[0].name`. The default SQLite PVC requests 10 GiB and requires filesystem storage with file locking and a writable group.

```sh
kubectl config current-context
kubectl version
kubectl get nodes -L kubernetes.io/os,kubernetes.io/arch
kubectl get storageclass
kubectl -n kube-startup-cpu-boost-system get deploy,pods -l control-plane=controller-manager
```

Google v0.21.8 requires [Kubernetes 1.33 or newer](https://github.com/google/kube-startup-cpu-boost#installation) with in-place pod CPU resizing, admission webhooks and the Google CRD available. Check the underlying Kubernetes version even on Rancher and OpenShift. A vendor can disable this capability. On a new compatible lab cluster only, a cluster administrator can install Google’s upstream manifests once. On managed clusters have the platform team review and install the controller. Skip this step if it is already installed.

```sh
kubectl apply -f https://github.com/google/kube-startup-cpu-boost/releases/download/v0.21.8/manifests.yaml
kubectl -n kube-startup-cpu-boost-system rollout status deployment/kube-startup-cpu-boost-controller-manager --timeout=5m
kubectl get crd startupcpuboosts.autoscaling.x-k8s.io
```

Verify the controller emits structured JSON logs. Adjust `controller.namespace`, `controller.container` (default `manager`) and `controller.labelSelector` (default `control-plane=controller-manager`) for a customized Google installation. Keep the controller in a dedicated namespace. Kubernetes RBAC can limit log access to that namespace but cannot enforce the controller label selector.

## Kubernetes

The quick install uses one SQLite writer and two ingesters with leader election. To choose a storage class, replace `my-rwo-class` with the class on your cluster.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --create-namespace --set platform=kubernetes \
  --set controller.namespace=kube-startup-cpu-boost-system --set database.sqlite.storageClass=my-rwo-class \
  --set networkPolicy.enabled=true --wait --timeout 5m
```

## Kind

For a new lab, create an isolated cluster and use its kubeconfig for every following command. Skip creation if you already have a compatible lab.

```sh
export KUBECONFIG="$PWD/cpu-history-lab.kubeconfig"
kind create cluster --name cpu-history-lab --kubeconfig "$KUBECONFIG" \
  --image kindest/node@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5 --wait 3m
kubectl get nodes
```

Install Google's controller using [the prerequisite commands](#check-the-cluster-first), then run the following. This path pulls the public image. For an offline node, use `kind load docker-image docker.io/mohankrishna999/kube-startup-cpu-dashboard:0.2.0 --name cpu-history-lab` after pulling it into Docker, and add `--set image.pullPolicy=Never` to Helm. The bundled `profiles/kind.yaml` is specifically for preloaded images.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --create-namespace --set platform=kind --set ingester.replicas=1 \
  --set controller.namespace=kube-startup-cpu-boost-system --set networkPolicy.enabled=true --wait --timeout 5m
```

## Rancher

In Rancher, select the **downstream** cluster, download its kubeconfig and choose the intended [project namespace](https://ranchermanager.docs.rancher.com/how-to-guides/new-user-guides/manage-clusters/projects-and-namespaces). Have a project administrator create `cpu-history` in that project so quotas and isolation policies apply. Verify the context and storage class. A project role alone may lack rights to bind a ClusterRole or read controller logs in a different project. In that case use the administrator-managed installation below.

```sh
kubectl config current-context
kubectl get namespace cpu-history
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --set platform=rancher --set controller.namespace=kube-startup-cpu-boost-system \
  --set networkPolicy.enabled=true --wait --timeout 5m
```

For Rancher Apps or Fleet, use the same chart version, target namespace and values. Verify that the installer can pull OCI charts and perform live lookups. For GitOps tools that render offline, review the storage checks under [storage and migration](#storage-and-migration) before any upgrade.

## OpenShift

Use an approved project. If necessary, ask an administrator to create it or run `oc new-project cpu-history` once. Log in with `oc` and check that Helm and `oc` use the same context. Verify that Google’s controller and its admission webhook work under your cluster policy. Its service account is managed separately.

```sh
oc whoami
oc get project cpu-history
oc get storageclass
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --set platform=openshift --set controller.namespace=kube-startup-cpu-boost-system \
  --set networkPolicy.enabled=true --wait --timeout 5m
oc -n cpu-history get pods -o custom-columns='POD:.metadata.name,SCC:.metadata.annotations.openshift\.io/scc,UID:.spec.securityContext.runAsUser,READY:.status.containerStatuses[*].ready'
oc -n cpu-history port-forward svc/boost-dashboard 8080:80
```

The profile omits fixed UID, GID and fsGroup values, including on the database verification init container. The SCC assigns the permitted identity. No custom SCC is installed. Both pods run as non-root with RuntimeDefault seccomp, read-only container root filesystems, dropped capabilities and no privilege escalation. The dashboard needs write access to `/data` for SQLite and `/tmp` for temporary files. Confirm that the CSI driver supports the admitted group and SELinux labeling, or use PostgreSQL.

If policy requires an explicit [restricted SCC grant](https://docs.redhat.com/en/documentation/openshift_dedicated/4/html/authentication_and_authorization/managing-pod-security-policies), ask an administrator to check the available SCCs and service-account groups. Add **one** of the following to the install only if needed.

| Flag | Effect |
| --- | --- |
| `--set rbac.openShiftSCC=restricted-v2` | A namespaced Role and RoleBinding grant only `use` of the existing restricted-v2 SCC to the dashboard and ingester accounts. |
| `--set rbac.openShiftSCC=restricted-v3` | Grants use of the existing restricted-v3 SCC and sets `hostUsers: false`. Requires compatible Linux user namespaces, runtime and volume support. |

These grants do not modify default SCCs or force the admission controller to choose one. Verify the SCC on the admitted pods. The chart rejects `anyuid`, privileged and host-network SCC names. Do not grant them to work around a volume or admission error.

### Optional OpenShift Route

Private port-forwarding needs no Route or OAuth credentials. For browser access, register `https://dashboard.apps.example.com/boost-dashboard/oauth2/callback` with your identity provider, replacing the host everywhere. Restrict the OIDC application to trusted operators. Create a Secret named `boost-dashboard-oauth` from a protected env file with keys `OAUTH2_PROXY_OIDC_ISSUER_URL`, `OAUTH2_PROXY_CLIENT_ID`, `OAUTH2_PROXY_CLIENT_SECRET`, `OAUTH2_PROXY_COOKIE_SECRET` and `OAUTH2_PROXY_REDIRECT_URL`. Use a strong shared cookie secret supported by OAuth2 Proxy. Keep the file outside Git and Helm values.

```sh
oc -n cpu-history create secret generic boost-dashboard-oauth --from-env-file=/secure/boost-dashboard.env
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --set platform=openshift --set controller.namespace=kube-startup-cpu-boost-system \
  --set networkPolicy.enabled=true --set route.enabled=true --set route.host=dashboard.apps.example.com \
  --set route.existingSecret=boost-dashboard-oauth --wait --timeout 5m
oc -n cpu-history get route startup-boost-dashboard
```

Open `https://dashboard.apps.example.com/boost-dashboard/`. The chart supplies the Route, proxy Service, OAuth2 Proxy sidecar and router ingress policy. The stock profile assumes routers in `openshift-ingress` and uses edge TLS. Verify your router source addresses and allow OIDC traffic. The proxy authenticates users but does not distinguish viewer and writer roles. Enforce read-only browser methods at a trusted gateway if needed.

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

## Read the dashboard

Google’s external controller boosts CPU. This independent dashboard measures and preserves history. It does not change policies, measure startup latency or claim Google affiliation.

- **Overview** shows the selected events. Each increase is one recorded boost. Reverts are separate events. A pod is a namespace and pod name, a container adds its recorded name. A reused pod name counts once in that scope. Event buckets are UTC, left-closed and right-open. The table shows nonempty buckets. High-cardinality charts keep the 11 busiest series and combine remaining series as Other groups.
- **Events** supports exact filters, literal search, sort, pagination and selectable columns. Select a pod for source IDs, quality notes and the increase/revert timeline. Bookmark the URL or save a named view in browser storage. Share query strings only with authorized readers.
- **Workloads** groups by namespace and recorded owner kind/name. Missing owners are grouped as unreported. Select an owner to inspect the events. No policy selectors are inferred.
- **Data health** distinguishes event occurrence, latest successful insert across the dataset, and last successful UI refresh. Pre-upgrade rows have no receipt time. An old event may mean idle workloads. An open controller log stream shows connectivity only. Duplicate IDs and failed inserts are counters for the current dashboard process. The source does not report a dropped-event total.
- **Export** downloads the complete filtered snapshot as CSV or JSON. Changes to the selected snapshot return HTTP 409. Exports above `dashboard.env.MAX_EXPORT_ROWS` (10,000 by default) return HTTP 413. Narrow the selection instead of accepting an incomplete file. CSV includes metadata per row and protects formula-like cells. Audit logs contain request ID, count, format and dataset only.
- **Settings & about** controls auto-refresh. Dates and times are UTC. The theme control is in the header.

Pairing uses namespace, pod, container and boost name in event-time and row-ID order. Conflicting UIDs never match. A missing UID is flagged when pairing by name. A second increase supersedes an open candidate. Missing container identity, identical adjacent observations, clock skew and incomplete CPU values remain visible. An overdue increase means a compatible revert was not observed within the configured window. Missing logs or retention can also explain an unmatched event.

Completion is matched increases without a known CPU mismatch divided by selected increases. It does not prove controller success. The median and nearest-rank p95 use matched intervals. Added request CPU-seconds sum (request after − request before) in cores × elapsed seconds for eligible increases. Missing request values and known mismatches are excluded. Limits and actual usage are separate. A partner outside the selection supplies context only. Set both dates to compare against an adjacent preceding interval of equal length when it contains observations.

### Isolated demo and operating limits

Set `experience.demo=true` for a lab and choose **View sample data**. A per-process, in-memory SQLite database seeds 37 example events, including one overdue increase and an incomplete limit. It is never written to the live database. Select **Return to live** to leave it. The default is disabled. The demo is ephemeral and its timestamps reset when a replica starts.

Set `experience.clusterName` to an operator-supplied label. `experience.revertWindowSeconds` defaults to 300 and `experience.staleSeconds` to 3600. The optional `experience.sourceHealth` lookup uses a headless Service. For restricted egress allow DNS and TCP port 8080 from the dashboard to the ingester pods. Otherwise status may be unknown. Disabling this lookup leaves event recording unchanged.

The dashboard requests 50m CPU and 128Mi RAM by default and limits a replica to 1500m CPU and 1536Mi RAM. History is read in 2,000-row batches. For an interactive query above 120,000 source rows, narrow by namespace, pod or container before pairing. This explicit bound excludes no stored rows silently. There is no lossy rollup. Configure retention and back up persistent storage before an upgrade. Migration 2 adds nullable receipt and inference markers and five lookup indexes. An older application can read the extended table on rollback. Do not remove the new columns or the retained PVC.

### Optional authenticated Kubernetes Ingress

By default the Services are private. Only trusted ingesters should reach the write API. Keep read access behind an authenticated gateway and limit access to the namespace. For a standard Kubernetes Ingress use the same pre-provisioned OIDC Secret as the OpenShift Route, including the HTTPS callback under `/boost-dashboard/oauth2/callback`. Supply the following values along with your normal storage and controller settings. The chart routes through the OIDC proxy. Use a controller configured to enforce HTTPS and allow the gateway only read requests to the dashboard API. Never expose the ingest path through a public gateway.

```yaml
ingress:
  enabled: true
  className: nginx
  controllerNamespace: ingress-nginx
  host: cpu.example.org
  tlsSecret: dashboard-tls
auth:
  existingSecret: dashboard-oidc
```

Choose one exposure mode. `service.annotations` applies to the private dashboard Services. Restricted security settings remain enforced. `security.seccompProfile` is RuntimeDefault and `security.readOnlyRootFilesystem` is true. OpenShift retains admission-assigned identities.

## Restricted environments

### Installer and runtime permissions

The default chart creates dedicated service accounts and all application RBAC. A cluster administrator or delegated installer must be allowed to grant the rules below. Helm cannot give its installer permissions the installer is forbidden to bind.

| Identity | Scope | Exact application access |
| --- | --- | --- |
| `history-dashboard` | Application namespace | No Kubernetes API role or mounted service-account token. The kubelet supplies referenced Secrets and volumes. |
| `history-ingester` | Controller namespace | List pods and get `pods/log`. The application selects the controller by label. |
| `history-ingester` | Application namespace | Create Leases and get/update only the `log-ingester` Lease. Kubernetes cannot restrict create by resource name. |
| `history-ingester` | All namespaces by default, or the explicit list below | Get/list pods and get ReplicaSets and Jobs to resolve owners. Pod reads expose pod specs as well as metadata. |
| Both accounts | OpenShift project only, when requested | Use the single named restricted SCC. |

The ingester cannot exec into pods, modify workloads, resize CPU, or read Secrets through the chart's RBAC. Only Google's controller performs boosting. The chart does not grant a cluster-admin role. Keep untrusted users from creating pods under these service accounts.

The installer needs release Secret access and lifecycle permissions for ServiceAccounts, Services, Deployments, PodDisruptionBudgets, managed PVCs and selected policy resources. Helm checks existing storage with pod/PVC lists and Deployment, StatefulSet and PVC lookups. It also needs permission to create and bind Roles in the affected namespaces and, in cluster mode, ClusterRoles and ClusterRoleBindings. Route and Istio modes require their corresponding APIs and grants. Namespace creation is separate. Check permissions from the installer context before installation.

```sh
kubectl auth can-i create clusterroles.rbac.authorization.k8s.io
kubectl auth can-i create clusterrolebindings.rbac.authorization.k8s.io
kubectl auth can-i create rolebindings -n kube-startup-cpu-boost-system
kubectl auth can-i list pods -n cpu-history
kubectl auth can-i list persistentvolumeclaims -n cpu-history
kubectl auth can-i get statefulsets.apps -n cpu-history
kubectl auth can-i get deployments.apps -n cpu-history
```

### Limit enrichment to selected namespaces

Save the following as `access.yaml`. Use **existing** workload namespaces in place of `payments` and `orders`. Set `platform: openshift` for OpenShift, or `platform: rancher` for a Rancher-managed cluster.

```yaml
platform: kubernetes
controller:
  namespace: kube-startup-cpu-boost-system
rbac:
  scope: namespaces
  workloadNamespaces: [payments, orders]
networkPolicy:
  enabled: true
```

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history -f access.yaml --wait --timeout 5m
```

This creates Roles and RoleBindings in the listed namespaces instead of cluster-wide grants. **This limits Kubernetes lookups only.** The ingester can still receive events from other namespaces and record incomplete metadata or log permission warnings. Do not use this option as tenant isolation. Use a trusted controller log source and restrict who can access the database and UI.

### Administrator-managed RBAC

For a namespace installer that cannot grant permissions, use the following **instead** of the preceding command on a fresh install. The administrator reviews the generated bindings and applies them once. The release name, namespace and values must match both commands. Use `rbac.scope: cluster` without a workload list if cluster-wide enrichment is intended. Keep `rbac.create` true when rendering the administrator's file.

```sh
helm template history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history -f access.yaml --show-only templates/rbac.yaml > history-rbac.yaml
kubectl apply -f history-rbac.yaml
```

The installer then deploys the service accounts and workloads.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history -f access.yaml --set rbac.create=false --wait --timeout 5m
```

The administrator owns these grants through upgrades and removal. Remove obsolete bindings when namespaces change. Remove the managed grants after uninstall to avoid granting permissions to a future account with the same name. Do not switch an existing Helm-managed release to `rbac.create=false` without planning the ownership handoff.

### Default-deny networks

`networkPolicy.enabled=true` isolates both pods for ingress. Only the ingester pods selected by this release can reach the private dashboard on TCP 8080. Optional Route and Istio profiles also allow their ingress namespace. No inbound pod traffic is needed by the ingester. NetworkPolicies are additive. Other policies can still allow connections. Require a CNI that enforces NetworkPolicy and restrict who can create pods or control matching labels. With the option off, private installations do not add isolation and the Route/Istio profiles retain same-namespace access.

For default-deny **egress**, also supply `egress.yaml` below. Replace the example address and port with **all** API server addresses and ports as observed by your CNI. Some CNIs see the Service IP on 443, others see control-plane endpoints on 6443. Replace the DNS selector for NodeLocal DNS or a different resolver. Do not copy example addresses into production.

```sh
kubectl -n default get service kubernetes -o wide
kubectl -n default get endpointslice -l kubernetes.io/service-name=kubernetes -o wide
kubectl -n kube-system get pods -l k8s-app=kube-dns --show-labels
```

```yaml
networkPolicy:
  enabled: true
  restrictEgress: true
  ingesterEgress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - {protocol: UDP, port: 53}
        - {protocol: TCP, port: 53}
    - to:
        - ipBlock: {cidr: 192.0.2.10/32}
      ports:
        - {protocol: TCP, port: 6443}
  dashboardEgress: []
```

Add `-f egress.yaml` to your chosen Helm command. The chart adds ingester-to-dashboard traffic on the pod port 8080. The Service listens on 80. If policy is evaluated before Service translation, also include the relevant Service destinations. Private SQLite requires no dashboard egress. PostgreSQL, OAuth and mesh profiles require explicit `dashboardEgress` rules for DNS and the actual database, identity provider and mesh destinations. Include mesh control-plane traffic for both pods. On OpenShift inspect `openshift-dns` endpoints and ports. Standard NetworkPolicy does not express DNS-name allowlists. Use your platform's egress gateway or firewall when needed.

### Verify permissions and events

An administrator with impersonation rights can check the following. Replace `payments` with an authorized workload namespace. Expect yes for the first five checks and no for the last three. Investigate extra access granted by unrelated bindings.

```sh
SA=system:serviceaccount:cpu-history:history-ingester
kubectl auth can-i get pods --subresource=log -n kube-startup-cpu-boost-system --as="$SA"
kubectl auth can-i list pods -n payments --as="$SA"
kubectl auth can-i get replicasets.apps -n payments --as="$SA"
kubectl auth can-i get jobs.batch -n payments --as="$SA"
kubectl auth can-i update leases.coordination.k8s.io/log-ingester -n cpu-history --as="$SA"
kubectl auth can-i get secrets -n cpu-history --as="$SA"
kubectl auth can-i create pods --subresource=exec -n payments --as="$SA"
kubectl auth can-i patch pods -n payments --as="$SA"
```

```sh
helm status history -n cpu-history
kubectl -n cpu-history get deployments,pods,pvc
kubectl -n cpu-history get lease log-ingester
kubectl -n cpu-history logs -l app.kubernetes.io/component=ingester --tail=40 --prefix
kubectl -n cpu-history port-forward svc/boost-dashboard 8080:80
```

On a disposable lab cluster, create a sample policy and pod from the pinned 0.1.0 demo manifests, unchanged in 0.2.0. For scoped RBAC, create `startup-cpu-demo` before installation and include it in `workloadNamespaces`. Run the following in a second terminal after port-forwarding.

```sh
kubectl apply -f https://raw.githubusercontent.com/krishnamanaiducloud/kube-startup-cpu-dashboard/70ded8fd53ec415af3c608b5297921b84888047a/deploy/kind/01-policy.yaml
kubectl create -f https://raw.githubusercontent.com/krishnamanaiducloud/kube-startup-cpu-dashboard/70ded8fd53ec415af3c608b5297921b84888047a/deploy/kind/02-workload.yaml
kubectl -n startup-cpu-demo wait --for=condition=Ready pod/boost-sample --timeout=180s
curl -fsS http://127.0.0.1:8080/api/stats/summary
```

Look for an increase from 100m/200m to 150m/300m and a revert for `boost-sample` in the UI. Ingestion is asynchronous. The sample uses fixed IDs for Kind. For OpenShift, use an approved workload with namespace-assigned IDs. In Route and Istio mode the browser and summary API are under `/boost-dashboard/`.

## Storage and migration

| Choice | Dashboard | Data | Default retention |
| --- | --- | --- | --- |
| New SQLite | 1 replica, Recreate | Retained 10 GiB ReadWriteOnce PVC named `<release>-sqlite` | 30 days |
| SQLite with `database.sqlite.existingClaim` | 1 replica, Recreate | Existing claim, outside Helm ownership | Deletion disabled |
| `database.mode=postgres` | RollingUpdate, 3 replicas by default, minimum 2 | External database via `database.postgres.existingSecret` | Deletion disabled |

For a new PVC, use the default StorageClass or set `database.sqlite.storageClass`. Check that the storage supports SQLite file locks and grants the admitted user write access. Helm marks its generated claim with `helm.sh/resource-policy: keep`. This protects against routine Helm removal only. Namespace deletion, manual PVC deletion, storage failure and the volume reclaim policy can still destroy data. Keep verified backups.

### Changing the SQLite writer UID

An arbitrary UID needs group access to **both** the directory and existing files. The image's empty data directory uses mode 2770 with group 0. A mounted PVC replaces that directory. The storage provider determines its actual permissions. New databases use mode 0660 with the launcher's 0007 umask. On OpenShift keep the assigned UID and supplemental groups. Use the approved storage group if your cluster requires a group other than 0.

For a 0.1.0 volume changing identity, first back up and verify the database, stop ingestion, scale the old writer to zero and wait for termination. Use an offline maintenance mount with the previous owner's identity or have a storage administrator grant access. On a volume using group 0, set the data and SQLite temporary directories to group 0 with mode 2770, and the database and any existing journal, WAL and shared memory files to group 0 with mode 0660. Verify locks and write access as the new identity. Do not remove sidecar files. If the previous owner cannot change the volume root, ask the CSI or storage administrator to prepare it before upgrading. The chart never starts a privileged permission repair pod. Preserve the volume and restore the original identity if verification fails.

### Moving an existing installation

1. Record the namespace, backend, PVC or Secret name, retention policy, event totals and latest event IDs. Back up the database and verify a restore independently. Use a consistent SQLite backup or quiesced snapshot. A copy of the live database file alone can omit journal data.
2. Pause automated reconciliation of the old workloads. Drain and stop the old ingester, scale the old dashboard to zero, and wait for all writer Pods to exit. Check the old StatefulSet retains claims when scaled down and when deleted **before** scaling. If storage is ephemeral or claim retention is unsafe, stop the migration and secure the data first.
3. Keep the original storage and credentials. Resolve the ownership of legacy Services and any optional Route or Istio objects with the cluster operator before cutover. Save their manifests for rollback and retire only conflicting stateless objects. Never remove the whole previous Kustomization, the namespace, the Secret or the PVC. Avoid force replacement and automatic ownership takeover.
4. Use the original namespace. For the standard legacy SQLite installation, set `database.sqlite.existingClaim=data-startup-boost-dashboard-0`. For PostgreSQL, set `database.mode=postgres` and `database.postgres.existingSecret=startup-boost-dashboard-postgres` or the actual original Secret name. Verify its `DATABASE_URL` still points to the correct database. The chart does not transfer data between backends.
5. Keep deletion disabled with `dashboard.retentionDays=0` until row counts, recent event IDs and historical queries match the backup. Restore the previous policy explicitly after verifying the cutover. Do not run both ingesters during verification. For rollback, stop the new workloads before restarting the previous ones, and verify database schema compatibility or restore the backup separately.

### Reinstalls and upgrades

After uninstalling a release with managed storage, reinstall with `database.sqlite.existingClaim=<previous-release>-sqlite`. This references the kept PVC without adopting it. Preserve this selection on subsequent upgrades. A read-only init container checks the existing database and `boosts` table on explicit reuse and SQLite upgrades. Missing, empty or unreadable storage prevents startup.

Connected Helm installs and upgrades check for known legacy workloads, retained claims, conflicting writers, missing claims, backend changes and claim ownership changes. Offline templates cannot inspect cluster state. The checks do not replace backups, external writer coordination or review of Secret contents. Bare manifests applied by a separate tool can bypass Helm lookups. Do not scale SQLite manually or attach another writer, even on the same node.

## PostgreSQL

Provision an external database and a user that can create and migrate the dashboard tables and indexes. Store one connection URL in a protected file outside Git, with no trailing newline. Configure validated TLS and the appropriate trust chain for your database. The following commands assume a **new** installation in an existing namespace.

```sh
kubectl -n cpu-history create secret generic history-postgres --from-file=DATABASE_URL=/secure/database-url
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --set controller.namespace=kube-startup-cpu-boost-system \
  --set database.mode=postgres --set database.postgres.existingSecret=history-postgres \
  --set database.postgres.replicas=3 --set networkPolicy.enabled=true --wait --timeout 5m
```

Add the appropriate platform flag and network rules from your chosen installation path. Check that each replica can reach the same database. The chart does not install PostgreSQL or manage database backups.

## Optional Istio gateway

Use an existing HTTPS Gateway with sidecar injection, working mTLS, and a RequestAuthentication policy validating the browser JWT at the dashboard. Confirm that the gateway forwards that JWT. Replace the hostname, gateway and ingress namespace with your own. Set `istio.trustDomain` if the mesh uses a different trust domain.

```sh
helm install history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --set controller.namespace=kube-startup-cpu-boost-system \
  --set networkPolicy.enabled=true --set istio.enabled=true \
  --set 'istio.hosts[0]=dashboard.example.com' --set 'istio.gateways[0]=istio-system/public-gateway' \
  --set istio.ingressNamespace=istio-system --wait --timeout 5m
```

The chart adds a VirtualService and AuthorizationPolicy for authenticated reads at `/boost-dashboard/`, health probes and ingestion by the ingester service identity. Verify unauthorized requests are denied. Do not combine Istio and the OpenShift Route.

## Upgrade and uninstall

Save your original nonsecret overrides securely and review them before upgrading. Back up and verify storage first. Use the same namespace, platform, storage and retention settings. Remove any stale image tag override so the image follows chart 0.2.0. If you used 0.1.0 in the booster namespace, use that namespace again. The new dashboard service account must have access to any necessary image pull Secrets and admission policies. Avoid `--reuse-values` across chart schema changes. The example assumes `cpu-history`.

```sh
helm get values history -n cpu-history -o yaml > history-values.yaml
# Review history-values.yaml and use {} if there were no overrides.
helm upgrade history oci://ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard --version 0.2.0 \
  -n cpu-history --reset-values -f history-values.yaml --wait --timeout 5m
kubectl -n cpu-history get deployments,pvc
```

Confirm that historical event IDs and totals survived the upgrade. To uninstall only the application, run `helm uninstall history -n cpu-history`. Reuse the retained claim as described above. The separate Google controller, external database and administrator-installed RBAC are outside this release.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Helm reports forbidden or cannot bind | Identify the resource and namespace. Ask an administrator to install the RBAC separately. Check Helm lookup permissions too. |
| Controller has no Ready pods | Check Google’s webhook certificates, controller logs, admission and in-place resize support before troubleshooting ingestion. |
| Ingester is Ready but there are no events | Check the elected Lease holder, controller labels, container name, structured logs, API egress and dashboard DNS. Readiness alone does not prove delivery. |
| Pod admission or SCC rejects a pod | Inspect `oc -n cpu-history get events --sort-by=.metadata.creationTimestamp`. Confirm the OpenShift profile and permitted identities. |
| PVC Pending or database read-only | Verify the storage class, writer count, CSI group handling, SELinux labels, backup and existing claim. Never delete the claim as a repair. |
| ImagePullBackOff | Check Linux amd64 scheduling, registry egress, image mirror and pull Secret. Use Never only for a preloaded image. |
| Connection times out | Check both directions of NetworkPolicy, CNI support, Service translation, DNS, API endpoints and project isolation. |
| Browser gets 404 with a Route or mesh | Use the configured HTTPS hostname and `/boost-dashboard/` prefix. |

## Validation scope

The arbitrary-UID test uses UID 1000123456, group 0, no fsGroup, a read-only root filesystem and no added capabilities. This reproduces process and filesystem constraints on Kind. Only an OpenShift cluster can verify actual SCC assignment.

In earlier 0.1.2 testing on Kind, the upgrade from 0.1.0 to 0.1.2 retained the SQLite claim and two earlier events. Under Restricted Pod Security, with namespace-scoped workload reads and ingress and egress policies enabled, a new demo pod produced one increase and one revert. An unrelated pod could reach neither the dashboard Service nor its pod IP. Kubernetes, Rancher, OpenShift, Route and Istio templates are checked with Helm. Platform-specific admission, storage, networking, OIDC and mesh configuration must be verified on the target cluster. A chart cannot override an administrator's security policy.

## Controlled startup experiment

On December 29, 2026, a separate in-cluster observer timed the pod creation request through the first completed HTTP 200 on a monotonic clock. The experiment used single-node Kind on WSL, preloaded images, a warm cache, matched probes, 256 MiB/512 MiB memory and randomized OFF/ON pairs. Google’s booster temporarily increased both the CPU request and limit by 50%. Main comparisons used 24 pairs per workload and Holm-adjusted two-sided paired randomization tests.

| Workload | Base request / limit | Pairs | Median OFF | Median ON | Change | Paired p |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| JVM Spring Boot | 100m / 200m | 24 | 21.558 s | 13.192 s | −38.81% | 3.58e-7 adjusted |
| Python FastAPI | 100m / 200m | 24 | 2.617 s | 1.829 s | −30.08% | 3.58e-7 adjusted |
| JVM sensitivity, exploratory | 250m / 500m | 12 | 7.747 s | 5.193 s | −32.98% | 0.000488 unadjusted |

**Go initialization remains unproven.** Across 24 pairs at 100m/200m, the end-to-end medians were 701.09 ms OFF and 601.80 ms ON. That gap spans about one 100 ms polling interval. The observer saw the pod IP earlier with boosting, and 46 of 48 first eligible requests succeeded. The observer could not see when those applications became ready before the first request.

The dashboard captured all 182 expected events across the warm-ups and measured trials. Each of 91 ON pods produced an increase and a revert. OFF pods produced none. These results depend on the tested images, resource limits and host load. They do not predict a production speedup. The dashboard records boost history. Reproducing the latency measurement requires an independent HTTP observer.

## License

Copyright 2026 Mohankrishna Podile

[Apache License 2.0](https://github.com/krishnamanaiducloud/kube-startup-cpu-dashboard/blob/main/LICENSE). Google distributes its booster separately under its own license.

## Signature verification

For releases signed with the [Cosign release key](https://raw.githubusercontent.com/krishnamanaiducloud/kube-startup-cpu-dashboard/main/cosign.pub), check the SHA-256 fingerprint of the DER public key against `artifacthub.io/signKey` and a trusted copy. Verify the immutable chart manifest digest using `cosign verify --key cosign.pub --new-bundle-format=false ghcr.io/krishnamanaiducloud/kube-startup-cpu-dashboard@sha256:<digest>`. The Signed badge depends on registry evidence for each version.
