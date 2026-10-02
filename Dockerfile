#
# Production image: Chainguard/Wolfi, OpenShift-compatible, npm removed from runtime.
# Build:
#   docker build -t startup-cpu-boost-dashboard:prod .

ARG NODE_IMAGE=cgr.dev/chainguard/node:latest-dev@sha256:c73a5061e27b54daadcd0175194a860986f026a40d8b7b77166e6af008ea503b
ARG RUNTIME_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:82d42999b1bc4b2aa724b442d300194901e64563efec75b3245e41f4c09fb6d2
ARG NPM_VERSION=12.0.2
ARG WOLFI_REPO_DIGEST=f0031424cf46f7db780ce63a45f0fd6aa6f85f601e6bb3b7a91fe3d4d5b7d2cc
ARG APK_REPOSITORY=https://apk.cgr.dev/chainguard

FROM ${NODE_IMAGE} AS deps
ARG NPM_VERSION
ARG WOLFI_REPO_DIGEST
ARG APK_REPOSITORY

USER root

WORKDIR /opt/app

COPY wolfi-signing.rsa.pub /tmp/wolfi-signing.rsa.pub
RUN echo "${WOLFI_REPO_DIGEST}  /tmp/wolfi-signing.rsa.pub" | sha256sum -c - \
  && mv /tmp/wolfi-signing.rsa.pub /etc/apk/keys/wolfi-signing.rsa.pub \
  && printf '%s\n' "${APK_REPOSITORY}" > /etc/apk/repositories \
  && apk --timeout 60 add --no-cache \
    ca-certificates-bundle \
    build-base \
    libuv-dev \
    python3 \
    "sqlite-dev>=3.52.0"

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

FROM ${RUNTIME_IMAGE} AS runtime
ARG WOLFI_REPO_DIGEST
ARG APK_REPOSITORY

USER root

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

COPY wolfi-signing.rsa.pub /tmp/wolfi-signing.rsa.pub
RUN echo "${WOLFI_REPO_DIGEST}  /tmp/wolfi-signing.rsa.pub" | sha256sum -c - \
  && mv /tmp/wolfi-signing.rsa.pub /etc/apk/keys/wolfi-signing.rsa.pub \
  && printf '%s\n' "${APK_REPOSITORY}" > /etc/apk/repositories \
  && apk --timeout 60 add --no-cache \
    ca-certificates-bundle \
    libstdc++ \
    nodejs \
    "sqlite-libs>=3.52.0" \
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

CMD ["server.js"]
