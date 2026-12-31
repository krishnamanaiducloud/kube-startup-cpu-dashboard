"use strict";
const dns = require("node:dns").promises;
const { EVENT_COLUMNS } = require("./sql");
const { pair, validate, analyze, bad } = require("./analysis");
const columns = EVENT_COLUMNS.filter((k) => k !== "raw_event");
const windowSeconds = Number(process.env.REVERT_WINDOW_SECONDS) || 300;
const staleSeconds = Number(process.env.EVENT_AGE_SECONDS) || 3600;
const demoEnabled = process.env.DEMO_MODE === "true";
let demo;
const pending = new WeakMap();
async function source() {
  const host = process.env.INGESTER_HEALTH_SERVICE;
  if (!host) return { ingester: "Not configured", source: "Unknown" };
  try {
    const ips = await dns
      .lookup(host, { family: 4, all: true })
      .then((records) => records.map((v) => v.address));
    const checks = await Promise.allSettled(
      ips.map(async (ip) => {
        const r = await fetch("http://" + ip + ":8080/readyz", {
          signal: AbortSignal.timeout(1200),
          redirect: "error",
        });
        if (r.ok) return r.json();
      }),
    );
    const live = checks.map((x) => x.value).filter((v) => v?.ok);
    const leader = live.find((v) => v.leader);
    return {
      ingester: leader
        ? "Leader ready"
        : live.length
          ? "No ready leader"
          : "Unavailable",
      source: leader
        ? leader.activeStreams > 0
          ? "Controller log stream open"
          : "No active stream"
        : "Unknown",
    };
  } catch {
    return { ingester: "Unreachable", source: "Unknown" };
  }
}
// Coalesce concurrent reads. Never interpolate user input into SQL.
async function history(db, q) {
  const params = [],
    where = [];
  for (const k of ["namespace", "pod", "container"])
    if (q[k] && q[k] !== "Unreported") {
      where.push(k + " = ?");
      params.push(q[k]);
    }
  const id = JSON.stringify([where, params]);
  if (pending.has(db)) {
    const active = pending.get(db);
    if (active.id === id) return active.read;
    await active.read;
    return history(db, q);
  }
  const read = (async () => {
    // Fetch bounded chunks to avoid duplicating a full native sqlite3 result
    // in V8. An ID watermark keeps concurrent inserts out of this snapshot.
    const rows = [];
    const base = " FROM boosts WHERE " + [...where, "1=1"].join(" AND ");
    const top = await db.get(
      "SELECT MAX(id) AS high,COUNT(*) AS count" + base,
      params,
    );
    if (Number(top.count) > 120000)
      bad(
        "Choose a namespace, pod or container to analyze up to 120,000 source rows at a time. No rows were truncated.",
        413,
      );
    const query =
      "SELECT id," +
      columns.join(",") +
      ",received_at,inferred" +
      base +
      " AND id > ? AND id <= ? ORDER BY id LIMIT 2000";
    while (rows.length < Number(top.count)) {
      const part = await db.all(query, [
        ...params,
        rows.at(-1)?.id || 0,
        top.high,
      ]);
      if (!part.length)
        bad("History changed during the query. Refresh to retry.", 409);
      rows.push(...part);
    }
    rows.sort(
      (a, b) =>
        String(a.timestamp).localeCompare(String(b.timestamp)) || a.id - b.id,
    );

    for (const row of rows)
      for (const field of ["timestamp", "received_at"]) {
        if (row[field] && /^\d{4}-\d\d-\d\d /.test(row[field]))
          row[field] = row[field].replace(" ", "T") + "Z";
      }
    return pair(rows, Date.now(), windowSeconds);
  })().finally(() => pending.delete(db));
  pending.set(db, { id, read });
  return read;
}
function install({
  router,
  readLimiter,
  database,
  telemetry,
  csvCell,
  sendApiError,
  maxExport,
  maxRows,
  defaultRows,
  parseRange,
}) {
  async function handler(req, res) {
    try {
      const q = { ...req.query },
        legacy = req.path !== "/api/explorer";
      const exporting =
        req.path === "/api/boosts/export" || (!!q.format && !legacy);
      if (!legacy && q.range)
        bad("Use explicit from and to dates with time zones");
      if (q.limit && !legacy && Number(q.limit) > maxRows)
        bad("This installation limits pages to " + maxRows + " rows");
      if (legacy) {
        if (!q.from && !q.to && q.range) {
          const { from, to } = parseRange(String(q.range));
          if (from) {
            q.from = from.toISOString();
            q.to = to.toISOString();
          }
        }
        for (const k of ["from", "to"])
          if (q[k]) {
            const d = new Date(q[k]);
            if (!Number.isFinite(d.getTime()))
              bad("Invalid " + k + " timestamp");
            q[k] = d.toISOString();
          }
        if (q.search?.length > 200) bad("search filter is too long");
        if (q.namespace?.length > 253) bad("namespace filter is too long");
        q.limit = String(
          Math.min(Number(q.limit || defaultRows), maxRows, 200),
        );
        if (exporting) q.format = q.format || "csv";
        else delete q.format;
      }
      validate(q);
      if (q.demo === "1" && !demoEnabled) bad("Sample data is disabled", 403);
      const db =
        q.demo === "1" ? await (demo ??= require("./demo").seed()) : database();
      const all = await history(db, q);
      const now = Date.now(),
        result = analyze(all, q, now);
      res.setHeader("X-Total-Count", result.meta.rowCount);
      if (exporting) {
        const { rows, meta } = result;
        if (rows.length > maxExport)
          bad(
            "Export limit is " +
              maxExport +
              " rows. Narrow the filters. No partial file was generated.",
            413,
          );
        res.setHeader("X-Export-Row-Limit", maxExport);
        res.setHeader("X-Export-Generated-At", meta.generatedAt);
        res.setHeader("X-Export-Timezone", "UTC");
        console.info(
          JSON.stringify({
            action: "history_export",
            requestId: req.id,
            count: rows.length,
            format: q.format,
            demo: q.demo === "1",
          }),
        );
        if (q.format === "json")
          return res.json(
            legacy
              ? rows.map((r) =>
                  Object.fromEntries(["id", ...columns].map((k) => [k, r[k]])),
                )
              : result,
          );
        const fields = legacy
          ? columns
          : [
              "id",
              ...columns,
              "received_at",
              "status",
              "duration",
              "cpuSeconds",
              "pairId",
              "notes",
            ];
        const extra = legacy
          ? []
          : ["row_count", "timezone", "generated_at", "filters"];
        const csv = [[...fields, ...extra].join(",")];
        for (const row of rows)
          csv.push(
            [
              ...fields.map((k) => row[k]),
              ...(legacy
                ? []
                : [
                    rows.length,
                    "UTC",
                    meta.generatedAt,
                    JSON.stringify(meta.filters),
                  ]),
            ]
              .map(csvCell)
              .join(","),
          );
        return res
          .attachment("boosts-export.csv")
          .type("text/csv")
          .send(csv.join("\r\n") + "\r\n");
      }
      if (legacy) {
        const s = result.summary;
        if (req.path === "/api/stats/summary")
          return res.json({
            total_events: s.total,
            unique_boosts: s.boostNames,
            unique_pods: s.pods,
            increase_events: s.increases,
            revert_events: s.reverts,
            latest_event:
              s.latest == null ? null : new Date(s.latest).toISOString(),
          });
        const { items, limit, offset } = result;
        res.setHeader("X-Page-Limit", limit);
        res.setHeader("X-Page-Offset", offset);
        return res.json(
          String(q.includeTotal).toLowerCase() === "true"
            ? { items, total: s.total, limit, offset }
            : items,
        );
      }
      const receipt = await db.get(
        "SELECT MAX(received_at) AS last FROM boosts",
      );
      const health =
        q.demo === "1"
          ? { ingester: "Synthetic", source: "Isolated sample" }
          : await source();
      const received =
        receipt.last?.replace(/^(\d{4}-\d\d-\d\d) (.*)$/, "$1T$2Z") || null;
      result.health = {
        ...health,
        database: db.dialect,
        received,
        windowSeconds,
        staleSeconds,
        cluster: process.env.CLUSTER_NAME || null,
        demoEnabled,
        demo: q.demo === "1",
        exportLimit: maxExport,
        ...(q.demo === "1" ? {} : telemetry),
      };
      res.json(result);
    } catch (e) {
      sendApiError(req, res, e, "History query failed");
    }
  }
  router.get(
    [
      "/api/explorer",
      "/api/boosts",
      "/api/stats/summary",
      "/api/boosts/export",
    ],
    readLimiter,
    handler,
  );
}
module.exports = { install, history };
