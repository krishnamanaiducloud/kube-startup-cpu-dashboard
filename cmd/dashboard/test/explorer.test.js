const test = require("node:test");
const assert = require("node:assert/strict");
const { pair, analyze, cores, distribution } = require("../db/analysis");
const { seed } = require("../db/demo");
const { history } = require("../db/explorer");
const { start, stop } = require("../server");
const { plural } = require("../public/app");
const now = Date.parse("2026-12-31T08:00:00Z");
const row = (id, up, t, patch = {}) => ({
  id,
  event_type: up ? "increase" : "revert",
  timestamp: new Date(now + t * 1000).toISOString(),
  pod: "web",
  namespace: "test",
  pod_uid: "one",
  container: "app",
  boost_name: "sample",
  cpu_requests_before: up ? "100m" : "150m",
  cpu_requests_after: up ? "150m" : "100m",
  cpu_limits_before: up ? "200m" : "300m",
  cpu_limits_after: up ? "300m" : "200m",
  ...patch,
});
test("six events reconcile as three boosts across namespaces and one matched interval per increase", () => {
  const items = ["a", "b", "c"].flatMap((namespace, i) => [
    row(2 * i + 1, true, -20, { namespace, pod_uid: null }),
    row(2 * i + 2, false, -10, { namespace, owner_name: "web" }),
  ]);
  const all = pair(items, now, 300);
  const { summary: s, workloads, timeline } = analyze(all, {}, now);
  assert.deepEqual(
    [
      s.total,
      s.increases,
      s.reverts,
      s.pods,
      s.containers,
      s.completion,
      s.median,
      s.p95,
    ],
    [6, 3, 3, 3, 3, 1, 10, 10],
  );
  assert.ok(Math.abs(s.cpuSeconds - 1.5) < 1e-8);
  assert.equal(workloads.length, 3);
  assert.equal(
    timeline.buckets.reduce((n, b) => n + b.count, 0),
    6,
  );
  assert.equal(plural(1, "boost"), "1 boost");
  assert.equal(plural(3, "boost"), "3 boosts");
  assert.equal(
    analyze(
      all,
      { namespace: "a", owner_name: "web", event_type: "increase" },
      now,
    ).summary.reverted,
    1,
  );
});
test("orphan threshold, missing identities, possible duplicates, clock and mismatched CPUs", () => {
  const q = pair(
    [
      row(1, true, -400),
      row(2, true, -400),
      row(3, false, -100, { pod_uid: "another" }),
      row(4, true, -50, { container: "*" }),
      row(5, true, 40, { pod: "b", cpu_limits_after: null }),
    ],
    now,
    300,
  );
  assert.deepEqual(
    q.map((x) => x.status),
    ["Overdue", "Duplicate", "Unmatched", "Unverified", "Pending"],
  );
  assert.ok(q[4].notes.includes("Clock skew"));
  assert.ok(q[4].notes.includes("Incomplete CPU values"));
  assert.equal(
    pair(
      [row(1, true, -310), row(2, false, -300, { cpu_requests_after: "20m" })],
      now,
      300,
    )[0].status,
    "Mismatch",
  );
  assert.equal(pair([row(1, true, -300)], now, 300)[0].status, "Pending");
});
test("UTC offsets and previous period retain full pairing context and exact export selection", () => {
  const all = pair(
    [
      row(1, true, -50),
      row(2, false, -30),
      row(3, true, -10),
      row(4, false, 0),
    ],
    now,
    300,
  );
  const q = { from: "2026-12-31T02:59:40-05:00", to: "2026-12-31T07:59:59Z" };
  const data = analyze(all, q, now);
  assert.equal(data.summary.total, 1);
  assert.equal(data.summary.reverted, 1);
  assert.equal(data.previous.total, 1);
  assert.equal(data.items[0].partner.id, 4);
  assert.equal(data.meta.timezone, "UTC");
  assert.equal(
    analyze(all, { ...q, format: "json", snapshot: data.meta.snapshot }, now)
      .rows.length,
    1,
  );
  assert.throws(() => analyze(all, { from: "2026-12-31" }, now), /timezone/);
  assert.throws(() => analyze(all, { snapshot: "different" }, now), /changed/);
});
test("CPU units, missing requests, nearest-rank p95 and numeric median", () => {
  assert.deepEqual(
    ["1", "1000m", "1000000u", "1000000000n", null, "N/A"].map(cores),
    [1, 1, 1, 1, null, null],
  );
  assert.deepEqual(distribution([2, 0, 1, 10]), {
    median: 1.5,
    p95: 10,
    samples: 4,
  });
  const r = pair(
    [row(1, true, -50, { cpu_requests_before: null }), row(2, false, -20)],
    now,
    300,
  );
  assert.equal(analyze(r, {}, now).summary.cpuSeconds, null);
});
test("explorer, legacy API, summary and both exports agree across filters and pages", async (t) => {
  const db = await seed(37, now);
  const listener = await start({ database: db, port: 0 });
  t.after(stop);
  const base = "http://127.0.0.1:" + listener.address().port;
  const get = (path) => fetch(base + path);
  const json = async (path) => {
    const r = await get(path);
    assert.equal(r.status, 200);
    return r.json();
  };
  const q = "?namespace=commerce&sort=timestamp&dir=asc&limit=3&offset=3";
  const d = await json("/api/explorer" + q);
  assert.equal(d.items.length, 3);
  assert.ok(d.items[0].timestamp <= d.items[1].timestamp);
  assert.equal(
    (await json("/api/stats/summary" + q)).total_events,
    d.summary.total,
  );
  assert.deepEqual(
    (await json("/api/boosts" + q)).map((r) => r.id),
    d.items.map((r) => r.id),
  );
  const exported = await json(
    "/api/explorer" + q + "&format=json&snapshot=" + d.meta.snapshot,
  );
  assert.equal(exported.rows.length, d.summary.total);
  assert.equal(exported.meta.filters.namespace, "commerce");
  assert.equal(exported.rows[3].id, d.items[0].id);
  const csv = await get("/api/explorer" + q + "&format=csv");
  assert.equal(
    (await csv.text()).trim().split("\n").length - 1,
    d.summary.total,
  );
  assert.equal(csv.headers.get("x-export-timezone"), "UTC");
  assert.equal((await json("/api/explorer?search=catalog")).summary.total, 6);
  for (const suffix of [
    "sort=unknown",
    "dir=bogus",
    "limit=201",
    "offset=-1",
    "event_type=invalid",
    "group=unknown",
    "format=xml",
  ]) {
    const res = await get("/api/explorer?" + suffix);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).requestId, res.headers.get("x-request-id"));
  }
  assert.equal((await get("/api/explorer?demo=1")).status, 403);
  assert.equal((await get("/health/ready")).status, 200);
});
test("SQLite additive upgrade and rollback preserve old rows and unknown receipt timestamps", async (t) => {
  const db = await seed(6, now);
  t.after(() => db.close());
  await db.run("ALTER TABLE boosts DROP COLUMN received_at");
  await db.run("ALTER TABLE boosts DROP COLUMN inferred");
  await db.run("DELETE FROM dashboard_schema_migrations WHERE version=2");
  await db.migrate();
  await db.migrate();
  const rows = await history(db, {});
  assert.equal(rows.length, 6);
  assert.equal(rows[0].received_at, null);
  assert.equal(
    (await db.all("SELECT namespace,pod,container FROM boosts")).length,
    6,
  );
  await db.run("DELETE FROM dashboard_schema_migrations WHERE version=2");
  await assert.rejects(db.migrate(), /duplicate column/i);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM boosts")).n, 6);
});
