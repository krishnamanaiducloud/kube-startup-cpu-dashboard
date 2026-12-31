"use strict";
function buildApiUrl(base, path) {
  return (
    "/" +
    [base, path]
      .map((s) => (s || "").replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .join("/")
  );
}
const text = (v) => v ?? "-",
  plural = (n, w) => n + " " + w + (Number(n) === 1 ? "" : "s"),
  sortNewestFirst = (rows) =>
    [...rows].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
const encodeParams = (obj) =>
  new URLSearchParams(
    Object.entries(obj).filter(([, v]) => v != null && v !== ""),
  ).toString();
if (typeof module !== "undefined")
  module.exports = { buildApiUrl, plural, text, sortNewestFirst, encodeParams };
if (typeof document !== "undefined") boot();
function boot() {
  const $ = (s) => document.querySelector(s),
    el = (id) => document.getElementById(id),
    form = el("filters"),
    content = el("content");
  const pages = {
    overview: "Overview",
    events: "Events",
    workloads: "Workloads",
    health: "Data health",
    export: "Export",
    settings: "Settings & about",
  };
  const icons = [
    "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    "M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11",
    "M3 7l9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5",
    "M2 12h5l3-8 4 16 3-8h5",
    "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
    "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 11v5m0-9v1",
  ];
  const names = {
    namespace: "Namespace",
    owner_name: "Workload",
    owner_kind: "Owner kind",
    pod: "Pod",
    container: "Container",
    event_type: "Event type",
    node_name: "Node",
    status: "Status",
    from: "From (UTC)",
    to: "To (UTC)",
    search: "Search",
    quality: "Quality flags",
  };
  const cols = {
    timestamp: "Time (UTC)",
    namespace: "Namespace",
    owner_name: "Workload",
    pod: "Pod",
    container: "Container",
    event_type: "Type",
    cpu_requests_before: "Request before",
    cpu_requests_after: "Request after",
    cpu_limits_before: "Limit before",
    cpu_limits_after: "Limit after",
    duration: "Duration",
    status: "Status",
    node_name: "Node",
    image: "Image",
    reason: "Reason",
    boost_name: "Boost name",
  };
  const esc = (v) =>
    String(v ?? "—").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const option = (v, label, sel) =>
    `<option value="${esc(v)}" ${v === sel ? "selected" : ""}>${esc(label)}</option>`;
  const btn = (id, label, c = "") =>
    `<button type="button" id="${id}" class="${c}">${label}</button>`;
  const tpl = (id) => el(id).innerHTML;
  const fmt = (n) =>
    n == null
      ? "—"
      : Number(n).toLocaleString("en-US", { maximumFractionDigits: 4 });
  const sec = (n) => (n == null ? "—" : fmt(n) + " s");
  const utc = (t) =>
    t == null || !Number.isFinite(+new Date(t))
      ? "Unavailable"
      : new Date(t).toISOString().slice(0, 19).replace("T", " ");
  function age(t) {
    if (t == null) return "No event";
    const n = (Date.now() - t) / 1000;
    return n < 0
      ? "Ahead of clock"
      : n < 60
        ? "Just now"
        : n < 3600
          ? Math.floor(n / 60) + " min ago"
          : n < 86400
            ? Math.floor(n / 3600) + " h ago"
            : Math.floor(n / 86400) + " d ago";
  }
  function local(k, d) {
    try {
      return JSON.parse(localStorage.getItem("cpu:" + k)) ?? d;
    } catch {
      return d;
    }
  }
  function save(k, v) {
    try {
      localStorage.setItem("cpu:" + k, JSON.stringify(v));
      return true;
    } catch {
      toast("Browser storage is unavailable");
      return false;
    }
  }
  let data,
    busy,
    toastTimer,
    refreshed,
    query = {},
    page,
    visible = local("cols", Object.keys(cols)),
    focusRows = [],
    workLimit = 30;
  function toast(s) {
    el("toast").textContent = s;
    el("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el("toast").hidden = true), 4200);
  }
  function theme(d) {
    document.documentElement.dataset.theme = d;
    el("theme").textContent = d === "dark" ? "Light mode" : "Dark mode";
  }
  theme(
    local(
      "theme",
      matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    ),
  );
  el("theme").onclick = () => {
    const d =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    theme(d);
    save("theme", d);
  };
  const url = (changes) => "?" + encodeParams({ ...query, ...changes });
  function go(changes, focus = false) {
    history.pushState(null, "", url({ offset: null, ...changes }));
    navigate();
    if (focus) $("h1").focus();
  }
  function navigate() {
    if ($("dialog").open) $("dialog").close();
    query = Object.fromEntries(new URLSearchParams(location.search));
    page = Object.hasOwn(pages, query.view) ? query.view : "overview";
    $("h1").textContent = pages[page];
    document.title = pages[page] + " · Kube Startup CPU Dashboard";
    $("nav").innerHTML = Object.entries(pages)
      .map(
        ([k, v], i) =>
          `<a href="${esc(url({ view: k, offset: null }))}" data-view="${k}" ${page === k ? 'aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[i]}"/></svg>${v}</a>`,
      )
      .join("");
    form.hidden = page === "settings";
    form.reset();
    for (const [k, v] of Object.entries(query))
      if (Object.hasOwn(names, k))
        form.elements.namedItem(k).value = ["from", "to"].includes(k)
          ? utc(v).replace(" ", "T").slice(0, 19)
          : v;
    el("chips").innerHTML = Object.keys(names)
      .filter((k) => query[k])
      .map(
        (k) =>
          `<button type="button" data-clear="${k}" title="Remove filter">${names[k]} · ${esc(k === "quality" ? "Flagged" : query[k])} ×</button>`,
      )
      .join("");
    if (el("chips").childElementCount)
      el("chips").insertAdjacentHTML(
        "beforeend",
        btn("resetFilters", "Clear all"),
      );
    workLimit = 30;
    refresh(false);
  }
  window.onpopstate = navigate;
  $("nav").onclick = (e) => {
    const a = e.target.closest("a");
    if (a && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      go({ view: a.dataset.view }, true);
    }
  };
  el("advanced").innerHTML =
    ["owner_name", "owner_kind", "pod", "container", "node_name", "status"]
      .map(
        (k) =>
          `<label>${names[k]}<input list="${k}s" name="${k}" placeholder="Any"><datalist id="${k}s"></datalist></label>`,
      )
      .join("") +
    ["from", "to"]
      .map(
        (k) =>
          `<label>${names[k]}<input name="${k}" type="datetime-local" step="1"></label>`,
      )
      .join("") +
    '<label>Data quality<select name="quality"><option value="">All rows</option><option value="1">Flagged rows</option></select></label>';
  el("more").onclick = () => {
    el("advanced").hidden = !el("advanced").hidden;
    el("more").setAttribute("aria-expanded", String(!el("advanced").hidden));
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const q = Object.fromEntries(new FormData(form));
    for (const k of ["from", "to"])
      if (q[k]) q[k] = new Date(q[k] + "Z").toISOString();
    go(q);
  };
  function clear() {
    go(Object.fromEntries(Object.keys(names).map((k) => [k, null])));
  }
  form.onclick = (e) => {
    if (e.target.dataset.clear) go({ [e.target.dataset.clear]: null });
    if (e.target.id === "resetFilters") clear();
  };
  el("sample").onclick = () => {
    history.pushState(
      null,
      "",
      "?view=overview" + (query.demo === "1" ? "" : "&demo=1"),
    );
    navigate();
  };
  el("refresh").onclick = () => refresh(true);
  function endpoint(extra = {}) {
    const q = { ...query, ...extra };
    delete q.view;
    return buildApiUrl(
      $("meta[name=app-base-path]").content,
      "api/explorer?" + encodeParams(q),
    );
  }
  async function request(extra, signal) {
    const r = await fetch(endpoint(extra), { signal, cache: "no-store" });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      throw Error(
        ([401, 403].includes(r.status)
          ? "Access denied. Check your session or permissions. "
          : r.status + " · ") +
          (b.error || "Unable to retrieve history") +
          (b.requestId ? " · Request " + b.requestId : ""),
      );
    }
    return r;
  }
  function status() {
    const s = data.summary,
      h = data.health;
    const stale =
      s.latest != null && Date.now() - s.latest > h.staleSeconds * 1000;
    el("loadStatus").innerHTML =
      `<span class="${stale ? "warn" : ""}">${stale ? "Older history · " : ""}Latest matching event · ${utc(s.latest)}${s.latest != null ? " UTC" : ""} (${age(s.latest)})</span><span>Last ingestion · ${utc(h.received)}${h.received ? " UTC" : ""}</span><span>Refreshed · ${utc(refreshed).slice(-8)} UTC</span>`;
    el("cluster").textContent =
      "Kube Startup CPU Dashboard" +
      (h.cluster ? "  /  " + h.cluster : "") +
      (h.demo ? "  /  Sample data" : "");
    el("sample").hidden = !h.demoEnabled;
    el("sample").textContent = h.demo ? "Return to live" : "View sample data";
    const alerts = [
      h.demo
        ? "Sample data · Isolated examples. Live history is unchanged."
        : "",
      s.overdue
        ? plural(s.overdue, "increase") + " past the revert window."
        : "",
      s.mismatch ? "CPU values differ on revert." : "",
      h.ingester === "Unreachable" ||
      h.ingester === "Unavailable" ||
      h.source === "No active stream" ||
      h.ingester === "No ready leader"
        ? "Check ingester connectivity in Data health."
        : "",
    ].filter(Boolean);
    el("notice").textContent = alerts.join(" ");
    el("notice").hidden = !alerts.length;
  }
  async function refresh(keep) {
    busy?.abort();
    const controller = (busy = new AbortController());
    if (!keep) {
      el("cluster").textContent = "Kube Startup CPU Dashboard";
      content.innerHTML = "";
      el("notice").hidden = true;
      el("sample").hidden = true;
      data = null;
    }
    el("loadStatus").textContent = "Loading history…";
    content.setAttribute("aria-busy", "true");
    const oldFocus = document.activeElement?.id;
    try {
      const result = await (await request({}, controller.signal)).json();
      if (busy !== controller) return;
      if (
        !result?.summary ||
        result.meta.rowCount !== result.summary.total ||
        result.timeline.buckets.reduce((a, b) => a + b.count, 0) !==
          result.summary.total
      )
        throw Error("Incomplete response. Refresh to retry.");
      data = result;
      refreshed = Date.now();
      status();
      for (const [k, opts] of Object.entries(data.options))
        if (el(k + "s"))
          el(k + "s").innerHTML = opts.map((v) => option(v, v)).join("");
      render();
      if (oldFocus && keep) el(oldFocus)?.focus({ preventScroll: true });
    } catch (e) {
      if (controller.signal.aborted) return;
      el("loadStatus").textContent =
        "Refresh failed" +
        (data ? " · Last successful refresh " + utc(refreshed) + " UTC" : "");
      el("notice").textContent = e.message;
      el("notice").hidden = false;
      content.innerHTML =
        '<div class="card empty"><h2>History unavailable</h2><p>Retry the request or clear the filters.</p>' +
        btn("retry", "Retry") +
        " " +
        btn("emptyClear", "Clear filters") +
        "</div>";
    } finally {
      if (busy === controller) {
        busy = null;
        content.removeAttribute("aria-busy");
      }
    }
  }
  function card(label, value, help, extra = "") {
    return `<div class="card stat"><h2>${label}</h2><strong>${value}</strong><div class="sub">${help}</div>${extra}</div>`;
  }
  function badge(label) {
    const color = ["Overdue", "Mismatch", "Unmatched"].includes(label)
      ? "bad"
      : ["Duplicate", "Unverified", "Pending"].includes(label)
        ? "warn"
        : ["Reverted", "revert"].includes(label)
          ? "good"
          : "";
    return `<span class="badge ${color}">${esc(label)}</span>`;
  }
  function table(title, heads, body) {
    return tpl("table")
      .replace("</caption>", () => esc(title) + "</caption>")
      .replace(
        "<thead></thead>",
        () =>
          "<thead><tr>" +
          heads.map((x) => '<th scope="col">' + x + "</th>").join("") +
          "</tr></thead>",
      )
      .replace("<tbody></tbody>", () => "<tbody>" + body + "</tbody>");
  }
  const tr = (arr, attrs = "") =>
    "<tr " +
    attrs +
    ">" +
    arr.map((v) => "<td>" + v + "</td>").join("") +
    "</tr>";
  function chart() {
    const { size, group, buckets } = data.timeline;
    const seconds = size / 1000,
      unit =
        seconds < 60
          ? sec(seconds)
          : seconds < 3600
            ? seconds / 60 + " min"
            : seconds < 86400
              ? seconds / 3600 + " h"
              : seconds / 86400 + " d";
    const keys = [
      ...new Set(buckets.flatMap((b) => Object.keys(b.series))),
    ].sort();
    const palette = [
      "var(--plot)",
      "var(--plot2)",
      "#bd7716",
      "#9961cb",
      "#cf5d7c",
      "#73869b",
    ];
    const colors = new Map(keys.map((k, i) => [k, palette[i % 6]]));
    const peak = Math.max(...buckets.map((b) => b.count), 1);
    const w = innerWidth < 550 ? 350 : 680,
      span = Math.max(size, buckets.at(-1).start - buckets[0].start + size),
      step = ((w - 50) * size) / span,
      bar = Math.min(step * 0.66, 60);
    let plot = "",
      rows = "";
    for (const y of [0, ...(peak > 1 ? [Math.floor(peak / 2)] : []), peak]) {
      const h = 126 - (105 * y) / peak;
      plot += `<line x1="32" x2="${w - 6}" y1="${h}" y2="${h}"/><text text-anchor="end" x="26" y="${h + 4}">${y}</text>`;
    }
    let last = -100;
    for (const b of buckets) {
      const x = 32 + ((b.start - buckets[0].start) / size) * step + step / 2;
      let y = 126;
      const title = utc(b.start);
      for (const [k, n] of Object.entries(b.series)) {
        const height = (n / peak) * 105;
        y -= height;
        plot += `<rect x="${x - bar / 2}" y="${y}" width="${bar}" height="${height}" fill="${colors.get(k)}"><title>${title} UTC · ${esc(k)} · ${plural(n, "event")}</title></rect>`;
        rows += tr([title, esc(k), n]);
      }
      if (x - last >= (w < 400 ? 82 : 76)) {
        plot += `<text x="${Math.max(44, Math.min(w - 39, x))}" y="148" text-anchor="middle">${span >= 86400000 ? title.slice(5, 10) : title.slice(11)}</text>`;
        last = x;
      }
    }
    return `<article class="card"><div class="heading"><h2>Event timeline</h2><label>Group by <select id="group">${["event_type", "namespace", "owner_name", "node_name"].map((k) => option(k, names[k], group)).join("")}</select></label></div>
 <div class="sub">${plural(data.summary.total, "event")} · ${plural(data.summary.increases, "boost")} · ${unit} buckets · UTC</div>
 <svg role="img" class="plot" viewBox="0 0 ${w} 160" aria-label="Events by time and ${names[group]}. See the data table below.">${plot}</svg>
 <div class="legend">${keys
   .slice(0, 12)
   .map(
     (k) =>
       `<span><svg class="swatch" aria-hidden="true"><rect width="10" height="10" fill="${colors.get(k)}"/></svg>${esc(k)}</span>`,
   )
   .join("")}${keys.length > 12 ? "All groups in table" : ""}</div>
 <small>Count per UTC interval, starting at the label. Empty intervals have zero events.</small>
 ${tpl("chartTable").replace("</tbody>", () => rows + "</tbody>")}</article>`;
  }
  function showColumn(r, k) {
    return k === "timestamp"
      ? utc(r.timestamp)
      : k === "duration"
        ? sec(r.duration)
        : k === "event_type" || k === "status"
          ? badge(r[k])
          : k === "pod"
            ? `<button class="link" data-open="${r.id}">${esc(r.pod)}</button>`
            : esc(r[k]);
  }
  function eventTable(compact = false) {
    const keys = compact
      ? [
          "pod",
          "namespace",
          "event_type",
          "cpu_requests_before",
          "cpu_requests_after",
          "duration",
          "status",
        ]
      : Object.keys(cols).filter((k) => visible.includes(k) || k === "pod");
    const list = compact ? data.items.slice(0, 6) : data.items;
    const headers = keys.map((k) =>
      compact
        ? cols[k]
        : `<button data-sort="${k}">${cols[k]}${(query.sort || "timestamp") === k ? (query.dir === "asc" ? " ↑" : " ↓") : ""}</button>`,
    );
    return table(
      "Matching event history",
      headers,
      list
        .map((r) =>
          tr(
            keys.map((k) => showColumn(r, k)),
            `data-row="${r.id}"`,
          ),
        )
        .join(""),
    );
  }
  function overview() {
    const s = data.summary,
      p = data.previous;
    const change = (k) =>
      p && p[k] != null && s[k] != null
        ? " <small>Previous period · " +
          fmt(p[k]) +
          " (" +
          (s[k] > p[k] ? "+" : "") +
          fmt(s[k] - p[k]) +
          ")</small>"
        : "";
    return `<div class="grid">
 ${card("Recorded events", fmt(s.total), plural(s.increases, "increase") + " · " + plural(s.reverts, "revert"), change("total"))}
 ${card("Pods observed", fmt(s.pods), plural(s.containers, "container") + " · distinct names within each pod", change("pods"))}
 ${card("Revert completion", s.completion == null ? "—" : fmt(Math.round(s.completion * 1000) / 10) + "%", s.reverted + " of " + s.increases + " increases matched without a known CPU mismatch", change("reverted"))}
 ${card("Median duration", sec(s.median), "p95 " + sec(s.p95) + " · " + plural(s.samples, "matched interval"), change("median"))}
 </div>
 <div class="split">${chart()}<article class="card"><div class="heading"><h2>Added CPU requests</h2></div><div class="amount">${fmt(s.cpuSeconds)} <small>CPU-seconds</small></div>
 <p class="sub">Sum of (after − before) in CPU cores × paired seconds. ${s.cpuSamples} eligible increases. Measures allocation, not usage or savings.</p>
 <h3>Namespaces by increases</h3><div class="bars">${data.namespaces
   .slice(0, 4)
   .map(
     (r, i) =>
       `<div><div class="row"><button class="link" data-ns="${i}">${esc(r.namespace)}</button><small>${plural(r.increases, "boost")} · ${fmt(r.cpuSeconds)} CPU-s</small></div><progress aria-label="${esc(r.namespace)} increases" max="${Math.max(1, s.increases)}" value="${r.increases}"></progress></div>`,
   )
   .join("")}</div></article></div>
 <article class="card"><div class="heading"><h2>Selected events</h2>${btn("allEvents", "Explore " + plural(s.total, "event"), "link")}</div>${eventTable(true)}</article>
 <article class="card"><div class="heading"><h2>Review queue</h2>${btn("healthPage", plural(s.quality, "flagged row") + " →", "link")}</div>
 ${data.issues.length ? data.issues.map((r) => `<div class="row"><button class="link" data-open="${r.id}">${esc(r.namespace)} / ${esc(r.pod)} · ${esc(r.container)}</button>${badge(r.status)}</div>`).join("") : "No overdue or unmatched records detected in this selection."}
 <small>${p ? "Compared with the preceding equal-length UTC interval." : "Choose a start and end with earlier observations for a previous-period comparison."}</small></article>`;
  }
  function events() {
    const views = local("views", []);
    return `<article class="card"><div class="heading"><h2>${plural(data.summary.total, "matching event")}</h2><div class="tools"><label>Saved views <select id="saved"><option value="">Choose…</option>${views.map((v, i) => option(String(i), v.name)).join("")}</select></label>${btn("save", "Save view")}${btn("forget", "Remove view")}${btn("share", "Copy link")}</div></div>
 <details><summary>Visible columns</summary><div class="tools">${Object.keys(
   cols,
 )
   .map(
     (k) =>
       `<label><input type="checkbox" data-col="${k}" ${k === "pod" ? "checked disabled" : visible.includes(k) ? "checked" : ""}> ${cols[k]}</label>`,
   )
   .join("")}</div></details>
 <p class="sub">Select a pod to inspect its pair. Times are UTC. Scroll horizontally for limits, node, image and reason.</p>
 <div id="eventsTable">${eventTable()}</div>
 <div class="row"><label>Rows <select id="limit">${[10, 25, 50, 100, 200].map((v) => option(v, v, data.limit)).join("")}</select></label>${tpl("pager")}</div></article>`;
  }
  function workloads() {
    const rows = data.workloads;
    return `<article class="card"><h2>Workload coverage</h2><p class="sub">${rows.length} groups by namespace and observed owner. Unreported means no owner was recorded. Policy selectors are unavailable. This dashboard does not control policies.</p>
 ${table(
   "Owner and namespace coverage",
   [
     "Namespace",
     "Workload",
     "Pods",
     "Containers",
     "Boosts",
     "Last increase · UTC",
     "Median",
     "CPU-s",
     "Overdue",
     "Mismatches",
   ],
   rows
     .slice(0, workLimit)
     .map((r, i) =>
       tr([
         esc(r.namespace),
         `<button class="link" data-owner="${i}">${esc([r.owner_kind, r.owner_name].filter(Boolean).join("/") || "Unreported")}</button>`,
         r.pods,
         r.containers,
         r.increases,
         utc(r.lastBoost),
         sec(r.median),
         fmt(r.cpuSeconds),
         r.overdue,
         r.mismatch,
       ]),
     )
     .join(""),
 )}
 ${rows.length > workLimit ? btn("moreOwners", "Show more") : ""}</article>`;
  }
  function health() {
    const s = data.summary,
      h = data.health;
    return `<div class="grid">${card("Controller source", esc(h.source), "A stream shows connectivity. It does not guarantee delivery.")}
 ${card("Ingester", esc(h.ingester), "Readiness and leadership from the headless health service.")}
 ${card("Database", esc(h.database), "The history query succeeded. Last received · " + utc(h.received) + (h.received ? " UTC" : ""))}
 ${card("Flagged rows", s.quality, "Selected events with at least one quality note.")}</div>
 <article class="card"><h2>Reconciliation</h2><p>${s.overdue} overdue · ${s.mismatch} mismatched · ${s.unmatched} unpaired reverts · ${s.duplicates} possible duplicates</p>
 <p>Overdue means no compatible revert was observed within ${h.windowSeconds} seconds. A missing log alone cannot prove a controller failure. The source emits increase and revert records only.</p>
 <p>${h.demo ? "Sample data has no live ingestion counters." : esc(h.duplicates) + " repeated event IDs ignored and " + esc(h.writeErrors) + " failed writes on this dashboard replica since startup. Dropped events are not reported by the source."}</p>
 <p>History older than ${h.staleSeconds} seconds is marked older. The latest event belongs to your selection. Last ingestion is the latest stored receipt across this dataset. Events stored before the upgrade may lack receipt times.</p>
 ${btn("flagged", "Inspect flagged events")} ${btn("overdue", "Inspect overdue boosts")}</article>`;
  }
  function exportsView() {
    const m = data.meta,
      h = data.health;
    return `<article class="card"><h2>Export ${plural(m.rowCount, "event")}</h2><p>All matching rows across every page · UTC · ${h.demo ? "Sample data" : "Live history"}</p><p>Filters and sort · ${esc(encodeParams(m.filters) || "All history, newest first")}</p>
 <p class="sub">Includes row count, generation time and filters. The export is rejected if the selected history changes. Limit ${fmt(h.exportLimit)} rows per file.</p>
 ${m.rowCount > h.exportLimit ? '<p class="warning">Narrow the filters before exporting. No rows will be truncated.</p>' : m.rowCount ? btn("csv", "Download CSV", "primary") + " " + btn("json", "Download JSON") : "No matching rows to export."}<p id="downloadStatus" role="status"></p></article>`;
  }
  function settings() {
    return `<article class="card"><h2>Preferences</h2><div class="actions"><label><input type="checkbox" id="auto" ${local("auto", true) ? "checked" : ""}> Refresh visible pages every ${interval / 1000} seconds</label></div>
 <p>Time zone · UTC. Theme, saved views and visible columns are stored in this browser. Share links only with authorized readers.</p></article>
 <article class="card"><h2>Kube Startup CPU Dashboard · 0.2.0</h2><p>Google’s kube-startup-cpu-boost controller applies and reverts CPU changes. Mohankrishna Podile’s Go ingester and Node.js dashboard measure and preserve per-container history. This independent project is not affiliated with Google.</p>
 <p>Durations use logged event times. The request integral does not measure application startup latency. Unverified matches, missing values and inferred fields appear in event details.</p><a href="https://github.com/krishnamanaiducloud/kube-startup-cpu-dashboard">Project documentation</a></article>`;
  }
  function render() {
    const empty =
      !data.summary.total && !["health", "export", "settings"].includes(page);
    content.innerHTML =
      (empty
        ? '<div class="card empty"><h2>No matching events</h2><p>Check the selected filters, time range and source status.</p>' +
          btn("emptyClear", "Clear filters") +
          " " +
          btn("healthPage", "View data health") +
          "</div>"
        : "") +
      (!empty || page === "events"
        ? {
            overview,
            events,
            workloads,
            health,
            export: exportsView,
            settings,
          }[page]()
        : "");
    if (el("previousPage")) {
      const { offset, limit, items, summary } = data;
      el("previousPage").disabled = !offset;
      el("nextPage").disabled = offset + limit >= summary.total;
      $(".pager span").textContent =
        (items.length ? offset + 1 + "–" + (offset + items.length) : "0") +
        " of " +
        summary.total;
    }
  }
  function detail(id) {
    const r = [...data.items, ...data.issues].find((x) => x.id == id);
    if (!r) return;
    const rows = [r, r.partner]
      .filter(Boolean)
      .sort(
        (a, b) =>
          Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.id - b.id,
      );
    el("details").innerHTML =
      `<h2 id="detailName">${esc(r.pod)}</h2><p>${esc(r.namespace)} / ${esc(r.container)} · ${badge(r.status)}</p>
 <p>Duration · ${sec(r.duration)}. Paired evidence may be outside the filters.</p>
 ${rows
   .map(
     (v) => `<hr><h3>${utc(v.timestamp)} UTC · ${esc(v.event_type)}</h3>
 <dl>${Object.entries({
   ...cols,
   event_uid: "Source event ID",
   id: "Stored row",
   source: "Source",
   pod_uid: "Pod UID",
   received_at: "Received (UTC)",
 })
   .filter(
     ([k]) => !["timestamp", "event_type", "duration", "status"].includes(k),
   )
   .map(([k, label]) => `<dt>${label}</dt><dd>${esc(v[k])}</dd>`)
   .join("")}</dl>
 <p class="sub">${v.enriched ? "Missing metadata filled from the paired event. " : ""}${esc(v.notes.join(" · ") || "No quality flags")}. ${v.inferred == null && v.event_type === "revert" ? "Historical CPU values may have been inferred." : ""}</p>`,
   )
   .join("")}`;
    $("dialog").showModal();
  }
  async function download(format) {
    const status = el("downloadStatus"),
      snapshot = data.meta.snapshot;
    status.textContent = "Preparing export…";
    try {
      const response = await request({ format, snapshot });
      const blob = await response.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download =
        "boosts-" +
        (query.demo === "1" ? "sample-" : "") +
        Date.now() +
        "." +
        format;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      status.textContent =
        "Prepared " +
        response.headers.get("X-Total-Count") +
        " rows · " +
        response.headers.get("X-Export-Generated-At") +
        " UTC";
    } catch (e) {
      status.textContent = e.message;
    }
  }
  content.onchange = (e) => {
    const t = e.target;
    if (t.dataset.col) {
      visible = t.checked
        ? [...visible, t.dataset.col]
        : visible.filter((c) => c !== t.dataset.col);
      save("cols", visible);
      el("eventsTable").innerHTML = eventTable();
    }
    if (["limit", "group"].includes(t.id)) go({ [t.id]: t.value });
    if (t.id === "auto") save("auto", t.checked);
    if (t.id === "saved" && t.value !== "") {
      const v = local("views", [])[+t.value];
      if (v) {
        history.pushState(null, "", "?" + v.search);
        navigate();
        el("saved")?.setAttribute("aria-label", "Saved views");
      }
    }
  };
  content.onclick = async (e) => {
    const target = e.target.closest("button,tr[data-row]");
    if (!target) return;
    const d = target.dataset;
    if (d.sort)
      return go({
        sort: d.sort,
        dir: query.sort === d.sort && query.dir === "asc" ? "desc" : "asc",
      });
    if (d.open || d.row) return detail(d.open || d.row);
    if (d.ns)
      return go({ view: "events", namespace: data.namespaces[d.ns].namespace });
    if (d.owner) {
      const r = data.workloads[d.owner];
      return go({
        view: "events",
        namespace: r.namespace,
        owner_name: r.owner_name || "Unreported",
        owner_kind: r.owner_kind || "Unreported",
      });
    }
    switch (target.id) {
      case "retry":
        return refresh(false);
      case "emptyClear":
        return clear();
      case "healthPage":
        return go({ view: "health" });
      case "allEvents":
        return go({ view: "events" });
      case "flagged":
        return go({ view: "events", quality: "1" });
      case "overdue":
        return go({ view: "events", status: "Overdue" });
      case "moreOwners":
        workLimit += 30;
        return render();
      case "previousPage":
        return go({ offset: Math.max(0, data.offset - data.limit) });
      case "nextPage":
        return go({ offset: data.offset + data.limit });
      case "save": {
        const name = prompt("Name this saved view")?.trim();
        if (name) {
          const list = local("views", []).filter((v) => v.name !== name);
          list.push({ name, search: location.search.slice(1) });
          if (save("views", list)) {
            render();
            toast("View saved in this browser");
          }
        }
        break;
      }
      case "forget": {
        const views = local("views", []),
          idx = views.findIndex((v) => v.search === location.search.slice(1));
        if (idx < 0) return toast("Open a saved view first");
        views.splice(idx, 1);
        if (save("views", views)) {
          render();
          toast("View removed");
        }
        break;
      }
      case "share":
        try {
          await navigator.clipboard.writeText(location.href);
          toast("Link copied");
        } catch {
          toast("Copy the address from the browser bar");
        }
        break;
      case "csv":
      case "json":
        return download(target.id);
    }
  };
  const interval =
    Number($("meta[name=app-refresh-interval]").content) || 30000;
  setInterval(() => {
    if (
      !document.hidden &&
      !busy &&
      local("auto", true) &&
      !$("dialog").open &&
      !$("details[open]") &&
      !content.contains(document.activeElement) &&
      !["settings", "export"].includes(page)
    )
      refresh(true);
  }, interval);
  navigate();
}
