# syntax=docker/dockerfile:1.7
#
# Production image: Chainguard/Wolfi, OpenShift-compatible, npm removed from runtime.
# Build:
#   docker build -t startup-cpu-boost-dashboard:prod .

ARG NODE_IMAGE=cgr.dev/chainguard/node:latest-dev@sha256:39708a466eb9e1c4a49abc6931dc8aaf8d3d4565fe6977a53bff0ce1c357a405
ARG NPM_VERSION=12.0.2

FROM ${NODE_IMAGE} AS deps
ARG NPM_VERSION

USER root

WORKDIR /opt/app

RUN apk upgrade --no-cache \
  && apk add --no-cache \
    ca-certificates-bundle \
    build-base \
    python3 \
    "sqlite-dev>=3.52.0"

RUN npm install --global "npm@${NPM_VERSION}" \
  && npm --version

COPY package*.json ./
COPY db/sqlite-version.js ./db/sqlite-version.js
COPY scripts/check-sqlite-version.js ./scripts/check-sqlite-version.js
RUN npm_config_build_from_source=true \
    npm_config_sqlite=/usr \
    npm ci --omit=dev \
  && MINIMUM_SQLITE_VERSION_EXCLUSIVE=3.52.0 npm run check:sqlite-version \
  && readelf -d node_modules/sqlite3/build/Release/node_sqlite3.node \
    | grep -q 'Shared library: \[libsqlite3.so.0\]' \
  && npm cache clean --force

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

WORKDIR ${APP_DIR}

COPY package*.json server.js ./
COPY db ./db
COPY public ./public

RUN mkdir -p "${APP_DIR}" "${DATA_DIR}" \
  && chown -R 1001:0 "${APP_DIR}" "${DATA_DIR}" \
  && chmod -R g=u "${APP_DIR}" "${DATA_DIR}"

FROM ${NODE_IMAGE} AS runtime

USER root

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

RUN apk upgrade --no-cache \
  && apk add --no-cache \
    ca-certificates-bundle \
    libstdc++ \
    "sqlite-libs>=3.52.0" \
  && apk del --no-cache npm \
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
