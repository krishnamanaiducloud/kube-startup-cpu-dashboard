const EVENT_COLUMNS = [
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
  "raw_event",
  "timestamp"
];

const EVENT_PLACEHOLDERS = EVENT_COLUMNS.map(() => "?").join(", ");

const SQLITE_INSERT_EVENT_SQL = `
  INSERT OR IGNORE INTO boosts (${EVENT_COLUMNS.join(", ")}, received_at, inferred)
  VALUES (${EVENT_PLACEHOLDERS}, CURRENT_TIMESTAMP, ?)
`;

const POSTGRES_INSERT_EVENT_SQL = `
  INSERT INTO boosts (${EVENT_COLUMNS.join(", ")}, received_at, inferred)
  VALUES (${EVENT_PLACEHOLDERS}, CURRENT_TIMESTAMP, ?)
  ON CONFLICT (event_uid) WHERE event_uid IS NOT NULL DO NOTHING
  RETURNING id
`;

module.exports = {
  EVENT_COLUMNS,
  SQLITE_INSERT_EVENT_SQL,
  POSTGRES_INSERT_EVENT_SQL
};
