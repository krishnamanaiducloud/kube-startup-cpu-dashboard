// server.js
const express = require("express");
const cors = require("cors");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("path");
const helmet = require("helmet");
const { ipKeyGenerator, rateLimit } = require("express-rate-limit");

const { createDatabase, positiveInteger } = require("./db");
const { firstDefined, normalizeEvent, hasRequiredFields, eventTypes } = require("../../internal/events/events.generated");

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
      path: req.route?.path || "unmatched",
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
  if (/^(?:\s*[=+\-@]|[\t\r\n])/.test(text)) {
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
  if (status >= 500) console.error(fallback,req.id,error.code||"db");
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
    console.error("DB readiness error",req.id);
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

  if (!hasRequiredFields(event)) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  if (!eventTypes.includes(eventType)) {
    return res.status(400).json({ error: "eventType must be increase or revert" });
  }

  const ts = timestamp ? new Date(timestamp) : new Date();
  if (isNaN(ts.getTime())) {
    return res.status(400).json({ error: "Invalid timestamp" });
  }

  const inferred = eventType==="revert" && !(cpuRequestsBefore && cpuRequestsAfter && cpuLimitsBefore && cpuLimitsAfter);
  try {
    if (eventType === "revert") {
      const increase = await db.get(
        `SELECT event_type, cpu_requests_before, cpu_limits_before,
                cpu_requests_after, cpu_limits_after,
                source, pod_uid, node_name, owner_kind, owner_name,
                pod_phase, image, boost_timestamp
           FROM boosts
          WHERE namespace = ? AND pod = ? AND container = ?
            AND boost_name = ? AND timestamp <= ?
          ORDER BY timestamp DESC, id DESC
          LIMIT 1`,
        [namespace, pod, container, boostName, ts.toISOString()]
      );
      if (increase?.event_type==="increase" && (!event.podUid || !increase.pod_uid || event.podUid===increase.pod_uid)) {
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
    ],inferred);
    if(!result.changes) telemetry.duplicates++;
    return res.json({
      ok: true,
      id: result.lastID,
      inserted: result.changes > 0
    });
  } catch (error) {
    telemetry.writeErrors++; console.error("DB insert error",req.id);
    return res.status(500).json({ error: "DB insert failed" });
  }
}
router.post("/api/boost-events", ingestLimiter, ingestBoostEvent);
const telemetry={duplicates:0,writeErrors:0};
require("./db/explorer").install({router, readLimiter, database:()=>db, telemetry, csvCell, sendApiError, parseRange, maxExport:MAX_EXPORT_ROWS, maxRows:MAX_API_ROWS, defaultRows:DEFAULT_API_ROWS});

router.get("/api/meta/namespaces", readLimiter, async (req, res) => {
  try {
    const rows = await db.all(
      "SELECT DISTINCT namespace FROM boosts WHERE namespace IS NOT NULL ORDER BY namespace ASC"
    );
    return res.json(rows.map((row) => row.namespace));
  } catch (error) {
    console.error("DB namespaces error",req.id);
    return res.status(500).json({ error: "DB namespaces failed" });
  }
});

// ==== API: export ====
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
  console.error("Unhandled HTTP error",req.id);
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
    `Kube Startup CPU Dashboard listening on port ${listeningPort} ` +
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

