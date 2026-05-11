const state = {
  events: [],
  timer: null
};

function apiUrl(path) {
  const base = document.querySelector('meta[name="app-base-path"]')?.content || ".";
  const cleanBase = base.endsWith("/") ? base.slice(0, -1) : base;
  return `${cleanBase}/${path.replace(/^\/+/, "")}`;
}

async function fetchJSON(path) {
  const response = await fetch(apiUrl(path), { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status}`);
  }
  return response.json();
}

function encodeParams(params) {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

function getFilters() {
  return {
    range: document.getElementById("range").value,
    namespace: document.getElementById("namespace").value.trim(),
    search: document.getElementById("search").value.trim(),
    from: document.getElementById("from").value,
    to: document.getElementById("to").value
  };
}

function number(value) {
  return Number(value || 0).toLocaleString();
}

function localTime(iso) {
  if (!iso) return "No events yet";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function text(value, fallback = "-") {
  return value === undefined || value === null || value === "" ? fallback : String(value);
}

function setSummary(summary) {
  document.getElementById("statTotalEvents").textContent = number(summary.total_events);
  document.getElementById("statIncreases").textContent = number(summary.increase_events);
  document.getElementById("statReverts").textContent = number(summary.revert_events);
  document.getElementById("statUniquePods").textContent = number(summary.unique_pods);
  document.getElementById("statUniqueBoosts").textContent = `${number(summary.unique_boosts)} boosts`;
  document.getElementById("lastUpdated").textContent = `Latest event: ${localTime(summary.latest_event)}`;
}

function setNamespaces(namespaces) {
  const list = document.getElementById("namespaceList");
  list.replaceChildren(...namespaces.map((namespace) => {
    const option = document.createElement("option");
    option.value = namespace;
    return option;
  }));
}

function cpuPair(before, after) {
  return `${text(before)} / ${text(after)}`;
}

function renderTable(events) {
  const body = document.getElementById("eventsBody");
  document.getElementById("rowCount").textContent = `${number(events.length)} rows`;

  if (!events.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 11;
    cell.className = "empty-state";
    cell.textContent = "No boost events match the selected filters.";
    row.appendChild(cell);
    body.replaceChildren(row);
    return;
  }

  const rows = events.map((event) => {
    const row = document.createElement("tr");
    const type = text(event.event_type).toLowerCase();
    const cells = [
      localTime(event.timestamp),
      text(event.namespace),
      text(event.boost_name),
      text(event.pod),
      text(event.container),
      workload(event),
      "",
      cpuPair(event.cpu_requests_before, event.cpu_limits_before),
      cpuPair(event.cpu_requests_after, event.cpu_limits_after),
      text(event.image),
      text(event.reason || event.source)
    ];

    cells.forEach((value, index) => {
      const cell = document.createElement("td");
      if (index === 6) {
        const pill = document.createElement("span");
        pill.className = `type ${type}`;
        pill.textContent = type;
        cell.appendChild(pill);
      } else {
        cell.textContent = value;
      }
      row.appendChild(cell);
    });

    return row;
  });

  body.replaceChildren(...rows);
}

function workload(event) {
  const name = text(event.owner_name, "");
  if (!name) return "-";
  return `${text(event.owner_kind, "Owner")}/${name}`;
}

function renderInsights(events) {
  const target = document.getElementById("insights");
  const latest = events.slice(0, 4);
  if (!latest.length) {
    const item = document.createElement("div");
    item.className = "insight-item";
    item.innerHTML = "<strong>No live signal</strong><span>Waiting for controller events.</span>";
    target.replaceChildren(item);
    return;
  }

  target.replaceChildren(...latest.map((event) => {
    const item = document.createElement("div");
    item.className = "insight-item";
    const title = document.createElement("strong");
    title.textContent = `${text(event.event_type)}: ${text(event.container)} in ${text(event.namespace)}`;
    const detail = document.createElement("span");
    detail.textContent = `${text(event.pod)} • ${localTime(event.timestamp)}`;
    item.append(title, detail);
    return item;
  }));
}

function renderTimeline(events) {
  const canvas = document.getElementById("timeline");
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);

  const padding = { top: 28, right: 24, bottom: 34, left: 44 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;

  ctx.strokeStyle = "#d6e1f0";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padding.left, padding.top);
  ctx.lineTo(padding.left, height - padding.bottom);
  ctx.lineTo(width - padding.right, height - padding.bottom);
  ctx.stroke();

  if (!events.length) {
    ctx.fillStyle = "#657184";
    ctx.font = "15px system-ui";
    ctx.fillText("No events in this time window", padding.left + 12, padding.top + 28);
    return;
  }

  const sorted = [...events].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const times = sorted.map((event) => new Date(event.timestamp).getTime());
  const minTime = Math.min(...times);
  const maxTime = Math.max(...times);
  const buckets = Math.max(8, Math.min(36, sorted.length));
  const bucketSize = Math.max(1, (maxTime - minTime || 1) / buckets);
  const series = Array.from({ length: buckets }, () => ({ increase: 0, revert: 0 }));

  sorted.forEach((event) => {
    const index = Math.min(buckets - 1, Math.floor((new Date(event.timestamp).getTime() - minTime) / bucketSize));
    if (event.event_type === "revert") series[index].revert += 1;
    else series[index].increase += 1;
  });

  const maxValue = Math.max(1, ...series.map((point) => point.increase + point.revert));
  const barGap = 5;
  const barWidth = Math.max(8, chartWidth / buckets - barGap);

  series.forEach((point, index) => {
    const x = padding.left + index * (chartWidth / buckets) + barGap / 2;
    const increaseHeight = (point.increase / maxValue) * chartHeight;
    const revertHeight = (point.revert / maxValue) * chartHeight;
    const baseY = height - padding.bottom;

    ctx.fillStyle = "#0f6bff";
    ctx.fillRect(x, baseY - increaseHeight, barWidth, increaseHeight);
    ctx.fillStyle = "#bc5c00";
    ctx.fillRect(x, baseY - increaseHeight - revertHeight, barWidth, revertHeight);
  });

  ctx.fillStyle = "#657184";
  ctx.font = "12px system-ui";
  ctx.fillText(String(maxValue), 10, padding.top + 4);
  ctx.fillText("0", 28, height - padding.bottom + 4);
}

async function loadData() {
  const query = encodeParams(getFilters());
  const [summary, events, namespaces] = await Promise.all([
    fetchJSON(`api/stats/summary?${query}`),
    fetchJSON(`api/boosts?${query}`),
    fetchJSON("api/meta/namespaces")
  ]);

  state.events = events;
  setSummary(summary);
  setNamespaces(namespaces);
  renderTable(events);
  renderInsights(events);
  renderTimeline(events);
}

function exportData(format) {
  const query = encodeParams({ ...getFilters(), format });
  window.location.href = apiUrl(`api/boosts/export?${query}`);
}

["range", "namespace", "search", "from", "to"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () => loadData().catch(console.error));
});
document.getElementById("search").addEventListener("input", () => {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => loadData().catch(console.error), 300);
});
document.getElementById("refresh").addEventListener("click", () => loadData().catch(console.error));
document.getElementById("exportCsv").addEventListener("click", () => exportData("csv"));
document.getElementById("exportJson").addEventListener("click", () => exportData("json"));

loadData().catch((error) => {
  console.error(error);
  renderTable([]);
  renderInsights([]);
});
