const path = require("path");

const { PostgresDatabase } = require("./postgres");
const { SQLiteDatabase } = require("./sqlite");

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function createDatabase(options = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (databaseUrl && String(databaseUrl).trim()) {
    return new PostgresDatabase({
      connectionString: String(databaseUrl).trim(),
      max: positiveInteger(options.poolMax ?? process.env.PGPOOL_MAX, 10),
      idleTimeoutMillis: positiveInteger(
        options.idleTimeoutMillis ?? process.env.PG_IDLE_TIMEOUT_MS,
        30000
      ),
      connectionTimeoutMillis: positiveInteger(
        options.connectionTimeoutMillis ?? process.env.PG_CONNECTION_TIMEOUT_MS,
        5000
      ),
      pool: options.pool,
      logger: options.logger
    });
  }

  const dataDirectory = options.dataDirectory || process.env.DATA_DIR || "/data";
  return new SQLiteDatabase({
    filename: options.sqlitePath || path.join(dataDirectory, "boost-metrics.db"),
    temporaryDirectory:
      options.sqliteTemporaryDirectory ||
      process.env.SQLITE_TMPDIR ||
      path.join(dataDirectory, "tmp"),
    busyTimeoutMs: positiveInteger(
      options.sqliteBusyTimeoutMs ?? process.env.SQLITE_BUSY_TIMEOUT_MS,
      5000
    ),
    sqlite3Module: options.sqlite3Module
  });
}

module.exports = {
  PostgresDatabase,
  SQLiteDatabase,
  createDatabase,
  positiveInteger
};
