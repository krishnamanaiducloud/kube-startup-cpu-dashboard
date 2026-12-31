const assert = require("node:assert/strict");
const test = require("node:test");

const {
  MIGRATION_LOCK_ID,
  RETENTION_LOCK_ID,
  PostgresDatabase,
  toPostgresPlaceholders
} = require("../db/postgres");
const { eventValues } = require("../test-support/helpers");

function fakePool(queryImplementation = async () => ({ rows: [], rowCount: 0 })) {
  const calls = [];
  return {
    calls,
    ended: false,
    on() {},
    async query(sql, params = []) {
      calls.push({ sql, params });
      return queryImplementation(sql, params);
    },
    async end() {
      this.ended = true;
    }
  };
}

function fakeClient(queryImplementation) {
  const calls = [];
  return {
    calls,
    released: false,
    async query(sql, params = []) {
      calls.push({ sql, params });
      return queryImplementation(sql, params);
    },
    release() {
      this.released = true;
    }
  };
}

test("PostgreSQL placeholder conversion ignores quoted question marks", () => {
  assert.equal(
    toPostgresPlaceholders(`SELECT '?' AS literal, "?" AS identifier WHERE a = ? AND b = ?`),
    `SELECT '?' AS literal, "?" AS identifier WHERE a = $1 AND b = $2`
  );
});

test("PostgreSQL adapter normalizes run/get/all/close", async () => {
  const pool = fakePool(async (sql) => {
    if (sql.startsWith("INSERT")) return { rows: [{ id: 42 }], rowCount: 1 };
    return {
      rows: [{ timestamp: new Date("2026-07-15T00:00:00.000Z"), value: 1 }],
      rowCount: 1
    };
  });
  const database = new PostgresDatabase({ pool });

  assert.deepEqual(await database.run("INSERT INTO x(a) VALUES (?) RETURNING id", ["a"]), {
    changes: 1,
    lastID: 42
  });
  assert.deepEqual(await database.get("SELECT * FROM x WHERE a = ?", ["a"]), {
    timestamp: "2026-07-15T00:00:00.000Z",
    value: 1
  });
  assert.equal((await database.all("SELECT * FROM x")).length, 1);
  assert.match(pool.calls[0].sql, /VALUES \(\$1\)/);

  await database.close();
  await database.close();
  assert.equal(pool.ended, true);
});

test("PostgreSQL insert uses partial-index ON CONFLICT DO NOTHING", async () => {
  const pool = fakePool(async () => ({ rows: [{ id: 9007199254740000 }], rowCount: 1 }));
  const database = new PostgresDatabase({ pool });
  const result = await database.insertEvent(eventValues());

  assert.equal(result.changes, 1);
  assert.match(
    pool.calls[0].sql,
    /ON CONFLICT \(event_uid\) WHERE event_uid IS NOT NULL DO NOTHING/
  );
  assert.match(pool.calls[0].sql, /\$21/);
  assert.equal(pool.calls[0].params.length, 22);
});

test("PostgreSQL migrations are serialized by a transaction advisory lock", async () => {
  const client = fakeClient(async (sql) => {
    if (sql.includes("SELECT version FROM dashboard_schema_migrations")) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  });
  const pool = fakePool();
  pool.connect = async () => client;
  const database = new PostgresDatabase({ pool });

  await database.migrate();
  assert.equal(client.calls[0].sql, "BEGIN");
  assert.match(client.calls[1].sql, /pg_advisory_xact_lock/);
  assert.deepEqual(client.calls[1].params, [MIGRATION_LOCK_ID]);
  assert.equal(client.calls.some((call) => /BIGINT GENERATED/.test(call.sql)), true);
  assert.equal(client.calls.some((call) => /idx_boosts_event_uid/.test(call.sql)), true);
  assert.equal(client.calls.at(-1).sql, "COMMIT");
  assert.equal(client.released, true);
});

test("PostgreSQL migration rolls back and releases its pooled client", async () => {
  const expected = new Error("migration failed");
  const client = fakeClient(async (sql) => {
    if (sql.includes("CREATE TABLE IF NOT EXISTS dashboard_schema_migrations")) throw expected;
    return { rows: [], rowCount: 0 };
  });
  const pool = fakePool();
  pool.connect = async () => client;
  const database = new PostgresDatabase({ pool });

  await assert.rejects(database.migrate(), expected);
  assert.equal(client.calls.some((call) => call.sql === "ROLLBACK"), true);
  assert.equal(client.released, true);
});

test("PostgreSQL retention has one advisory-lock owner", async () => {
  const skippedClient = fakeClient(async (sql) => {
    if (sql.includes("pg_try_advisory_xact_lock")) {
      return { rows: [{ acquired: false }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const pool = fakePool();
  pool.connect = async () => skippedClient;
  const database = new PostgresDatabase({ pool });

  const skipped = await database.runRetention("2026-01-01T00:00:00.000Z");
  assert.equal(skipped.skipped, true);
  assert.equal(
    skippedClient.calls.some((call) => call.sql.startsWith("DELETE FROM boosts")),
    false
  );
  assert.deepEqual(skippedClient.calls[1].params, [RETENTION_LOCK_ID]);

  const ownerClient = fakeClient(async (sql) => {
    if (sql.includes("pg_try_advisory_xact_lock")) {
      return { rows: [{ acquired: true }], rowCount: 1 };
    }
    if (sql.startsWith("DELETE FROM boosts")) return { rows: [], rowCount: 3 };
    return { rows: [], rowCount: 0 };
  });
  pool.connect = async () => ownerClient;
  const owner = await database.runRetention("2026-01-01T00:00:00.000Z");
  assert.deepEqual(owner, { changes: 3, lastID: null, skipped: false });
  assert.equal(ownerClient.calls.at(-1).sql, "COMMIT");
});
