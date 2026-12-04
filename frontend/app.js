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
const LOG_KEY = "rg-hazard-log-v1";
const LOG_MAX = 500;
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
let liveBaseline = {};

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
  recordEntry({ source: "test", condition: "Test", sev: { score: 0, level: "LOW", method: "count" }, alert: "fired", note: "Test alarm (D40)" });
});

// ==========================================
// 4. Persistent Hazard Log (localStorage) + filters
// ==========================================
function loadLog() {
  try {
    const arr = JSON.parse(localStorage.getItem(LOG_KEY) || "[]");
    return Array.isArray(arr) ? arr.filter((e) => e && e.id && e.ts) : [];
  } catch (e) { return []; }
}
function saveLog() {
  try { localStorage.setItem(LOG_KEY, JSON.stringify(hazardLog)); } catch (e) {
    // storage full: drop oldest half and retry once
    hazardLog = hazardLog.slice(0, Math.floor(hazardLog.length / 2));
    try { localStorage.setItem(LOG_KEY, JSON.stringify(hazardLog)); } catch (e2) {}
  }
}

let lastSig = "";
async function recordEntry({ source, counts = {}, condition = "-", sev = null, alert = "none", note = "" }) {
  const ts = Date.now();
  const c = {};
  CLASSES.forEach((k) => { c[k] = Number(counts[k]) || 0; });
  const total = CLASSES.reduce((s, k) => s + c[k], 0);
  const hazard = total > 0 || /poor|dangerous/i.test(String(condition));

  // capture GPS whenever hazards are detected; otherwise reuse the last device fix (no prompt)
  let pos = null;
  if (hazard) pos = await getPosition();
  else if (gps.last) pos = gps.last;

  const entry = {
    id: ts.toString(36) + Math.random().toString(36).slice(2, 7),
    ts, source,
    condition: String(condition),
    level: sev ? sev.level : "LOW",
    score: sev ? sev.score : 0,
    method: sev ? sev.method : "count",
    counts: c, total, alert, note,
    lat: pos ? pos.lat : null,
    lng: pos ? pos.lng : null,
    acc: pos ? pos.acc : null,
    gps: pos ? pos.src : "none",
  };
  hazardLog.unshift(entry);
  if (hazardLog.length > LOG_MAX) hazardLog.length = LOG_MAX;
  saveLog();
  renderLog();
  renderMapMarkers();
  updateExportButtons();
  return entry;
}

function filteredEntries() {
  const today = new Date().toDateString();
  return hazardLog.filter((e) =>
    logFilter === "all" ||
    (logFilter === "high" && e.level === "HIGH") ||
    (logFilter === "d40" && (e.counts?.D40 || 0) > 0) ||
    (logFilter === "today" && new Date(e.ts).toDateString() === today)
  );
}

function renderLog() {
  const ul = $("log");
  const today = new Date().toDateString();
  $("fc-all").textContent = hazardLog.length;
  $("fc-high").textContent = hazardLog.filter((e) => e.level === "HIGH").length;
  $("fc-d40").textContent = hazardLog.filter((e) => (e.counts?.D40 || 0) > 0).length;
  $("fc-today").textContent = hazardLog.filter((e) => new Date(e.ts).toDateString() === today).length;

  const list = filteredEntries();
  $("log-summary").textContent = `${list.length} of ${hazardLog.length} entries`;
  ul.innerHTML = "";
  if (!list.length) {
    ul.append(el("li", "empty-li", hazardLog.length ? "No entries match this filter." : "No hazards yet. Start a scan."));
  } else {
    list.slice(0, 200).forEach((e) => {
      const li = el("li", `entry lvl-${e.level}`);
      const top = el("div", "e-row");
      const time = el("time", null, new Date(e.ts).toLocaleString("en-US"));
      const sev = el("span", `sev-badge ${e.level}`, `${e.level} · ${e.score}`);
      top.append(time, sev, el("span", "tag", SRC_LABEL[e.source] || e.source));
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
  saveLog();
  lastSig = "";
  renderLog();
  renderMapMarkers();
  updateExportButtons();
});

// ==========================================
// 5. Analytics, safety gauge, weighted severity & hazard evaluation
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
  $("sev-method").textContent =
    sev.method === "bbox" ? `Size-adjusted from ${sev.boxes} bounding box${sev.boxes === 1 ? "" : "es"} · Pothole ×35 · Alligator ×25 · Linear ×10`
    : sev.method === "summary" ? "Size-adjusted from trip track statistics · Pothole ×35 · Alligator ×25 · Linear ×10"
    : "Count-based (no bounding boxes returned) · Pothole ×35 · Alligator ×25 · Linear ×10";
}

function countsFromDetections(dets) {
  const c = { D00: 0, D10: 0, D20: 0, D40: 0 };
  if (Array.isArray(dets)) dets.forEach((d) => { if (d.cls in c) c[d.cls]++; });
  return c;
}

function updateAnalytics(data, source = "image") {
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

  if (source === "image" || source === "video") {
    recordEntry({ source, counts, condition: road_condition, sev, alert: alertState });
  } else if (source === "live" && hz.reasons.length && (hz.fired || hz.changed)) {
    // pin only the damage that appeared since the previous live entry (counts are cumulative per trip)
    const delta = {};
    let any = 0;
    CLASSES.forEach((c) => { delta[c] = Math.max(0, (counts[c] || 0) - (liveBaseline[c] || 0)); any += delta[c]; });
    const entryCounts = any ? delta : countsFromDetections(data.detections);
    liveBaseline = { ...counts };
    const countSev = computeSeverity({ counts: entryCounts });
    const entrySev = countSev.score > sev.score ? countSev : sev;
    recordEntry({ source: "live", counts: entryCounts, condition: road_condition, sev: entrySev, alert: alertState, note: hz.sig });
  }
  return sev;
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
// 6. Image Scan (POST /predict/image)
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
  const formData = new FormData();
  formData.append("file", selectedImageFile);
  btnAnalyzeImage.disabled = true;
  setScanning("vp-image", true);
  setStatus("Analyzing image on Azure (first request may take 20–30s on cold start)...", { loading: true });
  try {
    const res = await fetch(`${API_BASE}/predict/image`, { method: "POST", body: formData });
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
    updateAnalytics(data, "image");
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
// 7. Video Trip (POST /predict/video)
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
  const formData = new FormData();
  formData.append("file", selectedVideoFile);
  btnAnalyzeVideo.disabled = true;
  setScanning("vp-video", true);
  setStatus("Processing video on Azure CPU — this may take up to a few minutes depending on clip length...", { loading: true });
  try {
    const res = await fetch(`${API_BASE}/predict/video`, { method: "POST", body: formData });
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
    updateAnalytics(data, "video");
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
// 8. Live Drive (WS /ws/live)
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
    liveBaseline = {};
    startGpsWatch();

    setStatus("Connecting to Azure live stream (cold start may take 20–30s)...", { loading: true });
    ws = new WebSocket(WS_URL);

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
      updateAnalytics(data, "live");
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
// 9. GPS capture (navigator.geolocation + realistic fallback)
// ==========================================
function setGpsStatus(t) { $("gps-status").textContent = "GPS: " + t; }
function toFix(p) {
  return { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0), src: "device", ts: Date.now() };
}
function fallbackFix() {
  // small jitter so repeated fallback pins don't stack on one point
  return {
    lat: FALLBACK_GPS.lat + (Math.random() - 0.5) * 0.006,
    lng: FALLBACK_GPS.lng + (Math.random() - 0.5) * 0.006,
    acc: null, src: "fallback", ts: Date.now(),
  };
}
function getPosition({ fresh = false } = {}) {
  if (!fresh && gps.last && Date.now() - gps.last.ts < 20000) return Promise.resolve(gps.last);
  if (!("geolocation" in navigator)) {
    setGpsStatus(`not supported — using fallback (${FALLBACK_GPS.label})`);
    return Promise.resolve(fallbackFix());
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => {
        gps.last = toFix(p);
        setGpsStatus(`device fix ±${gps.last.acc} m at ${new Date().toLocaleTimeString("en-US")}`);
        resolve(gps.last);
      },
      (err) => {
        setGpsStatus(`${err.code === 1 ? "permission denied" : "unavailable"} — using fallback (${FALLBACK_GPS.label})`);
        resolve(fallbackFix());
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: fresh ? 0 : 15000 }
    );
  });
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
// 10. Interactive GPS Pothole Map (Leaflet)
// ==========================================
function setMapTheme(t) {
  if (!mapState.map || !window.L) return;
  if (mapState.tiles) mapState.map.removeLayer(mapState.tiles);
  const dark = t === "dark";
  mapState.tiles = L.tileLayer(dark ? TILE_DARK : TILE_LIGHT, {
    maxZoom: 19,
    subdomains: "abcd",
    attribution: dark
      ? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>'
      : '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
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
    touchZoom: true,
    scrollWheelZoom: "center",
    touchZoom: false,
  }).setView([start.lat, start.lng], 13);
  mapState.map.dragging.enable();
  setMapTheme(document.documentElement.dataset.theme);
  mapState.layer = L.layerGroup().addTo(mapState.map);
  renderMapMarkers(true);
  setTimeout(() => { mapState.map.invalidateSize(); fitAllMarkers(); }, 80);
}

function pinIcon(e) {
  const dominant = ["D40", "D20", "D10", "D00"].find((k) => (e.counts?.[k] || 0) > 0) || "!";
  return L.divIcon({
    className: "rg-pin-wrap",
    html: `<div class="rg-pin lvl-${e.level}"><span>${dominant}</span></div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 36],
    popupAnchor: [0, -34],
  });
}
function popupHtml(e) {
  const types = ["D40", "D20", "D10", "D00"]
    .filter((k) => (e.counts?.[k] || 0) > 0)
    .map((k) => `${CLASS_NAME[k]} (${k}) ×${e.counts[k]}`)
    .join("<br>");
  return `<span class="pop-sev ${e.level}">${e.level}</span><b>${e.score}/100</b><br>${types || "No damage counted"}<br>` +
    `Condition: ${escapeHtml(e.condition)}<br>${escapeHtml(new Date(e.ts).toLocaleString("en-US"))}<br>` +
    `<small>${escapeHtml(SRC_LABEL[e.source] || e.source)} · ${escapeHtml(gpsText(e))}${e.gps === "fallback" ? " (approx.)" : e.acc ? ` ±${e.acc} m` : ""}</small>`;
}

function renderMapMarkers(fit = false) {
  const pins = hazardLog.filter((e) => e.lat != null && e.total > 0);
  $("map-count").textContent = `${pins.length} pin${pins.length === 1 ? "" : "s"}`;
  if (!mapState.map || !window.L) return;
  mapState.layer.clearLayers();
  mapState.markers.clear();
  pins.slice().reverse().forEach((e) => {
    const m = L.marker([e.lat, e.lng], { icon: pinIcon(e), title: `${e.level} ${e.score}/100`, riseOnHover: true }).bindPopup(popupHtml(e));
    mapState.layer.addLayer(m);
    mapState.markers.set(e.id, m);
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
// 11. Before / After Road Comparison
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

async function predictImage(file) {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch(`${API_BASE}/predict/image`, { method: "POST", body: fd });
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
    await recordEntry({ source: "before", counts: b.counts, condition: b.road_condition, sev: sb, note: "Before/After comparison — BEFORE" });
    await recordEntry({ source: "after", counts: a.counts, condition: a.road_condition, sev: sa, note: `Before/After comparison — AFTER (${$("cmp-delta").textContent})` });
  } catch (err) {
    setStatus(`Comparison failed: ${err.message}`, { error: true });
  } finally {
    setScanning("vp-compare", false);
    btn.disabled = !(cmp.before && cmp.after);
  }
});

// ==========================================
// 12. Export: CSV + PDF Inspection Report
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
    "D40 Pothole", "Total Damages", "Alert", "Note"];
  const rows = entries.map((e) => [
    fmtTs(e.ts), SRC_LABEL[e.source] || e.source,
    e.lat != null ? e.lat.toFixed(6) : "", e.lng != null ? e.lng.toFixed(6) : "",
    e.gps, e.acc ?? "", e.condition, e.level, e.score,
    e.counts.D00, e.counts.D10, e.counts.D20, e.counts.D40, e.total, e.alert, e.note,
  ]);
  const csv = [header, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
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
    const latest = entries[0];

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

    // aggregate KPI boxes
    const high = entries.filter((e) => e.level === "HIGH").length;
    const potholes = entries.reduce((s, e) => s + (e.counts.D40 || 0), 0);
    const avg = Math.round(entries.reduce((s, e) => s + e.score, 0) / entries.length);
    const kpis = [["Entries", entries.length], ["High severity", high], ["Potholes (D40)", potholes], ["Avg. severity", `${avg}/100`]];
    const bw = (W - 2 * M - 3 * 8) / 4;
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
      { t: "Timestamp", w: 100 }, { t: "Source", w: 46 }, { t: "GPS (lat, lng)", w: 118 }, { t: "Condition", w: 62 },
      { t: "Severity", w: 52 }, { t: "Score", w: 33 }, { t: "D00", w: 30 }, { t: "D10", w: 30 }, { t: "D20", w: 30 }, { t: "D40", w: 30 },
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
        String(e.counts.D00), String(e.counts.D10), String(e.counts.D20), String(e.counts.D40)];
      let x = M;
      cells.forEach((txt, ci) => {
        if (ci === 4) { doc.setFont("helvetica", "bold"); doc.setTextColor(...(LEVEL_RGB[e.level] || LEVEL_RGB.LOW)); }
        else { doc.setFont("helvetica", "normal"); doc.setTextColor(15, 23, 42); }
        doc.setFontSize(7.8);
        const fit = doc.splitTextToSize(String(txt), cols[ci].w - 6)[0] || "";
        doc.text(fit, x + 4, y + 11);
        x += cols[ci].w;
      });
      y += rowH;
    });

    // notes
    if (y + 40 > H - 40) { doc.addPage(); y = M; }
    y += 16;
    doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.setTextColor(91, 107, 133);
    doc.text("* Approximate fallback coordinate (device GPS unavailable or permission denied).", M, y);
    y += 11;
    doc.text("Weighted severity: D40 x35, D20 x25, D00/D10 x10, each scaled by bounding-box area; LOW < 35, MEDIUM 35-64, HIGH >= 65.", M, y);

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
  const latest = entries[0];
  const color = { LOW: "#10B981", MEDIUM: "#F59E0B", HIGH: "#DC143C" };
  const rows = entries.map((e) => `<tr><td>${escapeHtml(fmtTs(e.ts))}</td><td>${escapeHtml(SRC_LABEL[e.source] || e.source)}</td><td>${escapeHtml(gpsText(e))}</td><td>${escapeHtml(e.condition)}</td><td style="color:${color[e.level]};font-weight:700">${e.level}</td><td>${e.score}</td><td>${e.counts.D00}</td><td>${e.counts.D10}</td><td>${e.counts.D20}</td><td>${e.counts.D40}</td></tr>`).join("");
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
<table><thead><tr><th>Timestamp</th><th>Source</th><th>GPS</th><th>Condition</th><th>Severity</th><th>Score</th><th>D00</th><th>D10</th><th>D20</th><th>D40</th></tr></thead><tbody>${rows}</tbody></table>
<p class="foot">* Approximate fallback coordinate. Weighted severity: D40 ×35, D20 ×25, D00/D10 ×10, scaled by bounding-box area; LOW &lt; 35, MEDIUM 35–64, HIGH ≥ 65.</p>
<script>window.onload=function(){setTimeout(function(){window.print();},250);};<\/script></body></html>`);
  w.document.close();
}

$("btn-export-csv").addEventListener("click", () => exportCSV(hazardLog.slice()));
$("btn-export-pdf").addEventListener("click", () => exportPDF(hazardLog.slice()));
$("log-export-csv").addEventListener("click", () => exportCSV(filteredEntries()));
$("log-export-pdf").addEventListener("click", () => exportPDF(filteredEntries()));

// ==========================================
// 13. Boot
// ==========================================
hazardLog = loadLog();
renderLog();
renderMapMarkers();
updateExportButtons();