const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  buildApiUrl,
  encodeParams,
  plural,
  sortNewestFirst,
  text
} = require("../public/app");

test("UI URLs work at root and under a path prefix", () => {
  assert.equal(buildApiUrl("/", "/api/boosts"), "/api/boosts");
  assert.equal(
    buildApiUrl("/boost-dashboard/", "api/boosts?range=1h"),
    "/boost-dashboard/api/boosts?range=1h"
  );
});

test("UI query and display helpers are deterministic", () => {
  assert.equal(
    encodeParams({ search: "pod/name", empty: "", limit: 100 }),
    "search=pod%2Fname&limit=100"
  );
  assert.equal(plural(1, "event"), "1 event");
  assert.equal(plural(2, "event"), "2 events");
  assert.equal(text(null), "-");
  assert.deepEqual(
    sortNewestFirst([
      { id: 1, timestamp: "2026-07-15T01:00:00Z" },
      { id: 2, timestamp: "2026-07-15T02:00:00Z" }
    ]).map(({ id }) => id),
    [2, 1]
  );
});

test("dashboard markup contains keyboard and non-canvas alternatives", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /class="skip-link"/);
  assert.match(html, /id="loadStatus" role="status" aria-live="polite"/);
  assert.match(html, /id="timelineDataBody"/);
  assert.match(html, /id="previousPage"/);
  assert.match(html, /id="nextPage"/);
  assert.match(html, /id="applyFilters" type="submit">Apply filters<\/button>/);
  assert.match(html, /<caption class="visually-hidden">/);
  assert.doesNotMatch(html, /\sonclick=/i);
});
