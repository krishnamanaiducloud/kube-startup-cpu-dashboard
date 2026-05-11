FROM alpine:3.23 AS deps

WORKDIR /opt/app

RUN apk add --no-cache \
    g++ \
    make \
    nodejs \
    npm \
    python3 \
    sqlite-dev

COPY package*.json ./
RUN npm ci --omit=dev

FROM alpine:3.23 AS runtime

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

RUN apk add --no-cache \
    ca-certificates \
    nodejs \
    sqlite-libs \
    tini \
  && adduser -D -H -u 1001 -G root appuser \
  && mkdir -p "${APP_DIR}" "${DATA_DIR}" \
  && chgrp -R 0 "${APP_DIR}" "${DATA_DIR}" \
  && chmod -R g=u "${APP_DIR}" "${DATA_DIR}"

WORKDIR ${APP_DIR}

COPY --from=deps --chown=1001:0 /opt/app/node_modules ./node_modules
COPY --chown=1001:0 package*.json server.js ./
COPY --chown=1001:0 public ./public

USER 1001

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/stats/summary').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
