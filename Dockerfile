# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=cgr.dev/chainguard/go:latest-dev@sha256:6545de479116e822ad0dc48b582dd60ab70ea8ce9334306070ac807301f3722e
ARG BASE_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:82d42999b1bc4b2aa724b442d300194901e64563efec75b3245e41f4c09fb6d2

FROM ${GO_IMAGE} AS build

USER root

WORKDIR /src

ARG GOPROXY=https://proxy.golang.org,direct
ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64 \
    GOPROXY=${GOPROXY}

COPY go.mod go.sum ./
RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    go mod download && go mod verify

COPY *.go ./

RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    --mount=type=cache,id=log-ingester-go-build,target=/root/.cache/go-build,sharing=locked \
    GOMAXPROCS=2 go test -p=2 -mod=readonly ./...

RUN --mount=type=cache,id=log-ingester-go-mod,target=/go/pkg/mod,sharing=locked \
    --mount=type=cache,id=log-ingester-go-build,target=/root/.cache/go-build,sharing=locked \
    GOMAXPROCS=2 go build -p=2 -trimpath \
    -ldflags="-s -w -extldflags=-static" \
    -o /out/log-ingester .

# ============================
# 2. PREP STAGE (FOR PERMISSIONS)
# ============================
FROM ${BASE_IMAGE} AS prep

WORKDIR /opt/app

# Create required directories
RUN mkdir -p /opt/app /certs

# Set OpenShift-compatible permissions
RUN chgrp -R 0 /opt/app /certs && \
    chmod -R g+rwX /opt/app /certs

# ============================
# 3. RUNTIME STAGE (DISTROLESS)
# ============================
FROM cgr.dev/chainguard/static:latest@sha256:c739d2b1d8d105c2d86a8ce4644c6f5c052faad39e762ce0dc2293e0407f073d

WORKDIR /opt/app

# Copy binary
COPY --from=build /out/log-ingester /usr/local/bin/log-ingester

# Copy prepared directories with correct permissions
COPY --from=prep /opt/app /opt/app
COPY --from=prep /certs /certs

# Copy certs (for HTTPS calls if needed)
COPY --from=build /etc/ssl/certs /etc/ssl/certs

USER 65532:0

EXPOSE 8443

ENTRYPOINT ["/usr/local/bin/log-ingester"]
