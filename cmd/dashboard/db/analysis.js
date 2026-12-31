"use strict";
// Pair the complete history before filtering. A revert outside the selected time
// window is evidence for its increase, but never contributes to the row count.
const { createHash } = require("node:crypto");
const unit = { n: 1e-9, u: 1e-6, m: 0.001, "": 1 };
function cores(v) {
  const m = /^(\d+(?:\.\d+)?|\.\d+)([mun]?)$/.exec(String(v ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]) * unit[m[2]];
  return Number.isFinite(n) ? n : null;
}
const key = (...args) => JSON.stringify(args);
const stamp = (r) => Date.parse(r.timestamp);
const inc = (r) => r.event_type === "increase";
function pair(rows, now, windowSeconds) {
  const pending = new Map(),
    seen = new Map();
  for (const r of rows) {
    const notes = (r.notes = []);
    const t = stamp(r);
    r.status = inc(r) ? "Pending" : "Unmatched";
    if (!Number.isFinite(t)) notes.push("Invalid timestamp");
    if (
      t > now + 30000 ||
      (r.received_at && t > Date.parse(r.received_at) + 30000)
    )
      notes.push("Clock skew");
    if (!r.container || r.container === "*")
      notes.push("Missing container identity");
    if (!r.pod_uid) notes.push("Pod UID unavailable");
    if (
      [
        "cpu_requests_before",
        "cpu_requests_after",
        "cpu_limits_before",
        "cpu_limits_after",
      ].some((k) => cores(r[k]) == null)
    )
      notes.push("Incomplete CPU values");
    if (r.inferred) notes.push("Revert CPU values inferred from increase");
    const id = key(r.namespace, r.pod, r.container, r.boost_name);
    const last = seen.get(id);
    if (
      last &&
      last.event_type === r.event_type &&
      stamp(last) === t &&
      (!last.pod_uid || !r.pod_uid || last.pod_uid === r.pod_uid)
    ) {
      notes.push("Possible duplicate");
      r.status = "Duplicate";
      continue;
    }
    seen.set(id, r);
    if (!r.container || r.container === "*" || !Number.isFinite(t)) {
      r.status = "Unverified";
      continue;
    }
    if (inc(r)) {
      if (pending.has(id))
        pending.get(id).notes.push("Another increase before revert");
      pending.set(id, r);
      continue;
    }
    const a = pending.get(id);
    if (!a || (a.pod_uid && r.pod_uid && a.pod_uid !== r.pod_uid)) {
      notes.push("No compatible increase");
      continue;
    }
    pending.delete(id);
    if (!a.pod_uid || !r.pod_uid)
      for (const e of [a, r])
        e.notes.push("Paired by namespace, pod, container and boost name");
    const duration = (t - stamp(a)) / 1000;
    const mismatch = ["cpu_requests", "cpu_limits"].some((k) =>
      ["before", "after"].some((side) => {
        const x = cores(a[k + "_" + side]),
          y = cores(r[k + "_" + (side === "before" ? "after" : "before")]);
        return x != null && y != null && Math.abs(x - y) > 1e-9;
      }),
    );
    for (const [e, other] of [
      [a, r],
      [r, a],
    ]) {
      e.duration = duration;
      e.pairId = other.id;
      e.status = mismatch ? "Mismatch" : "Reverted";
      if (mismatch) e.notes.push("Revert differs from original CPU values");
      for (const k of ["node_name", "owner_name", "owner_kind", "image"])
        if (!e[k] && other[k]) {
          e[k] = other[k];
          e.enriched = true;
        }
    }
    const after = cores(a.cpu_requests_after),
      before = cores(a.cpu_requests_before);
    if (after != null && before != null && after >= before && !mismatch)
      a.cpuSeconds = (after - before) * duration;
    if (after != null && before != null && after < before)
      a.notes.push("CPU request decreased on increase");
  }
  for (const r of rows) {
    if (r.status === "Pending" && now - stamp(r) > windowSeconds * 1000)
      r.status = "Overdue";
  }
  return rows;
}
function distribution(list) {
  list.sort((a, b) => a - b);
  const n = list.length;
  return {
    samples: n,
    median: n
      ? (list[Math.floor((n - 1) / 2)] + list[Math.floor(n / 2)]) / 2
      : null,
    p95: n ? list[Math.ceil(n * 0.95) - 1] : null,
  };
}
const dimensions = [
  "namespace",
  "owner_kind",
  "owner_name",
  "pod",
  "container",
  "event_type",
  "node_name",
  "status",
];
const order = [
  "timestamp",
  "id",
  "duration",
  "boost_name",
  ...dimensions,
  "image",
  "reason",
  "cpu_requests_before",
  "cpu_limits_before",
  "cpu_requests_after",
  "cpu_limits_after",
];
const bad = (message, code = 400) => {
  throw Object.assign(new Error(message), { statusCode: code });
};
function validate(q) {
  for (const [k, v] of Object.entries(q)) {
    if (typeof v !== "string" || v.length > 300) bad("Invalid " + k);
    if (
      ![
        ...dimensions,
        "search",
        "from",
        "to",
        "limit",
        "offset",
        "sort",
        "dir",
        "group",
        "demo",
        "format",
        "snapshot",
        "quality",
        "view",
        "range",
        "includeTotal",
        "detail",
      ].includes(k)
    )
      bad("Unknown filter " + k);
  }
  for (const [k, list] of Object.entries({
    event_type: ["increase", "revert"],
    sort: order,
    dir: ["asc", "desc"],
    group: ["namespace", "owner_name", "event_type", "node_name"],
    format: ["json", "csv"],
    demo: ["1", "0"],
    quality: ["1", "0"],
  }))
    if (q[k] && !list.includes(q[k])) bad("Invalid " + k);
  for (const k of ["limit", "offset", "detail"])
    if (q[k] !== undefined && !/^\d{1,9}$/.test(q[k])) bad("Invalid " + k);
  for (const k of ["from", "to"])
    if (
      q[k] &&
      (!/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(q[k]) ||
        !Number.isFinite(Date.parse(q[k])))
    )
      bad("Use an ISO timestamp with a timezone for " + k);
  if (q.from && q.to && Date.parse(q.from) > Date.parse(q.to))
    bad("Invalid time interval");
  if (q.limit !== undefined && (!Number(q.limit) || Number(q.limit) > 200))
    bad("Page size must be 1–200");
}
function filter(rows, q) {
  const needle = (q.search || "").trim().toLowerCase();
  return rows.filter(
    (r) =>
      dimensions.every((k) => !q[k] || (r[k] || "Unreported") === q[k]) &&
      (q.quality !== "1" || r.notes.length) &&
      (!needle ||
        [
          ...dimensions,
          "boost_name",
          "image",
          "reason",
          "source",
          "event_uid",
        ].some((k) =>
          String(r[k] ?? "")
            .toLowerCase()
            .includes(needle),
        )),
  );
}
function aggregate(rows) {
  const pods = new Set(),
    containers = new Set(),
    durations = [];
  let increases = 0,
    reverted = 0,
    overdue = 0,
    mismatch = 0,
    unmatched = 0,
    duplicates = 0,
    quality = 0,
    latest = null,
    cpuSeconds = 0,
    cpuSamples = 0,
    lastBoost = null;
  for (const r of rows) {
    const t = stamp(r);
    if (Number.isFinite(t) && (latest == null || t > latest)) latest = t;
    pods.add(key(r.namespace, r.pod));
    if (r.container && r.container !== "*")
      containers.add(key(r.namespace, r.pod, r.container));
    if (r.notes.length) quality++;
    if (r.status === "Duplicate") duplicates++;
    if (r.status === "Unmatched") unmatched++;
    if (!inc(r)) continue;
    increases++;
    if (Number.isFinite(t) && (lastBoost == null || t > lastBoost))
      lastBoost = t;
    if (r.status === "Overdue") overdue++;
    if (r.status === "Mismatch") mismatch++;
    if (r.status === "Reverted") {
      reverted++;
      durations.push(r.duration);
    }
    if (r.cpuSeconds != null) {
      cpuSeconds += r.cpuSeconds;
      cpuSamples++;
    }
  }
  return {
    boostNames: new Set(rows.map((r) => r.boost_name)).size,
    total: rows.length,
    increases,
    reverts: rows.length - increases,
    pods: pods.size,
    containers: containers.size,
    quality,
    overdue,
    mismatch,
    unmatched,
    duplicates,
    reverted,
    completion: increases ? reverted / increases : null,
    latest,
    lastBoost,
    cpuSeconds: cpuSamples ? cpuSeconds : null,
    cpuSamples,
    ...distribution(durations),
  };
}
function groups(rows, by) {
  const map = new Map();
  for (const r of rows) {
    const k = by(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return [...map.values()]
    .map((list) => ({
      namespace: list[0].namespace,
      owner_name: list[0].owner_name,
      owner_kind: list[0].owner_kind,
      ...aggregate(list),
    }))
    .sort((a, b) => b.increases - a.increases || b.cpuSeconds - a.cpuSeconds);
}
function timeline(rows, group) {
  const totals = new Map();
  for (const r of rows) {
    const k = r[group] || "Unreported";
    totals.set(k, (totals.get(k) || 0) + 1);
  }
  const top = new Set(
    [...totals]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 11)
      .map((x) => x[0]),
  );
  let min = Infinity,
    max = -Infinity;
  for (const r of rows) {
    const t = stamp(r);
    if (Number.isFinite(t)) {
      min = Math.min(min, t);
      max = Math.max(max, t);
    }
  }
  const size =
    [
      1000, 5000, 10000, 30000, 60000, 300000, 900000, 3600000, 21600000,
      86400000, 604800000, 2592000000,
    ].find((s) => (max - min) / s <= 25) || Math.ceil((max - min) / 25);
  const buckets = new Map();
  for (const r of rows) {
    const t = stamp(r),
      start = Number.isFinite(t) ? Math.floor(t / size) * size : null;
    if (!buckets.has(start))
      buckets.set(start, { start, count: 0, series: Object.create(null) });
    const b = buckets.get(start),
      value = r[group] || "Unreported",
      v = top.has(value) ? value : "Other groups";
    b.count++;
    b.series[v] = (b.series[v] || 0) + 1;
  }
  return {
    size,
    group,
    buckets: [...buckets.values()].sort((a, b) => a.start - b.start),
  };
}
function analyze(all, q, now) {
  validate(q);
  const from = q.from ? Date.parse(q.from) : -Infinity,
    to = q.to ? Date.parse(q.to) : Infinity;
  const filtered = filter(all, q),
    selected = filtered.filter(
      (r) => (!q.from && !q.to) || (stamp(r) >= from && stamp(r) <= to),
    );
  const prev =
    Number.isFinite(to - from) && to > from
      ? filtered.filter(
          (r) => stamp(r) >= from - (to - from) && stamp(r) < from,
        )
      : [];
  const sort = q.sort || "timestamp",
    direction = q.dir === "asc" ? 1 : -1;
  const value = (r) => (sort.startsWith("cpu_") ? cores(r[sort]) : r[sort]);
  selected.sort((a, b) => {
    const x = value(a),
      y = value(b);
    return (
      direction *
      ((x ?? "") < (y ?? "") ? -1 : (x ?? "") > (y ?? "") ? 1 : a.id - b.id)
    );
  });
  const snapshot = createHash("sha256");
  for (const r of selected)
    snapshot.update(
      r.id + ":" + r.status + ":" + (r.pairId || 0) + ":" + r.timestamp + ";",
    );
  const version = snapshot.digest("hex");
  if (q.snapshot && q.snapshot !== version)
    bad("History changed. Refresh before exporting.", 409);
  const filters = Object.fromEntries(
    Object.entries(q).filter(
      ([k]) => !["limit", "offset", "format", "snapshot", "detail"].includes(k),
    ),
  );
  const meta = {
    snapshot: version,
    filters,
    rowCount: selected.length,
    timezone: "UTC",
    generatedAt: new Date(now).toISOString(),
  };
  if (q.format) return { meta, rows: selected };
  const summary = aggregate(selected),
    series = timeline(selected, q.group || "event_type");
  const limit = Number(q.limit || 25),
    offset = Number(q.offset || 0);
  const lookup = new Map();
  for (const r of all) lookup.set(r.id, r);
  const items = selected
    .slice(offset, offset + limit)
    .map((r) => ({ ...r, partner: lookup.get(r.pairId) || null }));
  const workloads = groups(selected, (r) =>
    key(r.namespace, r.owner_kind, r.owner_name),
  );
  if (
    items.length !== Math.min(limit, Math.max(0, selected.length - offset)) ||
    items.some(
      (r) =>
        !Number.isSafeInteger(r.id) ||
        !["increase", "revert"].includes(r.event_type),
    ) ||
    series.buckets.reduce((a, b) => a + b.count, 0) !== summary.total ||
    workloads.reduce((a, b) => a + b.total, 0) !== summary.total ||
    summary.increases + summary.reverts !== summary.total
  )
    throw Error("Reconciliation failed");
  return {
    meta,
    summary,
    previous: prev.length ? aggregate(prev) : null,
    timeline: series,
    workloads,
    namespaces: groups(selected, (r) => r.namespace),
    items,
    limit,
    offset,
    issues: selected
      .filter((r) =>
        [
          "Overdue",
          "Mismatch",
          "Unmatched",
          "Unverified",
          "Duplicate",
        ].includes(r.status),
      )
      .sort((a, b) => b.id - a.id)
      .slice(0, 6)
      .map((r) => ({ ...r, partner: lookup.get(r.pairId) || null })),
    options: Object.fromEntries(
      dimensions.map((k) => [
        k,
        [...new Set(all.map((r) => r[k] || "Unreported"))].sort().slice(0, 500),
      ]),
    ),
  };
}
module.exports = {
  pair,
  cores,
  aggregate,
  analyze,
  distribution,
  validate,
  bad,
};
