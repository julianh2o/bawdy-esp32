import {
  addPoint, alignStroke, angleToHue, liveStrokeDeadline, loopLength, phaseAt, shouldRelease,
  MAX_LAYERS, MAX_STROKES, POINT_INTERVAL, LOOP_COLOURS, motionEnvelope, nextBoundary,
} from "./play-loop.js?v=3";
import { iconize } from "./icons.js";

const API = "/engine/api";
const SAVED_RUNS = "lightd.play.runs";
const SAVED_PLANES = "lightd.play.planes";
const SAVED_TRAILS = "lightd.play.trails";
const MODES = {
  sweeps: ["Sweeps", "Drag to push a bar of colour across the wall. Flick and let go to send it gliding."],
  ripples: ["Ripples", "Tap for a white ring. Swipe to launch a coloured ring from where you started."],
  draw: ["Draw", "Paint with your finger. Pick a brush below."],
  slice: ["Slice", "Swipe to slash the wall; it unzips to show your colour."],
  zoom: ["Zoom", "Two fingers. Spread to fly through the stars, pinch to pull them in, twist to spiral."],
  grid: ["Grid", "Two fingers. Spread or pinch to zoom the grid, twist to turn it, drag to slide it."],
  lines: ["Lines", "Swipe to send white lines crawling that way. Swipe again to cross them."],
};
const pairedMode = (name) => name === "zoom" || name === "grid";
const BRUSHES = new Set(["rainbow", "glitter", "twinkle", "flame"]);

const $ = (id) => document.getElementById(id);
const pad = $("pad");
const kiosk = new URLSearchParams(location.search).has("kiosk");
const emptyLoops = (colourCount = 0) => ({ anchor: 0, base: 0, colourCount, layers: [] });
const loopTint = (count) => LOOP_COLOURS[count % LOOP_COLOURS.length];
const wallTime = () => performance.timeOrigin + performance.now();
const serverNow = () => (wallTime() + clockOffset) / 1000;
const clamp = (v) => Math.min(1, Math.max(0, v));
const readLocal = (key) => {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
};
const managedRun = (plane, run) => run?.pattern === "play" && run.params?.slot === plane;

let clockOffset = 0;
let planes = [];
const planesById = new Map();
let selected = new Set();
let mode = "sweeps";
let brush = "rainbow";
let loops = emptyLoops();
let selectedId = null;
let showAllTrails = readLocal(SAVED_TRAILS) !== false;
let recording = null;
let countdownTimer;
let live = [];
const liveDeadlines = new WeakMap();
let liveDirty = false;
let lastActivity = performance.now();
let ready = false;
let busy = false;
let pushing = false;
let pendingLive = Promise.resolve();
const held = new Map();
const pinchTouches = new Map();
let pinch = null;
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
  if (!held.size && !recording) clockOffset = best.offset;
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
  if (loops.layers.length && !doc.layers.length) {
    lastActivity = performance.now();
    if (recording?.waiting) stopRecording();
  }
  loops = doc;
  renderLayers();
}

function setLayers(layers) {
  return saveLayers(layers.length ? { ...loops, layers } : emptyLoops(loops.colourCount));
}

async function release() {
  held.clear();
  pinchTouches.clear();
  pinch = null;
  previews.length = 0;
  live = [];
  liveDirty = false;
  try { await putValue("live", []); } finally { await releasePlanes(); }
}

function defaultName(stroke) {
  return stroke.mode === "draw" ? `Draw: ${stroke.brush}` : MODES[stroke.mode]?.[0];
}

function captureStroke(stroke) {
  if (recording && stroke.end >= recording.start) {
    recording.events.push({ ...stroke, pts: [...stroke.pts] });
    recording.events.sort((a, b) => a.end - b.end);
    if (recording.events.length > MAX_STROKES) recording.events.shift();
  }
}

function stopRecording() {
  recording = null;
  clearTimeout(countdownTimer);
  $("record-countdown").hidden = true;
}

function updateCountdown(now = serverNow()) {
  clearTimeout(countdownTimer);
  if (!recording?.waiting) return;
  const countdown = $("record-countdown");
  const remaining = recording.start - now;
  if (remaining <= 0) {
    recording.waiting = false;
    countdown.hidden = true;
    renderControls();
    return;
  }
  const seconds = Math.ceil(remaining);
  countdown.textContent = seconds;
  countdown.setAttribute("aria-label", `Recording in ${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  countdown.hidden = false;
  countdownTimer = setTimeout(updateCountdown, Math.max(1, (remaining - seconds + 1) * 1000));
}

async function toggleRecording() {
  if (busy || !ready) return;
  const t = serverNow();
  if (recording?.waiting) {
    updateCountdown(t);
    if (recording.waiting) {
      stopRecording();
      renderControls();
      return;
    }
  }
  if (!recording) {
    if (!selected.size) return message("Pick at least one plane to record", true);
    message();
    const waiting = loops.layers.length > 0 && loops.base > 0;
    // Use the exact boundary even if the browser wakes the timer late. captureStroke
    // accepts a release at/after this timestamp; the save trims any earlier samples.
    recording = { start: waiting ? nextBoundary(t, loops.anchor, loops.base) : t, events: [], waiting };
    if (waiting) updateCountdown(t);
    renderControls();
    return;
  }
  const take = recording;
  stopRecording();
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
      tint: loopTint(loops.colourCount),
      // Lua phases against the shared anchor. Use the absolute sample times so a take
      // starting on any leader boundary is placed at that same phase in the longer ring.
      planes: targets, len, muted: false, events: strokes.map((stroke) => alignStroke(stroke, anchor, len)),
    };
    try {
      for (const plane of targets) await grabPlane(plane);
      await saveLayers({ anchor, base, colourCount: loops.colourCount + 1, layers: [...loops.layers, layer].slice(-MAX_LAYERS) });
    } catch (error) {
      recording = take; // keep the captured gesture(s) available for a retry
      throw error;
    }
  });
}

function tick() {
  const now = serverNow();
  const nowMs = performance.now();
  const count = live.length;
  live = live.filter((stroke) => stroke.end === undefined || now < liveDeadlines.get(stroke));
  if (live.length !== count) liveDirty = true;
  if (ready && !busy && snapshots.size && shouldRelease(nowMs, lastActivity, held.size, loops.layers.length, live.length)) {
    lastActivity = nowMs; // pace retries if a disconnected lightd can't restore yet
    void exclusive(release);
  } else {
    pushLive();
  }
}

// ----- pad and display -----

function point(event) {
  const rect = canvas.getBoundingClientRect();
  return [serverNow(), clamp((event.clientX - rect.left) / Math.max(1, rect.width)),
    clamp((event.clientY - rect.top) / Math.max(1, rect.height))];
}

function preview(stroke, sample) {
  if (stroke.mode === "draw" || pairedMode(stroke.mode)) return;
  const [, x, y] = sample;
  const colour = stroke.mode === "sweeps" ? stroke.colour : "white";
  previews.push({ x, y, colour, time: performance.now() });
  if (previews.length > 256) previews.shift();
}

function evictStroke() {
  const index = live.findIndex((stroke) => stroke.end !== undefined);
  if (index !== -1) live.splice(index, 1);
}

function startStroke(id, sample, geometry = {}) {
  const stroke = {
    mode, brush, colour: $("colour").value, size: Number($("size").value), planes: [...selected],
    pts: [sample], origin: sample.slice(1, 3), ...geometry,
  };
  if (live.length >= MAX_STROKES) evictStroke();
  live.push(stroke);
  held.set(id, stroke);
  preview(stroke, sample);
  lastActivity = performance.now();
  liveDirty = true;
  pushLive();
}

function pinchGeometry() {
  const [[ax, ay], [bx, by]] = pinchTouches.values();
  const dx = (bx - ax) * canvas.clientWidth;
  const dy = (by - ay) * canvas.clientHeight;
  return { x: (ax + bx) / 2, y: (ay + by) / 2, distance: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) };
}

function pinchPoint() {
  const { x, y, distance, angle } = pinchGeometry();
  if (distance >= 2) {
    const delta = angle - pinch.angle;
    pinch.rotation += Math.atan2(Math.sin(delta), Math.cos(delta));
    pinch.angle = angle;
  }
  return [serverNow(), x, y, distance / pinch.distance, pinch.rotation];
}

function appendSample(stroke, sample) {
  const [t, x, y, ...transform] = sample;
  if (addPoint(stroke.pts, [t, x, y], false, ...transform)) {
    preview(stroke, sample);
    liveDirty = true;
  }
  lastActivity = performance.now();
}

pad.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.target.closest("button, input, select, #brushes") || !ready || busy) return;
  if (pairedMode(mode) && (event.pointerType !== "touch" || pinchTouches.size >= 2)) return;
  if (!selected.size) return message("Pick at least one plane", true);
  if (held.size >= MAX_STROKES) return;
  if (!held.size && !snapshots.size) message();
  event.preventDefault();
  pad.setPointerCapture(event.pointerId);
  const sample = point(event);
  if (!pairedMode(mode)) {
    startStroke(event.pointerId, sample);
    return;
  }
  pinchTouches.set(event.pointerId, sample.slice(1));
  if (pinchTouches.size < 2) return;
  const { x, y, distance, angle } = pinchGeometry();
  const id = pinchTouches.keys().next().value;
  pinch = { id, distance: Math.max(2, distance), angle, rotation: 0, queued: false };
  // Optional UI metadata lets replay draw the contacts in their original orientation and spacing.
  const span = pinch.distance / Math.max(1, Math.min(canvas.clientWidth, canvas.clientHeight));
  startStroke(id, [sample[0], x, y, 1, 0], { span, angle });
});

pad.addEventListener("pointermove", (event) => {
  if (pinchTouches.has(event.pointerId)) {
    pinchTouches.set(event.pointerId, point(event).slice(1));
    const gesture = pinch;
    if (gesture && !gesture.queued) {
      gesture.queued = true;
      // Both contacts can move in the same frame; sample only after their events arrive.
      requestAnimationFrame(() => {
        if (pinch !== gesture) return;
        gesture.queued = false;
        appendSample(held.get(gesture.id), pinchPoint());
      });
    }
    return;
  }
  const stroke = held.get(event.pointerId);
  if (stroke) appendSample(stroke, point(event));
});

function finishStroke(event, cancelled = false) {
  const id = event.pointerId;
  const isPinch = pinchTouches.has(id);
  const key = isPinch ? pinch?.id : id;
  const stroke = held.get(key);
  let sample;
  if (stroke && !cancelled) {
    sample = point(event);
    if (isPinch) {
      pinchTouches.set(id, sample.slice(1));
      sample = pinchPoint();
    }
  }
  if (isPinch) {
    pinchTouches.delete(id);
    pinch = null;
  }
  if (!stroke) return;
  held.delete(key);
  lastActivity = performance.now();
  if (cancelled) {
    live = live.filter((item) => item !== stroke);
  } else {
    const last = stroke.pts.at(-1);
    sample[0] = Math.max(last[0], sample[0]);
    if (sample.some((value, i) => i > 0 && value !== last[i])) {
      const [t, x, y, ...transform] = sample;
      addPoint(stroke.pts, [t, x, y], true, ...transform);
    }
    stroke.end = sample[0];
    liveDeadlines.set(stroke, liveStrokeDeadline(stroke, planesById));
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
  rec.textContent = recording?.waiting ? "Waiting…" : recording ? "Stop recording" : "Record";
  rec.classList.toggle("recording", !!recording && !recording.waiting);
  rec.setAttribute("aria-pressed", String(!!recording));
  rec.disabled = !ready || busy || (!recording && !selected.size);
  $("clear").disabled = !ready || busy || !loops.layers.length;
  $("done").disabled = !ready || busy;
  for (const el of $("layers").querySelectorAll("button, input")) el.disabled = busy;
}

function renderMode() {
  pad.dataset.mode = mode;
  $("mode-description").textContent = MODES[mode][1];
  $("brushes").hidden = mode !== "draw";
  $("colour-setting").hidden = mode !== "sweeps" && mode !== "slice";
  $("colour-label").textContent = mode === "slice" ? "Slice colour" : "Sweep colour";
  $("size-setting").hidden = mode !== "draw" && mode !== "lines";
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

function selectLayer(id) {
  selectedId = selectedId === id ? null : id;
  for (const row of $("layers").querySelectorAll(".layer")) {
    const current = row.dataset.id === selectedId;
    row.classList.toggle("selected", current);
    row.setAttribute("aria-current", String(current));
  }
}

function waveform(layer) {
  const wave = document.createElement("canvas");
  wave.className = "waveform";
  const envelope = motionEnvelope(layer.events, layer.len);
  wave.width = envelope.length * 4;
  wave.height = 40;
  const g = wave.getContext("2d");
  if (g) {
    g.fillStyle = layer.tint;
    envelope.forEach((amount, index) => {
      if (amount <= 0) return;
      const half = Math.max(1, amount * (wave.height / 2 - 1));
      g.fillRect(index * 4, wave.height / 2 - half, 3, half * 2);
    });
  }
  return wave;
}

function renderLayers() {
  playheads.clear();
  if (!loops.layers.some((layer) => layer.id === selectedId)) selectedId = null;
  const rows = loops.layers.map((layer) => {
    const row = document.createElement("div");
    row.className = "layer";
    row.dataset.id = layer.id;
    row.tabIndex = 0;
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", layer.name);
    row.setAttribute("aria-current", String(layer.id === selectedId));
    row.style.setProperty("--loop-tint", layer.tint);
    row.classList.toggle("selected", layer.id === selectedId);
    row.classList.toggle("muted", !!layer.muted);
    const name = document.createElement("span");
    name.className = "layer-name";
    name.textContent = layer.name;
    name.title = "Hold to rename";
    function rename() {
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
        if (document.activeElement === document.body) row.focus({ preventScroll: true });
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
    }
    let press = null;
    let suppressClick = false;
    function cancelPress() {
      if (press) clearTimeout(press.timer);
      press = null;
    }
    row.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      suppressClick = false;
      if (busy || event.target !== name) return;
      cancelPress();
      press = { id: event.pointerId, x: event.clientX, y: event.clientY, timer: setTimeout(() => {
        cancelPress();
        if (busy || !name.isConnected) return;
        suppressClick = true;
        rename();
      }, 500) };
    });
    row.addEventListener("pointermove", (event) => {
      if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) {
        suppressClick = true;
        cancelPress();
      }
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave", "lostpointercapture"]) {
      row.addEventListener(type, (event) => { if (press?.id === event.pointerId) cancelPress(); });
    }
    name.addEventListener("contextmenu", (event) => event.preventDefault());
    row.addEventListener("click", (event) => {
      if (!suppressClick && !event.target.closest("button, input")) selectLayer(layer.id);
    });
    row.addEventListener("keydown", (event) => {
      if (event.target !== row || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      if (!event.repeat) selectLayer(layer.id);
    });
    const line = document.createElement("div");
    line.className = "timeline";
    line.title = `${Number(layer.len.toFixed(2))} s`;
    line.setAttribute("aria-hidden", "true");
    const head = document.createElement("span");
    head.className = "playhead";
    line.append(waveform(layer), head);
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

const TRAIL_AGE = 0.6;

function paintDot(x, y, radius, colour, alpha) {
  ctx.globalAlpha = alpha;
  ctx.fillStyle = colour;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  ctx.fill();
}

// Evaluate Catmull–Rom halfway between b and c (two segments per captured interval).
const midpoint = (a, b, c, d) => (-a + 9 * b + 9 * c - d) / 16;
const lerp = (a, b, f) => a + (b - a) * f;

function paintPath(points, thickness, colour, taperedEnd = true) {
  if (!points.length) return;
  const curve = [points[0]];
  const travel = [0];
  for (let i = 1; i < points.length; i++) {
    const [a, b, c, d] = [points[i - 2] || points[i - 1], points[i - 1], points[i], points[i + 1] || points[i]];
    curve.push([midpoint(a[0], b[0], c[0], d[0]), midpoint(a[1], b[1], c[1], d[1]), (b[2] + c[2]) / 2], c);
    for (let j = curve.length - 2; j < curve.length; j++) {
      travel.push(travel[j - 1] + Math.hypot(curve[j][0] - curve[j - 1][0], curve[j][1] - curve[j - 1][1]));
    }
  }
  const length = travel.at(-1);
  if (!length) {
    const [x, y, alpha] = points.at(-1);
    paintDot(x, y, thickness / 2, colour(0), alpha);
    return;
  }
  const radius = (along) => Math.max(0.25, thickness / 2 * Math.min(along / 0.15, taperedEnd ? (1 - along) / 0.15 : 1, 1));
  for (let i = 1; i < curve.length; i++) {
    const [x, y, alpha] = curve[i];
    const [px, py, previousAlpha] = curve[i - 1];
    if (travel[i] === travel[i - 1]) continue;
    const start = travel[i - 1] / length, end = travel[i] / length;
    const normal = Math.atan2(y - py, x - px) + Math.PI / 2;
    let from = start;
    // Break at the shoulders so even a two-sample stroke tapers at both tips.
    for (const to of [0.15, taperedEnd ? 0.85 : 1, end]) {
      if (to <= from || to > end) continue;
      const a = (from - start) / (end - start), b = (to - start) / (end - start);
      ctx.globalAlpha = lerp(previousAlpha, alpha, (a + b) / 2);
      ctx.fillStyle = colour((from + to) / 2);
      ctx.beginPath();
      ctx.arc(lerp(px, x, a), lerp(py, y, a), radius(from), normal - Math.PI, normal - 2 * Math.PI, true);
      ctx.arc(lerp(px, x, b), lerp(py, y, b), radius(to), normal, normal - Math.PI, true);
      ctx.closePath();
      ctx.fill();
      from = to;
    }
  }
}

function paintStroke(stroke, samples, width, height, thickness, colour, taperedEnd) {
  if (pairedMode(stroke.mode)) {
    for (const side of [-1, 1]) {
      const halfSpan = (stroke.span ?? 0.15) * Math.min(width, height) / 2 * side;
      paintPath(samples.map(([[, x, y, scale = 1, rot = 0], alpha]) => {
        const angle = (stroke.angle ?? 0) + rot;
        return [x * width + Math.cos(angle) * scale * halfSpan, y * height + Math.sin(angle) * scale * halfSpan, alpha];
      }), thickness, colour, taperedEnd);
    }
  } else {
    paintPath(samples.map(([[, x, y], alpha]) => [x * width, y * height, alpha]), thickness, colour, taperedEnd);
  }
}

function paintGhosts(now, width, height) {
  // Highlighted trails go on top, even when the selected layer is muted or all trails are off.
  const highlighted = loops.layers.find((layer) => layer.id === selectedId);
  const visible = showAllTrails ? loops.layers.filter((layer) => layer !== highlighted && !layer.muted) : [];
  if (highlighted) visible.push(highlighted);
  for (const layer of visible) {
    if (!(layer.len > 0)) continue;
    const phase = phaseAt(now, loops.anchor, layer.len);
    const active = layer === highlighted;
    const thickness = active ? 8 : 4;
    const opacity = active ? 0.9 : 0.4;
    const colour = () => layer.tint || "#a66cff";
    const window = Math.min(TRAIL_AGE, layer.len);
    for (const stroke of layer.events) {
      let segment = [];
      let lastAge = Infinity;
      const flush = () => {
        if (!segment.length) return;
        paintStroke(stroke, segment, width, height, thickness, colour, true);
        segment = [];
      };
      for (const sample of stroke.pts) {
        const age = phaseAt(phase, sample[0], layer.len);
        // Stop at the playhead: later points wrap back in age, not in capture order.
        if (age > lastAge || age >= window) flush();
        if (age < window) segment.push([sample, opacity * (1 - age / window)]);
        lastAge = age;
      }
      flush();
    }
  }
}

function paintLive(now, width, height) {
  for (const stroke of live) {
    const paired = pairedMode(stroke.mode);
    if (!paired && stroke.mode !== "draw") continue;
    const down = stroke.end === undefined;
    const alpha = down ? 0.95 : clamp(1 - (now - stroke.end) / TRAIL_AGE) * 0.95;
    if (!alpha) continue;
    const samples = paired ? stroke.pts.filter(([stamp]) => now - stamp < TRAIL_AGE) : stroke.pts;
    if (paired && !samples.length) samples.push(stroke.pts.at(-1));
    const colour = paired ? () => "#fff" : (along) => `hsl(${along * 300} 92% 66%)`;
    paintStroke(stroke, samples.map((sample) => [sample, alpha]), width, height,
      paired ? 7 : 6 + stroke.size / 12, colour, !down);
  }
}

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
      ctx.globalAlpha = 1;
      ctx.lineCap = "butt";
      if (mode === "ripples" && ctx.createConicGradient) {
        const ring = ctx.createConicGradient(0, width / 2, height / 2);
        for (const [at, colour] of ringStops) ring.addColorStop(at, colour);
        ctx.strokeStyle = ring;
        ctx.lineWidth = 5;
        ctx.strokeRect(3, 3, width - 6, height - 6);
      }
      paintGhosts(now, width, height);
      paintLive(now, width, height);
      while (previews.length && time - previews[0].time > 650) previews.shift();
      for (const p of previews) {
        paintDot(p.x * width, p.y * height, 5, p.colour, 0.9 * clamp(1 - (time - p.time) / 650));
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
const trailsSwitch = $("show-trails");
trailsSwitch.checked = showAllTrails;
trailsSwitch.addEventListener("change", () => {
  showAllTrails = trailsSwitch.checked;
  try { localStorage.setItem(SAVED_TRAILS, JSON.stringify(showAllTrails)); } catch { /* optional */ }
});

const clearDialog = $("clear-dialog");
let clearAction;
function confirmClear(action, done = false) {
  const count = loops.layers.length;
  $("clear-title").textContent = `${done ? "Stop playback and clear" : "Clear"} all ${count} ${count === 1 ? "loop" : "loops"}?`;
  clearAction = action;
  clearDialog.returnValue = "cancel";
  clearDialog.showModal();
}

clearDialog.addEventListener("close", () => {
  const action = clearAction;
  clearAction = null;
  if (clearDialog.returnValue === "clear" && action) void exclusive(action);
});
iconize($("clear"), "trash");
$("clear").addEventListener("click", () => confirmClear(() => saveLayers(emptyLoops())));
$("done").addEventListener("click", () => {
  const finish = async () => {
    if (loops.layers.length || loops.colourCount) await saveLayers(emptyLoops());
    stopRecording();
    await release();
  };
  if (loops.layers.length) confirmClear(finish, true);
  else void exclusive(finish);
});
for (const el of document.querySelectorAll("button[data-mode], button[data-brush]")) {
  el.addEventListener("click", () => {
    if (Object.hasOwn(MODES, el.dataset.mode) && mode !== el.dataset.mode) {
      for (const id of pinchTouches.keys()) finishStroke({ pointerId: id }, true);
      mode = el.dataset.mode;
    }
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
    for (const id of pinchTouches.keys()) finishStroke({ pointerId: id }, true);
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
    if (saved) {
      const { layers, colourCount, ...timing } = saved.value;
      loops = {
        ...timing,
        colourCount: Number.isSafeInteger(colourCount) && colourCount >= layers.length ? colourCount : layers.length,
        layers: layers.map((layer, index) => LOOP_COLOURS.includes(layer.tint) ? layer : { ...layer, tint: loopTint(index) }),
      };
    }
    planes = list.planes;
    for (const plane of planes) planesById.set(plane.id, plane);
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