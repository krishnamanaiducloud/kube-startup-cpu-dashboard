const state = {
  events: [],
  timelineHits: [],
  timelineSelection: null,
  timer: null,
  resizeTimer: null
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

function cssColor(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function eventType(event) {
  return text(event.event_type).toLowerCase();
}

function roundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function chartTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function sortNewestFirst(events) {
  return [...events].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

function plural(value, word) {
  return `${number(value)} ${word}${value === 1 ? "" : "s"}`;
}

function describeTimelineHit(hit) {
  const type = hit.type === "revert" ? "revert" : "increase";
  const label = type === "revert" ? "Revert" : "Increase";
  return `${label}: ${plural(hit.events.length, "event")} from ${chartTime(hit.bucketStart)} to ${chartTime(hit.bucketEnd)}`;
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
    const type = eventType(event);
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
    detail.textContent = `${text(event.pod)} - ${localTime(event.timestamp)}`;
    item.append(title, detail);
    return item;
  }));
}

function drawEmptyTimeline(ctx, width, height, padding, chartWidth, chartHeight, colors) {
  for (let i = 1; i <= 3; i += 1) {
    const y = padding.top + (chartHeight / 4) * i;
    ctx.strokeStyle = colors.grid;
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(width - padding.right, y);
    ctx.stroke();
  }

  ctx.fillStyle = colors.text;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "14px Inter, system-ui, sans-serif";
  ctx.fillText("No events in this time window", padding.left + chartWidth / 2, padding.top + chartHeight / 2);
}

function renderTimeline(events) {
  const canvas = document.getElementById("timeline");
  const ctx = canvas.getContext("2d");
  const host = canvas.parentElement || canvas;
  const rect = host.getBoundingClientRect();
  const width = Math.max(1, Math.floor(rect.width || 980));
  const height = Math.max(1, Math.floor(rect.height || 320));
  const ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);

  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  state.timelineHits = [];

  const colors = {
    axis: cssColor("--line-strong", "#c5cfdd"),
    grid: cssColor("--line", "#d7dee8"),
    text: cssColor("--muted", "#667085"),
    strong: cssColor("--text", "#182132"),
    increase: cssColor("--increase", "#0f9f6e"),
    revert: cssColor("--revert", "#d97706")
  };
  const padding = { top: 24, right: 24, bottom: 46, left: 52 };
  const chartWidth = Math.max(1, width - padding.left - padding.right);
  const chartHeight = Math.max(1, height - padding.top - padding.bottom);
  const baseY = height - padding.bottom;

  ctx.strokeStyle = colors.axis;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padding.left, padding.top);
  ctx.lineTo(padding.left, baseY);
  ctx.lineTo(width - padding.right, baseY);
  ctx.stroke();

  ctx.font = "12px Inter, system-ui, sans-serif";
  ctx.fillStyle = colors.text;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";

  const sorted = events
    .map((event) => ({ ...event, _time: new Date(event.timestamp).getTime() }))
    .filter((event) => !Number.isNaN(event._time))
    .sort((a, b) => a._time - b._time);

  if (!sorted.length) {
    state.timelineSelection = null;
    drawEmptyTimeline(ctx, width, height, padding, chartWidth, chartHeight, colors);
    return;
  }

  const minTime = Math.min(...sorted.map((event) => event._time));
  const maxTime = Math.max(...sorted.map((event) => event._time));
  const buckets = Math.max(8, Math.min(34, Math.round(chartWidth / 38)));
  const bucketSize = Math.max(1, (maxTime - minTime || 1) / buckets);
  const series = Array.from({ length: buckets }, (_, index) => {
    const bucketStart = minTime + index * bucketSize;
    return {
      increase: 0,
      revert: 0,
      increaseEvents: [],
      revertEvents: [],
      bucketStart,
      bucketEnd: Math.min(maxTime, bucketStart + bucketSize)
    };
  });

  sorted.forEach((event) => {
    const index = Math.min(buckets - 1, Math.floor((event._time - minTime) / bucketSize));
    if (eventType(event) === "revert") {
      series[index].revert += 1;
      series[index].revertEvents.push(event);
    } else {
      series[index].increase += 1;
      series[index].increaseEvents.push(event);
    }
  });

  const maxValue = Math.max(1, ...series.map((point) => point.increase + point.revert));

  for (let i = 0; i <= 4; i += 1) {
    const y = padding.top + (chartHeight / 4) * i;
    const value = Math.round(maxValue - (maxValue / 4) * i);
    ctx.strokeStyle = i === 4 ? colors.axis : colors.grid;
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(width - padding.right, y);
    ctx.stroke();

    ctx.fillStyle = colors.text;
    ctx.textAlign = "right";
    ctx.fillText(String(value), padding.left - 10, y);
  }

  const slot = chartWidth / buckets;
  const barWidth = Math.max(6, Math.min(22, slot * 0.58));
  const hitPadding = 5;

  series.forEach((point, index) => {
    const x = padding.left + index * slot + (slot - barWidth) / 2;
    const increaseHeight = point.increase > 0 ? Math.max(3, (point.increase / maxValue) * chartHeight) : 0;
    const revertHeight = point.revert > 0 ? Math.max(3, (point.revert / maxValue) * chartHeight) : 0;

    if (increaseHeight > 0) {
      const segment = {
        index,
        type: "increase",
        count: point.increase,
        events: point.increaseEvents,
        bucketStart: point.bucketStart,
        bucketEnd: point.bucketEnd,
        x,
        y: baseY - increaseHeight,
        width: barWidth,
        height: increaseHeight
      };
      ctx.fillStyle = colors.increase;
      roundedRect(ctx, segment.x, segment.y, segment.width, segment.height, 4);
      ctx.fill();
      drawSelectedSegment(ctx, segment, colors);
      state.timelineHits.push(toTimelineHit(segment, hitPadding));
    }

    if (revertHeight > 0) {
      const segment = {
        index,
        type: "revert",
        count: point.revert,
        events: point.revertEvents,
        bucketStart: point.bucketStart,
        bucketEnd: point.bucketEnd,
        x,
        y: baseY - increaseHeight - revertHeight,
        width: barWidth,
        height: revertHeight
      };
      ctx.fillStyle = colors.revert;
      roundedRect(ctx, segment.x, segment.y, segment.width, segment.height, 4);
      ctx.fill();
      drawSelectedSegment(ctx, segment, colors);
      state.timelineHits.push(toTimelineHit(segment, hitPadding));
    }
  });

  ctx.fillStyle = colors.text;
  ctx.font = "12px Inter, system-ui, sans-serif";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillText(chartTime(minTime), padding.left, baseY + 14);
  ctx.textAlign = "right";
  ctx.fillText(chartTime(maxTime), width - padding.right, baseY + 14);

  ctx.fillStyle = colors.strong;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.font = "12px Inter, system-ui, sans-serif";
  ctx.fillText("Events", padding.left, 8);
}

function toTimelineHit(segment, padding) {
  return {
    ...segment,
    hitX: segment.x - padding,
    hitY: segment.y - padding,
    hitWidth: segment.width + padding * 2,
    hitHeight: segment.height + padding * 2
  };
}

function timelineSelectionMatches(segment) {
  const selection = state.timelineSelection;
  return Boolean(
    selection
      && selection.type === segment.type
      && selection.bucketStart === segment.bucketStart
      && selection.bucketEnd === segment.bucketEnd
  );
}

function drawSelectedSegment(ctx, segment, colors) {
  if (!timelineSelectionMatches(segment)) return;

  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = colors.strong;
  roundedRect(ctx, segment.x - 2, segment.y - 2, segment.width + 4, segment.height + 4, 6);
  ctx.stroke();
  ctx.restore();
}

function canvasPoint(event, canvas) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top
  };
}

function findTimelineHit(event) {
  const point = canvasPoint(event, event.currentTarget);
  return [...state.timelineHits].reverse().find((hit) => (
    point.x >= hit.hitX
      && point.x <= hit.hitX + hit.hitWidth
      && point.y >= hit.hitY
      && point.y <= hit.hitY + hit.hitHeight
  ));
}

function showTimelineSelection(hit) {
  if (!hit) {
    state.timelineSelection = null;
    renderTable(state.events);
    renderInsights(state.events);
    renderTimeline(state.events);
    return;
  }

  state.timelineSelection = {
    type: hit.type,
    bucketStart: hit.bucketStart,
    bucketEnd: hit.bucketEnd
  };

  const selectedEvents = sortNewestFirst(hit.events);
  renderTable(selectedEvents);
  renderInsights(selectedEvents);
  renderTimeline(state.events);
  document.getElementById("events")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function loadData() {
  const query = encodeParams(getFilters());
  const [summary, events, namespaces] = await Promise.all([
    fetchJSON(`api/stats/summary?${query}`),
    fetchJSON(`api/boosts?${query}`),
    fetchJSON("api/meta/namespaces")
  ]);

  state.events = events;
  state.timelineSelection = null;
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

function scheduleTimelineRender() {
  clearTimeout(state.resizeTimer);
  state.resizeTimer = setTimeout(() => renderTimeline(state.events), 80);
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

const timelineCanvas = document.getElementById("timeline");
timelineCanvas.addEventListener("click", (event) => {
  showTimelineSelection(findTimelineHit(event));
});
timelineCanvas.addEventListener("mousemove", (event) => {
  const hit = findTimelineHit(event);
  timelineCanvas.style.cursor = hit ? "pointer" : "default";
  timelineCanvas.title = hit ? describeTimelineHit(hit) : "";
});
timelineCanvas.addEventListener("mouseleave", () => {
  timelineCanvas.style.cursor = "default";
  timelineCanvas.title = "";
});

if ("ResizeObserver" in window) {
  const observer = new ResizeObserver(scheduleTimelineRender);
  observer.observe(timelineCanvas.parentElement || timelineCanvas);
} else {
  window.addEventListener("resize", scheduleTimelineRender);
}

loadData().catch((error) => {
  console.error(error);
  renderTable([]);
  renderInsights([]);
  renderTimeline([]);
});
