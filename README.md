# kube-startup-cpu-metrics

The dashboard stores searchable CPU boost history for each pod. Filter by
namespace or search for a pod, container or workload.
Each event records the change in CPU requests and limits when available.
The dashboard also shows a timeline, summaries and JSON or CSV exports.

[Google's kube-startup-cpu-boost](https://github.com/google/kube-startup-cpu-boost)
is an **external prerequisite**. It applies and reverts CPU boosts and exposes
aggregate metrics. This project reads its controller logs and stores individual
events. A boost can end on a timer or a pod condition. The time between events
does not establish a change in startup latency.

## Components

One image runs two processes in separate Deployments. The `ingester` role reads
controller logs, enriches events with Kubernetes metadata and sends JSON to
`POST /api/boost-events`. The `dashboard` role stores and serves those events.
The ingester retries transient failures from a bounded in-memory queue.
Controller log rotation or an outage beyond the replay window can leave gaps.

- [Event contract](internal/events/boost-event.schema.json) and generated bindings
- [Helm chart and storage migration guidance](deploy/helm/kube-startup-cpu-metrics-helm/README.md)
- [Kind sample workload](deploy/kind/)

## Local development

The chart and image are local development artifacts. For an existing installation,
back up the database and follow the chart's migration guidance before switching writers.
SQLite uses a single writer on a retained claim. Multiple dashboard replicas
require an external PostgreSQL database and a Secret containing `DATABASE_URL`.

Run these checks from the repository root with the Go toolchain and an Alpine-compatible
Node.js environment for the native SQLite binding.

```sh
node internal/events/generate.js --check
go test -mod=readonly ./...
# Offline chart checks need Helm and PyYAML.
python3 deploy/tests/test_chart.py
(cd cmd/dashboard && npm ci && npm run check)
```

The PostgreSQL integration test migrates its target database. Set
`TEST_DATABASE_URL` only for a disposable test database. Without it that test skips.
