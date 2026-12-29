const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Node's test runner isolates test files in separate processes. Set the prefix
// before loading server.js so this file exercises the configured router.
const runtimePrefix = "/teams/platform/boost-dashboard-2026";
process.env.BASE_PATH = runtimePrefix;
process.env.RETENTION_DAYS = "0";

const { SQLiteDatabase } = require("../db/sqlite");
const { start, stop } = require("../server");

test("configured base path serves UI, static files, API, and compatibility aliases", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "boost-dashboard-prefix-"));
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

  const prefixedHealth = await fetch(`${base}${runtimePrefix}/health/ready`);
  assert.equal(prefixedHealth.status, 200);

  const redirect = await fetch(`${base}${runtimePrefix}`, { redirect: "manual" });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), `${runtimePrefix}/`);

  const index = await fetch(`${base}${runtimePrefix}/`);
  const html = await index.text();
  assert.equal(index.status, 200);
  assert.match(html, /content="\/teams\/platform\/boost-dashboard-2026"/);
  assert.match(html, /src="\/teams\/platform\/boost-dashboard-2026\/app\.js"/);
  assert.match(index.headers.get("content-security-policy"), /script-src 'self'/);

  const script = await fetch(`${base}${runtimePrefix}/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("cache-control"), /max-age=3600/);

  const api = await fetch(`${base}${runtimePrefix}/api/boosts?includeTotal=true`);
  assert.deepEqual(await api.json(), { items: [], total: 0, limit: 100, offset: 0 });

  const compatibilityHealth = await fetch(`${base}/health/live`);
  assert.equal(compatibilityHealth.status, 200);
  const compatibilityIngest = await fetch(`${base}/api/boost-events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  assert.equal(compatibilityIngest.status, 400);

  const outsidePrefix = await fetch(`${base}/`);
  assert.equal(outsidePrefix.status, 404);
  assert.match((await outsidePrefix.json()).error, /\/teams\/platform\/boost-dashboard-2026\//);
});
