// server.js
const express = require("express");
const cors = require("cors");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("path");
const helmet = require("helmet");
const { ipKeyGenerator, rateLimit } = require("express-rate-limit");

const { createDatabase, positiveInteger } = require("./db");

const app = express();
app.disable("x-powered-by");
app.enable("strict routing");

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
const MAX_API_ROWS = positiveInteger(process.env.MAX_API_ROWS, 200);
const DEFAULT_API_ROWS = Math.min(
  positiveInteger(process.env.DEFAULT_API_ROWS, 100),
  MAX_API_ROWS
);
const RATE_LIMIT_WINDOW_MS = positiveInteger(process.env.RATE_LIMIT_WINDOW_MS, 60000);
const READ_RATE_LIMIT_MAX = positiveInteger(process.env.READ_RATE_LIMIT_MAX, 600);
// The ingester can legitimately emit a burst when attaching to an existing pod.
// Keep this bounded, but deliberately much higher than the browser API budget.
const INGEST_RATE_LIMIT_MAX = positiveInteger(process.env.INGEST_RATE_LIMIT_MAX, 12000);
const UI_REFRESH_INTERVAL_MS = Math.max(
  5000,
  positiveInteger(process.env.UI_REFRESH_INTERVAL_MS, 30000)
);
const TRUST_PROXY_HOPS = nonNegativeInteger(process.env.TRUST_PROXY_HOPS, 0);
const CORS_ORIGINS = String(process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const PUBLIC_DIRECTORY = path.join(__dirname, "public");
const INDEX_TEMPLATE = fs.readFileSync(path.join(PUBLIC_DIRECTORY, "index.html"), "utf8");

let db;
let server;
let retentionTimer;
let retentionPromise = Promise.resolve();
let shuttingDown = false;
let startPromise;
let stopPromise;

// ==== MIDDLEWARE ====
if (TRUST_PROXY_HOPS > 0) {
  app.set("trust proxy", TRUST_PROXY_HOPS);
}

app.use((req, res, next) => {
  const supplied = String(req.get("x-request-id") || "");
  const requestId = /^[A-Za-z0-9._:-]{1,128}$/.test(supplied)
    ? supplied
    : crypto.randomUUID();
  req.id = requestId;
  res.locals.requestId = requestId;
  res.setHeader("X-Request-ID", requestId);
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()");
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      imgSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: "no-referrer" }
}));

if (CORS_ORIGINS.length > 0) {
  app.use(cors({
    origin: CORS_ORIGINS,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Accept", "Content-Type", "X-Request-ID"],
    exposedHeaders: [
      "RateLimit",
      "RateLimit-Policy",
      "X-Page-Limit",
      "X-Page-Offset",
      "X-Request-ID",
      "X-Total-Count"
    ]
  }));
}
app.use(express.json({ limit: JSON_BODY_LIMIT, type: "application/json" }));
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
  const started = process.hrtime.bigint();
  res.once("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(JSON.stringify({
      level: "info",
      message: "http_request",
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split("?")[0],
      status: res.statusCode,
      durationMs: Number(durationMs.toFixed(2))
    }));
  });
  next();
});

const readLimiter = createRateLimiter(READ_RATE_LIMIT_MAX, "Browser API rate limit exceeded");
const ingestLimiter = createRateLimiter(
  INGEST_RATE_LIMIT_MAX,
  "Ingestion rate limit exceeded; retry with backoff"
);
const router = express.Router();

router.use((req, res, next) => {
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});
router.get(["/index.html", "/index-backup.html"], (req, res) => {
  res.redirect(308, BASE_PATH === "/" ? "/" : `${BASE_PATH}/`);
});
router.use(express.static(PUBLIC_DIRECTORY, {
  index: false,
  maxAge: "1h",
  etag: true,
  fallthrough: true
}));

// ==== HELPERS ====
function normalizeBasePath(value) {
  const normalized = !value || String(value).trim() === "/"
    ? "/"
    : "/" + String(value).trim().replace(/^\/+|\/+$/g, "");
  if (
    normalized.includes("\\") ||
    normalized.includes("//") ||
    !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/.test(normalized) ||
    normalized.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid BASE_PATH: ${value}`);
  }
  return normalized;
}

function nonNegativeInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function boundedInteger(value, fallback, maximum) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return Math.min(parsed, maximum);
}

function renderIndex(basePath = BASE_PATH) {
  basePath = normalizeBasePath(basePath);
  const baseHref = basePath === "/" ? "/" : `${basePath}/`;
  return INDEX_TEMPLATE
    .replaceAll("__APP_BASE_PATH__", basePath)
    .replaceAll("__APP_BASE_HREF__", baseHref)
    .replaceAll("__APP_REFRESH_INTERVAL_MS__", String(UI_REFRESH_INTERVAL_MS));
}

function createRateLimiter(max, message) {
  return rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: max,
    // Use Express's resolved client address explicitly. This preserves the
    // configured trust-proxy boundary while avoiding header-validation noise
    // when an upstream proxy supplies Forwarded headers that are not trusted.
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({
      error: message,
      requestId: req.id
    })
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

function csvCell(value) {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function buildEventFilter(query = {}) {
  const hasCustomRange = Boolean(query.from || query.to);
  let { from, to } = parseRange(hasCustomRange ? "all" : query.range);
  const customFrom = isoOrNull(query.from);
  const customTo = isoOrNull(query.to);

  if (query.from && !customFrom) {
    throw Object.assign(new Error("Invalid from timestamp"), { statusCode: 400 });
  }
  if (query.to && !customTo) {
    throw Object.assign(new Error("Invalid to timestamp"), { statusCode: 400 });
  }
  if (customFrom) from = customFrom;
  if (customTo) to = customTo;
  if (from && to && from > to) {
    throw Object.assign(new Error("from must be earlier than to"), { statusCode: 400 });
  }

  const params = [];
  const clauses = ["1=1"];
  if (from) {
    clauses.push("timestamp >= ?");
    params.push(from.toISOString());
  }
  if (to) {
    clauses.push("timestamp <= ?");
    params.push(to.toISOString());
  }

  const namespace = String(query.namespace || "").trim();
  if (namespace) {
    if (namespace.length > 253) {
      throw Object.assign(new Error("namespace filter is too long"), { statusCode: 400 });
    }
    clauses.push("namespace = ?");
    params.push(namespace);
  }

  const search = String(query.search || "").trim();
  if (search) {
    if (search.length > 200) {
      throw Object.assign(new Error("search filter is too long"), { statusCode: 400 });
    }
    const like = db.dialect === "postgres" ? "ILIKE" : "LIKE";
    const columns = [
      "boost_name",
      "pod",
      "container",
      "event_type",
      "source",
      "reason",
      "owner_name",
      "image"
    ];
    clauses.push(`(${columns.map((column) => `${column} ${like} ? ESCAPE '\\'`).join(" OR ")})`);
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    params.push(...columns.map(() => pattern));
  }

  return { where: `WHERE ${clauses.join(" AND ")}`, params };
}

function sendApiError(req, res, error, fallback) {
  const status = error.statusCode || 500;
  if (status >= 500) console.error(`${fallback}:`, error);
  return res.status(status).json({
    error: status >= 500 ? fallback : error.message,
    requestId: req.id
  });
}

// ==== HEALTH ====
// Liveness is process-only so a full volume does not cause a restart loop.
router.get("/health/live", (req, res) => {
  res.json({ ok: true });
});

// Readiness is intentionally cheap; the summary endpoint scans stored data.
router.get("/health/ready", async (req, res) => {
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
async function ingestBoostEvent(req, res) {
  const event = normalizeEvent(req.body || {});
  let {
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
    if (eventType === "revert") {
      const increase = await db.get(
        `SELECT cpu_requests_before, cpu_limits_before,
                cpu_requests_after, cpu_limits_after,
                source, pod_uid, node_name, owner_kind, owner_name,
                pod_phase, image, boost_timestamp
           FROM boosts
          WHERE namespace = ? AND pod = ? AND container = ?
            AND event_type = 'increase' AND timestamp <= ?
          ORDER BY timestamp DESC, id DESC
          LIMIT 1`,
        [namespace, pod, container, ts.toISOString()]
      );
      if (increase) {
        cpuRequestsBefore ||= increase.cpu_requests_after;
        cpuLimitsBefore ||= increase.cpu_limits_after;
        cpuRequestsAfter ||= increase.cpu_requests_before;
        cpuLimitsAfter ||= increase.cpu_limits_before;
        event.source ||= increase.source;
        event.podUid ||= increase.pod_uid;
        event.nodeName ||= increase.node_name;
        event.ownerKind ||= increase.owner_kind;
        event.ownerName ||= increase.owner_name;
        event.podPhase ||= increase.pod_phase;
        event.image ||= increase.image;
        event.boostTimestamp ||= increase.boost_timestamp;
      }
    }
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
}
router.post("/api/boost-events", ingestLimiter, ingestBoostEvent);

// ==== API: list events (with filters, search, time range) ====
router.get("/api/boosts", readLimiter, async (req, res) => {
  try {
    const { where, params } = buildEventFilter(req.query);
    const limit = Math.max(
      1,
      boundedInteger(req.query.limit, DEFAULT_API_ROWS, MAX_API_ROWS)
    );
    const offset = boundedInteger(req.query.offset, 0, 1000000);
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
    LIMIT ? OFFSET ?
  `;
    const [rows, countRow] = await Promise.all([
      db.all(sql, [...params, limit, offset]),
      db.get(`SELECT COUNT(*) AS total FROM boosts ${where}`, params)
    ]);
    const total = Number(countRow?.total || 0);
    res.setHeader("X-Total-Count", String(total));
    res.setHeader("X-Page-Limit", String(limit));
    res.setHeader("X-Page-Offset", String(offset));
    if (String(req.query.includeTotal).toLowerCase() === "true") {
      return res.json({ items: rows, total, limit, offset });
    }
    return res.json(rows);
  } catch (error) {
    return sendApiError(req, res, error, "DB select failed");
  }
});

// ==== API: summary stats ====
router.get("/api/stats/summary", readLimiter, async (req, res) => {
  try {
    const { where, params } = buildEventFilter(req.query);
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
    return sendApiError(req, res, error, "DB summary failed");
  }
});

router.get("/api/meta/namespaces", readLimiter, async (req, res) => {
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
router.get("/api/boosts/export", readLimiter, async (req, res) => {
  const { format = "csv" } = req.query;
  let filter;
  try {
    filter = buildEventFilter(req.query);
  } catch (error) {
    return sendApiError(req, res, error, "DB export failed");
  }
  const { where, params } = filter;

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

router.get("/", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(renderIndex());
});

router.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "API endpoint not found", requestId: req.id });
  }
  return res.status(404).type("text").send("Not found");
});

if (BASE_PATH !== "/") {
  app.get(BASE_PATH, (req, res) => res.redirect(308, `${BASE_PATH}/`));
  // Backward-compatible internal aliases keep existing probes and log-ingester
  // configuration working while browser/API traffic uses BASE_PATH.
  app.get("/health/live", (req, res, next) => router.handle(req, res, next));
  app.get("/health/ready", (req, res, next) => router.handle(req, res, next));
  app.post("/api/boost-events", ingestLimiter, ingestBoostEvent);
}
app.use(BASE_PATH, router);

app.use((req, res) => {
  res.status(404).json({
    error: BASE_PATH === "/"
      ? "Not found"
      : `Not found; dashboard is served at ${BASE_PATH}/`,
    requestId: req.id
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error("Unhandled HTTP error:", error);
  return res.status(500).json({ error: "Internal server error", requestId: req.id });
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
  boundedInteger,
  buildEventFilter,
  csvCell,
  firstDefined,
  isoOrNull,
  nonNegativeInteger,
  normalizeBasePath,
  normalizeEvent,
  parseRange,
  renderIndex,
  runRetention,
  start,
  stop,
  toMillis
};

