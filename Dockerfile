# syntax=docker/dockerfile:1.7
#
# Production image: distroless, OpenShift-compatible, no shell, no package manager.
# Build:
#   docker build -t startup-cpu-boost-dashboard:distroless .

FROM node:24.15.0-trixie-slim AS deps

WORKDIR /opt/app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    g++ \
    make \
    python3 \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev \
  && npm cache clean --force

FROM node:24.15.0-trixie-slim AS prepare

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

WORKDIR ${APP_DIR}

COPY --from=deps /opt/app/node_modules ./node_modules
COPY package*.json server.js ./
COPY public ./public

RUN mkdir -p "${APP_DIR}" "${DATA_DIR}" \
  && chown -R 1001:0 "${APP_DIR}" "${DATA_DIR}" \
  && chmod -R g=u "${APP_DIR}" "${DATA_DIR}"

FROM gcr.io/distroless/nodejs24-debian13:nonroot AS runtime

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

WORKDIR ${APP_DIR}

COPY --from=prepare --chown=1001:0 /opt/app /opt/app
COPY --from=prepare --chown=1001:0 /data /data

USER 1001:0

EXPOSE 8080

CMD ["server.js"]
