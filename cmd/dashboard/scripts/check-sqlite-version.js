const sqlite3 = require("sqlite3").verbose();

const {
  MINIMUM_SQLITE_VERSION_EXCLUSIVE,
  assertSupportedSQLiteVersion
} = require("../db/sqlite-version");

const minimumExclusive =
  process.env.MINIMUM_SQLITE_VERSION_EXCLUSIVE || MINIMUM_SQLITE_VERSION_EXCLUSIVE;

function readSQLiteVersion() {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(":memory:", (openError) => {
      if (openError) {
        reject(openError);
        return;
      }

      database.get("SELECT sqlite_version() AS version", (queryError, row) => {
        database.close((closeError) => {
          if (queryError) {
            reject(queryError);
            return;
          }
          if (closeError) {
            reject(closeError);
            return;
          }
          resolve(row && row.version);
        });
      });
    });
  });
}

readSQLiteVersion()
  .then((version) => {
    assertSupportedSQLiteVersion(version, minimumExclusive);
    console.log(`SQLite engine ${version} satisfies > ${minimumExclusive}`);
  })
  .catch((error) => {
    console.error(`SQLite version check failed: ${error.message}`);
    process.exitCode = 1;
  });
