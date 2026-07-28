# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=golang:1.26.5-alpine3.24@sha256:0178a641fbb4858c5f1b48e34bdaabe0350a330a1b1149aabd498d0699ff5fb2
ARG ALPINE_IMAGE=alpine:3.24.1@sha256:28bd5fe8b56d1bd048e5babf5b10710ebe0bae67db86916198a6eec434943f8b

FROM ${GO_IMAGE} AS build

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
FROM ${ALPINE_IMAGE} AS prep

WORKDIR /opt/app

# Create required directories
RUN mkdir -p /opt/app /certs

# Set OpenShift-compatible permissions
RUN chgrp -R 0 /opt/app /certs && \
    chmod -R g+rwX /opt/app /certs

# ============================
# 3. RUNTIME STAGE (DISTROLESS)
# ============================
FROM gcr.io/distroless/static-debian13:nonroot@sha256:f7f8f729987ad0fdf6b05eeeae94b26e6a0f613bdf46feea7fc40f7bd72953e6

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
