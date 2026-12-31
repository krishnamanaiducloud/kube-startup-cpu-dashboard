const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");

const { createDatabase } = require("../db");
const { eventValues } = require("../test-support/helpers");

const connectionString = process.env.TEST_DATABASE_URL;

test(
  "PostgreSQL integration migration, insert, deduplication, and numeric aggregates",
  { skip: !connectionString },
  async (t) => {
    const database = createDatabase({ databaseUrl: connectionString });
    await database.migrate();

    const eventUid = `dashboard-test-${crypto.randomUUID()}`;
    t.after(async () => {
      await database.run("DELETE FROM boosts WHERE event_uid = ?", [eventUid]);
      await database.close();
    });

    const inserted = await database.insertEvent(eventValues({ eventUid }));
    const duplicate = await database.insertEvent(eventValues({ eventUid }));
    assert.equal(inserted.changes, 1);
    assert.equal(duplicate.changes, 0);

    const summary = await database.get(
      "SELECT COUNT(*) AS total_events FROM boosts WHERE event_uid = ?",
      [eventUid],
    );
    assert.equal(summary.total_events, 1);
    assert.equal(typeof summary.total_events, "number");
    const { history } = require("../db/explorer");
    const selected = (await history(database, { namespace: "default" })).find(
      (row) => row.event_uid === eventUid,
    );
    assert.ok(selected.received_at.endsWith("Z"));
    assert.equal(selected.pod, "example-pod");
    assert.equal(
      (
        await database.get(
          "SELECT count(*) AS n FROM dashboard_schema_migrations WHERE version=2",
        )
      ).n,
      1,
    );
  },
);
