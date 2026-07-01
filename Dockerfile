# ============================
# 1. BUILD STAGE
# ============================
ARG GO_IMAGE=golang:1.26.4-alpine3.24
ARG ALPINE_IMAGE=alpine:3.24.1

FROM ${GO_IMAGE} AS build

WORKDIR /src

ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64

COPY go.mod go.sum ./
RUN go mod tidy && go mod download && go mod verify

COPY . .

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
FROM gcr.io/distroless/static-debian12:nonroot

WORKDIR /opt/app

# Copy binary
COPY --from=build /out/log-ingester /usr/local/bin/log-ingester

# Copy prepared directories with correct permissions
COPY --from=prep /opt/app /opt/app
COPY --from=prep /certs /certs

# Copy certs (for HTTPS calls if needed)
COPY --from=build /etc/ssl/certs /etc/ssl/certs

EXPOSE 8443

ENTRYPOINT ["/usr/local/bin/log-ingester"]
