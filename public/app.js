const state = {
  events: [],
  timelineHits: [],
  timelineSelection: null,
  timer: null,
  autoTimer: null,
  resizeTimer: null,
  controller: null,
  loadPromise: null,
  refreshQueued: false,
  loadedOnce: false,
  lastSuccessfulAt: null,
  pagination: {
    limit: 100,
    offset: 0,
    total: 0
  }
};

function buildApiUrl(basePath, requestPath) {
  const normalizedBase = !basePath || basePath === "/"
    ? ""
    : `/${String(basePath).replace(/^\/+|\/+$/g, "")}`;
  return `${normalizedBase}/${String(requestPath).replace(/^\/+/, "")}`;
}

function apiUrl(requestPath) {
  const base = document.querySelector('meta[name="app-base-path"]')?.content || "/";
  return buildApiUrl(base, requestPath);
}

async function fetchJSON(requestPath, signal) {
  const response = await fetch(apiUrl(requestPath), {
    headers: { Accept: "application/json" },
    signal
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json()).error || "";
    } catch {
      // The status is sufficient when an upstream returns a non-JSON error.
    }
    const requestId = response.headers.get("x-request-id");
    throw new Error(
      `${detail || `Request failed: ${response.status}`}${requestId ? ` (request ${requestId})` : ""}`
    );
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
  const from = document.getElementById("from").value;
  const to = document.getElementById("to").value;
  return {
    // Custom timestamps replace, rather than partially combine with, the preset.
    range: from || to ? "" : document.getElementById("range").value,
    namespace: document.getElementById("namespace").value.trim(),
    search: document.getElementById("search").value.trim(),
    from,
    to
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
  const selected = Boolean(state.timelineSelection);
  const start = state.pagination.total === 0 ? 0 : state.pagination.offset + 1;
  const end = Math.min(
    state.pagination.offset + state.events.length,
    state.pagination.total
  );
  document.getElementById("rowCount").textContent = selected
    ? `${number(events.length)} selected on this page`
    : `Showing ${number(start)}–${number(end)} of ${number(state.pagination.total)}`;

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

function updatePagination() {
  const { limit, offset, total } = state.pagination;
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));
  document.getElementById("pageStatus").textContent = `Page ${number(page)} of ${number(pages)}`;
  document.getElementById("previousPage").disabled = offset <= 0;
  document.getElementById("nextPage").disabled = offset + limit >= total;
  document.getElementById("pageSize").value = String(limit);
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
    renderTimelineAlternative([]);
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

  renderTimelineAlternative(series);

  // Round the scale up to a multiple of the four grid intervals so every tick is a whole count.
  const maxValue = Math.ceil(Math.max(1, ...series.map((point) => point.increase + point.revert)) / 4) * 4;

  for (let i = 0; i <= 4; i += 1) {
    const y = padding.top + (chartHeight / 4) * i;
    const value = maxValue - (maxValue / 4) * i;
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

function renderTimelineAlternative(series) {
  const body = document.getElementById("timelineDataBody");
  if (!body) return;
  if (!series.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 3;
    cell.className = "empty-state";
    cell.textContent = "No events in this time window.";
    row.appendChild(cell);
    body.replaceChildren(row);
    return;
  }

  const rows = series
    .filter((point) => point.increase > 0 || point.revert > 0)
    .map((point) => {
      const row = document.createElement("tr");
      const interval = document.createElement("th");
      interval.scope = "row";
      interval.textContent = `${chartTime(point.bucketStart)} – ${chartTime(point.bucketEnd)}`;
      row.append(interval);

      ["increase", "revert"].forEach((type) => {
        const cell = document.createElement("td");
        const count = point[type];
        if (count > 0) {
          const button = document.createElement("button");
          button.className = "chart-data-button";
          button.type = "button";
          button.textContent = plural(count, "event");
          button.setAttribute(
            "aria-label",
            `Show ${plural(count, `${type} event`)} from ${chartTime(point.bucketStart)} to ${chartTime(point.bucketEnd)}`
          );
          button.addEventListener("click", () => showTimelineSelection({
            type,
            events: point[`${type}Events`],
            bucketStart: point.bucketStart,
            bucketEnd: point.bucketEnd
          }));
          cell.append(button);
        } else {
          cell.textContent = "0";
        }
        row.append(cell);
      });
      return row;
    });
  body.replaceChildren(...rows);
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
  const clearButton = document.getElementById("clearChartFilter");
  if (!hit) {
    state.timelineSelection = null;
    if (clearButton) clearButton.hidden = true;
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
  if (clearButton) clearButton.hidden = false;

  const selectedEvents = sortNewestFirst(hit.events);
  renderTable(selectedEvents);
  renderInsights(selectedEvents);
  renderTimeline(state.events);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  document.getElementById("events")?.scrollIntoView({
    behavior: reducedMotion ? "auto" : "smooth",
    block: "start"
  });
}

function setLoadStatus(kind, message) {
  const status = document.getElementById("loadStatus");
  status.className = `status-banner ${kind}`;
  status.textContent = message;
  const loadbar = document.getElementById("loadbar");
  if (loadbar) loadbar.hidden = kind !== "loading";
}

async function loadDataOnce() {
  const controller = new AbortController();
  state.controller = controller;
  const refreshButton = document.getElementById("refresh");
  refreshButton.disabled = true;
  refreshButton.setAttribute("aria-busy", "true");
  setLoadStatus("loading", state.loadedOnce ? "Refreshing dashboard data…" : "Loading dashboard data…");

  const query = encodeParams({
    ...getFilters(),
    includeTotal: true,
    limit: state.pagination.limit,
    offset: state.pagination.offset
  });

  try {
    const [summary, eventPage, namespaces] = await Promise.all([
      fetchJSON(`api/stats/summary?${query}`, controller.signal),
      fetchJSON(`api/boosts?${query}`, controller.signal),
      fetchJSON("api/meta/namespaces", controller.signal)
    ]);
    if (!eventPage || !Array.isArray(eventPage.items)) {
      throw new Error("The events API returned an invalid response");
    }

    const pageLimit = Math.max(1, Number(eventPage.limit));
    const pageTotal = Math.max(0, Number(eventPage.total));
    const pageOffset = Math.max(0, Number(eventPage.offset));
    if (pageTotal > 0 && pageOffset >= pageTotal) {
      state.pagination.offset = Math.floor((pageTotal - 1) / pageLimit) * pageLimit;
      state.refreshQueued = true;
      return;
    }
    state.events = eventPage.items;
    state.pagination = {
      limit: pageLimit,
      offset: pageTotal === 0 ? 0 : pageOffset,
      total: pageTotal
    };
    state.timelineSelection = null;
    state.loadedOnce = true;
    state.lastSuccessfulAt = new Date();
    setSummary(summary);
    setNamespaces(namespaces);
    renderTable(state.events);
    renderInsights(state.events);
    renderTimeline(state.events);
    updatePagination();
    document.getElementById("clearChartFilter").hidden = true;
    document.getElementById("lastUpdated").textContent =
      `Latest event: ${localTime(summary.latest_event)} · Refreshed ${state.lastSuccessfulAt.toLocaleTimeString()}`;
    setLoadStatus(
      "success",
      `Dashboard data is current. ${number(state.pagination.total)} matching events.`
    );
  } catch (error) {
    if (error.name === "AbortError") return;
    console.error(error);
    const staleMessage = state.lastSuccessfulAt
      ? ` Showing data last refreshed ${state.lastSuccessfulAt.toLocaleTimeString()}.`
      : " No dashboard data has loaded yet.";
    setLoadStatus("error", `Could not refresh dashboard data: ${error.message}.${staleMessage}`);
    if (!state.loadedOnce) {
      state.pagination.total = 0;
      renderTable([]);
      renderInsights([]);
      renderTimeline([]);
      updatePagination();
    }
  } finally {
    if (state.controller === controller) state.controller = null;
    refreshButton.disabled = false;
    refreshButton.removeAttribute("aria-busy");
  }
}

function requestDataRefresh({ resetPage = false } = {}) {
  if (resetPage) state.pagination.offset = 0;
  state.refreshQueued = true;
  if (state.controller) state.controller.abort();
  if (state.loadPromise) return state.loadPromise;

  state.loadPromise = (async () => {
    while (state.refreshQueued) {
      state.refreshQueued = false;
      await loadDataOnce();
    }
  })().finally(() => {
    state.loadPromise = null;
  });
  return state.loadPromise;
}

function exportData(format) {
  const query = encodeParams({ ...getFilters(), format });
  window.location.href = apiUrl(`api/boosts/export?${query}`);
}

function scheduleTimelineRender() {
  clearTimeout(state.resizeTimer);
  state.resizeTimer = setTimeout(() => renderTimeline(state.events), 80);
}

function updateNavigation() {
  const current = window.location.hash || "#overview";
  document.querySelectorAll(".nav-item").forEach((link) => {
    const active = link.hash === current;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
}

function debounceFilterRefresh() {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => void requestDataRefresh({ resetPage: true }), 300);
}

function initializeDashboard() {
  document.getElementById("filters").addEventListener("submit", (event) => {
    event.preventDefault();
    void requestDataRefresh({ resetPage: true });
  });
  document.getElementById("range").addEventListener("change", () => {
    document.getElementById("from").value = "";
    document.getElementById("to").value = "";
    void requestDataRefresh({ resetPage: true });
  });
  ["from", "to"].forEach((id) => {
    document.getElementById(id).addEventListener("change", () => {
      void requestDataRefresh({ resetPage: true });
    });
  });
  ["namespace", "search"].forEach((id) => {
    document.getElementById(id).addEventListener("input", debounceFilterRefresh);
    document.getElementById(id).addEventListener("change", () => {
      void requestDataRefresh({ resetPage: true });
    });
  });
  document.getElementById("clearFilters").addEventListener("click", () => {
    document.getElementById("range").value = "1h";
    ["namespace", "search", "from", "to"].forEach((id) => {
      document.getElementById(id).value = "";
    });
    void requestDataRefresh({ resetPage: true });
  });
  document.getElementById("refresh").addEventListener("click", () => void requestDataRefresh());
  document.getElementById("exportCsv").addEventListener("click", () => exportData("csv"));
  document.getElementById("exportJson").addEventListener("click", () => exportData("json"));
  document.getElementById("clearChartFilter").addEventListener("click", () => showTimelineSelection(null));
  document.getElementById("pageSize").addEventListener("change", (event) => {
    state.pagination.limit = Number(event.target.value);
    void requestDataRefresh({ resetPage: true });
  });
  document.getElementById("previousPage").addEventListener("click", () => {
    state.pagination.offset = Math.max(0, state.pagination.offset - state.pagination.limit);
    void requestDataRefresh();
  });
  document.getElementById("nextPage").addEventListener("click", () => {
    state.pagination.offset += state.pagination.limit;
    void requestDataRefresh();
  });

  const timelineCanvas = document.getElementById("timeline");
  timelineCanvas.addEventListener("click", (event) => showTimelineSelection(findTimelineHit(event)));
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
  window.addEventListener("hashchange", updateNavigation);
  const configuredRefreshInterval = Number(
    document.querySelector('meta[name="app-refresh-interval"]')?.content
  );
  const refreshInterval = Number.isFinite(configuredRefreshInterval)
    ? Math.max(5000, configuredRefreshInterval)
    : 30000;
  state.autoTimer = window.setInterval(() => {
    if (!document.hidden) void requestDataRefresh();
  }, refreshInterval);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void requestDataRefresh();
  });
  updateNavigation();
  updatePagination();
  void requestDataRefresh();
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  initializeDashboard();
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    buildApiUrl,
    encodeParams,
    localTime,
    plural,
    sortNewestFirst,
    text
  };
}
