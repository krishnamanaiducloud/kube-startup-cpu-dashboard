# syntax=docker/dockerfile:1.7
#
# Production image: Alpine, OpenShift-compatible, npm/yarn removed from runtime.
# Build:
#   docker build -t startup-cpu-boost-dashboard:prod .

ARG NODE_IMAGE=node:24.18.0-alpine3.24@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
ARG NPM_VERSION=12.0.1

FROM ${NODE_IMAGE} AS deps
ARG NPM_VERSION

WORKDIR /opt/app

RUN npm install --global "npm@${NPM_VERSION}" \
  && npm --version \
  && apk upgrade --no-cache \
  && apk add --no-cache \
    c-ares \
    ca-certificates \
    g++ \
    make \
    python3 \
    "sqlite-dev>=3.53.0"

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

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

RUN apk upgrade --no-cache \
  && apk add --no-cache \
    c-ares \
    ca-certificates \
    libstdc++ \
    "sqlite-libs>=3.53.0" \
  && rm -rf \
    /opt/yarn \
    /opt/yarn-v* \
    /usr/local/lib/node_modules/npm \
    /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm \
    /usr/local/bin/npx \
    /usr/local/bin/corepack \
    /usr/local/bin/yarn \
    /usr/local/bin/yarnpkg \
  && addgroup -g 1001 appuser \
  && adduser -D -u 1001 -G appuser appuser \
  && adduser appuser root

WORKDIR ${APP_DIR}

COPY --from=deps --chown=1001:0 /opt/app/node_modules ./node_modules
COPY --from=deps --chown=1001:0 /opt/app/server.js ./
COPY --from=deps --chown=1001:0 /opt/app/db ./db
COPY --from=deps --chown=1001:0 /opt/app/public ./public
COPY --from=deps --chown=1001:0 /data /data

USER 1001:0

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
