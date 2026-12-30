"use strict";

// sqlite3 needs bindings at runtime. Its compiler, headers, downloads and
// vendored SQLite tarball are installation inputs only. Follow the installed
// dependency tree so shared runtime dependencies are retained.
const fs = require("node:fs");
const path = require("node:path");
const keep = new Set();

function visit(dir) {
  if (keep.has(dir)) return;
  keep.add(dir);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json")));
  const deps = pkg.name === "sqlite3" ? ["bindings"] :
    Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies });
  for (const dep of deps) {
    let parent = dir;
    for (;;) {
      const child = path.join(parent, "node_modules", dep);
      if (fs.existsSync(path.join(child, "package.json"))) {
        visit(child);
        break;
      }
      if (parent === ".") break;
      parent = path.dirname(parent);
    }
  }
}

visit(".");
for (const dir of Object.keys(require("./package-lock.json").packages)) {
  if (dir && !keep.has(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
for (const file of [".bin", ".package-lock.json", "sqlite3/src", "sqlite3/deps",
  "sqlite3/binding.gyp", "sqlite3/build/Release/obj.target"]) {
  fs.rmSync(path.join("node_modules", file), { recursive: true, force: true });
}
for (const file of fs.readdirSync("node_modules/sqlite3/build")) {
  if (file !== "Release") fs.rmSync(path.join("node_modules/sqlite3/build", file), { recursive: true });
}
require("sqlite3");
