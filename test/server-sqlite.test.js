const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { SQLiteDatabase } = require("../db/sqlite");
const { csvCell, normalizeBasePath, renderIndex, start, stop } = require("../server");

test("HTTP API keeps its JSON contract in SQLite mode", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "boost-dashboard-http-"));
  const database = new SQLiteDatabase({
    filename: path.join(directory, "boost-metrics.db"),
    temporaryDirectory: path.join(directory, "tmp")
  });
  const listener = await start({ database, port: 0 });
  const { port } = listener.address();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await stop();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const health = await fetch(`${base}/health/ready`, {
    headers: { "X-Request-ID": "dashboard-test-request" }
  });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get("x-request-id"), "dashboard-test-request");
  assert.equal(health.headers.get("x-powered-by"), null);
  assert.match(health.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    health.headers.get("permissions-policy"),
    "camera=(), geolocation=(), microphone=(), payment=(), usb=()"
  );

  const validationErrors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => validationErrors.push(args);
  try {
    const proxied = await fetch(`${base}/api/boosts`, {
      headers: {
        Forwarded: "for=192.0.2.10;proto=https",
        "X-Forwarded-For": "192.0.2.10"
      }
    });
    assert.equal(proxied.status, 200);
  } finally {
    console.error = originalConsoleError;
  }
  assert.deepEqual(validationErrors, []);

  const index = await fetch(`${base}/`);
  const indexHtml = await index.text();
  assert.equal(index.status, 200);
  assert.match(indexHtml, /name="app-base-path" content="\/"/);
  assert.match(indexHtml, /href="\/styles\.css"/);
  assert.doesNotMatch(indexHtml, /__APP_/);

  const timestamp = new Date().toISOString();
  const payload = {
    eventUid: "http-event-1",
    boostName: "Example-Boost",
    namespace: "default",
    pod: "example-pod",
    container: "app",
    eventType: "increase",
    cpuRequestsBefore: "100m",
    cpuRequestsAfter: "500m",
    timestamp
  };
  const post = () =>
    fetch(`${base}/api/boost-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

  const inserted = await post();
  assert.equal(inserted.status, 200);
  assert.match(inserted.headers.get("ratelimit-policy"), /12000/);
  assert.deepEqual(await inserted.json(), { ok: true, id: 1, inserted: true });

  const duplicate = await post();
  assert.equal(duplicate.status, 200);
  const duplicateBody = await duplicate.json();
  assert.equal(duplicateBody.ok, true);
  assert.equal(duplicateBody.inserted, false);
  assert.equal(Object.hasOwn(duplicateBody, "id"), true);

  const events = await (await fetch(`${base}/api/boosts?search=example-boost`)).json();
  assert.equal(events.length, 1);
  assert.equal(events[0].event_uid, "http-event-1");

  const revertTimestamp = new Date(Date.now() + 1000).toISOString();
  const reverted = await fetch(`${base}/api/boost-events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      eventUid: "http-event-2",
      boostName: payload.boostName,
      namespace: payload.namespace,
      pod: payload.pod,
      container: payload.container,
      eventType: "revert",
      timestamp: revertTimestamp
    })
  });
  assert.equal(reverted.status, 200);
  const correlatedEvents = await (await fetch(`${base}/api/boosts?search=example-boost`)).json();
  const correlated = correlatedEvents.find((event) => event.event_type === "revert");
  assert.ok(correlated);
  assert.equal(correlated.cpu_requests_before, "500m");
  assert.equal(correlated.cpu_requests_after, "100m");

  const eventPageResponse = await fetch(
    `${base}/api/boosts?includeTotal=true&limit=1&offset=0&search=example-boost`
  );
  assert.equal(eventPageResponse.headers.get("x-total-count"), "2");
  assert.match(eventPageResponse.headers.get("ratelimit-policy"), /600/);
  assert.equal(eventPageResponse.headers.get("x-page-limit"), "1");
  const eventPage = await eventPageResponse.json();
  assert.equal(eventPage.items.length, 1);
  assert.equal(eventPage.items[0].event_uid, "http-event-2");
  assert.equal(eventPage.total, 2);
  assert.equal(eventPage.limit, 1);
  assert.equal(eventPage.offset, 0);

  const summary = await (await fetch(`${base}/api/stats/summary`)).json();
  assert.deepEqual(summary, {
    total_events: 2,
    unique_boosts: 1,
    unique_pods: 1,
    increase_events: 1,
    revert_events: 1,
    latest_event: revertTimestamp
  });

  const filteredSummary = await (
    await fetch(`${base}/api/stats/summary?search=does-not-exist`)
  ).json();
  assert.equal(filteredSummary.total_events, 0);

  const literalWildcard = await (
    await fetch(`${base}/api/boosts?includeTotal=true&search=%25`)
  ).json();
  assert.equal(literalWildcard.total, 0);

  const invalidRange = await fetch(`${base}/api/boosts?from=not-a-date`);
  assert.equal(invalidRange.status, 400);
  assert.match((await invalidRange.json()).error, /invalid from timestamp/i);

  const namespaces = await (await fetch(`${base}/api/meta/namespaces`)).json();
  assert.deepEqual(namespaces, ["default"]);

  const exportResponse = await fetch(`${base}/api/boosts/export?format=json`);
  assert.equal(exportResponse.headers.get("x-export-row-limit"), "10000");
  const exported = await exportResponse.json();
  assert.equal(exported.length, 2);

  const oversized = await fetch(`${base}/api/boost-events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "x".repeat(70 * 1024) })
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Request body too large" });
});

test("stop during a migration prevents the HTTP server from starting", async () => {
  let releaseMigration;
  let signalMigrationStarted;
  const migrationStarted = new Promise((resolve) => {
    signalMigrationStarted = resolve;
  });
  const migrationGate = new Promise((resolve) => {
    releaseMigration = resolve;
  });
  let closeCalls = 0;
  const database = {
    dialect: "postgres",
    async migrate() {
      signalMigrationStarted();
      await migrationGate;
    },
    async close() {
      closeCalls += 1;
    }
  };

  const startup = start({ database, port: 0 });
  await migrationStarted;
  const startupResult = assert.rejects(startup, /startup cancelled during database migration/i);
  const shutdown = stop();
  releaseMigration();

  await startupResult;
  await shutdown;
  assert.equal(closeCalls, 1);
});

test("startup rejects when the HTTP port is already in use", async () => {
  const occupiedPort = net.createServer();
  await new Promise((resolve, reject) => {
    occupiedPort.once("error", reject);
    occupiedPort.listen(0, resolve);
  });

  let closeCalls = 0;
  const database = {
    dialect: "postgres",
    async migrate() {},
    async close() {
      closeCalls += 1;
    }
  };

  try {
    const { port } = occupiedPort.address();
    await assert.rejects(start({ database, port }), { code: "EADDRINUSE" });
  } finally {
    await stop();
    await new Promise((resolve, reject) => {
      occupiedPort.close((error) => (error ? reject(error) : resolve()));
    });
  }
  assert.equal(closeCalls, 1);
});

test("CSV cells neutralize spreadsheet formulas", () => {
  assert.equal(csvCell("=1+1"), '"\'=1+1"');
  assert.equal(csvCell("safe"), '"safe"');
  assert.equal(csvCell(null), '""');
});

test("base paths are normalized, validated, and injected into the UI", () => {
  assert.equal(normalizeBasePath("/"), "/");
  assert.equal(normalizeBasePath("boost-dashboard/"), "/boost-dashboard");
  assert.throws(() => normalizeBasePath("/../admin"), /invalid base_path/i);
  assert.throws(() => normalizeBasePath("/boost dashboard"), /invalid base_path/i);

  const html = renderIndex("/boost-dashboard");
  assert.match(html, /content="\/boost-dashboard"/);
  assert.match(html, /src="\/boost-dashboard\/app\.js"/);
  assert.match(html, /href="\/boost-dashboard\/styles\.css"/);
  assert.doesNotMatch(html, /__APP_/);
});
