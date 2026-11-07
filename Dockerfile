# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=cgr.dev/chainguard/go:latest-dev@sha256:ed70318f7b4f2e4a82e1dbc363f7a13be3a5805081f86ed9d1ec02d2694c222f
ARG BASE_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:8509ee4351a2e501b7f98201f2e2642396e82020c61a589cacdcfe74b9de46c1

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
FROM cgr.dev/chainguard/static:latest@sha256:fc42af33e643f20d08baf03cddcc1c02ba57052dfb02edb0d79f3fc47bcea8d9

LABEL org.opencontainers.image.version="0.1.24"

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
