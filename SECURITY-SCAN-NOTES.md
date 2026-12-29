# Security scan notes

Reviewed on 2026-12-29 for the local Linux amd64 build of
`kube-startup-cpu-metrics`. These assessments apply to the artifacts and
settings below. All findings remain visible in the scanner output. No
ignore rules, severity overrides or allowlists were added.

## Running multiple Kind clusters in WSL

For this multi-cluster WSL setup, use at least 2048 inotify instances per
user. At 512, containerd could not start the new node's CRI service because
it failed to create a filesystem watcher. The required capacity depends on
the other workloads sharing the WSL kernel.

Check the current limit in the WSL distribution running Docker. If it is
below 2048, raise it for the current session.

```sh
sysctl fs.inotify.max_user_instances
sudo sysctl -w fs.inotify.max_user_instances=2048
```

This change resets when the WSL VM restarts. Check the limit again before
starting more clusters. No persistent sysctl configuration is required.

## Grype · CVE-2024-9410 · Medium

Grype matched the generic `ada:ada` CPE to Alpine `ada-libs` 4.1.1-r0.
The image, all-layer and CycloneDX scans repeated the same match.
The [Tenable advisory](https://www.tenable.com/security/research/tra-2024-41)
identifies the affected product as Ada.cx's Sentry integration. The
[Alpine 3.25 package](https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/ada-libs)
and the Syft component identify the [Ada URL parser](https://github.com/ada-url/ada),
a C++ library providing `libada.so.4`.

This is a product-name collision. The reported vulnerability in the hosted
integration does not apply to this library. Recheck the package identity
and advisory if either changes.

## Gitleaks · generic-api-key

The working-tree scan matched the `token eof` entry in the `patches`
dictionary in [build/metadata.py](build/metadata.py). Its value is the
[public SQLite commit that fixes handling of an FTS5 iterator at EOF](https://github.com/sqlite/sqlite/commit/16f67c7617d001c700c2d21720dd835aeca9239c).
The [Dockerfile](Dockerfile) downloads that commit as `token-eof.patch`
and verifies the patch against a separate SHA-256 checksum. The metadata
generator uses the commit ID to build a public source URL in the SBOM.
This identifier grants no access and requires no credential rotation.
Review any future match against the exact upstream commit.

## Trivy · KSV-0125 · Medium

[KSV-0125](https://avd.aquasec.com/misconfig/kubernetes/general/avd-ksv-0125/)
checks the registry domain. The two Deployments reference the same
`docker.io/local/kube-startup-cpu-metrics` image in the isolated Kind test.
The [Kind profile](deploy/helm/kube-startup-cpu-metrics-helm/profiles/kind.yaml)
sets `imagePullPolicy: Never`. The test loads a local image archive directly
into the node. Under [Kubernetes pull policy](https://kubernetes.io/docs/concepts/containers/images/#image-pull-policy),
an absent image fails startup. Neither Deployment can pull this tag from
Docker Hub. A fresh install produced two warnings. On upgrade the
`verify-existing-database` init container reused the same image and pull
policy, producing a third warning. None indicated a remote download in
this test.

This assessment ends at the local Kind boundary. The default chart also
references Docker Hub, and other profiles can pull images. Check the actual
deployment's registry trust policy and verify the intended artifact before
distribution. A local tag alone provides no provenance guarantee.

## Trivy · GPL and LGPL license classifications

Trivy's [license scanner](https://trivy.dev/docs/latest/scanner/license/)
assigns High to its Restricted category. The image report has 16 such
rows across 13 Alpine packages.

| Reported license | Rows | Examples |
| --- | ---: | --- |
| GPL-2.0-only | 8 | busybox, apk-tools, scanelf |
| GPL-2.0-or-later | 5 | libgcc, musl-utils, zstd-libs |
| LGPL-2.1-or-later | 3 | libatomic, libgcc, libstdc++ |

These entries identify licenses on shipped dependencies. They do not
establish an exploitable vulnerability or prove a licensing violation.
Keep them in the inventory. Before distributing the image, review the
packages' complete license expressions, exceptions, notices and applicable
source obligations. This local scan makes no distribution clearance claim.

## UID and GID checks · KSV-0020 and KSV-0021 · Low

New Kubernetes, Rancher and Kind workloads use UID and GID 65532. New
managed SQLite claims record the owner in the
`kube-startup-cpu-metrics/sqlite-id` annotation. Keep the annotation when
restoring a volume. Helm reads it from the cluster during reuse or upgrade.
An unmarked claim retains the legacy ID 1001. An offline render cannot
inspect an existing volume. Verify the actual owner before reusing a claim.

The OpenShift profile deliberately leaves numeric identities and the
volume group to the namespace security context constraints. Static scans
can still flag omitted IDs there or low legacy IDs on reused storage.
Check the admitted pod's identity and write access on the target cluster.
