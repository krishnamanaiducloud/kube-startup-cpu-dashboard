# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=cgr.dev/chainguard/go:latest-dev@sha256:6935d7096121c0a0ce4c26192c40bc7ed4ae9076d2567e6d46d6c32817934aff
ARG BASE_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:360896efb0753a5701c48f860e17130c205eae5a264797aa3e7ea126ee2923a7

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
    GOMAXPROCS=2 go test -p=2 -trimpath -mod=readonly ./...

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
FROM cgr.dev/chainguard/static:latest@sha256:c12f0107f8afb0bbc1b0eff96ff8675e85a10c6083d039b777c51fef5c27420f

LABEL org.opencontainers.image.version="0.1.22"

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
