# ============================
# 1. BUILD STAGE
# ============================
FROM node:25.2.1-alpine3.23 AS build

WORKDIR /opt/app

# Install dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy application source
COPY . .

# ============================
# 2. RUNTIME STAGE
# ============================
FROM alpine:3.23.2

# Install Node.js + SQLite + tini
RUN apk add --no-cache \
        nodejs \
        npm \
        sqlite \
        sqlite-libs \
        tini \
    && apk upgrade --no-cache

ENV APP_DIR=/opt/app \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080

WORKDIR ${APP_DIR}

# Copy built app from build stage
COPY --from=build /opt/app ${APP_DIR}

# Create non-root user (OpenShift compatible)
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Create writable data directory — CRITICAL FIX
RUN mkdir -p /data \
    && chmod -R 777 /data \
    && chown -R appuser:appgroup /data \
    && chown -R appuser:appgroup /opt/app

USER appuser

EXPOSE 8080

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]

