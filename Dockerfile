# syntax=docker/dockerfile:1.7
#
# Production image: Alpine, OpenShift-compatible, npm/yarn removed from runtime.
# Build:
#   docker build -t startup-cpu-boost-dashboard:prod .

ARG NODE_IMAGE=node:24.18.0-alpine3.24

FROM ${NODE_IMAGE} AS deps

WORKDIR /opt/app

RUN apk upgrade --no-cache \
  && apk add --no-cache \
    ca-certificates \
    g++ \
    make \
    python3

COPY package*.json ./
RUN npm ci --omit=dev \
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
  && apk add --no-cache ca-certificates \
  && rm -rf \
    /opt/yarn \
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

CMD ["node", "server.js"]
