# Security scan notes

Updated on 2026-12-31 for the Linux amd64 release build of
`kube-startup-cpu-dashboard`. These assessments apply to the artifacts and
settings below. All findings remain visible in the scanner output. No
ignore rules, severity overrides or allowlists were added.

## 0.2.0 runtime review

The [OpenSSL advisory](https://openssl-library.org/news/secadv/20261222.txt) covers CVE-2026-120664. The stock Alpine libcrypto3 and libssl3 packages in the original donor were 3.5.10-r0. Both images now use 3.5.10_p1-r0 built from the checksum-pinned upstream source with the [3.5 branch fix](https://github.com/openssl/openssl/commit/7b8b76968ed09e0d9b9e4a920f269c4b639953f9) applied with zero fuzz. The two patched shared libraries use the original package identities and carry a distinct downstream revision. The patch is shipped at `/usr/share/doc/openssl/CVE-2026-120664.patch`. Grype can still match both by upstream version. Record those findings separately as fixed by backport. Never disable them.

BusyBox httpd and wget (CVE-2026-157324 and CVE-2026-157325) were removed from the runtime package closure. A development candidate using GNU Wget 1.25.0 raised CVE-2026-58469 through CVE-2026-58472. Development now uses Wget2, Dash and procps. The production runtime remains shell-free. The installer package inventory includes the donor shell required by install scripts. Verify file absence separately. The development tag is for local diagnostics only.

The chart uses the existing publisher repository on Docker Hub. Keep KSV-0125 visible for both Deployments and verify the Cosign signatures with the pinned key. The Ada mismatch described below also applies to 0.2.0. Re-evaluate each advisory on upgrades.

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

The December 30, 2026 scan of the 0.1.2 candidate reported
`build/metadata.py:generic-api-key:25`. This directory scan had no commit
field. The file matched the source at `d45f8f07894ce00e69190d632543da9cdc17c4db`.
The redacted context was `"token eof": "[REDACTED]"`.

The value matched the previously documented public patch ID, the Dockerfile
patch URL and the December 18 entry in the [official Git mirror's FTS5 history](https://github.com/sqlite/sqlite/commits/master/ext/fts5/).
[SQLite check-in e1ac535629250e9a](https://sqlite.org/src/info/e1ac535629250e9a)
fixes the FTS5 iterator at EOF. This public identifier confers no access.

The SBOM generator now reads the revision from the Git format-patch header
of the same SHA-256-pinned patch. Invalid headers fail the build. The
Dockerfile patch checksum, patched-source hash and library verification
remain unchanged. No scanner rule, exclusion or allowlist was added.
Review any future match against the exact upstream commit.

## Trivy · KSV-0125 · Medium

On 2026-12-29 Mohankrishna Podile approved the public Docker Hub repository
`docker.io/mohankrishna999/kube-startup-cpu-dashboard` for release 0.1.0.
This decision covers the dashboard and ingester using that release image with
the default IfNotPresent pull policy. Trivy reports KSV-0125 for both
Deployments because the registry is outside its built-in trust list.
The warning remains visible and unsuppressed. The release check compares
the anonymous pull digest with the pushed digest and verifies the image
running in a fresh Kind installation.

The 0.1.1 chart and both Deployments use the same Docker Hub repository
with tag 0.1.1. KSV-0125 remains visible. The restricted Kind upgrade used
a preloaded image. Verify the public digest independently when releasing
this version. The optional OAuth2 Proxy comes from a different registry
and requires a separate trust decision.

The earlier Kind preload used the Never pull policy. That test did not
verify public pulls. Review new versions, alternate repositories and optional
third-party sidecars independently against the target cluster's policy.

## Release image license inventory

The 0.1.0 Linux amd64 SBOM contained 577 components. In 0.1.1 the
production image uses a scratch filesystem assembled from selected Alpine
runtime files. Both images retain the complete donor APK inventory so
scanners can identify dependencies. This conservatively includes packages
whose tools are absent. Production contains no apk or libapk, shell, BusyBox,
ssl_client, scanelf or musl command-line utilities. The development image
adds the matching BusyBox and ssl_client binaries and a SQLite CLI linked
to the same patched shared library. The SQLite native module uses the
installed library at runtime. Query SELECT sqlite_version() to verify it,
since the compile-time header version can differ. The application uses
a static Go launcher and requires neither a shell nor a passwd entry.
The license table describes the donor package set, including historical
0.1.0 usage. The following 13 Alpine packages account for the GPL and LGPL entries. The SBOM reports package-level expressions, which can cover several files with different terms. License severity describes a distribution review obligation, independent of vulnerability severity.

| Package | Version | SBOM license | Where used and what distribution requires |
| --- | --- | --- | --- |
| alpine-baselayout | 3.8.0-r0 | GPL-2.0-only | OS directory setup and scripts. Preserve notices and provide corresponding source. |
| alpine-baselayout-data | 3.8.0-r0 | GPL-2.0-only | OS configuration data. Preserve notices and provide the matching source package. |
| apk-tools | 3.0.15-r0 | GPL-2.0-only | OS package manager. Supply the matching source, patches and build instructions. |
| busybox | 1.38.0-r13 | GPL-2.0-only | OS utilities and shell in 0.1.0 and the 0.1.1 development image. Supply source and the Alpine build configuration. |
| busybox-binsh | 1.38.0-r13 | GPL-2.0-only | OS shell provider. Include the corresponding BusyBox source and configuration. |
| libapk | 3.0.15-r0 | GPL-2.0-only | Shared library for apk-tools, outside the application linkage. Supply matching apk-tools source. |
| libatomic | 15.2.0-r9 | GPL-2.0-or-later AND LGPL-2.1-or-later | GCC runtime installed in the OS. Absent from the inspected Node process. Retain the applicable GCC terms and matching runtime source. |
| libgcc | 15.2.0-r9 | GPL-2.0-or-later AND LGPL-2.1-or-later | Shared GCC runtime loaded by Node and its native addon. Preserve notices, source and applicable GCC runtime exception terms. |
| libstdc++ | 15.2.0-r9 | GPL-2.0-or-later AND LGPL-2.1-or-later | Shared C++ runtime loaded by Node and its native addon. Preserve source, notices and runtime exception terms. Keep shared libraries replaceable. |
| musl-utils | 1.2.6-r7 | MIT AND BSD-2-Clause AND GPL-2.0-or-later | Separate OS utilities. Retain attribution and provide source for covered files. The package expression does not describe every musl file. |
| scanelf | 1.3.11-r0 | GPL-2.0-only | Standalone ELF inspection utility. Provide matching source and build files. |
| ssl_client | 1.38.0-r13 | GPL-2.0-only | BusyBox TLS utility. Include corresponding BusyBox source and configuration. |
| zstd-libs | 1.6.0-r1 | BSD-3-Clause OR GPL-2.0-or-later | Shared compression library loaded by Node. The BSD option requires retaining the copyright, terms and disclaimer. |

The ingester builds with CGO disabled. The SBOM shows no GPL or LGPL Go module or npm package. The native SQLite addon loads SQLite, libgcc and libstdc++ as shared libraries. The runtime check loaded the addon inside Node and inspected its shared objects. Loading the addon outside Node cannot resolve Node's own N-API symbols. The [GCC runtime exception](https://www.gnu.org/licenses/gcc-exception-3.1.en.html) permits qualifying independent code to use covered runtimes. Verify the exception for the actual runtime files and compilation process.

The dashboard's Apache license applies to project code. Dependencies retain their own terms. Distributors must preserve notices and provide the required corresponding source for covered OS binaries, including Alpine patches, configurations and build scripts. See [GPLv2 section 3](https://www.gnu.org/licenses/old-licenses/gpl-2.0.en.html#section3), [Alpine packaging recipes](https://gitlab.alpinelinux.org/alpine/aports/-/tree/3.25-stable/main) and [Alpine source archives](https://distfiles.alpinelinux.org/distfiles/). An inventory or upstream link alone does not fulfill every source-distribution obligation.

## UID and GID checks · KSV-0020 and KSV-0021 · Low

New Kubernetes, Rancher and Kind workloads use UID and GID 65532. New
managed SQLite claims record the owner in the
`kube-startup-cpu-dashboard/sqlite-id` annotation. Keep the annotation when
restoring a volume. Helm reads it from the cluster during reuse or upgrade.
An unmarked claim retains the legacy ID 1001. An offline render cannot
inspect an existing volume. Verify the actual owner before reusing a claim.

The OpenShift profile deliberately leaves numeric identities and the
volume group to the namespace security context constraints. Static scans
can still flag omitted IDs there or low legacy IDs on reused storage.
Check the admitted pod's identity and write access on the target cluster.
