# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=cgr.dev/chainguard/go:latest-dev@sha256:81cdf3facd4aa954fa208b8079156310807f33c39d11dcb23d99b4d6d8552550
ARG BASE_IMAGE=cgr.dev/chainguard/wolfi-base:latest@sha256:3754b6da0e1ccdab0fe46abfdd7bbbba994b593c28149f6659fa6597f2261aeb

FROM ${GO_IMAGE} AS build

USER root

WORKDIR /src

ARG GOPROXY=https://proxy.golang.org,direct
ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64 \
    GOPROXY=${GOPROXY}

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
FROM cgr.dev/chainguard/static:latest@sha256:bf639cba19ba56329e6907ac26a7afcdde57a80b6aa66d5100da6883196e6b82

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
