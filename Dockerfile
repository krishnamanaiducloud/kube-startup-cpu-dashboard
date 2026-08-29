# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=cgr.dev/chainguard/go:latest-dev@sha256:3e9fd37454302e8a618bba86f59ce4c4bd8ae108e2bcf0bbb188a4252903b51e
ARG BASE_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:03c6561658909fc4eadd0b2dc717375df40a22cc05455b8f82f1f1974e7e4427

FROM ${GO_IMAGE} AS build

USER root

WORKDIR /src

ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64

COPY go.mod go.sum ./
RUN go mod download && go mod verify

COPY *.go ./

RUN go build -trimpath \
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
FROM cgr.dev/chainguard/static:latest@sha256:96d02f455d5a73b817c0602910748609cf8471b1cc9522f78c75cedb1f67d072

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
