# syntax=docker/dockerfile:1.12
ARG NODE_IMAGE=node:26.15.1-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ARG RUNTIME_IMAGE=alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
ARG NPM_VERSION=12.2.3

ARG GO_IMAGE=cgr.dev/chainguard/go:latest-dev@sha256:4439c7896e2836d671406c43b89b1897d2c0460c0f5af0bfe2bd11e83bfd3f40

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS ingester-build

USER root

WORKDIR /src

ARG GOPROXY=https://proxy.golang.org,direct
ARG TARGETARCH=amd64
ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOPROXY=${GOPROXY}

COPY go.mod go.sum ./
RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    go mod download && go mod verify

COPY cmd/ingester/ ./cmd/ingester/
COPY internal/events/ ./internal/events/

RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    --mount=type=cache,id=log-ingester-go-build,target=/root/.cache/go-build,sharing=locked \
    GOMAXPROCS=2 go test -p=2 -trimpath -mod=readonly ./...

RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    --mount=type=cache,id=log-ingester-go-build,target=/root/.cache/go-build,sharing=locked \
    GOARCH=${TARGETARCH} GOMAXPROCS=2 go build -p=2 -trimpath -mod=readonly \
    -ldflags="-s -w -extldflags=-static" \
    -o /out/ingester ./cmd/ingester

# Distribute the notices and license terms for the modules linked into the Go binary.
RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    set -eu; mkdir -p /licenses; \
    go list -mod=readonly -deps -f '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}}@{{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}' ./cmd/ingester > /tmp/deps; \
    sort -u /tmp/deps | while read -r module dir; do \
      [ -n "$module" ] || continue; \
      mkdir -p "/licenses/$module"; \
      for file in "$dir"/LICENSE* "$dir"/NOTICE* "$dir"/COPYING* "$dir"/PATENTS*; do \
        if [ -f "$file" ]; then cp "$file" "/licenses/$module/"; fi; \
      done; \
    done

# Security backport of 3.55.0 FTS5 fixes. Compare our build with the signed
# package in an isolated stage. Never install an edge package in production.
FROM ${RUNTIME_IMAGE} AS backports
WORKDIR /build
RUN apk --timeout 60 add --no-cache build-base readline-dev python3 abuild openssl tar \
    && apk --timeout 60 add --no-cache --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main sqlite-libs=3.55.0-r0
ADD --checksum=sha256:1d9c4569215c99f8e8e1c4a8aa405a89105de45bb1ce010a6bfba9dfa74049e8 https://www.sqlite.org/2026/sqlite-autoconf-3550000.tar.gz sqlite.tgz
ADD --checksum=sha256:4830e2ce627094be922e9f6ecb76eebd2bfa0cd7b380bb9082512959c3e95cce https://github.com/sqlite/sqlite/commit/3504ed01978e059f6cdc1610d91e6ce77b59cd2b.patch 152923.patch
ADD --checksum=sha256:e3b32a94be1f904b073bf45bd0dbac19dab23658bd010dc464d67e19dced9efb https://github.com/sqlite/sqlite/commit/028c36f0c9d947aae67fe00aa37b7464c6596d7a.patch 154741.patch
ADD --checksum=sha256:104d79ae121b5c9736413ecf684a8fbcd7ac81f7969617983434aeb9f69cc1c0 https://github.com/sqlite/sqlite/commit/2e21a28e8d6f579abceae3e995797a866e83356e.patch 154740.patch
ADD --checksum=sha256:0a0e696633ed80f934a94b218636d4f70d02eb590c64a2601f0621007e4aa126 https://github.com/sqlite/sqlite/commit/2f98790dd224128726c92a5771334d50fbab5f3a.patch 154739.patch
# Keep the post-154741 EOF check, VDBE and subsequent FTS5 fixes together.
ADD --checksum=sha256:6943d501ffd58b7ba814f1eb0fc9d2ed1bfe6c6ff6e138620499473d6246441c https://github.com/sqlite/sqlite/commit/ef6e3bae4ef5aa837eb6a0eee60c2a570c1bfe78.patch follow-recursive-fts5-content-table.patch
ADD --checksum=sha256:67590ed435cbaa0acc49bc6c4543d0e26af18e646a6e7b1eaa53417e8e270dd7 https://github.com/sqlite/sqlite/commit/f9cbbafe7690782bd10369169e0576fbdc771180.patch follow-fts5-content-rowid-check.patch
ADD --checksum=sha256:2a4dbe9a39435fb23400dbd83fb1e37953dfe7287452bbde452c293968fcfddb https://github.com/sqlite/sqlite/commit/64d79a5962b8ab0dbc77526a41efdc3002c740b6.patch follow-result-value-no-pointer.patch
ADD --checksum=sha256:8c8d21165c63f22890c2c5e54907fd8d9f1fffbea5da35777948ca2069b5b639 https://github.com/sqlite/sqlite/commit/ba0c2b9d4a8f3a74f72b5b6ba05bfc3b711740ed.patch follow-fts5-aux-cursor-eof-recheck.patch
ADD --checksum=sha256:48ae7003a9165176f90a968be0ac385c9d143d5117a3415f5871e4b757eec44a https://github.com/sqlite/sqlite/commit/16f67c7617d001c700c2d21720dd835aeca9239c.patch token-eof.patch
ADD --checksum=sha256:71c0fb95364b6d4105da06a99e634e9077233d4828e9fe224ce7fa5a3453b1e5 https://github.com/sqlite/sqlite/commit/a15b130777d681d6c5c4667282cc16cc1190ae36.patch index-colset.patch
ADD --checksum=sha256:5d829aa64862b16cd30631b2ecae5243515742ee7491af423df654412dc89dc3 https://github.com/sqlite/sqlite/commit/152da2a6123ffc311ffdf24a843fe0f3360a43c0.patch merge-64.patch
ADD --checksum=sha256:2b8a416fb8b7161e41a938ca06d777fa08f6764fcfc0a9cc56fb8b762ae3ee68 https://github.com/sqlite/sqlite/commit/9191c5ff8636ffec6551f95038c2975f102153c0.patch index-overread.patch
ADD --checksum=sha256:9c812337be3f1064434fa410d861e87d78ce400a34472aebd883b3a41eaa1a8f https://github.com/sqlite/sqlite/commit/e11b6757431909b93c13ba7b7787669251cf0a35.patch vocab-uaf.patch
COPY build/apply-sqlite.py build/build-sqlite.sh ./
RUN sed -i 's/\r$//' build-sqlite.sh && sh build-sqlite.sh

COPY build/package-sqlite.sh ./
RUN --mount=type=tmpfs,target=/sign sed -i 's/\r$//' package-sqlite.sh && sh package-sqlite.sh

# Retain source provenance without copying the temporary signing key.
FROM backports AS sqlite-proof
COPY build/metadata.py ./
RUN --network=none python3 -IB metadata.py

FROM ${NODE_IMAGE} AS deps
ARG NPM_VERSION
WORKDIR /opt/app/cmd/dashboard
RUN apk upgrade --no-cache \
  && apk add --no-cache build-base python3 libuv-dev 'sqlite-dev>=3.54.1'
RUN npm install --global "npm@${NPM_VERSION}" \
  && hash -r \
  && test "$(npm --version)" = "${NPM_VERSION}"

COPY cmd/dashboard/package*.json ./
COPY cmd/dashboard/db/sqlite-version.js ./db/sqlite-version.js
COPY cmd/dashboard/scripts/check-sqlite-version.js ./scripts/check-sqlite-version.js
RUN MAKEFLAGS='-j1' \
    npm_config_foreground_scripts=true \
    npm_config_build_from_source=true \
    npm_config_sqlite=/usr \
    npm_config_nodedir=/usr/local \
    npm_config_maxsockets=4 \
    npm_config_fetch_timeout=30000 \
    npm_config_fetch_retries=3 \
    npm_config_fetch_retry_mintimeout=1000 \
    npm_config_fetch_retry_maxtimeout=10000 \
    npm ci --omit=dev --no-audit --no-fund --prefer-offline \
  && MINIMUM_SQLITE_VERSION_EXCLUSIVE=3.52.0 npm run check:sqlite-version \
  && readelf -d node_modules/sqlite3/build/Release/node_sqlite3.node \
    | grep -q 'Shared library: \[libsqlite3.so.0\]' \
  && rm -rf node_modules/prebuild-install \
  && test ! -e node_modules/prebuild-install \
  && npm cache clean --force

# Keep these checks on the path to the final image. Only runtime files are
# copied out of this stage, so tests, npm and the compiler stay behind.
FROM deps AS dashboard-test
COPY internal/events/ /opt/app/internal/events/
RUN node /opt/app/internal/events/generate.js --check
COPY cmd/dashboard/server.js ./
COPY cmd/dashboard/db/ ./db/
COPY cmd/dashboard/public/ ./public/
COPY cmd/dashboard/test/ ./test/
COPY cmd/dashboard/test-support/ ./test-support/
RUN --network=none npm run check

# Use the same musl ABI for the build and runtime. Keep the upgraded APK
# database with the runtime, without distributing npm or the build tools.
FROM ${RUNTIME_IMAGE} AS rootfs
# Bind both Node's built-in database and the native addon to a single
# patched SQLite. Restrict the ephemeral key to this one offline APK.
RUN --mount=type=bind,from=backports,source=/out,target=/tmp/backports,ro \
    apk upgrade --no-cache \
    && apk --no-network --keys-dir /tmp/backports/keys add /tmp/backports/sqlite-libs-3.55.0_p2-r0.apk \
    && apk add --no-cache ca-certificates-bundle libatomic libstdc++ icu-data-full 'nodejs=26.15.1-r0' \
    && apk --no-network info -e 'sqlite-libs=3.55.0_p2-r0' \
    && test "$(node --version)" = v26.15.1 \
    && ldd /usr/bin/node | grep 'libsqlite3.so.0' \
    && node -e 'const db = new (require("node:sqlite").DatabaseSync)(":memory:"); if (db.prepare("select sqlite_version() as v").get().v !== "3.55.0") process.exit(1)' \
    && addgroup -S -g 65532 nonroot \
    && adduser -S -D -u 65532 -G nonroot -h /home/nonroot nonroot

COPY --from=sqlite-proof /pkg/var/lib/db/sbom /var/lib/db/sbom

# Writable mount points for SQLite and optional ingester TLS certificates.
RUN mkdir -p /data /certs && chown 65532:0 /data /certs && chmod 0770 /data /certs


# Build the shell-free runtime from the signed dependency closure.
FROM ${RUNTIME_IMAGE} AS openssl-fix
RUN apk add --no-cache build-base perl linux-headers openssl patch dash
WORKDIR /fix
ADD --checksum=sha256:809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03 https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz openssl.tar.gz
ADD --checksum=sha256:2c2a48ed62307c0bddde95ee08f51b8becbd80cf54f42a602cc11a90a202bc7c https://github.com/openssl/openssl/commit/7b8b76968ed09e0d9b9e4a920f269c4b639953f9.patch fix.patch
RUN tar xzf openssl.tar.gz
WORKDIR /fix/openssl-3.5.10
RUN patch --fuzz=0 -p1 < ../fix.patch \
    && ./Configure linux-x86_64 --prefix=/usr --libdir=lib --openssldir=/etc/ssl shared no-tests no-async no-zlib \
    && make -j4 build_libs && strip libssl.so.3 libcrypto.so.3
WORKDIR /fix
COPY build/package-openssl.sh ./
RUN --network=none --mount=type=tmpfs,target=/sign sh package-openssl.sh

# Resolve a separate runtime package set. The donor has a genuine /bin/sh
# dependency for installer scripts. No shell is copied into production.
FROM rootfs AS minimal
RUN --mount=type=bind,from=openssl-fix,source=/out,target=/tmp/ssl,ro \
    --mount=type=bind,from=backports,source=/out,target=/tmp/sql,ro \
    mkdir -p /donor/etc/apk/keys /runtime/tmp \
    && cp /etc/apk/keys/* /tmp/ssl/keys/* /tmp/sql/keys/* /donor/etc/apk/keys/ \
    && cp /etc/apk/repositories /donor/etc/apk/ \
    && apk --timeout 30 --root /donor --initdb --no-scripts --no-cache add \
       /tmp/ssl/*.apk /tmp/sql/*.apk ca-certificates-bundle libatomic libstdc++ icu-data-full tzdata 'nodejs=26.15.1-r0' \
    && test ! -e /donor/bin/busybox \
    && chmod 1777 /runtime/tmp && chmod 2770 /data \
    && cp -a --parents /data /certs /etc/alpine-release /etc/os-release /etc/ssl /usr/lib/os-release /var/lib/db/sbom /runtime/ \
    && test -s /donor/lib/apk/db/installed
WORKDIR /donor
RUN cp -a --parents lib/ld-musl-* lib/libc.musl-* lib/apk/db/installed etc/apk/world usr/bin/node usr/lib/*.so* usr/share/icu usr/share/zoneinfo /runtime/ \
    && test -s /runtime/etc/ssl/certs/ca-certificates.crt \
    && test -s /runtime/usr/share/zoneinfo/America/Chicago \
    && chroot /runtime /usr/bin/node -e 'require("node:crypto").randomBytes(32); console.log(process.versions.openssl)'
COPY --from=openssl-fix /fix/openssl-3.5.10/LICENSE.txt /runtime/usr/share/licenses/openssl/LICENSE.txt
COPY --from=openssl-fix /fix/fix.patch /runtime/usr/share/doc/openssl/CVE-2026-120664.patch

FROM ingester-build AS launcher
COPY build/launcher.go ./
RUN GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/launcher launcher.go

FROM dashboard-test AS application
COPY build/prune-runtime.cjs ./
RUN --network=none node prune-runtime.cjs && chmod -R a+rX /opt/app

FROM scratch AS runtime
ARG REVISION
LABEL org.opencontainers.image.title="Kube Startup CPU Dashboard" \
      org.opencontainers.image.revision="$REVISION" \
      org.opencontainers.image.version="0.2.0" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.source="https://github.com/krishnamanaiducloud/kube-startup-cpu-dashboard"
COPY LICENSE NOTICE /usr/share/licenses/kube-startup-cpu-dashboard/
COPY --from=ingester-build /licenses/ /usr/share/licenses/ingester/
COPY --from=minimal /runtime/ /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOME=/tmp \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080
WORKDIR /opt/app
COPY --from=ingester-build /out/ingester /usr/local/bin/ingester
COPY --from=application /opt/app/cmd/dashboard/node_modules ./cmd/dashboard/node_modules
COPY --from=application /opt/app/cmd/dashboard/server.js ./cmd/dashboard/
COPY --from=application /opt/app/cmd/dashboard/db ./cmd/dashboard/db
COPY --from=application /opt/app/cmd/dashboard/public ./cmd/dashboard/public
COPY --from=application /opt/app/internal/events/events.generated.js ./internal/events/
COPY --from=launcher --chmod=0555 /out/launcher /usr/local/bin/kube-startup-cpu-dashboard
COPY --chmod=0444 build/healthcheck.cjs ./healthcheck.cjs

USER 65532:0
EXPOSE 8080 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["/usr/bin/node", "/opt/app/healthcheck.cjs"]
ENTRYPOINT ["/usr/local/bin/kube-startup-cpu-dashboard"]
CMD ["dashboard"]
