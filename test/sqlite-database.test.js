const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { SQLiteDatabase } = require("../db/sqlite");
const { eventValues } = require("../test-support/helpers");

async function temporaryDatabase(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "boost-dashboard-sqlite-"));
  const database = new SQLiteDatabase({
    filename: path.join(directory, "boost-metrics.db"),
    temporaryDirectory: path.join(directory, "tmp")
  });
  t.after(async () => {
    await database.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return database;
}

test("SQLite migration, adapter methods, deduplication, and retention", async (t) => {
  const database = await temporaryDatabase(t);
  await database.migrate();
  await database.migrate();

  assert.equal(database.dialect, "sqlite");
  assert.equal(await database.isReady(), true);
  assert.deepEqual(
    await database.all("SELECT version FROM dashboard_schema_migrations"),
    [{ version: 1 }]
  );

  const first = await database.insertEvent(eventValues());
  const duplicate = await database.insertEvent(eventValues());
  assert.equal(first.changes, 1);
  assert.equal(typeof first.lastID, "number");
  assert.equal(duplicate.changes, 0);

  const row = await database.get("SELECT event_uid, boost_name FROM boosts WHERE event_uid = ?", [
    "event-1"
  ]);
  assert.deepEqual(row, { event_uid: "event-1", boost_name: "example-boost" });
  assert.equal((await database.all("SELECT id FROM boosts")).length, 1);

  await database.insertEvent(
    eventValues({ eventUid: "old-event", timestamp: "2020-01-01T00:00:00.000Z" })
  );
  const retention = await database.runRetention("2021-01-01T00:00:00.000Z");
  assert.equal(retention.skipped, false);
  assert.equal(retention.changes, 1);
  assert.equal((await database.all("SELECT id FROM boosts")).length, 1);
});

test("SQLite migration upgrades the legacy boosts schema", async (t) => {
  const database = await temporaryDatabase(t);
  await database.run(`
    CREATE TABLE boosts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      boost_name TEXT,
      namespace TEXT,
      pod TEXT,
      container TEXT,
      event_type TEXT,
      cpu_requests_before TEXT,
      cpu_limits_before TEXT,
      cpu_requests_after TEXT,
      cpu_limits_after TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await database.migrate();
  const columns = new Set(
    (await database.all("PRAGMA table_info(boosts)")).map((column) => column.name)
  );
  for (const expected of ["event_uid", "source", "raw_event", "boost_timestamp"]) {
    assert.equal(columns.has(expected), true, `missing migrated column ${expected}`);
  }

  const indexes = await database.all("PRAGMA index_list(boosts)");
  assert.equal(indexes.some((index) => index.name === "idx_boosts_event_uid"), true);
});
