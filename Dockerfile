# ============================
# 1. BUILD STAGE
# ============================
FROM golang:1.26.1-alpine3.23 AS build

WORKDIR /src

ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64

# Copy module files first (best practice)
COPY go.mod go.sum ./
RUN go mod download && go mod verify

# Copy the rest
COPY . .

# Build static binary
RUN CGO_ENABLED=0 \
    go build -trimpath -ldflags="-s -w -extldflags=-static" \
    -o /out/log-ingester .

# ============================
# 2. RUNTIME STAGE
# ============================
FROM alpine:3.23.3

RUN apk add --no-cache ca-certificates && \
    addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /opt/app

# Directory where OpenShift mounts tls.crt/tls.key
RUN mkdir -p /certs && chown -R appuser:appgroup /certs

COPY --from=build /out/log-ingester /usr/local/bin/log-ingester

USER appuser

EXPOSE 8443

ENTRYPOINT ["/usr/local/bin/log-ingester"]
