"use strict";
// Separate ephemeral database. The production adapter is never passed here.
const { SQLiteDatabase } = require("./sqlite");
const { EVENT_COLUMNS } = require("./sql");
async function seed(count = 37, now = Date.now()) {
  const db = new SQLiteDatabase({
    filename: ":memory:",
    temporaryDirectory: process.env.SQLITE_TMPDIR || "/tmp",
  });
  await db.migrate();
  const names = [
    "checkout",
    "catalog",
    "settlement",
    "inventory",
    "shipping",
    "search",
  ];
  const columns = EVENT_COLUMNS.filter((k) => k !== "raw_event");
  const sql =
    "INSERT OR IGNORE INTO boosts (" +
    columns.join(",") +
    ", received_at) VALUES ";
  for (let i = 0; i < count; i += 200) {
    const params = [],
      values = [];
    for (let j = i; j < Math.min(count, i + 200); j++) {
      const n = Math.floor(j / 2),
        up = j % 2 === 0,
        name = names[n % 6],
        base = 100 + (n % 5) * 50,
        extra = base / 2;
      const when = new Date(
        now -
          ((n % 18) + 1) * 1800000 -
          (n % 3) * 30000 +
          (up ? 0 : 5000 + (n % 45) * 1000),
      ).toISOString();
      const cpu = (v) => v + "m";
      const row = {
        event_uid: "sample-" + j,
        namespace: ["commerce", "discovery", "finance"][n % 3],
        boost_name: "sample-startup",
        pod: name + "-" + String(n).padStart(4, "0"),
        pod_uid: "sample-pod-" + n,
        container: n % 4 ? "server" : "worker",
        owner_kind: "Deployment",
        owner_name: name,
        node_name: "sample-node-" + ((n % 3) + 1),
        image: "example.invalid/" + name + ":demo",
        source: "synthetic",
        timestamp: when,
        event_type: up ? "increase" : "revert",
        cpu_requests_before: cpu(base + (up ? 0 : extra)),
        cpu_requests_after: cpu(base + (up ? extra : 0)),
        cpu_limits_before: cpu(2 * (base + (up ? 0 : extra))),
        cpu_limits_after: j === 4 ? null : cpu(2 * (base + (up ? extra : 0))),
      };
      params.push(...columns.map((k) => row[k] ?? null), when);
      values.push(
        "(" +
          Array(columns.length + 1)
            .fill("?")
            .join(",") +
          ")",
      );
    }
    await db.run(sql + values.join(","), params);
  }
  return db;
}
module.exports = { seed };
