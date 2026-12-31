# Read-only history API

The UI reads `GET /api/explorer` under the configured base path. The existing `/api/boosts`, `/api/stats/summary`, `/api/boosts/export`, `/api/meta/namespaces`, ingestion, liveness and readiness paths remain available.

Filter by namespace, owner_name, owner_kind, pod, container, event_type, node_name, status, quality=1, search and inclusive ISO 8601 from/to timestamps with UTC offsets. Set group to event_type, namespace, owner_name or node_name. Use sort and dir=asc or desc, limit 1–200 (default 25) and zero-based offset. Demo data requires both the Helm switch and demo=1. Check the response request ID on errors. The history endpoint never returns raw payloads.

```sh
curl -fsS 'http://localhost:8080/api/explorer?event_type=increase&limit=10&group=namespace'
```

The JSON response includes meta (filters, UTC generation time, matching row count, snapshot), summary, previous (nullable), timeline, workloads, namespaces, items (including an optional partner), issues, options and health. Durations are seconds. Event timestamps are ISO strings. Summary timestamps and timeline start/size are Unix milliseconds and milliseconds respectively. Missing numeric data is null. The explicit snapshot is a consistency check and confers no privileges. Repeat the same filters with format=json or csv and the returned snapshot for an export.

Invalid input is HTTP 400, disabled sample history is 403, a changed snapshot is 409 and an oversized request is 413. Errors include a request ID. HTTP 429 indicates the read budget was exceeded.
