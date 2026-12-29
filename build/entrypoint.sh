#!/bin/sh
set -eu

if [ "$#" -eq 1 ]; then
    case "$1" in
        dashboard)
            # A blank Secret must never make a PostgreSQL replica open SQLite.
            if [ "${REQUIRE_POSTGRES:-false}" = true ]; then
                case "${DATABASE_URL:-}" in
                    postgres://?*|postgresql://?*) ;;
                    *)
                        echo "PostgreSQL requires DATABASE_URL from the configured Secret" >&2
                        exit 78
                        ;;
                esac
            fi
            exec /usr/bin/node /opt/app/cmd/dashboard/server.js
            ;;
        ingester)  exec /usr/local/bin/log-ingester ;;
    esac
fi

echo "Usage: kube-startup-cpu-metrics {dashboard|ingester}" >&2
exit 64
