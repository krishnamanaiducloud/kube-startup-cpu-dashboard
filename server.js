// server.js
const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const path = require("path");

const { createDatabase, positiveInteger } = require("./db");

const app = express();
app.disable("x-powered-by");

// ==== CONFIG ====
const PORT = process.env.PORT || 8080;
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS || "30", 10);
const RETENTION_INTERVAL_HOURS = positiveInteger(
  process.env.RETENTION_INTERVAL_HOURS,
  6
);
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH || process.env.APP_BASE_PATH || "/");
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || "64kb";
const MAX_EXPORT_ROWS = positiveInteger(process.env.MAX_EXPORT_ROWS, 10000);
const CORS_ORIGINS = String(process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

let db;
let server;
let retentionTimer;
let retentionPromise = Promise.resolve();
let shuttingDown = false;
let startPromise;
let stopPromise;

// ==== MIDDLEWARE ====
if (CORS_ORIGINS.length > 0) {
  app.use(cors({ origin: CORS_ORIGINS }));
}
app.use(bodyParser.json({ limit: JSON_BODY_LIMIT }));
app.use((error, req, res, next) => {
  if (error && error.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body too large" });
  }
  if (error && error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON body" });
  }
  return next(error);
});
app.use((req, res, next) => {
  if (BASE_PATH !== "/" && req.path === BASE_PATH) {
    return res.redirect(`${BASE_PATH}/`);
  }
  if (BASE_PATH !== "/" && req.url.startsWith(`${BASE_PATH}/`)) {
    req.url = req.url.slice(BASE_PATH.length) || "/";
  }
  return next();
});
app.use(express.static(path.join(__dirname, "public")));

// ==== HELPERS ====
function normalizeBasePath(value) {
  if (!value || value === "/") return "/";
  return "/" + String(value).trim().replace(/^\/+|\/+$/g, "");
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}

function normalizeEvent(body) {
  return {
    eventUid: firstDefined(body.eventUid, body.event_uid),
    boostName: firstDefined(body.boostName, body.boost_name, body.boost),
    namespace: body.namespace,
    pod: body.pod,
    container: body.container,
    eventType: firstDefined(body.eventType, body.event_type),
    cpuRequestsBefore: firstDefined(body.cpuRequestsBefore, body.cpu_requests_before),
    cpuLimitsBefore: firstDefined(body.cpuLimitsBefore, body.cpu_limits_before),
    cpuRequestsAfter: firstDefined(body.cpuRequestsAfter, body.cpu_requests_after),
    cpuLimitsAfter: firstDefined(body.cpuLimitsAfter, body.cpu_limits_after),
    source: firstDefined(body.source, "kube-startup-cpu-boost"),
    podUid: firstDefined(body.podUid, body.pod_uid),
    nodeName: firstDefined(body.nodeName, body.node_name),
    ownerKind: firstDefined(body.ownerKind, body.owner_kind),
    ownerName: firstDefined(body.ownerName, body.owner_name),
    podPhase: firstDefined(body.podPhase, body.pod_phase),
    image: body.image,
    boostTimestamp: firstDefined(body.boostTimestamp, body.boost_timestamp),
    reason: body.reason,
    timestamp: body.timestamp
  };
}

function parseRange(range) {
  // returns { from: Date|null, to: Date|null }
  const now = new Date();
  const to = now;

  if (!range || range === "all") {
    return { from: null, to: null };
  }

  const m = range.match(/^(\d+)([mhdy])$/); // e.g. 5m, 3h, 7d, 1y
  if (!m) return { from: null, to: null };

  const value = parseInt(m[1], 10);
  const unit = m[2];

  const from = new Date(now);
  if (unit === "m") from.setMinutes(from.getMinutes() - value);
  else if (unit === "h") from.setHours(from.getHours() - value);
  else if (unit === "d") from.setDate(from.getDate() - value);
  else if (unit === "y") from.setFullYear(from.getFullYear() - value);

  return { from, to };
}

function isoOrNull(s) {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function toMillis(cpuStr) {
  if (!cpuStr) return null;
  if (cpuStr.endsWith("m")) {
    return parseInt(cpuStr.slice(0, -1), 10);
  }
  // assume cores (e.g. "1", "2")
  const v = Number(cpuStr);
  if (isNaN(v)) return null;
  return v * 1000;
}

function csvCell(value) {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

// ==== HEALTH ====
// Liveness is process-only so a full volume does not cause a restart loop.
app.get("/health/live", (req, res) => {
  res.json({ ok: true });
});

// Readiness is intentionally cheap; the summary endpoint scans stored data.
app.get("/health/ready", async (req, res) => {
  if (shuttingDown) {
    return res.status(503).json({ ok: false, error: "Shutting down" });
  }

  try {
    if (!(await db.isReady())) {
      return res.status(503).json({ ok: false, error: "Database not ready" });
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error("DB readiness error:", error);
    return res.status(503).json({ ok: false, error: "Database not ready" });
  }
});

// ==== API: ingest events ====
// You POST from your log parser / sidecar here.
app.post("/api/boost-events", async (req, res) => {
  const event = normalizeEvent(req.body || {});
  const {
    boostName,
    namespace,
    pod,
    container,
    eventType,
    cpuRequestsBefore,
    cpuLimitsBefore,
    cpuRequestsAfter,
    cpuLimitsAfter,
    timestamp
  } = event;

  if (!boostName || !namespace || !pod || !container || !eventType) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  if (!["increase", "revert"].includes(eventType)) {
    return res.status(400).json({ error: "eventType must be increase or revert" });
  }

  const ts = timestamp ? new Date(timestamp) : new Date();
  if (isNaN(ts.getTime())) {
    return res.status(400).json({ error: "Invalid timestamp" });
  }

  try {
    const result = await db.insertEvent([
      event.eventUid || null,
      boostName,
      namespace,
      pod,
      container,
      eventType,
      cpuRequestsBefore || null,
      cpuLimitsBefore || null,
      cpuRequestsAfter || null,
      cpuLimitsAfter || null,
      event.source || null,
      event.podUid || null,
      event.nodeName || null,
      event.ownerKind || null,
      event.ownerName || null,
      event.podPhase || null,
      event.image || null,
      event.boostTimestamp || null,
      event.reason || null,
      JSON.stringify(req.body || {}),
      ts.toISOString()
    ]);
    return res.json({
      ok: true,
      id: result.lastID,
      inserted: result.changes > 0
    });
  } catch (error) {
    console.error("DB insert error:", error);
    return res.status(500).json({ error: "DB insert failed" });
  }
});

// ==== API: list events (with filters, search, time range) ====
app.get("/api/boosts", async (req, res) => {
  const {
    range, // e.g. 5m, 1h, 3d
    from: fromStr,
    to: toStr,
    search,
    namespace
  } = req.query;

  let { from, to } = parseRange(range);
  const customFrom = isoOrNull(fromStr);
  const customTo = isoOrNull(toStr);

  if (customFrom) from = customFrom;
  if (customTo) to = customTo;

  const params = [];
  let where = "WHERE 1=1";

  if (from) {
    where += " AND timestamp >= ?";
    params.push(from.toISOString());
  }
  if (to) {
    where += " AND timestamp <= ?";
    params.push(to.toISOString());
  }

  if (namespace) {
    where += " AND namespace = ?";
    params.push(namespace);
  }

  if (search) {
    const like = db.dialect === "postgres" ? "ILIKE" : "LIKE";
    where += ` AND (boost_name ${like} ? OR pod ${like} ? OR container ${like} ? ` +
      `OR event_type ${like} ? OR source ${like} ? OR reason ${like} ? ` +
      `OR owner_name ${like} ? OR image ${like} ?)`;
    const pattern = `%${search}%`;
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const sql = `
    SELECT
      id,
      event_uid,
      boost_name,
      namespace,
      pod,
      container,
      event_type,
      cpu_requests_before,
      cpu_limits_before,
      cpu_requests_after,
      cpu_limits_after,
      source,
      pod_uid,
      node_name,
      owner_kind,
      owner_name,
      pod_phase,
      image,
      boost_timestamp,
      reason,
      timestamp
    FROM boosts
    ${where}
    ORDER BY timestamp DESC
    LIMIT 1000
  `;

  try {
    return res.json(await db.all(sql, params));
  } catch (error) {
    console.error("DB select error:", error);
    return res.status(500).json({ error: "DB select failed" });
  }
});

// ==== API: summary stats ====
app.get("/api/stats/summary", async (req, res) => {
  const { range, from: fromStr, to: toStr, namespace } = req.query;

  let { from, to } = parseRange(range);
  const customFrom = isoOrNull(fromStr);
  const customTo = isoOrNull(toStr);

  if (customFrom) from = customFrom;
  if (customTo) to = customTo;

  const params = [];
  let where = "WHERE 1=1";

  if (from) {
    where += " AND timestamp >= ?";
    params.push(from.toISOString());
  }
  if (to) {
    where += " AND timestamp <= ?";
    params.push(to.toISOString());
  }
  if (namespace) {
    where += " AND namespace = ?";
    params.push(namespace);
  }

  const sql = `
    SELECT
      COUNT(*) AS total_events,
      COUNT(DISTINCT boost_name) AS unique_boosts,
      COUNT(DISTINCT pod) AS unique_pods,
      COALESCE(SUM(CASE WHEN event_type = 'increase' THEN 1 ELSE 0 END), 0) AS increase_events,
      COALESCE(SUM(CASE WHEN event_type = 'revert' THEN 1 ELSE 0 END), 0) AS revert_events,
      MAX(timestamp) AS latest_event
    FROM boosts
    ${where}
  `;

  try {
    const row = await db.get(sql, params);
    return res.json(row || {
      total_events: 0,
      unique_boosts: 0,
      unique_pods: 0,
      increase_events: 0,
      revert_events: 0,
      latest_event: null
    });
  } catch (error) {
    console.error("DB summary error:", error);
    return res.status(500).json({ error: "DB summary failed" });
  }
});

app.get("/api/meta/namespaces", async (req, res) => {
  try {
    const rows = await db.all(
      "SELECT DISTINCT namespace FROM boosts WHERE namespace IS NOT NULL ORDER BY namespace ASC"
    );
    return res.json(rows.map((row) => row.namespace));
  } catch (error) {
    console.error("DB namespaces error:", error);
    return res.status(500).json({ error: "DB namespaces failed" });
  }
});

// ==== API: export ====
app.get("/api/boosts/export", async (req, res) => {
  const { format = "csv" } = req.query;
  const { range, from: fromStr, to: toStr, search, namespace } = req.query;

  let { from, to } = parseRange(range);
  const customFrom = isoOrNull(fromStr);
  const customTo = isoOrNull(toStr);

  if (customFrom) from = customFrom;
  if (customTo) to = customTo;

  const params = [];
  let where = "WHERE 1=1";

  if (from) {
    where += " AND timestamp >= ?";
    params.push(from.toISOString());
  }
  if (to) {
    where += " AND timestamp <= ?";
    params.push(to.toISOString());
  }

  if (namespace) {
    where += " AND namespace = ?";
    params.push(namespace);
  }

  if (search) {
    const like = db.dialect === "postgres" ? "ILIKE" : "LIKE";
    where += ` AND (boost_name ${like} ? OR pod ${like} ? OR container ${like} ? ` +
      `OR event_type ${like} ? OR source ${like} ? OR reason ${like} ? ` +
      `OR owner_name ${like} ? OR image ${like} ?)`;
    const pattern = `%${search}%`;
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const sql = `
    SELECT
      event_uid,
      boost_name,
      namespace,
      pod,
      container,
      event_type,
      cpu_requests_before,
      cpu_limits_before,
      cpu_requests_after,
      cpu_limits_after,
      source,
      pod_uid,
      node_name,
      owner_kind,
      owner_name,
      pod_phase,
      image,
      boost_timestamp,
      reason,
      timestamp
    FROM boosts
    ${where}
    ORDER BY timestamp DESC
    LIMIT ?
  `;
  params.push(MAX_EXPORT_ROWS);

  let rows;
  try {
    rows = await db.all(sql, params);
  } catch (error) {
    console.error("DB export error:", error);
    return res.status(500).json({ error: "DB export failed" });
  }

  if (format === "json") {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Export-Row-Limit", String(MAX_EXPORT_ROWS));
    return res.send(JSON.stringify(rows, null, 2));
  }

  // CSV
  res.setHeader("Content-Type", "text/csv");
  res.setHeader(
    "Content-Disposition",
    "attachment; filename=boosts-export.csv"
  );
  res.setHeader("X-Export-Row-Limit", String(MAX_EXPORT_ROWS));

  const header = [
      "event_uid",
      "boost_name",
      "namespace",
      "pod",
      "container",
      "event_type",
      "cpu_requests_before",
      "cpu_limits_before",
      "cpu_requests_after",
      "cpu_limits_after",
      "source",
      "pod_uid",
      "node_name",
      "owner_kind",
      "owner_name",
      "pod_phase",
      "image",
      "boost_timestamp",
      "reason",
      "timestamp"
  ];

  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
        [
          r.event_uid || "",
          r.boost_name,
          r.namespace,
          r.pod,
          r.container,
          r.event_type,
          r.cpu_requests_before || "",
          r.cpu_limits_before || "",
          r.cpu_requests_after || "",
          r.cpu_limits_after || "",
          r.source || "",
          r.pod_uid || "",
          r.node_name || "",
          r.owner_kind || "",
          r.owner_name || "",
          r.pod_phase || "",
          r.image || "",
          r.boost_timestamp || "",
          r.reason || "",
          r.timestamp
        ]
          .map(csvCell)
          .join(",")
    );
  }
  return res.send(lines.join("\n"));
});

// ==== RETENTION JOB ====
async function runRetention() {
  if (!RETENTION_DAYS || RETENTION_DAYS <= 0) {
    console.log("Retention disabled (RETENTION_DAYS <= 0)");
    return;
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);

  console.log(
    `[Retention] Deleting events older than ${cutoff.toISOString()} (RETENTION_DAYS=${RETENTION_DAYS})`
  );

  try {
    const result = await db.runRetention(cutoff.toISOString());
    if (result.skipped) {
      console.log("[Retention] Another dashboard replica owns this retention run");
      return;
    }
    console.log(`[Retention] Deleted ${result.changes} old rows from boosts table`);
  } catch (error) {
    console.error("[Retention] Error deleting old rows:", error);
  }
}

function scheduleRetention() {
  retentionPromise = retentionPromise.then(runRetention, runRetention);
  return retentionPromise;
}

// ==== START SERVER ====
async function startInternal({ database, port = PORT } = {}) {
  db = database || createDatabase();
  await db.migrate();
  if (shuttingDown) {
    throw new Error("Dashboard startup cancelled during database migration");
  }

  if (db.dialect === "sqlite") {
    console.log(
      `Database backend=sqlite version=${db.engineVersion} ` +
        `path=${db.filename} tempDir=${db.temporaryDirectory}`
    );
  } else {
    console.log("Database backend=postgres (pooled connections)");
  }

  server = await new Promise((resolve, reject) => {
    const listener = app.listen(port, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(listener);
    });
    listener.once("error", reject);
  });
  if (shuttingDown) {
    throw new Error("Dashboard startup cancelled before becoming ready");
  }

  const address = server.address();
  const listeningPort = address && typeof address === "object" ? address.port : port;
  console.log(
    `Startup CPU Boost Dashboard listening on port ${listeningPort} ` +
      `basePath=${BASE_PATH}`
  );

  void scheduleRetention();
  retentionTimer = setInterval(
    () => void scheduleRetention(),
    RETENTION_INTERVAL_HOURS * 60 * 60 * 1000
  );
  return server;
}

function start(options = {}) {
  if (startPromise) return startPromise;
  shuttingDown = false;
  retentionPromise = Promise.resolve();
  startPromise = startInternal(options);
  return startPromise;
}

async function stopInternal() {
  shuttingDown = true;
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = undefined;

  if (startPromise) {
    try {
      await startPromise;
    } catch {
      // Startup failures are handled by the startup caller; continue cleanup.
    }
  }

  const listener = server;
  server = undefined;
  if (listener && listener.listening) {
    await new Promise((resolve, reject) => {
      listener.close((error) => (error ? reject(error) : resolve()));
    });
  }

  await retentionPromise;

  const database = db;
  db = undefined;
  if (database) await database.close();
}

function stop() {
  if (stopPromise) return stopPromise;
  stopPromise = stopInternal().finally(() => {
    startPromise = undefined;
    stopPromise = undefined;
  });
  return stopPromise;
}

function shutdown(signal) {
  if (shuttingDown) return;
  console.log(`${signal} received; draining HTTP requests and closing the database`);

  const forcedExit = setTimeout(() => {
    console.error("Graceful shutdown timed out");
    process.exit(1);
  }, 25000);
  forcedExit.unref();

  stop()
    .then(() => {
      clearTimeout(forcedExit);
      console.log("Shutdown complete");
      process.exit(0);
    })
    .catch((error) => {
      console.error("Database close error:", error);
      process.exit(1);
    });
}

if (require.main === module) {
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  start().catch(async (error) => {
    if (shuttingDown) return;
    console.error("Failed to start dashboard:", error);
    try {
      if (db) await db.close();
    } catch (closeError) {
      console.error("Database close after startup failure failed:", closeError);
    }
    process.exit(1);
  });
}

module.exports = {
  app,
  csvCell,
  firstDefined,
  isoOrNull,
  normalizeBasePath,
  normalizeEvent,
  parseRange,
  runRetention,
  start,
  stop,
  toMillis
};

