// server.js
const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const sqlite3 = require("sqlite3").verbose();

const app = express();
app.disable("x-powered-by");

// ==== CONFIG ====
const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || "/data";
const DB_PATH = path.join(DATA_DIR, "boost-metrics.db");
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS || "30", 10);
const RETENTION_INTERVAL_HOURS = parseInt(
  process.env.RETENTION_INTERVAL_HOURS || "6",
  10
);
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH || process.env.APP_BASE_PATH || "/");

// Ensure data dir exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ==== DB INIT ====
const db = new sqlite3.Database(DB_PATH);

db.serialize(() => {
  db.run(
    `CREATE TABLE IF NOT EXISTS boosts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      boost_name TEXT,
      namespace TEXT,
      pod TEXT,
      container TEXT,
      event_type TEXT, -- "increase" | "revert"
      event_uid TEXT,
      cpu_requests_before TEXT,
      cpu_limits_before TEXT,
      cpu_requests_after TEXT,
      cpu_limits_after TEXT,
      source TEXT,
      pod_uid TEXT,
      node_name TEXT,
      owner_kind TEXT,
      owner_name TEXT,
      pod_phase TEXT,
      image TEXT,
      boost_timestamp TEXT,
      reason TEXT,
      raw_event TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );`
  );
  ensureColumn("event_uid", "TEXT");
  ensureColumn("source", "TEXT");
  ensureColumn("pod_uid", "TEXT");
  ensureColumn("node_name", "TEXT");
  ensureColumn("owner_kind", "TEXT");
  ensureColumn("owner_name", "TEXT");
  ensureColumn("pod_phase", "TEXT");
  ensureColumn("image", "TEXT");
  ensureColumn("boost_timestamp", "TEXT");
  ensureColumn("reason", "TEXT");
  ensureColumn("raw_event", "TEXT");
  db.run(`CREATE INDEX IF NOT EXISTS idx_boosts_time ON boosts(timestamp);`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_boosts_boostname ON boosts(boost_name);`
  );
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_boosts_event_uid ON boosts(event_uid) WHERE event_uid IS NOT NULL;`
  );
});

// ==== MIDDLEWARE ====
app.use(cors());
app.use(bodyParser.json());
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

function ensureColumn(name, type) {
  db.run(`ALTER TABLE boosts ADD COLUMN ${name} ${type}`, (err) => {
    if (err && !/duplicate column name/i.test(err.message)) {
      console.error(`DB migration error for column ${name}:`, err);
    }
  });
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

// ==== API: ingest events ====
// You POST from your log parser / sidecar here.
app.post("/api/boost-events", (req, res) => {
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

  const sql = `
    INSERT OR IGNORE INTO boosts (
      event_uid, boost_name, namespace, pod, container, event_type,
      cpu_requests_before, cpu_limits_before,
      cpu_requests_after, cpu_limits_after,
      source, pod_uid, node_name, owner_kind, owner_name, pod_phase, image,
      boost_timestamp, reason, raw_event,
      timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  db.run(
    sql,
    [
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
    ],
    function (err) {
      if (err) {
        console.error("DB insert error:", err);
        return res.status(500).json({ error: "DB insert failed" });
      }
      res.json({ ok: true, id: this.lastID, inserted: this.changes > 0 });
    }
  );
});

// ==== API: list events (with filters, search, time range) ====
app.get("/api/boosts", (req, res) => {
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
    where +=
      " AND (boost_name LIKE ? OR pod LIKE ? OR container LIKE ? OR event_type LIKE ? OR source LIKE ? OR reason LIKE ? OR owner_name LIKE ? OR image LIKE ?)";
    const like = `%${search}%`;
    params.push(like, like, like, like, like, like, like, like);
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

  db.all(sql, params, (err, rows) => {
    if (err) {
      console.error("DB select error:", err);
      return res.status(500).json({ error: "DB select failed" });
    }
    res.json(rows);
  });
});

// ==== API: summary stats ====
app.get("/api/stats/summary", (req, res) => {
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

  db.get(sql, params, (err, row) => {
    if (err) {
      console.error("DB summary error:", err);
      return res.status(500).json({ error: "DB summary failed" });
    }
    res.json(row || {
      total_events: 0,
      unique_boosts: 0,
      unique_pods: 0,
      increase_events: 0,
      revert_events: 0,
      latest_event: null
    });
  });
});

app.get("/api/meta/namespaces", (req, res) => {
  db.all(
    `SELECT DISTINCT namespace FROM boosts WHERE namespace IS NOT NULL ORDER BY namespace ASC`,
    [],
    (err, rows) => {
      if (err) {
        console.error("DB namespaces error:", err);
        return res.status(500).json({ error: "DB namespaces failed" });
      }
      res.json(rows.map((row) => row.namespace));
    }
  );
});

// ==== API: export ====
app.get("/api/boosts/export", (req, res) => {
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
    where +=
      " AND (boost_name LIKE ? OR pod LIKE ? OR container LIKE ? OR event_type LIKE ? OR source LIKE ? OR reason LIKE ? OR owner_name LIKE ? OR image LIKE ?)";
    const like = `%${search}%`;
    params.push(like, like, like, like, like, like, like, like);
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
  `;

  db.all(sql, params, (err, rows) => {
    if (err) {
      console.error("DB export error:", err);
      return res.status(500).json({ error: "DB export failed" });
    }

    if (format === "json") {
      res.setHeader("Content-Type", "application/json");
      return res.send(JSON.stringify(rows, null, 2));
    }

    // CSV
    res.setHeader("Content-Type", "text/csv");
    res.setHeader(
      "Content-Disposition",
      "attachment; filename=boosts-export.csv"
    );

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
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(",")
      );
    }
    res.send(lines.join("\n"));
  });
});

// ==== RETENTION JOB (hybrid) ====
function runRetention() {
  if (!RETENTION_DAYS || RETENTION_DAYS <= 0) {
    console.log("Retention disabled (RETENTION_DAYS <= 0)");
    return;
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);

  console.log(
    `[Retention] Deleting events older than ${cutoff.toISOString()} (RETENTION_DAYS=${RETENTION_DAYS})`
  );

  db.run(
    `DELETE FROM boosts WHERE timestamp < ?`,
    [cutoff.toISOString()],
    function (err) {
      if (err) {
        console.error("[Retention] Error deleting old rows:", err);
      } else {
        console.log(
          `[Retention] Deleted ${this.changes} old rows from boosts table`
        );
      }
    }
  );
}

// run once at startup, then every RETENTION_INTERVAL_HOURS
runRetention();
setInterval(
  runRetention,
  RETENTION_INTERVAL_HOURS * 60 * 60 * 1000
);

// ==== START SERVER ====
app.listen(PORT, () => {
  console.log(`Startup CPU Boost Dashboard listening on port ${PORT} basePath=${BASE_PATH}`);
});

