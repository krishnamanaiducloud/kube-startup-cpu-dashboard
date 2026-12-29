const MINIMUM_SQLITE_VERSION_EXCLUSIVE = "3.50.2";

function sqliteVersionParts(version) {
  const text = String(version || "").trim();
  if (!/^\d+(\.\d+)*$/.test(text)) {
    throw new Error(`Invalid SQLite version: ${version}`);
  }
  return text.split(".").map((part) => Number.parseInt(part, 10));
}

function compareSQLiteVersions(left, right) {
  const leftParts = sqliteVersionParts(left);
  const rightParts = sqliteVersionParts(right);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] || 0;
    const rightPart = rightParts[index] || 0;
    if (leftPart !== rightPart) return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

function assertSupportedSQLiteVersion(
  actual,
  minimumExclusive = MINIMUM_SQLITE_VERSION_EXCLUSIVE
) {
  if (compareSQLiteVersions(actual, minimumExclusive) <= 0) {
    throw new Error(
      `SQLite ${actual} is unsupported; required version is greater than ${minimumExclusive}`
    );
  }
  return actual;
}

module.exports = {
  MINIMUM_SQLITE_VERSION_EXCLUSIVE,
  assertSupportedSQLiteVersion,
  compareSQLiteVersions
};
