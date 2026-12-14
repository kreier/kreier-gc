import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";

const APP_VERSION = "0.2.0";
const GITHUB_REPO = "kreier/kreier-gc";

const TRANSITIONAL_STATES = new Set([
  "PROVISIONING",
  "STAGING",
  "STOPPING",
  "SUSPENDING",
  "REPAIRING",
]);

const els = {
  appVersion: document.getElementById("app-version"),
  footerVersionLink: document.getElementById("footer-version-link"),
  signInBtn: document.getElementById("sign-in-btn"),
  signOutBtn: document.getElementById("sign-out-btn"),
  userEmail: document.getElementById("user-email"),
  loggedOutCard: document.getElementById("logged-out-card"),
  dashboardCard: document.getElementById("dashboard-card"),
  historyCard: document.getElementById("history-card"),
  alertBanner: document.getElementById("alert-banner"),
  vmName: document.getElementById("vm-name"),
  vmMeta: document.getElementById("vm-meta"),
  vmStatusBadge: document.getElementById("vm-status-badge"),
  vmZone: document.getElementById("vm-zone"),
  vmMachineType: document.getElementById("vm-machine-type"),
  vmExternalIp: document.getElementById("vm-external-ip"),
  vmInternalIp: document.getElementById("vm-internal-ip"),
  vmLastStart: document.getElementById("vm-last-start"),
  vmLastStop: document.getElementById("vm-last-stop"),
  startBtn: document.getElementById("start-btn"),
  stopBtn: document.getElementById("stop-btn"),
  refreshBtn: document.getElementById("refresh-btn"),
  openStatusLink: document.getElementById("open-status-link"),
  runsSummary: document.getElementById("runs-summary"),
  runsCountBadge: document.getElementById("runs-count-badge"),
  runsTbody: document.getElementById("runs-tbody"),
  heatmapMonths: document.getElementById("heatmap-months"),
  heatmapGrid: document.getElementById("heatmap-grid"),
};

let auth = null;
let currentUser = null;
let pollTimer = null;

function showAlert(message, type = "info") {
  els.alertBanner.textContent = message;
  els.alertBanner.className = `alert alert-${type}`;
}

function clearAlert() {
  els.alertBanner.textContent = "";
  els.alertBanner.className = "alert hidden";
}

function formatTimestamp(isoString) {
  if (!isoString) return "—";
  const date = new Date(isoString);
  return Number.isNaN(date.getTime()) ? isoString : date.toLocaleString();
}

function formatDuration(ms) {
  if (typeof ms !== "number" || Number.isNaN(ms) || ms < 0) return "—";
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function toLocalDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function setStatusBadge(status) {
  const normalized = (status || "UNKNOWN").toUpperCase();
  els.vmStatusBadge.textContent = normalized;

  if (normalized === "RUNNING") {
    els.vmStatusBadge.className = "status-badge status-running";
  } else if (normalized === "TERMINATED" || normalized === "STOPPED") {
    els.vmStatusBadge.className = "status-badge status-terminated";
  } else if (TRANSITIONAL_STATES.has(normalized)) {
    els.vmStatusBadge.className = "status-badge status-transitional";
  } else {
    els.vmStatusBadge.className = "status-badge status-unknown";
  }
}

function updateButtons(status, busy = false) {
  const normalized = (status || "").toUpperCase();
  const isRunning = normalized === "RUNNING";
  const isStopped = normalized === "TERMINATED" || normalized === "STOPPED";

  els.startBtn.disabled = busy || !isStopped;
  els.stopBtn.disabled = busy || !isRunning;
  els.refreshBtn.disabled = busy;
  els.openStatusLink.classList.toggle("hidden", !isRunning);
}

function schedulePoll(status) {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (TRANSITIONAL_STATES.has((status || "").toUpperCase()) && currentUser) {
    pollTimer = setTimeout(() => fetchDashboard({ silent: true }), 5000);
  }
}

async function apiFetch(path, options = {}) {
  if (!currentUser) {
    throw new Error("You must be signed in.");
  }
  const token = await currentUser.getIdToken();
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function renderVm(vm) {
  els.vmName.textContent = vm.name || "Compute Engine VM";
  els.vmMeta.textContent = "Hosting kreier/status";
  els.vmZone.textContent = vm.zone || "—";
  els.vmMachineType.textContent = vm.machineType || "—";
  els.vmInternalIp.textContent = vm.internalIp || "—";
  els.vmLastStart.textContent = formatTimestamp(vm.lastStartTimestamp);
  els.vmLastStop.textContent = formatTimestamp(vm.lastStopTimestamp);

  if (vm.externalIp) {
    els.vmExternalIp.innerHTML = "";
    const link = document.createElement("a");
    link.href = `http://${vm.externalIp}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = vm.externalIp;
    els.vmExternalIp.appendChild(link);
  } else {
    els.vmExternalIp.textContent = "—";
  }

  setStatusBadge(vm.status);
  updateButtons(vm.status, false);
  schedulePoll(vm.status);

  const normalized = (vm.status || "").toUpperCase();
  if (
    !TRANSITIONAL_STATES.has(normalized) &&
    els.alertBanner.classList.contains("alert-info")
  ) {
    clearAlert();
  }
}

/**
 * Aggregate run intervals into per-day runtime (ms) and run counts.
 */
function aggregateRunsByDay(runs) {
  const byDay = new Map();
  const nowMs = Date.now();

  for (const run of runs) {
    const startMs = new Date(run.startTime).getTime();
    const endMs = run.stopTime ? new Date(run.stopTime).getTime() : nowMs;
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) continue;

    let cursor = new Date(startMs);
    const seenDays = new Set();

    while (cursor.getTime() <= endMs) {
      const dayStart = new Date(
        cursor.getFullYear(),
        cursor.getMonth(),
        cursor.getDate(),
        0,
        0,
        0,
        0
      );
      const nextDayStart = new Date(dayStart.getTime() + 86_400_000);
      const sliceStart = Math.max(startMs, dayStart.getTime());
      const sliceEnd = Math.min(endMs, nextDayStart.getTime());
      const key = toLocalDateKey(dayStart);

      if (!byDay.has(key)) {
        byDay.set(key, { durationMs: 0, runs: 0 });
      }
      const entry = byDay.get(key);
      entry.durationMs += Math.max(0, sliceEnd - sliceStart);
      if (!seenDays.has(key)) {
        entry.runs += 1;
        seenDays.add(key);
      }

      if (nextDayStart.getTime() > endMs) break;
      cursor = nextDayStart;
    }
  }

  return byDay;
}

function heatLevel(durationMs) {
  if (!durationMs || durationMs <= 0) return 0;
  const hours = durationMs / 3_600_000;
  if (hours < 1) return 1;
  if (hours < 4) return 2;
  if (hours < 12) return 3;
  return 4;
}

function renderHeatmap(runs) {
  const byDay = aggregateRunsByDay(runs);
  const today = new Date();
  const todayMidnight = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate()
  );

  // Align grid to Monday of (weeks - 1) weeks ago
  const weeks = 16;
  const dayOfWeekMon0 = (todayMidnight.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const startGrid = new Date(
    todayMidnight.getTime() - ((weeks - 1) * 7 + dayOfWeekMon0) * 86_400_000
  );

  els.heatmapGrid.innerHTML = "";
  els.heatmapMonths.innerHTML = "";

  const monthNames = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  let lastMonth = -1;

  for (let w = 0; w < weeks; w++) {
    const weekMonday = new Date(startGrid.getTime() + w * 7 * 86_400_000);
    const monthLabel = document.createElement("span");
    const m = weekMonday.getMonth();
    if (m !== lastMonth) {
      monthLabel.textContent = monthNames[m];
      lastMonth = m;
    }
    els.heatmapMonths.appendChild(monthLabel);

    for (let d = 0; d < 7; d++) {
      const cellDate = new Date(weekMonday.getTime() + d * 86_400_000);
      const cell = document.createElement("span");

      if (cellDate.getTime() > todayMidnight.getTime()) {
        cell.className = "heat-cell heat-future";
      } else {
        const key = toLocalDateKey(cellDate);
        const stats = byDay.get(key) || { durationMs: 0, runs: 0 };
        const level = heatLevel(stats.durationMs);
        cell.className = `heat-cell heat-${level}`;
        const runtimeText = stats.durationMs > 0 ? formatDuration(stats.durationMs) : "0m";
        const runsText = stats.runs === 1 ? "1 run" : `${stats.runs} runs`;
        cell.title = `${key}: ${runtimeText} (${runsText})`;
        cell.setAttribute("role", "gridcell");
        cell.setAttribute("aria-label", cell.title);
      }

      els.heatmapGrid.appendChild(cell);
    }
  }
}

function renderRunsList(data) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const totalRuntimeMs =
    data.summary && typeof data.summary.totalRuntimeMs === "number"
      ? data.summary.totalRuntimeMs
      : runs.reduce((acc, r) => acc + (r.durationMs || 0), 0);

  els.runsCountBadge.textContent = String(runs.length);
  els.runsSummary.textContent =
    runs.length > 0
      ? `${runs.length} recorded run${runs.length === 1 ? "" : "s"} · ${formatDuration(totalRuntimeMs)} total runtime`
      : "No recent runs found in Compute Engine history.";

  renderHeatmap(runs);

  els.runsTbody.innerHTML = "";
  if (runs.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "muted";
    td.textContent = "No runs recorded yet.";
    tr.appendChild(td);
    els.runsTbody.appendChild(tr);
    return;
  }

  for (const run of runs) {
    const tr = document.createElement("tr");

    const startTd = document.createElement("td");
    startTd.textContent = formatTimestamp(run.startTime);

    const stopTd = document.createElement("td");
    if (run.isRunning) {
      const pill = document.createElement("span");
      pill.className = "running-pill";
      pill.textContent = "Running";
      stopTd.appendChild(pill);
    } else {
      stopTd.textContent = formatTimestamp(run.stopTime);
    }

    const durTd = document.createElement("td");
    durTd.className = "mono";
    durTd.textContent = formatDuration(run.durationMs);

    const ipTd = document.createElement("td");
    ipTd.className = "mono";
    if (run.externalIp && run.isRunning) {
      const link = document.createElement("a");
      link.href = `http://${run.externalIp}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = run.externalIp;
      ipTd.appendChild(link);
    } else {
      ipTd.textContent = run.externalIp || "—";
    }

    tr.append(startTd, stopTd, durTd, ipTd);
    els.runsTbody.appendChild(tr);
  }
}

async function fetchDashboard({ silent = false } = {}) {
  if (!silent) {
    clearAlert();
    updateButtons(els.vmStatusBadge.textContent, true);
  }
  try {
    const [vm, runsData] = await Promise.all([
      apiFetch("/api/status"),
      apiFetch("/api/runs").catch(() => null),
    ]);
    renderVm(vm);
    if (runsData) {
      renderRunsList(runsData);
    }
  } catch (err) {
    updateButtons("", false);
    showAlert(err.message, "error");
  }
}

async function triggerAction(action) {
  if (
    action === "stop" &&
    !window.confirm(
      "Shut down the e2-medium VM? Running containers (kreier/status) will stop."
    )
  ) {
    return;
  }

  clearAlert();
  updateButtons(els.vmStatusBadge.textContent, true);

  try {
    await apiFetch(`/api/${action}`, { method: "POST" });
    showAlert(
      action === "start"
        ? "Start request accepted. Polling VM status..."
        : "Shutdown request accepted. Polling VM status...",
      "info"
    );
    await fetchDashboard({ silent: true });
  } catch (err) {
    updateButtons(els.vmStatusBadge.textContent, false);
    showAlert(err.message, "error");
  }
}

async function syncVersionBadge() {
  let version = APP_VERSION;
  let repo = GITHUB_REPO;
  try {
    const res = await fetch("/version.json", { cache: "no-store" });
    if (res.ok) {
      const data = await res.json();
      if (data.version) version = data.version;
      if (data.repo) repo = data.repo;
    }
  } catch {
    // Use bundled APP_VERSION fallback
  }

  const label = `v${version}`;
  const releaseUrl = `https://github.com/${repo}/releases/tag/${label}`;
  if (els.appVersion) {
    els.appVersion.textContent = label;
    els.appVersion.href = releaseUrl;
  }
  if (els.footerVersionLink) {
    els.footerVersionLink.textContent = label;
    els.footerVersionLink.href = releaseUrl;
  }
}

async function loadFirebaseConfig() {
  try {
    const res = await fetch("/__/firebase/init.json");
    if (res.ok) {
      return await res.json();
    }
  } catch {
    // Fall back to window.FIREBASE_CONFIG for local static testing
  }
  if (window.FIREBASE_CONFIG) {
    return window.FIREBASE_CONFIG;
  }
  throw new Error(
    "Firebase configuration not found. Deploy to Firebase Hosting or create public/firebase-config.js."
  );
}

async function init() {
  syncVersionBadge();

  try {
    const config = await loadFirebaseConfig();
    const app = initializeApp(config);
    auth = getAuth(app);
  } catch (err) {
    showAlert(err.message, "error");
    els.signInBtn.disabled = true;
    return;
  }

  const provider = new GoogleAuthProvider();

  els.signInBtn.addEventListener("click", async () => {
    clearAlert();
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      showAlert(err.message, "error");
    }
  });

  els.signOutBtn.addEventListener("click", async () => {
    clearAlert();
    if (pollTimer) clearTimeout(pollTimer);
    await signOut(auth);
  });

  els.refreshBtn.addEventListener("click", () => fetchDashboard());
  els.startBtn.addEventListener("click", () => triggerAction("start"));
  els.stopBtn.addEventListener("click", () => triggerAction("stop"));

  onAuthStateChanged(auth, (user) => {
    currentUser = user;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }

    if (user) {
      els.userEmail.textContent = user.email || "";
      els.userEmail.classList.remove("hidden");
      els.signInBtn.classList.add("hidden");
      els.signOutBtn.classList.remove("hidden");
      els.loggedOutCard.classList.add("hidden");
      els.dashboardCard.classList.remove("hidden");
      els.historyCard.classList.remove("hidden");
      fetchDashboard();
    } else {
      els.userEmail.textContent = "";
      els.userEmail.classList.add("hidden");
      els.signInBtn.classList.remove("hidden");
      els.signOutBtn.classList.add("hidden");
      els.loggedOutCard.classList.remove("hidden");
      els.dashboardCard.classList.add("hidden");
      els.historyCard.classList.add("hidden");
      clearAlert();
    }
  });
}

init();
