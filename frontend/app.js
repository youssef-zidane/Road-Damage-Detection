const API_BASE = "https://road-damage-api.lemoncoast-6fffcba2.uaenorth.azurecontainerapps.io";
const WS_URL = "wss://road-damage-api.lemoncoast-6fffcba2.uaenorth.azurecontainerapps.io/ws/live";

const $ = (id) => document.getElementById(id);
const $$ = (s) => [...document.querySelectorAll(s)];
const COOLDOWN_MS = 3500;
const CIRC = 339.29;

// ---- Commercial inspection feature constants ----
const CLASSES = ["D00", "D10", "D20", "D40"];
const SEV_WEIGHTS = { D00: 10, D10: 10, D20: 25, D40: 35 }; // impact weight per damage
const SEV_SCALE = 45;                                       // saturation constant for 0–100 mapping
const SEV_LEVELS = { MEDIUM: 35, HIGH: 65 };                // LOW < 35 ≤ MEDIUM < 65 ≤ HIGH
const LOG_KEY = "rg-hazard-log-v2";                       // one record per damage class per location
const LOG_KEY_V1 = "rg-hazard-log-v1";                    // older format, migrated once on first load
const LOG_MAX = 500;
const LAST_KEY = "rg-last-inspection-v1";
const RATES_KEY = "rg-rates-v1";
const DEFAULT_RATES = { D00: 400, D10: 400, D20: 900, D40: 1500 }; // EGP per detected damage
const DEDUP_RADIUS_M = 5;          // same class within this distance = same hazard
const GPS_TRUST_ACC_M = 30;        // device fixes worse than this are not trusted for cross-scan merging
const SIGHTING_GAP_MS = 8000;      // live: must be out of view this long to count as a new confirmation
const FALLBACK_GPS = { lat: 30.0444, lng: 31.2357, label: "Cairo, Egypt" };
const TILE_LIGHT = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}";
const TILE_DARK = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";
const SRC_LABEL = { image: "Image Scan", video: "Video Trip", live: "Live Drive", before: "Before", after: "After", test: "Test" };
const CLASS_NAME = { D00: "Longitudinal crack", D10: "Transverse crack", D20: "Alligator crack", D40: "Pothole" };

// shared state for new features (declared up-front so every section can use it)
const mapState = { map: null, tiles: null, layer: null, markers: new Map(), me: null };
const gps = { last: null, watchId: null };
let hazardLog = [];
let logFilter = "all";
let lastAnnotatedUrl = null;
let liveSession = "live:0";
let rates = { ...DEFAULT_RATES };
let currentCounts = null;          // counts of the inspection shown in the side panel
let currentSource = null;
let lastInspection = null;         // most recent scan, used by the PDF summary
let lastSig = "";                  // signature of the last announced hazard set

function getConfThreshold() {
  const el = $("conf-slider");
  return el ? parseFloat(el.value) || 0.33 : 0.33;
}

// ==========================================
// 1. Theme (Dark "Midnight Cockpit" / Light "Daylight Studio")
// ==========================================
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]').content = t === "dark" ? "#070B14" : "#F4F7FB";
  setMapTheme(t);
}
applyTheme(document.documentElement.dataset.theme || "dark");
$("themeToggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("rg-theme", next); } catch (e) {}
});

// ==========================================
// 2. Navigation & shared UI helpers
// ==========================================
$$(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.view;
    if (target !== "live" && liveRunning) stopLiveStream();
    $$(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${target}`));
    clearStatus();
    if (target === "map") ensureMap();
  });
});

const statusBar = $("status-bar"), statusSpinner = $("status-spinner"), statusText = $("status-text");
function setStatus(message, { loading = false, error = false } = {}) {
  statusBar.classList.remove("hidden", "error");
  if (error) statusBar.classList.add("error");
  statusSpinner.classList.toggle("hidden", !loading);
  statusText.textContent = message;
}
function clearStatus() { statusBar.classList.add("hidden"); }
function setScanning(id, on) { $(id).classList.toggle("scanning", on); }

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function pad(n) { return String(n).padStart(2, "0"); }
function fmtTs(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function fileStamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}
function gpsText(e) {
  if (e.lat == null || e.lng == null) return "n/a";
  return `${e.lat.toFixed(5)}, ${e.lng.toFixed(5)}${e.gps === "fallback" ? " *" : ""}`;
}
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// ==========================================
// 3. Alarm: "Tin-Tin-Tin" chime + voice + haptics + edge flash
// ==========================================
const alarm = { on: true, last: 0, ctx: null };
const SAY = { D40: "Pothole", D20: "Alligator crack", D10: "Transverse crack", D00: "Longitudinal crack" };
const LOG_NAME = { D40: "Pothole (D40)", D20: "Alligator Crack (D20)", D10: "Transverse Crack (D10)", D00: "Longitudinal Crack (D00)" };
function joinNames(a) { return a.length < 2 ? a[0] : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }

function getCtx() {
  if (!alarm.ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    alarm.ctx = new AC();
  }
  if (alarm.ctx.state === "suspended") alarm.ctx.resume();
  return alarm.ctx;
}

function playTinTinTin() {
  const ctx = getCtx();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.02;
  [880, 1046, 1318].forEach((freq, i) => {
    const start = t0 + i * 0.2;
    [["triangle", 0.32], ["sine", 0.18]].forEach(([type, vol]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(vol, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.17);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.19);
    });
  });
}

function speak(text) {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  const voices = window.speechSynthesis.getVoices();
  const v = voices.find((x) => x.lang === "en-US") || voices.find((x) => x.lang.startsWith("en"));
  if (v) u.voice = v;
  window.speechSynthesis.speak(u);
}

function flashEdges() {
  const el = $("edgeFlash");
  el.classList.remove("go");
  void el.offsetWidth; // restart animation
  el.classList.add("go");
}

// returns true if the audible alarm actually fired
function triggerAlarm(message, force = false) {
  flashEdges();
  const now = Date.now();
  if (!force && (!alarm.on || now - alarm.last < COOLDOWN_MS)) return false;
  if (!alarm.on && !force) return false;
  alarm.last = now;
  playTinTinTin();
  if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 300]);
  setTimeout(() => speak(message), 750);
  return true;
}

$("alarmToggle").addEventListener("click", () => {
  alarm.on = !alarm.on;
  $("alarmToggle").classList.toggle("on", alarm.on);
  $("alarmToggle").setAttribute("aria-pressed", alarm.on);
  $("alarmState").textContent = alarm.on ? "ON" : "OFF";
  if (alarm.on) getCtx(); // unlock audio inside a user gesture
  else if ("speechSynthesis" in window) window.speechSynthesis.cancel();
});
$("testAlarm").addEventListener("click", () => {
  getCtx();
  triggerAlarm("Caution! Pothole ahead.", true);
  recordTestEntry();
});

// ==========================================
// 4. Maintenance Cost Estimator
// ==========================================
function loadRates() {
  const out = { ...DEFAULT_RATES };
  try {
    const saved = JSON.parse(localStorage.getItem(RATES_KEY) || "{}");
    CLASSES.forEach((k) => { if (Number.isFinite(saved[k]) && saved[k] >= 0) out[k] = saved[k]; });
  } catch (e) {}
  return out;
}
function saveRates() {
  try { localStorage.setItem(RATES_KEY, JSON.stringify(rates)); } catch (e) {}
}
function estimateCost(counts = {}) {
  const lines = CLASSES.map((cls) => {
    const qty = Math.max(0, Number(counts[cls]) || 0);
    return { cls, qty, rate: rates[cls], cost: qty * rates[cls] };
  });
  return { lines, total: lines.reduce((s, l) => s + l.cost, 0) };
}
function money(n) { return Math.round(n).toLocaleString("en-US"); }
// "Before" scans describe a past road state and test alarms are not damage, so neither is budgeted
function inBudget(e) { return e.source !== "before" && e.source !== "test"; }
function sumCounts(entries) {
  const c = { D00: 0, D10: 0, D20: 0, D40: 0 };
  entries.filter(inBudget).forEach((e) => CLASSES.forEach((k) => { c[k] += Number(e.counts?.[k]) || 0; }));
  return c;
}

function renderBudget() {
  const est = estimateCost(currentCounts || {});
  $("budget-total").textContent = currentCounts ? money(est.total) : "--";
  $("budget-scope").textContent = currentCounts
    ? (currentSource === "live" ? "Live trip" : SRC_LABEL[currentSource] || "Scan")
    : "Waiting";
  est.lines.forEach((l) => {
    $(`cost-qty-${l.cls}`).textContent = `×${l.qty}`;
    $(`cost-${l.cls}`).textContent = money(l.cost);
  });
  $("budget-log-total").textContent = `${money(estimateCost(sumCounts(hazardLog)).total)} EGP`;
}

function syncRateInputs() {
  CLASSES.forEach((k) => { $(`rate-${k}`).value = rates[k]; });
}
function ratesChanged() {
  saveRates();
  renderBudget();
  renderLog();
  renderMapMarkers();
  refreshComparisonCost();
}
CLASSES.forEach((k) => {
  $(`rate-${k}`).addEventListener("input", (e) => {
    const v = Number(e.target.value);
    if (e.target.value === "" || !Number.isFinite(v) || v < 0) return;
    rates[k] = v;
    ratesChanged();
  });
  $(`rate-${k}`).addEventListener("change", (e) => { e.target.value = rates[k]; });
});
$("rates-reset").addEventListener("click", () => {
  rates = { ...DEFAULT_RATES };
  syncRateInputs();
  ratesChanged();
});

// ==========================================
// 5. Persistent Hazard Log (localStorage), 5 m deduplication + filters
// ==========================================
function readArray(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return null;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((e) => e && e.id && e.ts && e.counts) : [];
  } catch (e) { return null; }
}
function loadLog() {
  const current = readArray(LOG_KEY);
  if (current) return current;
  // migrate the old multi-class entries into per-class records, oldest first
  hazardLog = [];
  (readArray(LOG_KEY_V1) || []).slice().reverse().forEach((old) => {
    const present = CLASSES.filter((k) => (old.counts[k] || 0) > 0);
    if (!present.length) { hazardLog.unshift({ ...old, cls: null, detections_count: 1, lastTs: old.ts }); return; }
    present.forEach((cls) => {
      const counts = { D00: 0, D10: 0, D20: 0, D40: 0, [cls]: old.counts[cls] };
      const sev = computeSeverity({ counts });
      upsertHazard({
        ...old, id: `${old.id}-${cls}`, cls, counts, total: counts[cls], score: sev.score, level: sev.level,
        conf: null, detections_count: 1, lastTs: old.ts, scene: `v1:${old.id}`,
      });
    });
  });
  return hazardLog;
}
function saveLog() {
  try { localStorage.setItem(LOG_KEY, JSON.stringify(hazardLog)); } catch (e) {
    // storage full: drop oldest half and retry once
    hazardLog = hazardLog.slice(0, Math.floor(hazardLog.length / 2));
    try { localStorage.setItem(LOG_KEY, JSON.stringify(hazardLog)); } catch (e2) {}
  }
}
function setLastInspection(info) {
  lastInspection = info;
  try { localStorage.setItem(LAST_KEY, JSON.stringify(info)); } catch (e) {}
}
function loadLastInspection() {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) || "null");
    return v && v.counts && v.ts ? v : null;
  } catch (e) { return null; }
}

function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
function isTrustedFix(e) { return e.gps === "device" && e.acc != null && e.acc <= GPS_TRUST_ACC_M; }

function findDuplicate(rec) {
  if (!rec.cls || rec.lat == null) return null;
  const era = (e) => (e.source === "before" ? "before" : "current");
  const trusted = isTrustedFix(rec);
  let best = null, bestDist = Infinity;
  hazardLog.forEach((e) => {
    if (e.cls !== rec.cls || e.lat == null || era(e) !== era(rec)) return;
    if (isTrustedFix(e) !== trusted) return;
    if (!trusted && (e.gps !== rec.gps || e.scene !== rec.scene)) return;
    const d = haversineM(rec.lat, rec.lng, e.lat, e.lng);
    if (d <= DEDUP_RADIUS_M && d < bestDist) { best = e; bestDist = d; }
  });
  return best;
}

const CONDITION_RANK = { good: 1, fair: 2, poor: 3, dangerous: 4 };
function worseCondition(a, b) {
  return (CONDITION_RANK[String(b).toLowerCase()] || 0) > (CONDITION_RANK[String(a).toLowerCase()] || 0) ? b : a;
}

// Insert a new record or merge it into an existing one. Returns true if anything visible changed.
function upsertHazard(rec, { continuous = false } = {}) {
  const dup = findDuplicate(rec);
  if (!dup) {
    hazardLog.unshift(rec);
    if (hazardLog.length > LOG_MAX) hazardLog.length = LOG_MAX;
    return true;
  }
  const newSighting = !continuous || rec.lastTs - dup.lastTs > SIGHTING_GAP_MS;
  const before = [dup.conf, dup.total, dup.score, dup.alert, dup.condition].join("|");

  dup.lastTs = Math.max(dup.lastTs, rec.lastTs);
  if (rec.conf != null) dup.conf = Math.max(dup.conf ?? 0, rec.conf);
  dup.counts[rec.cls] = Math.max(dup.counts[rec.cls] || 0, rec.counts[rec.cls] || 0);
  dup.total = dup.counts[rec.cls];
  if (rec.score > dup.score) { dup.score = rec.score; dup.level = rec.level; dup.method = rec.method; }
  dup.condition = worseCondition(dup.condition, rec.condition);
  if (rec.alert === "fired") dup.alert = "fired";
  if (rec.note) dup.note = rec.note;

  const changed = newSighting || before !== [dup.conf, dup.total, dup.score, dup.alert, dup.condition].join("|");
  if (newSighting) {
    dup.detections_count = (dup.detections_count || 1) + 1;
    dup.source = rec.source;
    hazardLog.splice(hazardLog.indexOf(dup), 1);
    hazardLog.unshift(dup); // most recently confirmed first
  }
  return changed;
}

function refreshLogViews() {
  saveLog();
  renderLog();
  renderMapMarkers();
  renderBudget();
  updateExportButtons();
}
function makeId(ts) { return ts.toString(36) + Math.random().toString(36).slice(2, 7); }

// Log one analysis result: one record per damage class present, each deduplicated by location.
async function recordHazards({ source, data, sev = null, alert = "none", note = "", scene }) {
  const ts = Date.now();
  const live = source === "live";
  const dets = data.detections;
  // live `counts` are cumulative for the trip, so log what is visible in this frame
  const counts = live ? countsFromDetections(dets) : data.counts || {};
  const present = CLASSES.filter((k) => (Number(counts[k]) || 0) > 0);
  const condition = String(data.road_condition ?? "-");
  if (live && !present.length) return;

  let pos = null;
  if (present.length) pos = await getPosition({ scene, maxAge: live ? 3000 : 20000 });
  else if (gps.last) pos = gps.last;
  // brief GPS dropout while driving: skip this frame instead of pinning a simulated point
  if (live && pos.src === "fallback" && gps.last && Date.now() - gps.last.ts < 30000) return;

  const base = {
    ts, lastTs: ts, source, condition, alert, note, scene, detections_count: 1,
    lat: pos ? pos.lat : null,
    lng: pos ? pos.lng : null,
    acc: pos ? pos.acc : null,
    gps: pos ? pos.src : "none",
  };
  if (lastInspection && lastInspection.scene === scene) {
    setLastInspection({ ...lastInspection, lat: base.lat, lng: base.lng, acc: base.acc, gps: base.gps });
  }

  let changed = false;
  if (!present.length) {
    hazardLog.unshift({
      ...base, id: makeId(ts), cls: null, conf: null, total: 0,
      counts: { D00: 0, D10: 0, D20: 0, D40: 0 },
      level: sev ? sev.level : "LOW", score: sev ? sev.score : 0, method: sev ? sev.method : "count",
    });
    if (hazardLog.length > LOG_MAX) hazardLog.length = LOG_MAX;
    changed = true;
  }
  present.forEach((cls) => {
    const only = { D00: 0, D10: 0, D20: 0, D40: 0, [cls]: Number(counts[cls]) };
    const mine = Array.isArray(dets) ? dets.filter((d) => d.cls === cls) : null;
    const clsSev = computeSeverity({
      counts: only,
      detections: mine || (dets && dets[cls] ? { [cls]: dets[cls] } : undefined),
      image_width: data.image_width,
      image_height: data.image_height,
    });
    const rec = {
      ...base, id: makeId(ts), cls, counts: only, total: only[cls],
      conf: mine && mine.length ? Math.max(...mine.map((d) => Number(d.conf) || 0)) : null,
      level: clsSev.level, score: clsSev.score, method: clsSev.method,
    };
    if (upsertHazard(rec, { continuous: live })) changed = true;
  });
  if (changed) refreshLogViews();
}

function recordTestEntry() {
  const ts = Date.now();
  const pos = gps.last;
  hazardLog.unshift({
    id: makeId(ts), ts, lastTs: ts, source: "test", cls: null, conf: null, detections_count: 1,
    condition: "Test", level: "LOW", score: 0, method: "count",
    counts: { D00: 0, D10: 0, D20: 0, D40: 0 }, total: 0, alert: "fired", note: "Test alarm (D40)",
    lat: pos ? pos.lat : null, lng: pos ? pos.lng : null, acc: pos ? pos.acc : null, gps: pos ? pos.src : "none",
  });
  if (hazardLog.length > LOG_MAX) hazardLog.length = LOG_MAX;
  refreshLogViews();
}

function filteredEntries() {
  const today = new Date().toDateString();
  return hazardLog.filter((e) =>
    logFilter === "all" ||
    (logFilter === "high" && e.level === "HIGH") ||
    (logFilter === "d40" && (e.counts?.D40 || 0) > 0) ||
    (logFilter === "today" && new Date(e.lastTs || e.ts).toDateString() === today)
  );
}

function renderLog() {
  const ul = $("log");
  const today = new Date().toDateString();
  $("fc-all").textContent = hazardLog.length;
  $("fc-high").textContent = hazardLog.filter((e) => e.level === "HIGH").length;
  $("fc-d40").textContent = hazardLog.filter((e) => (e.counts?.D40 || 0) > 0).length;
  $("fc-today").textContent = hazardLog.filter((e) => new Date(e.lastTs || e.ts).toDateString() === today).length;

  const list = filteredEntries();
  $("log-summary").textContent = `${list.length} of ${hazardLog.length} entries`;
  ul.innerHTML = "";
  if (!list.length) {
    ul.append(el("li", "empty-li", hazardLog.length ? "No entries match this filter." : "No hazards yet. Start a scan."));
  } else {
    list.slice(0, 200).forEach((e) => {
      const li = el("li", `entry lvl-${e.level}`);
      const top = el("div", "e-row");
      const time = el("time", null, new Date(e.lastTs || e.ts).toLocaleString("en-US"));
      const sev = el("span", `sev-badge ${e.level}`, `${e.level} · ${e.score}`);
      top.append(time, sev, el("span", "tag", SRC_LABEL[e.source] || e.source));
      if (e.detections_count > 1) {
        const c = el("span", "confirm-badge", `Confirmed ×${e.detections_count}`);
        c.title = `First seen ${fmtTs(e.ts)}`;
        top.append(c);
      }
      if (e.alert === "fired") top.append(el("span", "alert-tag", "🔔 Alert triggered"));
      else if (e.alert === "muted") top.append(el("span", "alert-tag muted", "Alarm muted / cooling down"));

      const mid = el("div", "e-row");
      mid.append(el("span", "cnt", "Condition: "));
      mid.lastChild.append(el("b", null, e.condition));
      CLASSES.forEach((k) => {
        const s = el("span", "cnt" + (k === "D40" && e.counts[k] > 0 ? " hot" : ""), `${k} `);
        s.append(el("b", null, String(e.counts[k] || 0)));
        mid.append(s);
      });

      if (e.conf != null) mid.append(el("span", "cnt", `Max conf ${Math.round(e.conf * 100)}%`));
      if (e.total > 0) {
        mid.append(el("span", "cost-tag", `${money(estimateCost(e.counts).total)} EGP${inBudget(e) ? "" : " (not budgeted)"}`));
      }

      const bot = el("div", "e-row");
      if (e.lat != null) {
        const g = el("button", "link", `📍 ${gpsText(e)}`);
        g.title = "Show on GPS map";
        g.addEventListener("click", () => showOnMap(e.id));
        bot.append(g);
        if (e.gps === "fallback") bot.append(el("span", "meta", `approx. fallback (${FALLBACK_GPS.label})`));
      } else {
        bot.append(el("span", "meta", "📍 No GPS (no hazard detected)"));
      }
      if (e.note) bot.append(el("span", "meta", e.note));
      li.append(top, mid, bot);
      ul.append(li);
    });
  }
  const badge = $("logCount");
  badge.textContent = hazardLog.length > 99 ? "99+" : hazardLog.length;
  badge.classList.toggle("hidden", hazardLog.length === 0);
}

$$("#log-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    logFilter = chip.dataset.filter;
    $$("#log-filters .chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderLog();
  });
});

$("clearLog").addEventListener("click", () => {
  if (hazardLog.length && !confirm("Clear all saved hazard log entries? This cannot be undone.")) return;
  hazardLog = [];
  lastSig = "";
  lastInspection = null;
  try { localStorage.removeItem(LAST_KEY); } catch (e) {}
  refreshLogViews();
});

// ==========================================
// 6. Analytics, safety gauge, weighted severity & hazard evaluation
// ==========================================
let shownScore = 0;

function computeScore(counts, cond) {
  let s = 100 - ((counts.D00 || 0) * 4 + (counts.D10 || 0) * 5 + (counts.D20 || 0) * 14 + (counts.D40 || 0) * 20);
  s = Math.max(0, Math.min(100, s));
  const k = String(cond).toLowerCase();
  if (k === "good") s = Math.max(s, 70);
  else if (k === "fair") s = Math.min(Math.max(s, 40), 69);
  else if (k === "poor" || k === "dangerous") s = Math.min(s, 39);
  return Math.round(s);
}
function animateScore(to) {
  const from = shownScore, t0 = performance.now();
  (function step(t) {
    const p = Math.min(1, (t - t0) / 700);
    shownScore = from + (to - from) * p;
    $("gScore").textContent = Math.round(shownScore) + "%";
    if (p < 1) requestAnimationFrame(step);
  })(t0);
}

// size multiplier from bbox area / image area (0.6 tiny → 2.0 huge)
function sizeFactor(r) {
  return Math.min(2, Math.max(0.6, 0.6 + Math.sqrt(Math.max(0, r)) * 3));
}
function levelOf(score) {
  return score >= SEV_LEVELS.HIGH ? "HIGH" : score >= SEV_LEVELS.MEDIUM ? "MEDIUM" : "LOW";
}
// Weighted Severity Score 0–100: D40 ×35, D20 ×25, D00/D10 ×10, each scaled by its bbox size
function computeSeverity(data = {}) {
  const counts = data.counts || {};
  const dets = data.detections;
  const W = Number(data.image_width) || 0, H = Number(data.image_height) || 0;
  let raw = 0, method = "count", boxes = 0;

  if (Array.isArray(dets)) {
    // image / live: [{cls, conf, bbox:[x1,y1,x2,y2]}]
    method = W && H ? "bbox" : "count";
    dets.forEach((d) => {
      const w = SEV_WEIGHTS[d.cls];
      if (!w) return;
      let f = 1;
      if (W && H && Array.isArray(d.bbox) && d.bbox.length === 4) {
        const [x1, y1, x2, y2] = d.bbox;
        f = sizeFactor((Math.max(0, x2 - x1) * Math.max(0, y2 - y1)) / (W * H));
        boxes++;
      }
      raw += w * f;
    });
  } else if (dets && typeof dets === "object") {
    // video: {D00: {count, max_area_ratio, mean_area_ratio}, ...}
    method = "summary";
    CLASSES.forEach((c) => {
      const s = dets[c];
      const n = s ? Number(s.count) || 0 : Number(counts[c]) || 0;
      if (!n) return;
      const f = s && s.mean_area_ratio > 0 ? sizeFactor(s.mean_area_ratio) : 1;
      raw += n * SEV_WEIGHTS[c] * f;
    });
  } else {
    CLASSES.forEach((c) => { raw += (Number(counts[c]) || 0) * SEV_WEIGHTS[c]; });
  }
  const score = Math.round(100 * (1 - Math.exp(-raw / SEV_SCALE)));
  return { score, level: levelOf(score), raw: Math.round(raw * 10) / 10, method, boxes };
}

function setSeverityUI(sev) {
  $("sev-score").textContent = sev.score;
  const b = $("sev-badge");
  b.className = `sev-badge ${sev.level}`;
  b.textContent = sev.level;
  $("sev-fill").style.width = sev.score + "%";
  $("sev-card").dataset.level = sev.level;
  $("sev-method").textContent = "Weighted impact model · Pothole ×35 · Alligator ×25 · Linear ×10";
}

function countsFromDetections(dets) {
  const c = { D00: 0, D10: 0, D20: 0, D40: 0 };
  if (Array.isArray(dets)) dets.forEach((d) => { if (d.cls in c) c[d.cls]++; });
  return c;
}

function updateAnalytics(data, source = "image", scene = source) {
  const { counts = {}, fps = 0, road_condition = "Waiting" } = data || {};
  const classes = ["D00", "D10", "D20", "D40"];
  let total = 0;
  const max = Math.max(5, ...classes.map((c) => counts[c] ?? 0));
  classes.forEach((cls) => {
    const val = counts[cls] ?? 0;
    total += val;
    $(`count-${cls}`).textContent = val;
    document.querySelector(`.bar[data-k="${cls}"] i`).style.width = (val / max) * 100 + "%";
  });
  $("metric-total").textContent = total;
  $("metric-fps").textContent = Number(fps || 0).toFixed(2);

  const key = String(road_condition).toLowerCase();
  const badge = $("condition-badge");
  badge.textContent = road_condition;
  badge.className = "badge";
  const isDanger = key === "dangerous" || key === "poor";
  badge.classList.add(key === "good" ? "good" : key === "fair" ? "fair" : isDanger ? "dangerous" : "neutral");

  if (key !== "waiting") {
    const score = computeScore(counts, road_condition);
    $("gauge").dataset.state = isDanger || score < 40 ? "danger" : key === "fair" || score < 70 ? "fair" : "good";
    $("gLabel").textContent = road_condition;
    $("gFill").style.strokeDashoffset = CIRC * (1 - score / 100);
    animateScore(score);
  }

  const sev = computeSeverity(data);
  setSeverityUI(sev);
  const hz = evaluateHazard(counts, road_condition);
  const alertState = hz.reasons.length ? (hz.fired ? "fired" : "muted") : "none";

  showInspection({ source, counts, condition: road_condition, sev, scene });
  recordHazards({ source, data, sev, alert: alertState, scene });
  return sev;
}

// feed the budget card and remember this scan for the PDF summary
function showInspection({ source, counts, condition, sev, scene }) {
  currentCounts = { ...counts };
  currentSource = source;
  const same = lastInspection && lastInspection.scene === scene &&
    CLASSES.every((k) => (lastInspection.counts[k] || 0) === (counts[k] || 0));
  const pos = same ? lastInspection : gps.last;
  setLastInspection({
    ts: Date.now(), source, scene, counts: currentCounts, condition: String(condition), score: sev.score, level: sev.level,
    lat: pos ? pos.lat : null, lng: pos ? pos.lng : null, acc: pos ? pos.acc : null,
    gps: same ? lastInspection.gps : pos ? pos.src : "none",
  });
  renderBudget();
}

function evaluateHazard(counts, cond) {
  // every damage class triggers the alarm, most dangerous first
  const found = ["D40", "D20", "D10", "D00"].filter((k) => (counts[k] || 0) > 0);
  const reasons = found.map((k) => `${LOG_NAME[k]} ×${counts[k]}`);
  const key = String(cond).toLowerCase();
  if (key === "dangerous" || key === "poor") reasons.push(`Road ${cond}`);
  if (!reasons.length) return { reasons, fired: false, changed: false, sig: "" };

  const message = found.length
    ? `Caution! ${joinNames(found.map((k) => SAY[k]))} ahead.`
    : "Caution! Dangerous road condition ahead.";
  const sig = reasons.join(" | ");
  const fired = triggerAlarm(message);
  const changed = sig !== lastSig;
  if (fired || changed) lastSig = sig;
  return { reasons, fired, changed, sig };
}

// ==========================================
// 7. Image Scan (POST /predict/image)
// ==========================================
const imageInput = $("image-input"), btnAnalyzeImage = $("btn-analyze-image");
const imagePreview = $("image-preview"), imagePlaceholder = $("image-placeholder");
let selectedImageFile = null, imageObjectUrl = null;

function pickImage(file) {
  if (!file) return;
  if (imageObjectUrl) URL.revokeObjectURL(imageObjectUrl);
  imageObjectUrl = URL.createObjectURL(file);
  selectedImageFile = file;
  $("image-file-name").textContent = file.name;
  btnAnalyzeImage.disabled = false;
  imagePreview.src = imageObjectUrl;
  imagePreview.classList.remove("hidden");
  imagePlaceholder.classList.add("hidden");
  $("image-actions").classList.add("hidden");
  clearStatus();
}
imageInput.addEventListener("change", () => pickImage(imageInput.files[0]));

btnAnalyzeImage.addEventListener("click", async () => {
  if (!selectedImageFile) return;
  getCtx(); // unlock audio from this tap
  const conf = getConfThreshold();
  const formData = new FormData();
  formData.append("file", selectedImageFile);
  formData.append("conf", conf);
  btnAnalyzeImage.disabled = true;
  setScanning("vp-image", true);
  setStatus(`Analyzing image at ${Math.round(conf * 100)}% confidence...`, { loading: true });
  try {
    const res = await fetch(`${API_BASE}/predict/image?conf=${conf}`, { method: "POST", body: formData });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || `Server error (${res.status})`);
    }
    const data = await res.json();
    const annotatedUrl = `${API_BASE}${data.output_url}`;
    lastAnnotatedUrl = annotatedUrl;
    imagePreview.src = annotatedUrl;
    $("image-download").href = annotatedUrl;
    $("image-actions").classList.remove("hidden");
    updateAnalytics(data, "image", sceneOf(selectedImageFile));
    clearStatus();
  } catch (err) {
    setStatus(`Image analysis failed: ${err.message}`, { error: true });
  } finally {
    setScanning("vp-image", false);
    btnAnalyzeImage.disabled = false;
  }
});

// Direct annotated image download (blob fetch → real file save, works cross-origin thanks to CORS *)
async function downloadFile(url, filename) {
  try {
    const res = await fetch(url, { mode: "cors", cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
  } catch (err) {
    window.open(url, "_blank", "noopener");
    setStatus("Direct download was blocked — the image opened in a new tab. Long-press or right-click it to save.", { error: true });
  }
}
$("btn-download-annotated").addEventListener("click", () => {
  if (lastAnnotatedUrl) downloadFile(lastAnnotatedUrl, `roadguard_annotated_${fileStamp()}.jpg`);
});

// ==========================================
// 8. Video Trip (POST /predict/video)
// ==========================================
const videoInput = $("video-input"), btnAnalyzeVideo = $("btn-analyze-video");
const videoPreview = $("video-preview"), videoPlaceholder = $("video-placeholder");
let selectedVideoFile = null, videoObjectUrl = null;

function pickVideo(file) {
  if (!file) return;
  if (videoObjectUrl) URL.revokeObjectURL(videoObjectUrl);
  videoObjectUrl = URL.createObjectURL(file);
  selectedVideoFile = file;
  $("video-file-name").textContent = file.name;
  btnAnalyzeVideo.disabled = false;
  videoPreview.src = videoObjectUrl;
  videoPreview.load();
  videoPreview.classList.remove("hidden");
  videoPlaceholder.classList.add("hidden");
  $("video-actions").classList.add("hidden");
  clearStatus();
}
videoInput.addEventListener("change", () => pickVideo(videoInput.files[0]));

btnAnalyzeVideo.addEventListener("click", async () => {
  if (!selectedVideoFile) return;
  getCtx();
  const conf = getConfThreshold();
  const formData = new FormData();
  formData.append("file", selectedVideoFile);
  formData.append("conf", conf);
  btnAnalyzeVideo.disabled = true;
  setScanning("vp-video", true);
  setStatus(`Processing video at ${Math.round(conf * 100)}% confidence...`, { loading: true });
  try {
    const res = await fetch(`${API_BASE}/predict/video?conf=${conf}`, { method: "POST", body: formData });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || `Server error (${res.status})`);
    }
    const data = await res.json();
    const processedUrl = `${API_BASE}${data.video_url}`;
    videoPreview.src = processedUrl;
    videoPreview.load();
    $("video-download").href = processedUrl;
    $("frames-info").textContent = `Frames processed: ${data.frames_processed ?? "-"}`;
    $("video-actions").classList.remove("hidden");
    updateAnalytics(data, "video", sceneOf(selectedVideoFile));
    clearStatus();
  } catch (err) {
    setStatus(`Video analysis failed: ${err.message}`, { error: true });
  } finally {
    setScanning("vp-video", false);
    btnAnalyzeVideo.disabled = false;
  }
});

// drag & drop for upload zones
function wireDrop(zoneId, handler, prefix) {
  const zone = $(zoneId);
  ["dragenter", "dragover"].forEach((e) => zone.addEventListener(e, (ev) => { ev.preventDefault(); zone.classList.add("over"); }));
  ["dragleave", "drop"].forEach((e) => zone.addEventListener(e, (ev) => { ev.preventDefault(); zone.classList.remove("over"); }));
  zone.addEventListener("drop", (ev) => {
    const f = ev.dataTransfer.files[0];
    if (f && f.type.startsWith(prefix)) handler(f);
  });
}
wireDrop("image-drop", pickImage, "image/");
wireDrop("video-drop", pickVideo, "video/");

// ==========================================
// 9. Live Drive (WS /ws/live)
// ==========================================
const btnStartLive = $("btn-start-live"), btnStopLive = $("btn-stop-live");
const liveOutput = $("live-output"), livePlaceholder = $("live-placeholder");
const webcamVideo = $("webcam"), captureCanvas = $("capture-canvas");
const captureCtx = captureCanvas.getContext("2d");
let ws = null, mediaStream = null, liveRunning = false;

function sendLiveFrame() {
  if (!liveRunning || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (webcamVideo.readyState < 2 || webcamVideo.videoWidth === 0) {
    setTimeout(sendLiveFrame, 100);
    return;
  }
  captureCanvas.width = 640;
  captureCanvas.height = Math.round((webcamVideo.videoHeight / webcamVideo.videoWidth) * 640) || 480;
  captureCtx.drawImage(webcamVideo, 0, 0, captureCanvas.width, captureCanvas.height);
  captureCanvas.toBlob(async (blob) => {
    if (blob && liveRunning && ws && ws.readyState === WebSocket.OPEN) ws.send(await blob.arrayBuffer());
  }, "image/jpeg", 0.7);
}

function stopLiveStream(keepStatus = false) {
  liveRunning = false;
  btnStartLive.disabled = false;
  btnStopLive.disabled = true;
  setScanning("vp-live", false);
  stopGpsWatch();
  if (ws) {
    ws.onclose = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    ws = null;
  }
  if (mediaStream) { mediaStream.getTracks().forEach((t) => t.stop()); mediaStream = null; }
  webcamVideo.srcObject = null;
  saveLog(); // persist last-seen times updated during the trip
  if (!keepStatus) clearStatus();
}

btnStartLive.addEventListener("click", async () => {
  getCtx(); // audio + speech need a user gesture
  try {
    btnStartLive.disabled = true;
    setStatus("Requesting camera access...", { loading: true });
    mediaStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    webcamVideo.srcObject = mediaStream;
    await webcamVideo.play();
    liveSession = `live:${Date.now()}`;
    startGpsWatch();

    setStatus("Connecting to Azure live stream (cold start may take 20–30s)...", { loading: true });
    ws = new WebSocket(`${WS_URL}?conf=${getConfThreshold()}`);

    ws.onopen = () => {
      liveRunning = true;
      btnStopLive.disabled = false;
      liveOutput.classList.remove("hidden");
      livePlaceholder.classList.add("hidden");
      setScanning("vp-live", true);
      setStatus("Live detection active", { loading: false });
      sendLiveFrame();
    };
    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);
      if (data.frame) liveOutput.src = `data:image/jpeg;base64,${data.frame}`;
      updateAnalytics(data, "live", liveSession);
      // wait for each processed reply before sending the next frame
      if (liveRunning) requestAnimationFrame(sendLiveFrame);
    };
    ws.onerror = () => {
      setStatus("WebSocket connection error — verify the Azure container is running.", { error: true });
      stopLiveStream(true);
    };
    ws.onclose = () => {
      if (liveRunning) {
        setStatus("Live stream disconnected.", { error: true });
        stopLiveStream(true);
      }
    };
  } catch (err) {
    setStatus(`Camera error: ${err.message}`, { error: true });
    stopLiveStream(true);
  }
});
btnStopLive.addEventListener("click", () => stopLiveStream(false));

// ==========================================
// 10. GPS capture (navigator.geolocation + realistic fallback)
// ==========================================
function setGpsStatus(t) { $("gps-status").textContent = "GPS: " + t; }
function toFix(p) {
  return { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0), src: "device", ts: Date.now() };
}
function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}
function sceneOf(file) { return `file:${file.name}:${file.size}`; }
// Simulated position. It is derived from the scene, so re-testing the same file lands on the
// same point (and merges), while different files get separate pins.
function fallbackFix(scene) {
  const h = scene ? hashStr(scene) : 0;
  const dLat = scene ? ((h & 0xffff) / 0xffff - 0.5) * 0.006 : 0;
  const dLng = scene ? ((h >>> 16) / 0xffff - 0.5) * 0.006 : 0;
  return { lat: FALLBACK_GPS.lat + dLat, lng: FALLBACK_GPS.lng + dLng, acc: null, src: "fallback", ts: Date.now() };
}
let pendingFix = null; // share one in-flight request between rapid live frames
function requestFix(maximumAge) {
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => {
        gps.last = toFix(p);
        setGpsStatus(`device fix ±${gps.last.acc} m at ${new Date().toLocaleTimeString("en-US")}`);
        resolve(gps.last);
      },
      (err) => {
        setGpsStatus(`${err.code === 1 ? "permission denied" : "unavailable"} — using fallback (${FALLBACK_GPS.label})`);
        resolve(null);
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge }
    );
  });
}
async function getPosition({ fresh = false, scene = null, maxAge = 20000 } = {}) {
  if (!fresh && gps.last && Date.now() - gps.last.ts < maxAge) return gps.last;
  if (!("geolocation" in navigator)) {
    setGpsStatus(`not supported — using fallback (${FALLBACK_GPS.label})`);
    return fallbackFix(scene);
  }
  let request;
  if (fresh) request = requestFix(0);
  else {
    if (!pendingFix) pendingFix = requestFix(Math.min(maxAge, 15000)).finally(() => { pendingFix = null; });
    request = pendingFix;
  }
  return (await request) || fallbackFix(scene);
}
function startGpsWatch() {
  if (!("geolocation" in navigator) || gps.watchId != null) return;
  gps.watchId = navigator.geolocation.watchPosition(
    (p) => { gps.last = toFix(p); setGpsStatus(`tracking ±${gps.last.acc} m`); },
    () => setGpsStatus(`unavailable — hazards will use fallback (${FALLBACK_GPS.label})`),
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
  );
}
function stopGpsWatch() {
  if (gps.watchId != null && "geolocation" in navigator) navigator.geolocation.clearWatch(gps.watchId);
  gps.watchId = null;
}

// ==========================================
// 11. Interactive GPS Pothole Map (Leaflet)
// ==========================================
function setMapTheme(t) {
  if (!mapState.map || !window.L) return;
  if (mapState.tiles) mapState.map.removeLayer(mapState.tiles);
  const dark = t === "dark";
  mapState.tiles = L.tileLayer(dark ? TILE_DARK : TILE_LIGHT, {
    maxZoom: 19,
    maxNativeZoom: dark ? 16 : 18,
    attribution: "&copy; OpenStreetMap &copy; Esri",
  }).addTo(mapState.map);
}

function ensureMap() {
  if (mapState.map) {
    setTimeout(() => mapState.map.invalidateSize(), 60);
    return;
  }
  if (!window.L) {
    $("map").innerHTML = '<div class="empty"><span class="big">🗺️</span><strong>Map unavailable</strong><small>Leaflet could not be loaded. Check your connection and reload.</small></div>';
    return;
  }
  const start = hazardLog.find((e) => e.lat != null) || FALLBACK_GPS;
  mapState.map = L.map("map", {
    zoomControl: true,
    dragging: true,
    scrollWheelZoom: "center",
    touchZoom: false,
  }).setView([start.lat, start.lng], 13);
  mapState.map.dragging.enable();
  setMapTheme(document.documentElement.dataset.theme);
  mapState.layer = L.layerGroup().addTo(mapState.map);
  renderMapMarkers(true);
  setTimeout(() => { mapState.map.invalidateSize(); }, 80);
  $("map-locate").click();
}

// dx fans out pins of different classes that share one spot
function pinIcon(e, dx = 0) {
  const dominant = e.cls || ["D40", "D20", "D10", "D00"].find((k) => (e.counts?.[k] || 0) > 0) || "!";
  const badge = e.detections_count > 1 ? `<em class="rg-badge">×${Number(e.detections_count)}</em>` : "";
  return L.divIcon({
    className: "rg-pin-wrap",
    html: `<div class="rg-pin lvl-${e.level}"><span>${dominant}</span></div>${badge}`,
    iconSize: [30, 30],
    iconAnchor: [15 - dx, 36],
    popupAnchor: [dx, -34],
  });
}
function popupHtml(e) {
  const types = ["D40", "D20", "D10", "D00"]
    .filter((k) => (e.counts?.[k] || 0) > 0)
    .map((k) => `${CLASS_NAME[k]} (${k}) ×${e.counts[k]}`)
    .join("<br>");
  const seen = e.detections_count > 1 ? `<span class="confirm-badge">Confirmed ×${Number(e.detections_count)}</span><br>` : "";
  const conf = e.conf != null ? `Max confidence: ${Math.round(e.conf * 100)}%<br>` : "";
  return `<span class="pop-sev ${e.level}">${e.level}</span><b>${e.score}/100</b><br>${types || "No damage counted"}<br>${seen}${conf}` +
    `Est. repair: ${money(estimateCost(e.counts).total)} EGP${inBudget(e) ? "" : " (not budgeted)"}<br>` +
    `Condition: ${escapeHtml(e.condition)}<br>${escapeHtml(new Date(e.lastTs || e.ts).toLocaleString("en-US"))}<br>` +
    `<small>${escapeHtml(SRC_LABEL[e.source] || e.source)} · ${escapeHtml(gpsText(e))}${e.gps === "fallback" ? " (approx.)" : e.acc ? ` ±${e.acc} m` : ""}</small>`;
}

function renderMapMarkers(fit = false) {
  const pins = hazardLog.filter((e) => e.lat != null && e.total > 0);
  $("map-count").textContent = `${pins.length} pin${pins.length === 1 ? "" : "s"}`;
  if (!mapState.map || !window.L) return;
  mapState.layer.clearLayers();
  mapState.markers.clear();
  const spots = [];
  pins.slice().reverse().forEach((e) => {
    let spot = spots.find((s) => haversineM(s.lat, s.lng, e.lat, e.lng) <= DEDUP_RADIUS_M);
    if (!spot) { spot = { lat: e.lat, lng: e.lng, items: [] }; spots.push(spot); }
    spot.items.push(e);
  });
  spots.forEach((spot) => {
    spot.items.forEach((e, i) => {
      const dx = (i - (spot.items.length - 1) / 2) * 26;
      const m = L.marker([e.lat, e.lng], { icon: pinIcon(e, dx), title: `${e.level} ${e.score}/100`, riseOnHover: true }).bindPopup(popupHtml(e));
      mapState.layer.addLayer(m);
      mapState.markers.set(e.id, m);
    });
  });
  if (fit) fitAllMarkers();
}
function fitAllMarkers() {
  if (!mapState.map) return;
  const pts = [...mapState.markers.values()].map((m) => m.getLatLng());
  if (!pts.length) return;
  if (pts.length === 1) mapState.map.setView(pts[0], 16);
  else mapState.map.fitBounds(L.latLngBounds(pts).pad(0.2));
}
function showOnMap(id) {
  const btn = document.querySelector('.nav-btn[data-view="map"]');
  if (btn) btn.click();
  setTimeout(() => {
    const m = mapState.markers.get(id);
    if (m && mapState.map) {
      mapState.map.setView(m.getLatLng(), 17);
      m.openPopup();
    }
  }, 150);
}
$("map-fit").addEventListener("click", () => { ensureMap(); fitAllMarkers(); });
$("map-locate").addEventListener("click", async () => {
  ensureMap();
  const p = await getPosition({ fresh: true });
  if (!mapState.map) return;
  if (mapState.me) mapState.map.removeLayer(mapState.me);
  mapState.me = L.circleMarker([p.lat, p.lng], { radius: 8, color: "#fff", weight: 2, fillColor: "#3B82F6", fillOpacity: 1 })
    .addTo(mapState.map)
    .bindPopup(p.src === "device" ? `You are here (±${p.acc} m)` : `Fallback location — ${FALLBACK_GPS.label} (GPS unavailable)`)
    .openPopup();
  mapState.map.setView([p.lat, p.lng], 16);
});

// ==========================================
// 12. Before / After Road Comparison
// ==========================================
const cmp = { before: null, after: null, beforeUrl: null, afterUrl: null };
const split = $("split"), splitHandle = $("split-handle");

function updateCompareUi() {
  $("btn-compare").disabled = !(cmp.before && cmp.after);
  if (cmp.before && cmp.after) showSplit(cmp.beforeUrl, cmp.afterUrl);
  else {
    $("compare-hint").textContent = cmp.before ? "Before selected — now pick the After image" : cmp.after ? "After selected — now pick the Before image" : "Pick a Before and an After image of the same road segment";
  }
}
function pickCompare(which, file) {
  if (!file) return;
  const key = which === "before" ? "beforeUrl" : "afterUrl";
  if (cmp[key]) URL.revokeObjectURL(cmp[key]);
  cmp[which] = file;
  cmp[key] = URL.createObjectURL(file);
  $(`${which}-file-name`).textContent = `${which.toUpperCase()}: ${file.name}`;
  $(`${which}-drop`).classList.add("picked");
  $("cmp-result").classList.add("hidden");
  clearStatus();
  updateCompareUi();
}
$("before-input").addEventListener("change", (e) => pickCompare("before", e.target.files[0]));
$("after-input").addEventListener("change", (e) => pickCompare("after", e.target.files[0]));
wireDrop("before-drop", (f) => pickCompare("before", f), "image/");
wireDrop("after-drop", (f) => pickCompare("after", f), "image/");

function showSplit(beforeSrc, afterSrc) {
  $("split-before").src = beforeSrc;
  $("split-after").src = afterSrc;
  split.classList.remove("hidden");
  $("compare-placeholder").classList.add("hidden");
  setSplit(50);
}
$("split-before").addEventListener("load", (e) => {
  const w = e.target.naturalWidth, h = e.target.naturalHeight;
  if (w && h) {
    split.style.aspectRatio = `${w} / ${h}`;
    split.style.maxWidth = `${Math.round((480 * w) / h)}px`;
  }
});
function setSplit(pos) {
  const p = Math.max(0, Math.min(100, pos));
  split.style.setProperty("--pos", p + "%");
  splitHandle.setAttribute("aria-valuenow", Math.round(p));
}
let splitDragging = false;
function moveSplit(e) {
  const r = split.getBoundingClientRect();
  if (r.width) setSplit(((e.clientX - r.left) / r.width) * 100);
}
split.addEventListener("pointerdown", (e) => {
  splitDragging = true;
  try { split.setPointerCapture(e.pointerId); } catch (err) {}
  moveSplit(e);
});
split.addEventListener("pointermove", (e) => { if (splitDragging) moveSplit(e); });
["pointerup", "pointercancel", "lostpointercapture"].forEach((ev) => split.addEventListener(ev, () => { splitDragging = false; }));
splitHandle.addEventListener("keydown", (e) => {
  const cur = Number(splitHandle.getAttribute("aria-valuenow")) || 50;
  const step = e.shiftKey ? 10 : 2;
  if (e.key === "ArrowLeft") setSplit(cur - step);
  else if (e.key === "ArrowRight") setSplit(cur + step);
  else if (e.key === "Home") setSplit(0);
  else if (e.key === "End") setSplit(100);
  else return;
  e.preventDefault();
});

// keep the comparison cost row in step with edited unit rates
function refreshComparisonCost() {
  const row = document.querySelector('#cmp-body tr[data-row="cost"]');
  if (!row || !cmp.results) return;
  const bv = estimateCost(cmp.results.b.counts).total, av = estimateCost(cmp.results.a.counts).total, dv = av - bv;
  row.children[1].textContent = String(bv);
  row.children[2].textContent = String(av);
  row.children[3].textContent = dv > 0 ? `+${dv}` : String(dv);
  row.children[3].className = dv > 0 ? "up" : dv < 0 ? "down" : "";
}

async function predictImage(file) {
  const conf = getConfThreshold();
  const fd = new FormData();
  fd.append("file", file);
  fd.append("conf", conf);
  const res = await fetch(`${API_BASE}/predict/image?conf=${conf}`, { method: "POST", body: fd });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Server error (${res.status})`);
  }
  return res.json();
}

function renderComparison(b, a, sb, sa) {
  const d = $("cmp-delta");
  let text, cls;
  if (sb.score === 0 && sa.score === 0) { text = "0% — No Change (no damage in either image)"; cls = "neutral"; }
  else if (sb.score === 0) { text = `+${sa.score} pts Deterioration (new damage appeared)`; cls = "bad"; }
  else {
    const pct = Math.round(((sa.score - sb.score) / sb.score) * 100);
    if (pct < 0) { text = `${pct}% Severity Reduction`; cls = "good"; }
    else if (pct > 0) { text = `+${pct}% Deterioration`; cls = "bad"; }
    else { text = "0% — No Change"; cls = "neutral"; }
  }
  d.textContent = text;
  d.className = `delta ${cls}`;
  $("cmp-summary").textContent = `Before: ${sb.score}/100 ${sb.level} (${b.road_condition}) → After: ${sa.score}/100 ${sa.level} (${a.road_condition})`;

  const body = $("cmp-body");
  body.innerHTML = "";
  const addRow = (label, bv, av, numeric = true) => {
    const tr = document.createElement("tr");
    const dv = numeric ? av - bv : null;
    tr.append(el("td", null, label), el("td", null, String(bv)), el("td", null, String(av)));
    const td = el("td", numeric ? (dv > 0 ? "up" : dv < 0 ? "down" : "") : "", numeric ? (dv > 0 ? `+${dv}` : String(dv)) : bv === av ? "=" : "changed");
    tr.append(td);
    body.append(tr);
  };
  addRow("Weighted severity", sb.score, sa.score);
  CLASSES.forEach((k) => addRow(`${k} ${CLASS_NAME[k]}`, b.counts?.[k] || 0, a.counts?.[k] || 0));
  addRow("Severity level", sb.level, sa.level, false);
  addRow("Road condition", b.road_condition, a.road_condition, false);
  addRow("Est. repair cost (EGP)", estimateCost(b.counts).total, estimateCost(a.counts).total);
  body.lastChild.dataset.row = "cost";
  cmp.results = { b, a };
  $("cmp-result").classList.remove("hidden");
}

$("btn-compare").addEventListener("click", async () => {
  if (!cmp.before || !cmp.after) return;
  getCtx();
  const btn = $("btn-compare");
  btn.disabled = true;
  setScanning("vp-compare", true);
  setStatus("Analyzing BEFORE image on Azure (1/2) — cold start may take 20–30s...", { loading: true });
  try {
    const b = await predictImage(cmp.before);
    setStatus("Analyzing AFTER image on Azure (2/2)...", { loading: true });
    const a = await predictImage(cmp.after);
    const sb = computeSeverity(b), sa = computeSeverity(a);
    showSplit(`${API_BASE}${b.output_url}`, `${API_BASE}${a.output_url}`);
    renderComparison(b, a, sb, sa);
    clearStatus();
    const afterScene = sceneOf(cmp.after);
    await recordHazards({ source: "before", data: b, sev: sb, scene: sceneOf(cmp.before), note: "Before/After comparison — BEFORE" });
    showInspection({ source: "after", counts: a.counts, condition: a.road_condition, sev: sa, scene: afterScene });
    await recordHazards({ source: "after", data: a, sev: sa, scene: afterScene, note: `Before/After comparison — AFTER (${$("cmp-delta").textContent})` });
  } catch (err) {
    setStatus(`Comparison failed: ${err.message}`, { error: true });
  } finally {
    setScanning("vp-compare", false);
    btn.disabled = !(cmp.before && cmp.after);
  }
});

// ==========================================
// 13. Export: CSV + PDF Inspection Report
// ==========================================
function updateExportButtons() {
  const none = hazardLog.length === 0;
  ["btn-export-csv", "btn-export-pdf", "log-export-csv", "log-export-pdf"].forEach((id) => { $(id).disabled = none; });
}
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function exportCSV(entries) {
  if (!entries.length) { setStatus("Nothing to export yet — run an analysis first.", { error: true }); return; }
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["Timestamp", "Source", "Latitude", "Longitude", "GPS Source", "GPS Accuracy (m)", "Road Condition",
    "Severity Level", "Weighted Severity Score", "D00 Longitudinal Crack", "D10 Transverse Crack", "D20 Alligator Crack",
    "D40 Pothole", "Total Damages", "Alert", "Note", "Damage Class", "Confirmations", "Max Confidence", "Last Seen",
    "D00 Cost (EGP)", "D10 Cost (EGP)", "D20 Cost (EGP)", "D40 Cost (EGP)", "Total Repair Cost (EGP)", "Included In Budget"];
  const rows = entries.map((e) => {
    const est = estimateCost(e.counts);
    return [
      fmtTs(e.ts), SRC_LABEL[e.source] || e.source,
      e.lat != null ? e.lat.toFixed(6) : "", e.lng != null ? e.lng.toFixed(6) : "",
      e.gps, e.acc ?? "", e.condition, e.level, e.score,
      e.counts.D00, e.counts.D10, e.counts.D20, e.counts.D40, e.total, e.alert, e.note,
      e.cls || "", e.detections_count || 1, e.conf != null ? e.conf.toFixed(3) : "", fmtTs(e.lastTs || e.ts),
      ...est.lines.map((l) => l.cost), est.total, inBudget(e) ? "Yes" : "No",
    ];
  });
  const budget = estimateCost(sumCounts(entries));
  const summary = [
    [],
    ["Repair Budget Summary (deduplicated)"],
    ["Damage Class", "Description", "Quantity", "Unit Rate (EGP)", "Cost (EGP)"],
    ...budget.lines.map((l) => [l.cls, CLASS_NAME[l.cls], l.qty, l.rate, l.cost]),
    ["TOTAL", "", budget.lines.reduce((s, l) => s + l.qty, 0), "", budget.total],
  ];
  const csv = [header, ...rows, ...summary].map((r) => r.map(esc).join(",")).join("\r\n");
  saveBlob(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }), `roadguard_inspection_${fileStamp()}.csv`);
}

async function loadImageData(url) {
  const res = await fetch(url, { mode: "cors", cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
  const dims = await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = reject;
    img.src = dataUrl;
  });
  return { url: dataUrl, ...dims };
}

const LEVEL_RGB = { LOW: [16, 185, 129], MEDIUM: [245, 158, 11], HIGH: [220, 20, 60] };

async function exportPDF(entries) {
  if (!entries.length) { setStatus("Nothing to export yet — run an analysis first.", { error: true }); return; }
  if (!(window.jspdf && window.jspdf.jsPDF)) { printReport(entries); return; }
  setStatus("Building PDF inspection report...", { loading: true });
  try {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "pt", format: "a4" });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 32;
    const latest = lastInspection || entries[0];
    const latestCost = estimateCost(latest.counts);
    const logCost = estimateCost(sumCounts(entries));

    // header band
    doc.setFillColor(7, 11, 20);
    doc.rect(0, 0, W, 70, "F");
    doc.setTextColor(0, 229, 255);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.text("RoadGuard AI - Road Inspection Report", M, 32);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(200, 210, 230);
    doc.text(`Generated ${fmtTs(Date.now())}   |   Model: YOLOv11m (800px) + CLAHE   |   Entries: ${entries.length}`, M, 52);

    // latest summary
    let y = 96;
    doc.setTextColor(15, 23, 42);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Latest inspection summary", M, y);
    y += 8;
    doc.setDrawColor(220, 226, 236);
    doc.setLineWidth(0.8);
    doc.line(M, y, W - M, y);
    y += 18;

    let imgData = null;
    if (lastAnnotatedUrl) { try { imgData = await loadImageData(lastAnnotatedUrl); } catch (e) { imgData = null; } }
    const y0 = y;
    const kv = [
      ["Timestamp", fmtTs(latest.ts)],
      ["Source", SRC_LABEL[latest.source] || latest.source],
      ["GPS coordinates", gpsText(latest)],
      ["Road condition", latest.condition],
      ["Weighted severity score", `${latest.score} / 100`],
      ["Est. repair budget", `EGP ${money(latestCost.total)}`],
    ];
    doc.setFontSize(9.5);
    kv.forEach(([k, v]) => {
      doc.setFont("helvetica", "bold"); doc.setTextColor(91, 107, 133); doc.text(k, M, y);
      doc.setFont("helvetica", "normal"); doc.setTextColor(15, 23, 42); doc.text(String(v), M + 135, y);
      y += 15;
    });
    doc.setFont("helvetica", "bold"); doc.setTextColor(91, 107, 133); doc.text("Severity level", M, y);
    const rgb = LEVEL_RGB[latest.level] || LEVEL_RGB.LOW;
    doc.setFillColor(...rgb);
    doc.roundedRect(M + 135, y - 10, 62, 14, 7, 7, "F");
    doc.setTextColor(255, 255, 255);
    doc.text(latest.level, M + 135 + 31, y, { align: "center" });
    y += 22;
    doc.setTextColor(91, 107, 133); doc.text("Damage breakdown", M, y); y += 14;
    doc.setFont("helvetica", "normal"); doc.setTextColor(15, 23, 42);
    CLASSES.forEach((k) => {
      doc.text(`${k}  ${CLASS_NAME[k]}`, M + 10, y);
      doc.setFont("helvetica", "bold");
      doc.text(String(latest.counts[k] || 0), M + 175, y, { align: "right" });
      doc.setFont("helvetica", "normal");
      y += 13;
    });

    if (imgData) {
      const boxW = 220, boxH = 160;
      const s = Math.min(boxW / imgData.w, boxH / imgData.h);
      const w = imgData.w * s, h = imgData.h * s;
      const x = W - M - boxW + (boxW - w) / 2;
      doc.addImage(imgData.url, "JPEG", x, y0 - 10, w, h);
      doc.setFontSize(7.5); doc.setTextColor(91, 107, 133);
      doc.text("Latest annotated image scan", W - M - boxW / 2, y0 - 10 + h + 11, { align: "center" });
      y = Math.max(y, y0 + h + 10);
    }
    y += 10;

    // itemized repair cost: latest inspection next to the deduplicated log
    doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.setTextColor(15, 23, 42);
    doc.text("Estimated repair budget (EGP)", M, y);
    y += 10;
    const right = [270, 330, 415, 465, W - M - 6]; // right edges of the numeric columns
    const costRow = (cells, { head = false, bold = false, shade = false } = {}) => {
      if (head) { doc.setFillColor(15, 23, 42); doc.rect(M, y, W - 2 * M, 16, "F"); }
      else if (shade) { doc.setFillColor(246, 248, 252); doc.rect(M, y, W - 2 * M, 16, "F"); }
      doc.setFont("helvetica", head || bold ? "bold" : "normal"); doc.setFontSize(8);
      if (head) doc.setTextColor(255, 255, 255); else doc.setTextColor(15, 23, 42);
      doc.text(cells[0], M + 4, y + 11);
      cells.slice(1).forEach((t, i) => doc.text(t, right[i], y + 11, { align: "right" }));
      y += 16;
    };
    costRow(["Damage class", "Unit rate", "Latest qty", "Latest cost", "Log qty", "Log cost"], { head: true });
    latestCost.lines.forEach((l, i) => {
      const g = logCost.lines[i];
      costRow([`${l.cls}  ${CLASS_NAME[l.cls]}`, money(l.rate), String(l.qty), money(l.cost), String(g.qty), money(g.cost)], { shade: i % 2 === 0 });
    });
    const qtyOf = (est) => String(est.lines.reduce((s, l) => s + l.qty, 0));
    costRow(["TOTAL", "", qtyOf(latestCost), money(latestCost.total), qtyOf(logCost), money(logCost.total)], { bold: true });
    y += 20;

    // aggregate KPI boxes
    const high = entries.filter((e) => e.level === "HIGH").length;
    const potholes = sumCounts(entries).D40;
    const avg = Math.round(entries.reduce((s, e) => s + e.score, 0) / entries.length);
    const kpis = [["Entries", entries.length], ["High severity", high], ["Potholes (D40)", potholes], ["Avg. severity", `${avg}/100`], ["Budget (EGP)", money(logCost.total)]];
    const bw = (W - 2 * M - 4 * 8) / 5;
    kpis.forEach(([label, val], i) => {
      const x = M + i * (bw + 8);
      doc.setFillColor(244, 247, 251);
      doc.roundedRect(x, y, bw, 44, 6, 6, "F");
      doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(91, 107, 133);
      doc.text(label, x + 10, y + 15);
      doc.setFont("helvetica", "bold"); doc.setFontSize(15); doc.setTextColor(8, 145, 178);
      doc.text(String(val), x + 10, y + 35);
    });
    y += 64;

    // log table
    doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.setTextColor(15, 23, 42);
    doc.text("Inspection log", M, y);
    y += 10;
    const cols = [
      { t: "Timestamp", w: 84 }, { t: "Source", w: 46 }, { t: "GPS (lat, lng)", w: 92 }, { t: "Condition", w: 52 },
      { t: "Severity", w: 44 }, { t: "Score", w: 28 }, { t: "D00", w: 22 }, { t: "D10", w: 22 }, { t: "D20", w: 22 }, { t: "D40", w: 22 },
      { t: "Seen", w: 28 }, { t: "Cost EGP", w: 69 },
    ];
    const rowH = 16;
    const drawHeader = () => {
      doc.setFillColor(15, 23, 42);
      doc.rect(M, y, W - 2 * M, rowH + 2, "F");
      doc.setFont("helvetica", "bold"); doc.setFontSize(8); doc.setTextColor(255, 255, 255);
      let x = M;
      cols.forEach((c) => { doc.text(c.t, x + 4, y + 11.5); x += c.w; });
      y += rowH + 2;
    };
    drawHeader();
    entries.forEach((e, i) => {
      if (y + rowH > H - 50) { doc.addPage(); y = M; drawHeader(); }
      if (i % 2 === 0) { doc.setFillColor(246, 248, 252); doc.rect(M, y, W - 2 * M, rowH, "F"); }
      const cells = [fmtTs(e.ts), SRC_LABEL[e.source] || e.source, gpsText(e), e.condition, e.level, String(e.score),
        String(e.counts.D00), String(e.counts.D10), String(e.counts.D20), String(e.counts.D40), `x${e.detections_count || 1}`,
        `${money(estimateCost(e.counts).total)}${inBudget(e) ? "" : " (excl.)"}`];
      let x = M;
      cells.forEach((txt, ci) => {
        if (ci === 4) { doc.setFont("helvetica", "bold"); doc.setTextColor(...(LEVEL_RGB[e.level] || LEVEL_RGB.LOW)); }
        else { doc.setFont("helvetica", "normal"); doc.setTextColor(15, 23, 42); }
        doc.setFontSize(7.2);
        const fit = doc.splitTextToSize(String(txt), cols[ci].w - 6)[0] || "";
        doc.text(fit, x + 4, y + 11);
        x += cols[ci].w;
      });
      y += rowH;
    });

    // notes
    if (y + 62 > H - 40) { doc.addPage(); y = M; }
    y += 16;
    doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.setTextColor(91, 107, 133);
    doc.text("* Approximate fallback coordinate (device GPS unavailable or permission denied).", M, y);
    y += 11;
    doc.text("Weighted severity: D40 x35, D20 x25, D00/D10 x10, each scaled by bounding-box area; LOW < 35, MEDIUM 35-64, HIGH >= 65.", M, y);
    y += 11;
    doc.text("Budget = detected damages x unit rate (planning estimate). Same class within 5 m is merged; Before scans are excluded.", M, y);

    // footer
    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p++) {
      doc.setPage(p);
      doc.setFontSize(7.5); doc.setTextColor(140, 150, 170);
      doc.text("RoadGuard AI - Automated road-damage inspection", M, H - 18);
      doc.text(`Page ${p} of ${pages}`, W - M, H - 18, { align: "right" });
    }
    doc.save(`roadguard_report_${fileStamp()}.pdf`);
    clearStatus();
  } catch (err) {
    setStatus(`PDF export failed: ${err.message}`, { error: true });
  }
}

// fallback when the jsPDF CDN is unavailable: clean print-to-PDF window
function printReport(entries) {
  const w = window.open("", "_blank");
  if (!w) { setStatus("Pop-up blocked — allow pop-ups to print the PDF report.", { error: true }); return; }
  const latest = lastInspection || entries[0];
  const latestCost = estimateCost(latest.counts);
  const logCost = estimateCost(sumCounts(entries));
  const costRows = latestCost.lines.map((l, i) => `<tr><td>${l.cls} ${CLASS_NAME[l.cls]}</td><td>${money(l.rate)}</td><td>${l.qty}</td><td>${money(l.cost)}</td><td>${logCost.lines[i].qty}</td><td>${money(logCost.lines[i].cost)}</td></tr>`).join("");
  const color = { LOW: "#10B981", MEDIUM: "#F59E0B", HIGH: "#DC143C" };
  const rows = entries.map((e) => `<tr><td>${escapeHtml(fmtTs(e.ts))}</td><td>${escapeHtml(SRC_LABEL[e.source] || e.source)}</td><td>${escapeHtml(gpsText(e))}</td><td>${escapeHtml(e.condition)}</td><td style="color:${color[e.level]};font-weight:700">${e.level}</td><td>${e.score}</td><td>${e.counts.D00}</td><td>${e.counts.D10}</td><td>${e.counts.D20}</td><td>${e.counts.D40}</td><td>×${e.detections_count || 1}</td><td>${money(estimateCost(e.counts).total)}${inBudget(e) ? "" : " (excl.)"}</td></tr>`).join("");
  w.document.write(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>RoadGuard AI Inspection Report</title>
<style>body{font-family:Arial,Helvetica,sans-serif;color:#0F172A;margin:28px}h1{margin:0 0 4px;font-size:22px}.meta{color:#5B6B85;font-size:12px;margin-bottom:18px}
.sum{display:grid;grid-template-columns:180px 1fr;gap:4px 12px;font-size:13px;margin-bottom:18px}.sum b{color:#5B6B85}
.pill{display:inline-block;padding:2px 10px;border-radius:99px;color:#fff;font-weight:700;background:${color[latest.level]}}
table{width:100%;border-collapse:collapse;font-size:11px}th{background:#0F172A;color:#fff;text-align:left;padding:6px}td{padding:5px 6px;border-bottom:1px solid #E2E8F0}
tr:nth-child(even) td{background:#F6F8FC}.foot{margin-top:14px;font-size:10px;color:#5B6B85}</style></head><body>
<h1>RoadGuard AI — Road Inspection Report</h1><div class="meta">Generated ${escapeHtml(fmtTs(Date.now()))} · YOLOv11m (800px) + CLAHE · ${entries.length} entries</div>
<div class="sum"><b>Timestamp</b><span>${escapeHtml(fmtTs(latest.ts))}</span><b>GPS coordinates</b><span>${escapeHtml(gpsText(latest))}</span>
<b>Road condition</b><span>${escapeHtml(latest.condition)}</span><b>Severity level</b><span><span class="pill">${latest.level}</span></span>
<b>Weighted severity score</b><span>${latest.score} / 100</span><b>Damage breakdown</b><span>D00 ${latest.counts.D00} · D10 ${latest.counts.D10} · D20 ${latest.counts.D20} · D40 ${latest.counts.D40}</span></div>
<h3>Estimated repair budget (EGP)</h3>
<table><thead><tr><th>Damage class</th><th>Unit rate</th><th>Latest qty</th><th>Latest cost</th><th>Log qty</th><th>Log cost</th></tr></thead><tbody>${costRows}<tr><td><b>TOTAL</b></td><td></td><td></td><td><b>${money(latestCost.total)}</b></td><td></td><td><b>${money(logCost.total)}</b></td></tr></tbody></table>
<h3>Inspection log</h3>
<table><thead><tr><th>Timestamp</th><th>Source</th><th>GPS</th><th>Condition</th><th>Severity</th><th>Score</th><th>D00</th><th>D10</th><th>D20</th><th>D40</th><th>Seen</th><th>Cost EGP</th></tr></thead><tbody>${rows}</tbody></table>
<p class="foot">* Approximate fallback coordinate. Weighted severity: D40 ×35, D20 ×25, D00/D10 ×10, scaled by bounding-box area; LOW &lt; 35, MEDIUM 35–64, HIGH ≥ 65.</p>
<script>window.onload=function(){setTimeout(function(){window.print();},250);};<\/script></body></html>`);
  w.document.close();
}

$("btn-export-csv").addEventListener("click", () => exportCSV(hazardLog.slice()));
$("btn-export-pdf").addEventListener("click", () => exportPDF(hazardLog.slice()));
$("log-export-csv").addEventListener("click", () => exportCSV(filteredEntries()));
$("log-export-pdf").addEventListener("click", () => exportPDF(filteredEntries()));

// ==========================================
// 14. Model & MLOps Insights + Threshold Slider + Boot
// ==========================================
const insights = $("insights");
$("btn-insights").addEventListener("click", () => {
  if (insights.showModal) insights.showModal();
  else insights.setAttribute("open", "");
});
$("insights-close").addEventListener("click", () => {
  if (insights.close) insights.close();
  else insights.removeAttribute("open");
});
insights.addEventListener("click", (e) => { if (e.target === insights && insights.close) insights.close(); }); // backdrop click
// show a labelled placeholder until the PNG exists in training_and_mlflow/
$$(".chart-slot img").forEach((img) => {
  const missing = () => img.parentElement.classList.add("missing");
  img.addEventListener("error", missing);
  if (img.complete && !img.naturalWidth) missing();
});

const confSlider = $("conf-slider");
const confValue = $("conf-value");
const confBadge = $("conf-badge");
const confHint = $("conf-hint");
const confReset = $("conf-reset");

function updateThresholdUI(val) {
  const num = parseFloat(val);
  const pct = Math.round(num * 100);
  if (confValue) confValue.textContent = pct + "%";

  if (pct === 33) {
    confBadge.textContent = "33% · Optimal";
    confBadge.className = "badge neutral";
    confHint.textContent = "Best F1-score balance (0.33)";
  } else if (pct < 33) {
    confBadge.textContent = `${pct}% · High Recall`;
    confBadge.className = "badge fair";
    confHint.textContent = "Lower threshold: catches faint cracks, higher false positives";
  } else {
    confBadge.textContent = `${pct}% · High Precision`;
    confBadge.className = "badge good";
    confHint.textContent = "Strict threshold: fewer false alarms, may miss thin cracks";
  }

  if (liveRunning && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ conf: num }));
  }
}

if (confSlider) {
  confSlider.addEventListener("input", (e) => updateThresholdUI(e.target.value));
  confSlider.addEventListener("change", () => {
    if (selectedImageFile && !btnAnalyzeImage.disabled) btnAnalyzeImage.click();
  });
}

if (confReset) {
  confReset.addEventListener("click", () => {
    confSlider.value = "0.33";
    updateThresholdUI("0.33");
    if (selectedImageFile && !btnAnalyzeImage.disabled) btnAnalyzeImage.click();
  });
}

rates = loadRates();
syncRateInputs();
lastInspection = loadLastInspection();
hazardLog = loadLog();
saveLog();
renderLog();
renderMapMarkers();
updateExportButtons();
renderBudget();