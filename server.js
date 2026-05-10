// server.js
const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const sqlite3 = require("sqlite3").verbose();

const app = express();

// ==== CONFIG ====
const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || "/data";
const DB_PATH = path.join(DATA_DIR, "boost-metrics.db");
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS || "30", 10);
const RETENTION_INTERVAL_HOURS = parseInt(
  process.env.RETENTION_INTERVAL_HOURS || "6",
  10
);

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
      cpu_requests_before TEXT,
      cpu_limits_before TEXT,
      cpu_requests_after TEXT,
      cpu_limits_after TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );`
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_boosts_time ON boosts(timestamp);`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_boosts_boostname ON boosts(boost_name);`
  );
});

// ==== MIDDLEWARE ====
app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, "public")));

// ==== HELPERS ====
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
  } = req.body || {};

  if (!boostName || !namespace || !pod || !container || !eventType) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  const ts = timestamp ? new Date(timestamp) : new Date();
  if (isNaN(ts.getTime())) {
    return res.status(400).json({ error: "Invalid timestamp" });
  }

  const sql = `
    INSERT INTO boosts (
      boost_name, namespace, pod, container, event_type,
      cpu_requests_before, cpu_limits_before,
      cpu_requests_after, cpu_limits_after,
      timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  db.run(
    sql,
    [
      boostName,
      namespace,
      pod,
      container,
      eventType,
      cpuRequestsBefore || null,
      cpuLimitsBefore || null,
      cpuRequestsAfter || null,
      cpuLimitsAfter || null,
      ts.toISOString()
    ],
    function (err) {
      if (err) {
        console.error("DB insert error:", err);
        return res.status(500).json({ error: "DB insert failed" });
      }
      res.json({ ok: true, id: this.lastID });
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
      " AND (boost_name LIKE ? OR pod LIKE ? OR container LIKE ? OR event_type LIKE ?)";
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }

  const sql = `
    SELECT
      id,
      boost_name,
      namespace,
      pod,
      container,
      event_type,
      cpu_requests_before,
      cpu_limits_before,
      cpu_requests_after,
      cpu_limits_after,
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
      COUNT(DISTINCT pod) AS unique_pods
    FROM boosts
    ${where}
  `;

  db.get(sql, params, (err, row) => {
    if (err) {
      console.error("DB summary error:", err);
      return res.status(500).json({ error: "DB summary failed" });
    }
    res.json(row || { total_events: 0, unique_boosts: 0, unique_pods: 0 });
  });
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
      " AND (boost_name LIKE ? OR pod LIKE ? OR container LIKE ? OR event_type LIKE ?)";
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }

  const sql = `
    SELECT
      boost_name,
      namespace,
      pod,
      container,
      event_type,
      cpu_requests_before,
      cpu_limits_before,
      cpu_requests_after,
      cpu_limits_after,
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
      "boost_name",
      "namespace",
      "pod",
      "container",
      "event_type",
      "cpu_requests_before",
      "cpu_limits_before",
      "cpu_requests_after",
      "cpu_limits_after",
      "timestamp"
    ];

    const lines = [header.join(",")];
    for (const r of rows) {
      lines.push(
        [
          r.boost_name,
          r.namespace,
          r.pod,
          r.container,
          r.event_type,
          r.cpu_requests_before || "",
          r.cpu_limits_before || "",
          r.cpu_requests_after || "",
          r.cpu_limits_after || "",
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
  console.log(`Startup CPU Boost Dashboard listening on port ${PORT}`);
});

