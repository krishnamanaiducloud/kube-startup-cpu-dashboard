const fs = require("fs");
const path = require("path");

const { SQLITE_INSERT_EVENT_SQL } = require("./sql");
const { assertSupportedSQLiteVersion } = require("./sqlite-version");

const SQLITE_COLUMNS = [
  ["event_uid", "TEXT"],
  ["source", "TEXT"],
  ["pod_uid", "TEXT"],
  ["node_name", "TEXT"],
  ["owner_kind", "TEXT"],
  ["owner_name", "TEXT"],
  ["pod_phase", "TEXT"],
  ["image", "TEXT"],
  ["boost_timestamp", "TEXT"],
  ["reason", "TEXT"],
  ["raw_event", "TEXT"]
];

const CREATE_BOOSTS_SQL = `
  CREATE TABLE IF NOT EXISTS boosts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    boost_name TEXT,
    namespace TEXT,
    pod TEXT,
    container TEXT,
    event_type TEXT,
    event_uid TEXT,
    cpu_requests_before TEXT,
    cpu_limits_before TEXT,
    cpu_requests_after TEXT,
    cpu_limits_after TEXT,
    source TEXT,
    pod_uid TEXT,
    node_name TEXT,
    owner_kind TEXT,
    owner_name TEXT,
    pod_phase TEXT,
    image TEXT,
    boost_timestamp TEXT,
    reason TEXT,
    raw_event TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`;

const SQLITE_MIGRATIONS = [
  {
    version: 1,
    async up(database) {
      await database.run(CREATE_BOOSTS_SQL);

      const existingColumns = new Set(
        (await database.all("PRAGMA table_info(boosts)")).map((column) => column.name)
      );
      for (const [name, type] of SQLITE_COLUMNS) {
        if (!existingColumns.has(name)) {
          await database.run(`ALTER TABLE boosts ADD COLUMN ${name} ${type}`);
        }
      }

      await database.run(
        "CREATE INDEX IF NOT EXISTS idx_boosts_time ON boosts(timestamp)"
      );
      await database.run(
        "CREATE INDEX IF NOT EXISTS idx_boosts_boostname ON boosts(boost_name)"
      );
      await database.run(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_boosts_event_uid " +
          "ON boosts(event_uid) WHERE event_uid IS NOT NULL"
      );
    }
  },
  {version: 2,async up(database){for(const sql of ["ALTER TABLE boosts ADD COLUMN received_at TEXT", "ALTER TABLE boosts ADD COLUMN inferred INTEGER", "CREATE INDEX IF NOT EXISTS idx_boosts_namespace ON boosts(namespace, timestamp)", "CREATE INDEX IF NOT EXISTS idx_boosts_owner_name ON boosts(owner_name, timestamp)", "CREATE INDEX IF NOT EXISTS idx_boosts_pod ON boosts(pod, timestamp)", "CREATE INDEX IF NOT EXISTS idx_boosts_container ON boosts(container, timestamp)", "CREATE INDEX IF NOT EXISTS idx_boosts_event_type ON boosts(event_type, timestamp)"])await database.run(sql)}}
];

class SQLiteDatabase {
  constructor({ filename, temporaryDirectory, busyTimeoutMs = 5000, sqlite3Module } = {}) {
    if (!filename) {
      throw new Error("SQLite filename is required");
    }

    this.dialect = "sqlite";
    this.filename = filename;
    this.temporaryDirectory = temporaryDirectory || path.join(path.dirname(filename), "tmp");
    this.closed = false;

    for (const directory of new Set([path.dirname(filename), this.temporaryDirectory])) {
      fs.mkdirSync(directory, { recursive: true });
    }
    process.env.SQLITE_TMPDIR = this.temporaryDirectory;

    const sqlite3 = sqlite3Module || require("sqlite3").verbose();
    // SQLite normally creates a 0644 file. Create it exclusively with group
    // write access under the image's 0007 umask. Never truncate an existing DB.
    if (filename !== ":memory:" && !filename.startsWith("file:")) {
      try {
        fs.closeSync(fs.openSync(filename, "wx", 0o660));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    this.handle = new sqlite3.Database(filename);
    this.handle.configure("busyTimeout", busyTimeoutMs);
  }

  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.handle.run(sql, params, function onRun(error) {
        if (error) {
          reject(error);
          return;
        }
        resolve({
          changes: this.changes || 0,
          lastID: this.lastID ?? null
        });
      });
    });
  }

  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.handle.get(sql, params, (error, row) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(row);
      });
    });
  }

  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.handle.all(sql, params, (error, rows) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(rows);
      });
    });
  }

  async migrate() {
    const versionRow = await this.get("SELECT sqlite_version() AS version");
    this.engineVersion = assertSupportedSQLiteVersion(versionRow && versionRow.version);

    await this.run("BEGIN IMMEDIATE");
    try {
      await this.run(`
        CREATE TABLE IF NOT EXISTS dashboard_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const applied = new Set(
        (await this.all("SELECT version FROM dashboard_schema_migrations")).map(
          (row) => Number(row.version)
        )
      );

      for (const migration of SQLITE_MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        await migration.up(this);
        await this.run(
          "INSERT INTO dashboard_schema_migrations (version) VALUES (?)",
          [migration.version]
        );
      }

      await this.run("COMMIT");
    } catch (error) {
      try {
        await this.run("ROLLBACK");
      } catch {
        // Preserve the original migration error.
      }
      throw error;
    }
  }

  async isReady() {
    const row = await this.get(
      `SELECT COUNT(*) AS table_count
       FROM sqlite_master
       WHERE type = 'table' AND name = 'boosts'`
    );
    return Boolean(row && Number(row.table_count) === 1);
  }

  insertEvent(values, inferred = false) {
    return this.run(SQLITE_INSERT_EVENT_SQL, [...values,Number(inferred)]);
  }

  async runRetention(cutoff) {
    const result = await this.run("DELETE FROM boosts WHERE timestamp < ?", [cutoff]);
    return { ...result, skipped: false };
  }

  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise((resolve, reject) => {
      this.handle.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

module.exports = {
  CREATE_BOOSTS_SQL,
  SQLITE_MIGRATIONS,
  SQLiteDatabase
};
