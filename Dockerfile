#
# Production image: Chainguard/Wolfi, OpenShift-compatible, npm removed from runtime.
# Build:
#   docker build -t startup-cpu-boost-dashboard:prod .

ARG NODE_IMAGE=cgr.dev/chainguard/node:latest-dev@sha256:15c7b9f31bfbc87b78dca7adf6e8b518d7270ac425f8a346ed0e0be09fc60c53
ARG RUNTIME_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:88a20e2d017bd20cdc0cb3910de603e7bea9512a6c351a8dd3c9df212ab03d73
ARG NPM_VERSION=12.2.1
ARG WOLFI_REPO_DIGEST=f0031424cf46f7db780ce63a45f0fd6aa6f85f601e6bb3b7a91fe3d4d5b7d2cc
ARG APK_REPOSITORY=https://apk.cgr.dev/chainguard
ARG APK_DOWNLOAD_IMAGE=cgr.dev/chainguard/python:latest-dev@sha256:8a5780972067cfba4592b10e786a889807ed876c1100f89410fd0ed4e398992c

FROM ${RUNTIME_IMAGE} AS runtime-base
FROM ${NODE_IMAGE} AS node-base

FROM ${APK_DOWNLOAD_IMAGE} AS build-packages
ARG APK_REPOSITORY
USER root
COPY --from=node-base /usr/lib/apk/db/installed /tmp/apk-root/usr/lib/apk/db/installed
COPY --from=node-base /etc/apk/world /tmp/apk-root/etc/apk/world
COPY --from=node-base /etc/apk/keys/ /etc/apk/keys/
COPY container/prepare-apk-repository.sh /usr/local/bin/prepare-apk-repository.sh
RUN --mount=type=cache,id=node-release-apks,target=/tmp/apks,sharing=locked \
    sh /usr/local/bin/prepare-apk-repository.sh "$APK_REPOSITORY" /tmp/apk-root \
      ca-certificates-bundle build-base libuv-dev python3 'sqlite-dev>=3.53.0'

FROM node-base AS deps
ARG NPM_VERSION
ARG WOLFI_REPO_DIGEST
ARG APK_REPOSITORY

USER root

WORKDIR /opt/app

COPY wolfi-signing.rsa.pub /tmp/wolfi-signing.rsa.pub
RUN --mount=type=bind,from=build-packages,source=/runtime-repository,target=/runtime-repository \
  echo "${WOLFI_REPO_DIGEST}  /tmp/wolfi-signing.rsa.pub" | sha256sum -c - \
  && mv /tmp/wolfi-signing.rsa.pub /etc/apk/keys/wolfi-signing.rsa.pub \
  && printf '%s\n' /runtime-repository > /etc/apk/repositories \
  && apk --no-network --no-progress add --no-cache $(cat /runtime-repository/constraints) \
  && printf '%s\n' "$APK_REPOSITORY" > /etc/apk/repositories

RUN npm install --global "npm@${NPM_VERSION}" \
  && hash -r \
  && test "$(npm --version)" = "${NPM_VERSION}"

COPY package*.json ./
COPY db/sqlite-version.js ./db/sqlite-version.js
COPY scripts/check-sqlite-version.js ./scripts/check-sqlite-version.js
RUN npm_config_build_from_source=true \
    npm_config_sqlite=/usr \
    npm_config_nodedir=/usr \
    npm_config_maxsockets=4 \
    npm_config_fetch_timeout=30000 \
    npm_config_fetch_retries=3 \
    npm_config_fetch_retry_mintimeout=1000 \
    npm_config_fetch_retry_maxtimeout=10000 \
    npm ci --omit=dev --no-audit --no-fund --prefer-offline \
  && MINIMUM_SQLITE_VERSION_EXCLUSIVE=3.52.0 npm run check:sqlite-version \
  && readelf -d node_modules/sqlite3/build/Release/node_sqlite3.node \
    | grep -q 'Shared library: \[libsqlite3.so.0\]' \
  # sqlite3 invokes prebuild-install only while installing. The addon above is
  # already compiled and verified, so do not copy this EOL build helper into
  # the runtime image.
  && rm -rf node_modules/prebuild-install \
  && test ! -e node_modules/prebuild-install \
  && npm cache clean --force

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

WORKDIR ${APP_DIR}

COPY package.json server.js ./
COPY db ./db
COPY public ./public

RUN mkdir -p "${APP_DIR}" "${DATA_DIR}" \
  && chown -R 1001:0 "${APP_DIR}" "${DATA_DIR}" \
  && chmod -R g=u "${APP_DIR}" "${DATA_DIR}"

FROM ${APK_DOWNLOAD_IMAGE} AS runtime-packages
ARG APK_REPOSITORY
USER root
COPY --from=runtime-base /usr/lib/apk/db/installed /tmp/apk-root/usr/lib/apk/db/installed
COPY --from=runtime-base /etc/apk/world /tmp/apk-root/etc/apk/world
COPY --from=runtime-base /etc/apk/keys/ /etc/apk/keys/
COPY container/prepare-apk-repository.sh /usr/local/bin/prepare-apk-repository.sh
RUN --mount=type=cache,id=node-release-apks,target=/tmp/apks,sharing=locked \
    sh /usr/local/bin/prepare-apk-repository.sh "$APK_REPOSITORY" /tmp/apk-root \
      'glibc>=2.44-r8' ca-certificates-bundle libstdc++ nodejs 'sqlite-libs>=3.53.0'

FROM runtime-base AS runtime
ARG WOLFI_REPO_DIGEST
ARG APK_REPOSITORY

USER root

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

COPY wolfi-signing.rsa.pub /tmp/wolfi-signing.rsa.pub
RUN --mount=type=bind,from=runtime-packages,source=/runtime-repository,target=/runtime-repository \
  echo "${WOLFI_REPO_DIGEST}  /tmp/wolfi-signing.rsa.pub" | sha256sum -c - \
  && mv /tmp/wolfi-signing.rsa.pub /etc/apk/keys/wolfi-signing.rsa.pub \
  && printf '%s\n' /runtime-repository > /etc/apk/repositories \
  && apk --no-network --no-progress add --no-cache $(cat /runtime-repository/constraints) \
  && glibc_version="$(awk '/^P:/ { package=$0 } /^V:/ && package == "P:glibc-2.44" { sub(/^V:/, ""); print; exit }' /usr/lib/apk/db/installed)" \
  && test -n "$glibc_version" \
  && glibc_comparison="$(apk version -t "$glibc_version" 2.44-r8)" \
  && test "$glibc_comparison" != '<' \
  && printf '%s\n' "$APK_REPOSITORY" > /etc/apk/repositories \
  && rm -rf /root/.npm /var/cache/apk/*

WORKDIR ${APP_DIR}

COPY --from=deps --chown=65532:0 /opt/app/node_modules ./node_modules
COPY --from=deps --chown=65532:0 /opt/app/server.js ./
COPY --from=deps --chown=65532:0 /opt/app/db ./db
COPY --from=deps --chown=65532:0 /opt/app/public ./public
COPY --from=deps --chown=65532:0 /data /data

USER 65532:0

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "server.js"]
