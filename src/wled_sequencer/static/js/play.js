import {
  addPoint, alignStroke, angleToHue, loopLength, phaseAt, shouldRelease,
  MAX_LAYERS, MAX_STROKES, POINT_INTERVAL,
} from "./play-loop.js";

const API = "/engine/api";
const SAVED_RUNS = "lightd.play.runs";
const SAVED_PLANES = "lightd.play.planes";
const MODES = { sweeps: "Sweeps", ripples: "Ripples", draw: "Draw" };
const BRUSHES = new Set(["rainbow", "glitter", "twinkle", "flame"]);
const LIVE_TTL = 8;
const $ = (id) => document.getElementById(id);
const pad = $("pad");
const kiosk = new URLSearchParams(location.search).has("kiosk");
const emptyLoops = () => ({ anchor: 0, base: 0, layers: [] });
const wallTime = () => performance.timeOrigin + performance.now();
const serverNow = () => (wallTime() + clockOffset) / 1000;
const clamp = (v) => Math.min(1, Math.max(0, v));
const readLocal = (key) => {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
};
const managedRun = (plane, run) => run?.pattern === "play" && run.params?.slot === plane;

let clockOffset = 0;
let planes = [];
let selected = new Set();
let mode = "sweeps";
let brush = "rainbow";
let loops = emptyLoops();
let recording = null;
let live = [];
let liveDirty = false;
let lastActivity = performance.now();
let ready = false;
let busy = false;
let pushing = false;
let pendingLive = Promise.resolve();
const held = new Map();
const snapshots = new Map(Object.entries(readLocal(SAVED_RUNS) || {}));
const playheads = new Map();
const previews = [];

async function api(method, path, body, missingOK = false) {
  const res = await fetch(API + path, {
    method,
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (missingOK && res.status === 404) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.message || `${method} ${path}: HTTP ${res.status}`);
  return data;
}

const putValue = (key, value) => api("PUT", `/values/play.${key}`, { value });
const getRun = async (plane) => (await api("GET", `/planes/${encodeURIComponent(plane)}`)).run;

function message(text = "", error = false) {
  const el = $("message");
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle("error", error);
}

async function syncClock(tries = 3) {
  let best = { rtt: Infinity };
  for (let i = 0; i < tries; i++) {
    const sent = wallTime();
    const ping = await putValue("ping", sent);
    const received = wallTime();
    if (!Number.isFinite(ping.updated)) throw new Error("lightd did not return its clock time");
    const rtt = received - sent;
    if (rtt < best.rtt) best = { rtt, offset: ping.updated * 1000 - (sent + received) / 2 };
  }
  if (!held.size) clockOffset = best.offset;
}

// ----- plane ownership -----

function saveRuns() {
  localStorage.setItem(SAVED_RUNS, JSON.stringify(Object.fromEntries(snapshots)));
}

function forgetRun(plane) {
  snapshots.delete(plane);
  try { saveRuns(); } catch { /* a run ID check also protects stale stored snapshots */ }
}

async function grabPlane(plane) {
  // Read only on a new takeover, not on every movement or pointer update.
  const saved = snapshots.get(plane);
  if (saved?.playId && !saved.restoring) return;
  const current = await getRun(plane);
  if (managedRun(plane, current)) {
    snapshots.set(plane, { previous: saved?.previous || null, playId: current.id });
    try { saveRuns(); } catch { /* already playing; no takeover to undo */ }
    return;
  }
  const entry = { previous: current || null, playId: null };
  snapshots.set(plane, entry);
  // Journal before takeover so a reload or a lost response doesn't lose the former run.
  try { saveRuns(); } catch {
    if (!saved) snapshots.delete(plane);
    else snapshots.set(plane, saved);
    throw new Error("Can't save the previous light run; Play did not take over");
  }
  const run = await api("POST", "/runs", { plane, pattern: "play", params: { slot: plane } });
  entry.playId = run.id;
  try { saveRuns(); } catch { /* the pending entry on disk can still be recovered */ }
}

async function releasePlane(plane, entry) {
  let current = await getRun(plane);
  if (managedRun(plane, current) && (!entry.playId || current.id === entry.playId)) {
    entry.playId = current.id;
    entry.restoring = true;
    try { saveRuns(); } catch { /* retain the journal in memory if storage is unavailable */ }
    await api("DELETE", `/runs/${encodeURIComponent(current.id)}`, undefined, true);
    current = await getRun(plane);
  }
  // Never clobber a run another page started after Play took over, or undo a deliberate stop.
  if (current || !entry.restoring || !entry.previous) {
    forgetRun(plane);
    return;
  }
  const { pattern, params = {}, brightness } = entry.previous;
  if (!pattern || pattern === "play") {
    forgetRun(plane);
    throw new Error(`${plane}: previous run was unsaved editor code; left empty`);
  }
  await api("POST", "/runs", { plane, pattern, params, brightness });
  forgetRun(plane);
}

async function releasePlanes() {
  const problems = [];
  for (const [plane, entry] of snapshots) {
    try { await releasePlane(plane, entry); } catch (error) {
      problems.push(`${plane}: ${error.message}`);
    }
  }
  if (problems.length) throw new Error(problems.join("; "));
}

function recoverRuns(runs, layersPresent) {
  const current = new Map(runs.map((run) => [run.plane, run]));
  const known = new Set(planes.map((plane) => plane.id));
  for (const [plane, entry] of snapshots) {
    const run = current.get(plane);
    if (!known.has(plane) || (run && !managedRun(plane, run)) || (!run && !entry?.restoring)) {
      forgetRun(plane);
    } else if (run && (!layersPresent || !entry.playId)) {
      // lightd gives runs new IDs after a restart, but also loses the in-memory layers value.
      entry.playId = run.id;
    }
  }
  for (const [plane, run] of current) {
    if (known.has(plane) && managedRun(plane, run) && !snapshots.has(plane)) {
      snapshots.set(plane, { previous: null, playId: run.id });
    }
  }
  try { saveRuns(); } catch { /* recovering existing runs is still possible */ }
}

// ----- values and looper -----

function pushLive() {
  if (!ready || busy || pushing || !liveDirty) return;
  const value = live.map((stroke) => ({ ...stroke, pts: [...stroke.pts] }));
  liveDirty = false;
  pushing = true;
  pendingLive = (async () => {
    const failed = new Set();
    const problems = [];
    const targets = new Set(value.flatMap((stroke) => stroke.planes));
    for (const plane of targets) {
      try { await grabPlane(plane); } catch (error) {
        failed.add(plane);
        problems.push(`${plane}: ${error.message}`);
      }
    }
    // A failed plane shouldn't prevent good ones from responding. Don't queue old movement packets.
    const available = value.map((stroke) => ({ ...stroke, planes: stroke.planes.filter((p) => !failed.has(p)) }));
    try { await putValue("live", available.filter((stroke) => stroke.planes.length)); } catch (error) {
      problems.push(error.message);
      liveDirty = true;
    }
    if (problems.length) message(problems.join("; "), true);
  })().finally(() => { pushing = false; });
}

async function exclusive(action) {
  if (!ready || busy) return;
  busy = true;
  renderControls();
  try {
    await pendingLive;
    message();
    await action();
  } catch (error) {
    message(error.message, true);
  } finally {
    busy = false;
    renderControls();
    pushLive();
  }
}

async function saveLayers(doc) {
  await putValue("layers", doc);
  if (loops.layers.length && !doc.layers.length) lastActivity = performance.now();
  loops = doc;
  renderLayers();
}

function setLayers(layers) {
  return saveLayers(layers.length ? { ...loops, layers } : emptyLoops());
}

async function release() {
  held.clear();
  previews.length = 0;
  live = [];
  liveDirty = false;
  try { await putValue("live", []); } finally { await releasePlanes(); }
}

function defaultName(stroke) {
  return stroke.mode === "draw" ? `Draw: ${stroke.brush}` : MODES[stroke.mode];
}

function captureStroke(stroke) {
  if (recording && stroke.end >= recording.start) {
    recording.events.push({ ...stroke, pts: [...stroke.pts] });
    recording.events.sort((a, b) => a.end - b.end);
    if (recording.events.length > MAX_STROKES) recording.events.shift();
  }
}

async function toggleRecording() {
  if (busy || !ready) return;
  const t = serverNow();
  if (!recording) {
    if (!selected.size) return message("Pick at least one plane to record", true);
    message();
    recording = { start: t, events: [] };
    renderControls();
    return;
  }
  const take = recording;
  recording = null;
  const unfinished = [...held.values()].map((stroke) => ({ ...stroke, pts: [...stroke.pts], end: t }));
  const events = [...take.events, ...unfinished].map((stroke) => ({
    ...stroke, pts: stroke.pts.filter(([time]) => time >= take.start),
  })).filter((stroke) => stroke.pts.length);
  renderControls();
  if (!events.length) return message("Nothing recorded");
  await exclusive(async () => {
    const len = loopLength(t - take.start, loops.base);
    const anchor = loops.base ? loops.anchor : take.start;
    const base = loops.base || len;
    const strokes = events.slice(-MAX_STROKES);
    const targets = [...new Set(strokes.flatMap((stroke) => stroke.planes))];
    const first = strokes[0];
    const layer = {
      id: globalThis.crypto?.randomUUID?.() || `${t}-${Math.random().toString(36).slice(2)}`,
      name: defaultName(first), mode: first.mode, brush: first.brush, colour: first.colour,
      planes: targets, len, muted: false, events: strokes.map((stroke) => alignStroke(stroke, anchor, len)),
    };
    try {
      for (const plane of targets) await grabPlane(plane);
      await saveLayers({ anchor, base, layers: [...loops.layers, layer].slice(-MAX_LAYERS) });
    } catch (error) {
      recording = take; // keep the captured gesture(s) available for a retry
      throw error;
    }
  });
}

function tick() {
  const now = serverNow();
  const count = live.length;
  live = live.filter((stroke) => stroke.end === undefined || now - stroke.end < LIVE_TTL);
  if (live.length !== count) liveDirty = true;
  if (ready && !busy && snapshots.size && shouldRelease(performance.now(), lastActivity, held.size, loops.layers.length)) {
    lastActivity = performance.now(); // pace retries if a disconnected lightd can't restore yet
    void exclusive(release);
  } else {
    pushLive();
  }
}

// ----- pad and display -----

function point(event) {
  const rect = pad.getBoundingClientRect();
  return [serverNow(), clamp((event.clientX - rect.left) / Math.max(1, rect.width)),
    clamp((event.clientY - rect.top) / Math.max(1, rect.height))];
}

function preview(stroke, sample) {
  const [, x, y] = sample;
  const colour = stroke.mode === "sweeps" ? stroke.colour : stroke.mode === "ripples" ? "white"
    : `hsl(${(sample[0] * 160) % 360} 92% 66%)`;
  previews.push({ x, y, colour, time: performance.now() });
  if (previews.length > 256) previews.shift();
}

function evictStroke() {
  const index = live.findIndex((stroke) => stroke.end !== undefined);
  if (index !== -1) live.splice(index, 1);
}

pad.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.target.closest("button, input, select, #brushes") || !ready || busy) return;
  if (!selected.size) return message("Pick at least one plane", true);
  if (held.size >= MAX_STROKES) return;
  if (!held.size && !snapshots.size) message();
  event.preventDefault();
  pad.setPointerCapture(event.pointerId);
  const sample = point(event);
  const stroke = {
    mode, brush, colour: $("colour").value, size: Number($("size").value), planes: [...selected],
    pts: [sample], origin: sample.slice(1),
  };
  if (live.length >= MAX_STROKES) evictStroke();
  live.push(stroke);
  held.set(event.pointerId, stroke);
  preview(stroke, sample);
  lastActivity = performance.now();
  liveDirty = true;
  pushLive();
});

pad.addEventListener("pointermove", (event) => {
  const stroke = held.get(event.pointerId);
  if (!stroke) return;
  const sample = point(event);
  if (addPoint(stroke.pts, sample)) {
    preview(stroke, sample);
    liveDirty = true;
  }
  lastActivity = performance.now();
});

function finishStroke(event, cancelled = false) {
  const stroke = held.get(event.pointerId);
  if (!stroke) return;
  held.delete(event.pointerId);
  lastActivity = performance.now();
  if (cancelled) {
    live = live.filter((item) => item !== stroke);
  } else {
    const sample = point(event);
    const last = stroke.pts.at(-1);
    sample[0] = Math.max(last[0], sample[0]);
    if (sample[1] !== last[1] || sample[2] !== last[2]) addPoint(stroke.pts, sample, true);
    stroke.end = sample[0];
    captureStroke(stroke);
    preview(stroke, sample);
  }
  liveDirty = true;
  pushLive();
}

pad.addEventListener("pointerup", finishStroke);
pad.addEventListener("pointercancel", (event) => finishStroke(event, true));
pad.addEventListener("lostpointercapture", (event) => finishStroke(event, true));
pad.addEventListener("contextmenu", (event) => event.preventDefault());

function button(text, handler) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = text;
  el.addEventListener("click", handler);
  return el;
}

function renderPlanes() {
  const chips = planes.map(({ id, name }) => {
    const chip = button(name, () => {
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      chip.setAttribute("aria-pressed", String(selected.has(id)));
      try { localStorage.setItem(SAVED_PLANES, JSON.stringify([...selected])); } catch { /* optional */ }
      renderControls();
    });
    chip.className = "plane-chip";
    chip.setAttribute("aria-pressed", String(selected.has(id)));
    return chip;
  });
  $("planes").replaceChildren(...(chips.length ? chips : ["No planes configured"]));
}

function renderControls() {
  const rec = $("record");
  rec.textContent = recording ? "Stop recording" : "Record";
  rec.classList.toggle("recording", !!recording);
  rec.setAttribute("aria-pressed", String(!!recording));
  rec.disabled = !ready || busy || (!recording && !selected.size);
  $("clear").disabled = !ready || busy || !loops.layers.length;
  $("done").disabled = !ready || busy;
  for (const el of $("layers").querySelectorAll("button, input")) el.disabled = busy;
}

function renderMode() {
  pad.dataset.mode = mode;
  $("brushes").hidden = mode !== "draw";
  $("colour-setting").hidden = mode !== "sweeps";
  $("size-setting").hidden = mode !== "draw";
  for (const el of document.querySelectorAll("button[data-mode]")) {
    el.setAttribute("aria-pressed", String(el.dataset.mode === mode));
  }
  for (const el of document.querySelectorAll("button[data-brush]")) {
    el.setAttribute("aria-pressed", String(el.dataset.brush === brush));
  }
}

function editLayer(id, update) {
  return exclusive(() => setLayers(loops.layers.flatMap((layer) => layer.id === id ? update(layer) : [layer])));
}

function renderLayers() {
  playheads.clear();
  const rows = loops.layers.map((layer) => {
    const row = document.createElement("div");
    row.className = "layer";
    row.classList.toggle("muted", !!layer.muted);
    const name = button(layer.name, () => {
      const input = document.createElement("input");
      input.className = "layer-name";
      input.setAttribute("aria-label", "Layer name");
      input.maxLength = 64;
      input.value = layer.name;
      let finished = false;
      const finish = (save) => {
        if (finished) return;
        finished = true;
        const text = input.value.trim();
        input.replaceWith(name);
        if (save && text && text !== layer.name) void editLayer(layer.id, (old) => [{ ...old, name: text }]);
      };
      input.addEventListener("blur", () => finish(true));
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          finish(event.key === "Enter");
        }
      });
      name.replaceWith(input);
      input.focus();
      input.select();
    });
    name.className = "layer-name";
    name.title = "Rename layer";
    const line = document.createElement("div");
    line.className = "timeline";
    line.title = `${Number(layer.len.toFixed(2))} s`;
    line.setAttribute("aria-hidden", "true");
    const head = document.createElement("span");
    head.className = "playhead";
    line.append(head);
    playheads.set(layer, head);
    const mute = button(layer.muted ? "Unmute" : "Mute", () => editLayer(layer.id, (old) => [{ ...old, muted: !old.muted }]));
    mute.setAttribute("aria-pressed", String(!!layer.muted));
    const remove = button("Delete", () => editLayer(layer.id, () => []));
    remove.setAttribute("aria-label", `Delete ${layer.name}`);
    row.append(name, line, mute, remove);
    return row;
  });
  $("layers").replaceChildren(...(rows.length ? rows : ["No loops yet"]));
  renderControls();
}

const canvas = $("trails");
const ctx = canvas.getContext("2d");
const ringStops = Array.from({ length: 13 }, (_, i) => {
  const angle = i * Math.PI / 6;
  return [i / 12, `hsl(${angleToHue(Math.cos(angle), Math.sin(angle)) * 360} 100% 60%)`];
});

function paint(time) {
  const now = serverNow();
  for (const [layer, head] of playheads) head.style.left = `${phaseAt(now, loops.anchor, layer.len) / layer.len * 100}%`;
  if (ctx) {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const w = Math.round(width * ratio), h = Math.round(height * ratio);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (w && h) {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (mode === "ripples" && ctx.createConicGradient) {
        const ring = ctx.createConicGradient(0, width / 2, height / 2);
        for (const [at, colour] of ringStops) ring.addColorStop(at, colour);
        ctx.strokeStyle = ring;
        ctx.lineWidth = 5;
        ctx.strokeRect(3, 3, width - 6, height - 6);
      }
      while (previews.length && time - previews[0].time > 650) previews.shift();
      for (const p of previews) {
        ctx.globalAlpha = 0.9 * clamp(1 - (time - p.time) / 650);
        ctx.fillStyle = p.colour;
        ctx.beginPath();
        ctx.arc(p.x * width, p.y * height, 5, 0, 2 * Math.PI);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
  }
  requestAnimationFrame(paint);
}

// ----- kiosk and startup -----

let wakeLock = null;
let wakePending = false;
async function keepAwake() {
  if (!kiosk || document.hidden || !navigator.wakeLock || wakeLock || wakePending) return;
  wakePending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (document.hidden) await lock.release();
    else if (!lock.released) {
      wakeLock = lock;
      lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
    }
  } catch { /* unsupported or denied: Play still works */ }
  finally { wakePending = false; }
}

$("record").addEventListener("click", toggleRecording);
$("clear").addEventListener("click", () => exclusive(() => setLayers([])));
$("done").addEventListener("click", () => {
  if (loops.layers.length && !confirm("Stop playback and clear all loops?")) return;
  void exclusive(async () => {
    if (loops.layers.length) await setLayers([]);
    recording = null;
    await release();
  });
});
for (const el of document.querySelectorAll("button[data-mode], button[data-brush]")) {
  el.addEventListener("click", () => {
    if (Object.hasOwn(MODES, el.dataset.mode)) mode = el.dataset.mode;
    if (BRUSHES.has(el.dataset.brush)) brush = el.dataset.brush;
    renderMode();
  });
}
if (kiosk) {
  document.documentElement.classList.add("kiosk");
  document.querySelectorAll(".pagenav, #done").forEach((el) => { el.hidden = true; });
  document.addEventListener("pointerdown", keepAwake, { passive: true });
  void keepAwake();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    for (const id of held.keys()) finishStroke({ pointerId: id }, true);
  } else {
    void keepAwake();
    if (ready) void syncClock(1).catch(() => {});
    tick();
  }
});

async function init() {
  renderControls();
  renderMode();
  requestAnimationFrame(paint);
  try {
    const [list, saved, runs] = await Promise.all([
      api("GET", "/planes"), api("GET", "/values/play.layers", undefined, true), api("GET", "/runs"), syncClock(),
    ]);
    if (saved && (!Array.isArray(saved.value?.layers) || !Number.isFinite(saved.value.anchor)
        || !Number.isFinite(saved.value.base))) throw new Error("Invalid saved Play loops");
    loops = saved?.value || emptyLoops();
    planes = list.planes;
    const picks = readLocal(SAVED_PLANES);
    const fallback = planes.find((plane) => plane.name === "Tool Wall") || planes[0];
    const chosen = new Set(Array.isArray(picks) ? picks : fallback ? [fallback.id] : []);
    selected = new Set(planes.filter((plane) => chosen.has(plane.id)).map((plane) => plane.id));
    recoverRuns(runs.plane_runs || [], loops.layers.length > 0);
    ready = true;
    renderPlanes();
    renderLayers();
    if (!loops.layers.length && snapshots.size) await exclusive(release);
    setInterval(tick, POINT_INTERVAL * 1000);
    setInterval(() => { if (!document.hidden) void syncClock(1).catch(() => {}); }, 30000);
  } catch (error) {
    message(`Can't start Play: ${error.message}. Reload to retry.`, true);
  }
}

void init();