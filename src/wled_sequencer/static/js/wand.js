/**
 * Magic wand (/wand): pump the phone left or right to send a shockwave along the selected strips.
 *
 *  - Strip picker: which channels the wand drives (and which are mounted "flipped"), saved in localStorage.
 *  - Arm: asks for motion permission (iOS), syncs with lightd's clock, starts one run of the built-in `wand`
 *    pattern on the selected strips, and sets home from the current pose.
 *  - Each pump appends a wave {t0, dir, speed, hue, chaos, seed} to the live value `wand.waves`; the pattern draws
 *    it. Pitch above home sets the speed; the pad sets hue (x) and chaos (y).
 *  - Done: stops the wand and puts back what played on those strips before (the scene, or the runs).
 *
 * All lightd calls go through the web server's /engine/api proxy.
 */

import {
  addWave, clockOffset, detectPump, initialPumpState, linearAccel, makeHome, pitchRelative, quatFromEuler,
  speedForPitch, toHome,
} from "./wand-detect.js";

const API = "/engine/api";
const LS_SELECTION = "lightd.wand.selection";
const LS_FLIPS = "lightd.wand.flips";
const LS_PAD = "lightd.wand.pad";
const CLOCK_EVERY_MS = 30000;

const $ = (id) => document.getElementById(id);

const S = {
  channels: [], // [{target, name, zone, length}] in controller order
  selected: new Set(),
  flips: {}, // target -> true
  pad: { hue: 0.75, chaos: 0.1 },
  armed: false,
  runId: null,
  runTargets: [], // what the wand run plays on, in run order
  snapshot: new Map(), // target -> {run: {id, pattern, params, scene} | null}, taken before the wand took it over
  activeScenes: new Set(), // scenes that were active when the first snapshot was taken
  offset: 0, // lightd clock - Date.now()/1000, seconds
  clockTimer: null,
  q: null, // current orientation quaternion
  home: null,
  wantHome: false,
  motion: { seen: false, accelState: {}, pump: initialPumpState() },
  pitch: 0,
  lastPump: null,
  waves: [],
  busy: false,
};

// ---------- small helpers ----------

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(API + path, opts);
  let data = null;
  try { data = await resp.json(); } catch { /* empty or not JSON */ }
  if (!resp.ok) throw new Error((data && data.message) || `${method} ${path}: HTTP ${resp.status}`);
  return data;
}

let toastTimer = null;
function toast(text, error = false) {
  const el = $("toast");
  el.textContent = text;
  el.classList.toggle("error", error);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), error ? 4000 : 2200);
}

function banner(text) {
  const el = $("banner");
  el.textContent = text || "";
  el.hidden = !text;
}

function loadJSON(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

const saveJSON = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
};

// ---------- strip picker ----------

async function loadChannels() {
  const res = await api("GET", "/controllers");
  const channels = [];
  for (const c of res.controllers || []) {
    for (const ch of c.channels || []) {
      if (!ch.on_board) continue;
      channels.push({ target: ch.target, name: ch.name || ch.segment_name || ch.target, zone: ch.zone, length: ch.length });
    }
  }
  S.channels = channels;
  const saved = loadJSON(LS_SELECTION, null);
  const known = new Set(channels.map((c) => c.target));
  S.selected = new Set(Array.isArray(saved) ? saved.filter((t) => known.has(t))
    : channels.filter((c) => c.zone !== "outside").map((c) => c.target));
  S.flips = loadJSON(LS_FLIPS, {}) || {};
  renderPicker();
}

function selectedTargets() {
  return S.channels.map((c) => c.target).filter((t) => S.selected.has(t));
}

function renderSummary() {
  const n = S.selected.size;
  $("picker-summary").textContent = `${n} ${n === 1 ? "strip" : "strips"} selected`;
}

function renderPicker() {
  const list = $("picker-list");
  list.replaceChildren();
  for (const ch of S.channels) {
    const row = document.createElement("div");
    row.className = "strip-row";
    const label = document.createElement("label");
    label.className = `pick zone-${ch.zone}`;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = S.selected.has(ch.target);
    box.addEventListener("change", () => {
      if (box.checked) S.selected.add(ch.target);
      else S.selected.delete(ch.target);
      saveJSON(LS_SELECTION, [...S.selected]);
      renderSummary();
      if (S.armed) reconfigure();
    });
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = ch.name;
    const target = document.createElement("span");
    target.className = "target";
    target.textContent = ch.target;
    label.append(box, name, target);

    const flip = document.createElement("button");
    flip.type = "button";
    flip.className = "flip";
    flip.textContent = "flip";
    flip.title = "This strip's left end is its far end";
    flip.setAttribute("aria-pressed", String(!!S.flips[ch.target]));
    flip.addEventListener("click", () => {
      if (S.flips[ch.target]) delete S.flips[ch.target];
      else S.flips[ch.target] = true;
      flip.setAttribute("aria-pressed", String(!!S.flips[ch.target]));
      saveJSON(LS_FLIPS, S.flips);
      if (S.armed) sendFlips().catch((e) => toast(`Flip not sent: ${e.message}`, true));
    });
    row.append(label, flip);
    list.append(row);
  }
  renderSummary();
}

// ---------- clock ----------

/** Best of a few round trips: lightd stamps `updated` on the values it stores, in its own clock. */
async function syncClock(tries = 3) {
  let best = null;
  for (let i = 0; i < tries; i++) {
    const sent = Date.now();
    const res = await api("PUT", "/values/wand.ping", { value: sent });
    const received = Date.now();
    let updated = res && res.updated;
    if (typeof updated !== "number") updated = (await api("GET", "/values/wand.ping")).updated;
    const rtt = received - sent;
    if (!best || rtt < best.rtt) best = { rtt, offset: clockOffset(sent, received, updated) };
  }
  S.offset = best.offset;
}

const serverNow = () => Date.now() / 1000 + S.offset;

// ---------- runs: start, snapshot, restore ----------

/** Remember what plays on `targets` now (only targets not remembered yet), so Done can put it back. */
async function snapshot(targets) {
  const fresh = targets.filter((t) => !S.snapshot.has(t));
  if (!fresh.length) return;
  const [runs, scenes] = await Promise.all([api("GET", "/runs"), api("GET", "/scenes").catch(() => ({ scenes: [] }))]);
  if (!S.snapshot.size) S.activeScenes = new Set((scenes.scenes || []).filter((s) => s.active).map((s) => s.name));
  for (const t of fresh) {
    const run = (runs.runs || []).find((r) => r.targets.includes(t) && r.id !== S.runId && r.pattern !== "wand");
    S.snapshot.set(t, { run: run ? { id: run.id, pattern: run.pattern, params: run.params || {}, scene: run.scene } : null });
  }
}

/**
 * Put back what played on `targets` before the wand. With `allowScene`, if every one of them was playing the same
 * scene and it was active, re-activate it; otherwise re-start each run on its targets (ad-hoc pattern code can't be
 * restored: lightd doesn't hand it out) and stop the strips that were dark. Returns a list of problems.
 */
async function restore(targets, allowScene) {
  const problems = [];
  if (!targets.length) return problems;
  const snaps = targets.map((t) => [t, S.snapshot.get(t)?.run || null]);
  const dark = snaps.filter(([, r]) => !r).map(([t]) => t); // nothing played there: back to black
  const stopDark = async () => {
    if (!dark.length) return;
    try { await api("POST", "/stop", { targets: dark }); } catch (e) { problems.push(e.message); }
  };
  const scenesUsed = new Set(snaps.filter(([, r]) => r).map(([, r]) => r.scene || null));
  const [scene] = scenesUsed;
  if (allowScene && scenesUsed.size === 1 && scene && S.activeScenes.has(scene)) {
    try {
      await api("POST", `/scenes/${encodeURIComponent(scene)}/activate`);
      await stopDark();
      return problems;
    } catch (e) {
      problems.push(`scene ${scene}: ${e.message}`);
    }
  }
  const groups = new Map();
  for (const [t, run] of snaps) {
    if (!run) continue;
    if (!run.pattern) { dark.push(t); problems.push(`${t} played unsaved pattern code, so it's dark now`); continue; }
    if (!groups.has(run.id)) groups.set(run.id, { run, targets: [] });
    groups.get(run.id).targets.push(t);
  }
  for (const { run, targets: ts } of groups.values()) {
    try {
      await api("POST", "/runs", { targets: ts, pattern: run.pattern, params: run.params });
    } catch (e) {
      problems.push(`${run.pattern} on ${ts.join(", ")}: ${e.message}`);
      dark.push(...ts);
    }
  }
  await stopDark();
  return problems;
}

function sendFlips() {
  return api("PUT", "/values/wand.flips", { value: S.runTargets.map((t) => !!S.flips[t]) });
}

/** Make the wand run match the picker: snapshot new strips, (re)start the run, give back the dropped strips. */
async function reconfigure() {
  if (S.busy) { S.dirty = true; return; }
  S.busy = true;
  try {
    do {
      S.dirty = false;
      const targets = selectedTargets();
      const dropped = S.runTargets.filter((t) => !targets.includes(t));
      await snapshot(targets);
      S.runTargets = targets;
      if (targets.length) {
        await sendFlips();
        const run = await api("POST", "/runs", { targets, pattern: "wand" });
        S.runId = run.id;
      } else if (S.runId) {
        await api("DELETE", `/runs/${S.runId}`).catch(() => {});
        S.runId = null;
      }
      const problems = await restore(dropped, false);
      for (const t of dropped) S.snapshot.delete(t);
      if (problems.length) toast(problems.join("; "), true);
    } while (S.dirty);
  } catch (e) {
    toast(`Wand: ${e.message}`, true);
  } finally {
    S.busy = false;
  }
}

// ---------- sensors ----------

function onOrientation(e) {
  if (e.alpha == null && e.beta == null) return;
  S.q = quatFromEuler(e.alpha || 0, e.beta || 0, e.gamma || 0);
  if (S.wantHome) setHome(true);
  if (S.home) S.pitch = pitchRelative(S.home, S.q);
}

function onMotion(e) {
  const { accel, state } = linearAccel(e.acceleration, e.accelerationIncludingGravity, S.motion.accelState);
  S.motion.accelState = state;
  if (!accel) return;
  if (!S.motion.seen) {
    S.motion.seen = true;
    $("sim").hidden = true;
    if (!S.home) S.pitch = 0; // the slider's value is only for desktops
  }
  // without orientation (or before home is set) fall back to the screen's own left/right
  const ax = S.home && S.q ? toHome(S.home, S.q, accel)[0] : accel[0];
  const t = typeof e.timeStamp === "number" && e.timeStamp > 0 ? e.timeStamp : performance.now();
  const out = detectPump({ t, ax, pitch: S.pitch }, S.motion.pump);
  S.motion.pump = out.state;
  if (out.pump) launch(out.pump.dir, out.pump.pitch);
}

function setHome(quiet = false) {
  if (!S.q) {
    if (!quiet) toast("No orientation from this device yet", true);
    return;
  }
  S.home = makeHome(S.q);
  S.wantHome = false;
  S.pitch = 0;
  S.motion.pump = initialPumpState();
  if (!quiet) toast("Home set");
}

async function requestSensors() {
  const asks = [];
  if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
    asks.push(DeviceMotionEvent.requestPermission());
  }
  if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
    asks.push(DeviceOrientationEvent.requestPermission());
  }
  // both requests start inside the tap (iOS only allows them during a user gesture)
  const answers = await Promise.all(asks.map((p) => p.catch((e) => `error: ${e.message || e}`)));
  return answers.every((a) => a === "granted");
}

// ---------- waves ----------

async function launch(dir, pitch) {
  if (!S.armed || !S.runId) return;
  const t0 = serverNow();
  const wave = {
    t0: Math.round(t0 * 1000) / 1000,
    dir,
    speed: Math.round(speedForPitch(pitch) * 100) / 100,
    hue: Math.round(S.pad.hue * 1000) / 1000,
    chaos: Math.round(S.pad.chaos * 1000) / 1000,
    seed: Math.floor(Math.random() * 1e6),
  };
  S.waves = addWave(S.waves, wave, t0);
  S.lastPump = { dir, speed: wave.speed };
  const pad = $("pad");
  pad.classList.remove("pulse");
  void pad.offsetWidth; // restart the animation
  pad.classList.add("pulse");
  try {
    await api("PUT", "/values/wand.waves", { value: S.waves });
  } catch (e) {
    toast(`Wave not sent: ${e.message}`, true);
  }
}

// ---------- pad ----------

function renderPad() {
  const dot = $("pad-dot");
  dot.style.left = `${S.pad.hue * 100}%`;
  dot.style.top = `${S.pad.chaos * 100}%`;
  dot.style.background = `hsl(${Math.round(S.pad.hue * 360)}, 100%, 50%)`;
}

function setupPad() {
  const saved = loadJSON(LS_PAD, null);
  if (saved && typeof saved.hue === "number" && typeof saved.chaos === "number") {
    S.pad = { hue: Math.min(1, Math.max(0, saved.hue)), chaos: Math.min(1, Math.max(0, saved.chaos)) };
  }
  const pad = $("pad");
  let down = false;
  const set = (e) => {
    const r = pad.getBoundingClientRect();
    S.pad.hue = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    S.pad.chaos = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    renderPad();
  };
  pad.addEventListener("pointerdown", (e) => {
    down = true;
    pad.setPointerCapture?.(e.pointerId);
    set(e);
    e.preventDefault();
  });
  pad.addEventListener("pointermove", (e) => { if (down) set(e); });
  const up = () => {
    if (!down) return;
    down = false; // sticky: the last point stays the setting
    saveJSON(LS_PAD, S.pad);
  };
  pad.addEventListener("pointerup", up);
  pad.addEventListener("pointercancel", up);
  renderPad();
}

// ---------- readout ----------

function renderReadout() {
  const el = $("readout");
  if (!S.armed) {
    el.textContent = "not armed";
  } else {
    const parts = [];
    if (S.home) parts.push(`pitch ${Math.round(S.pitch)}°`);
    else if (S.motion.seen) parts.push("no orientation: tilt doesn't change speed");
    else parts.push($("sim").hidden ? "waiting for sensors" : `pitch ${Math.round(S.pitch)}° (slider)`);
    parts.push(`speed ${speedForPitch(S.pitch).toFixed(1)}/s`);
    if (S.lastPump) parts.push(`last ${S.lastPump.dir < 0 ? "← left" : "right →"}`);
    el.textContent = parts.join(" · ");
  }
  requestAnimationFrame(renderReadout);
}

// ---------- arm / done ----------

async function arm() {
  if (S.armed) return;
  const btn = $("arm-btn");
  btn.disabled = true;
  const permission = requestSensors(); // first, while we're still inside the tap
  let granted = true;
  try {
    granted = await permission;
  } catch {
    granted = false;
  }
  if (!granted) banner("Motion access was denied. On iPhone: close this tab, reopen the page and tap Arm again, then Allow.");
  try {
    if (!S.selected.size) throw new Error("Pick at least one strip first");
    btn.textContent = "Arming…";
    await syncClock();
    S.waves = [];
    await api("PUT", "/values/wand.waves", { value: [] });
    S.armed = true;
    await reconfigure();
    if (!S.runId) throw new Error("The wand pattern didn't start");
  } catch (e) {
    S.armed = false;
    btn.disabled = false;
    btn.textContent = "Arm wand";
    toast(e.message, true);
    return;
  }
  window.addEventListener("devicemotion", onMotion);
  window.addEventListener("deviceorientation", onOrientation);
  S.wantHome = true; // home = the pose at arming, as soon as the first orientation comes in
  S.clockTimer = setInterval(() => syncClock(1).catch(() => {}), CLOCK_EVERY_MS);
  btn.textContent = "Armed";
  btn.classList.add("armed");
  $("home-btn").disabled = false;
  $("done-btn").disabled = false;
  setTimeout(() => {
    if (S.armed && !S.motion.seen) {
      $("sim").hidden = false;
      if (granted) toast("No motion sensors here: use the ← → keys");
    }
  }, 2000);
}

async function done() {
  const btn = $("done-btn");
  btn.disabled = true;
  window.removeEventListener("devicemotion", onMotion);
  window.removeEventListener("deviceorientation", onOrientation);
  clearInterval(S.clockTimer);
  S.armed = false;
  const problems = [];
  try {
    if (S.runId) await api("DELETE", `/runs/${S.runId}`).catch(() => {});
    S.runId = null;
    problems.push(...(await restore(S.runTargets, true)));
    await api("PATCH", "/values", { values: { "wand.waves": null, "wand.flips": null, "wand.ping": null } }).catch((e) => problems.push(e.message));
  } catch (e) {
    problems.push(e.message);
  }
  S.runTargets = [];
  S.snapshot.clear();
  S.activeScenes.clear();
  S.waves = [];
  S.home = null;
  S.lastPump = null;
  const arm = $("arm-btn");
  arm.disabled = false;
  arm.textContent = "Arm wand";
  arm.classList.remove("armed");
  $("home-btn").disabled = true;
  if (problems.length) toast(`Restored, with problems: ${problems.join("; ")}`, true);
  else toast("Wand off, lights restored");
}

function onKey(e) {
  if (e.target?.closest?.("input, select, textarea")) return;
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  if (!S.armed) return;
  e.preventDefault();
  const pitch = S.motion.seen ? S.pitch : Number($("pitch-sim").value);
  launch(e.key === "ArrowLeft" ? -1 : 1, pitch);
}

async function init() {
  setupPad();
  $("arm-btn").addEventListener("click", arm);
  $("home-btn").addEventListener("click", () => setHome(false));
  $("done-btn").addEventListener("click", done);
  document.addEventListener("keydown", onKey);
  const sim = $("pitch-sim");
  sim.addEventListener("input", () => {
    $("pitch-sim-out").textContent = `${sim.value}°`;
    if (!S.motion.seen) S.pitch = Number(sim.value);
  });
  S.pitch = Number(sim.value);
  if (!window.isSecureContext) banner("Motion sensors need HTTPS: open this page at https://lights.julianverse.net/wand.");
  requestAnimationFrame(renderReadout);
  try {
    await loadChannels();
    const runs = await api("GET", "/runs");
    const left = (runs.runs || []).filter((r) => r.pattern === "wand");
    if (left.length) banner("A wand from an earlier visit is still playing (dark). Arming takes those strips over.");
  } catch (e) {
    $("picker-summary").textContent = "Strips unavailable";
    banner(`Can't reach lightd: ${e.message}`);
  }
}

init();
