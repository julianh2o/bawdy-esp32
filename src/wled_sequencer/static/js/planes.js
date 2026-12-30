/**
 * Planes editor (/planes): lay LEDs out on flat 2D planes over a guide photo, then try 2D Lua shaders on them.
 *
 *  - Top: the plane picker + tools, the canvas (tools: select, LED, run, guide) and the inspector. Below, across the
 *    whole width: the shader tray (editor + AI prompt | params | the square preview).
 *  - Every edit is saved to lightd (PATCH /planes/<id> with the plane's rev) shortly after it's made; a 409 means
 *    someone else (often Iris, through the API) changed the plane, so it reloads. The page polls the rev, so API
 *    edits show up live.
 *  - The shader preview runs lightd's runtime.lua in wasmoon on the canvas; "Send to lights" starts a plane test
 *    (lightd borrows the plane's strips and gives them back untouched when it stops).
 * Geometry lives in plane-geom.js (pure, tested with node).
 */

import { LuaFactory } from "https://cdn.jsdelivr.net/npm/wasmoon@1.16.0/+esm";
import {
  DEFAULT_SPACING, bounds, clearHandles, dist, expandItem, explode, fitCount, fixPins, fixedLength, flatten,
  indexOfK, insertPoint, isPixel, itemPath, itemPoints, kOfIndex, knotDistances, ledDistance, lockedStretch,
  matchLength, nearestRunSegment, nearestSegment, nextIndex, pathLength, pinAtDistance, pinsOf, removePoint,
  resolveItems, ropeDrag, rotate, runLength, scale, setHandle, setHandleMode, setPin, smoothHandles, snapTo,
  splitRun, straightenSegment, stretchXY, toFixedSpacing, toPixel, translate,
} from "./plane-geom.js?v=7";
import { initAssistant, askQuick } from "./assistant.js?v=2";

const API = "/engine/api";
const WASM_URL = "https://cdn.jsdelivr.net/npm/wasmoon@1.16.0/dist/glue.wasm";
const POLL_MS = 2000;
const HEARTBEAT_MS = 30000;
const UNDO_LIMIT = 100;
const HIT_PX = 8;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const r3 = (v) => Math.round(v * 1000) / 1000;
const fmt = (v, d = 1) => (Math.round(v * 10 ** d) / 10 ** d).toString();
const newId = () => "c" + Math.random().toString(16).slice(2, 10);
const clone = (v) => JSON.parse(JSON.stringify(v));

const EXAMPLES = {
  "x sweep": `-- A soft bar sweeping left to right
params = { speed = { default = 0.25, min = 0, max = 2 }, band = { default = 0.08, min = 0.01, max = 0.5 },
           color = "#ffb040" }
function plane(x, y, t, p, n)
  local d = math.abs(x - (t * p.speed) % 1)
  local k = math.max(0, 1 - d / p.band)
  return p.color.r * k, p.color.g * k, p.color.b * k
end`,
  "y sweep": `-- A bar falling top to bottom
params = { speed = { default = 0.25, min = 0, max = 2 }, band = { default = 0.08, min = 0.01, max = 0.5 },
           color = "#40c0ff" }
function plane(x, y, t, p, n)
  local d = math.abs(y - (t * p.speed) % 1)
  local k = math.max(0, 1 - d / p.band)
  return p.color.r * k, p.color.g * k, p.color.b * k
end`,
  "radial ring": `-- Rings growing from the centre, in real cm so they stay round on a wide plane
params = { speed = { default = 40, min = 0, max = 200, label = "cm per second" }, gap = { default = 60, min = 5, max = 300 } }
function plane(x, y, t, p, n)
  local dx, dy = (x - 0.5) * p.width, (y - 0.5) * p.height
  local r = math.sqrt(dx * dx + dy * dy)
  local k = 0.5 + 0.5 * math.cos((r - t * p.speed) / p.gap * 6.2832)
  return hsv(r / p.gap * 0.1, 0.8, k * k)
end`,
  "diagonal rainbow": `-- Rainbow bands sliding across the plane at an angle, with a glint riding each band.
-- Measured in cm, so the angle is true even on a long, flat wall.
params = { speed = { default = 50, min = 0, max = 300, label = "cm per second" },
           span = { default = 250, min = 20, max = 1500, label = "rainbow length (cm)" },
           angle = { default = 60, min = 0, max = 360, label = "angle (degrees)" },
           glints = { default = 3, min = 0, max = 12, label = "glints per rainbow" },
           sheen = { default = 0.6, min = 0, max = 1 } }
function plane(x, y, t, p, n)
  local a = math.rad(p.angle)
  local u = x * p.width * math.cos(a) + y * p.height * math.sin(a)
  local ph = (u - t * p.speed) / p.span
  local g = 0.5 + 0.5 * math.cos(ph * 6.2832 * math.floor(p.glints + 0.5))
  local v = (1 - p.sheen) * 0.8 + p.sheen * (0.2 + 0.8 * g * g * g)
  return hsv(ph % 1, 1 - 0.35 * p.sheen * g ^ 16, v)
end`,
  "checkerboard": `-- Cells in cm: a misplaced LED shows up as the wrong colour in its cell
params = { cell = { default = 20, min = 2, max = 200, label = "cell size (cm)" } }
function plane(x, y, t, p, n)
  local cx, cy = math.floor(x * p.width / p.cell), math.floor(y * p.height / p.cell)
  if (cx + cy) % 2 == 0 then return 1, 0.45, 0 end
  return 0, 0.3, 1
end`,
  "xy gradient": `-- x is red, y is green: a quick check that the axes are where you think
function plane(x, y, t, p, n) return x, y, 0.15 end`,
  "index chase": `-- Ignores position: a dot running along each strip's index (n), to check ordering
params = { speed = { default = 30, min = 1, max = 300, label = "LEDs per second" } }
function plane(x, y, t, p, n)
  local head = (t * p.speed) % COUNT
  local d = (head - n) % COUNT
  if d < 8 then return 1 - d / 8, 1 - d / 8, 1 - d / 8 end
  return 0, 0, 0.04
end`,
};

const S = {
  planes: [],
  plane: null, // the current plane, as last saved/loaded (items/guide below are the working copy)
  items: [],
  guide: null,
  selection: new Set(),
  tool: "select",
  view: { scale: 2, ox: 40, oy: 40 },
  fitted: true, // the view follows the canvas size until you zoom or pan
  controllers: [],
  targets: new Map(), // "ctl/1" -> {target, name, length}
  activeTarget: "",
  undo: [],
  redo: [],
  dirty: false,
  saving: false,
  saveTimer: null,
  drag: null,
  runDraft: null, // points of the run being drawn
  runDraftH: null, // their bezier handles (null per point without)
  vertex: null, // {id, index}: the run point picked in vertex edit (its handles show)
  hover: null,
  cursor: null, // world [x, y] under the pointer
  guideImg: null,
  guideKey: "",
  map: null, // server-resolved map (warnings, coverage)
  resolved: { leds: new Map(), overlaps: new Set() },
  clipboard: null,
  preview: { ready: false, ok: false, colors: new Map(), schema: {}, values: {} },
  test: null, // the running plane test (from lightd), or null
  lastHighlight: 0,
  hoverTimer: null,
  ind: new Set(), // ids of runs in indicator mode (this browser only; their indicator settings live on the run)
  nudge: null, // {id, k0, index0, index, d, color}: an indicator being nudged with the arrow keys
  menu: null, // the open context menu's element
};
window.__planes = S; // for poking at the editor from the console (and browser tests)

// ---------- API ----------

async function api(method, path, body, raw) {
  const opts = { method, headers: {} };
  if (raw) {
    opts.body = raw;
    opts.headers["Content-Type"] = raw.type || "application/octet-stream";
  } else if (body !== undefined) {
    opts.body = JSON.stringify(body);
    opts.headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(API + path, opts);
  const ctype = resp.headers.get("Content-Type") || "";
  const data = ctype.includes("json") ? await resp.json() : await resp.text();
  if (!resp.ok) {
    const err = new Error((data && data.message) || `${method} ${path}: ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

function banner(message, kind = "err", ms = 6000) {
  const b = $("banner");
  b.hidden = !message;
  b.className = `banner ${kind}`;
  b.textContent = message || "";
  clearTimeout(banner.t);
  if (message && ms) banner.t = setTimeout(() => (b.hidden = true), ms);
}

function setSaveStatus(text) {
  $("save-status").textContent = text;
}

// ---------- loading ----------

async function loadControllers() {
  try {
    const res = await api("GET", "/controllers");
    S.controllers = res.controllers;
    S.targets.clear();
    for (const c of res.controllers) {
      for (const ch of c.channels) {
        S.targets.set(ch.target, { target: ch.target, name: ch.name || ch.segment_name || ch.target, length: ch.length,
                                   controller: c.name || c.id, online: c.online });
      }
    }
    const pill = $("daemon-status");
    const online = res.controllers.filter((c) => c.online).length;
    pill.textContent = `${online}/${res.controllers.length} boards`;
    pill.className = `pill ${online === res.controllers.length ? "ok" : "warn"}`;
  } catch (e) {
    $("daemon-status").textContent = "lightd unreachable";
    $("daemon-status").className = "pill err";
  }
  renderTargetSelect();
}

function renderTargetSelect() {
  const sel = $("active-target");
  const known = [...S.targets.values()];
  const extra = [...new Set(S.items.map((i) => i.target))].filter((t) => !S.targets.has(t));
  sel.innerHTML = known.map((t) => `<option value="${esc(t.target)}">${esc(t.name)} · ${esc(t.target)} (${t.length})</option>`).join("")
    + extra.map((t) => `<option value="${esc(t)}">${esc(t)} (unknown)</option>`).join("");
  if (!S.activeTarget || ![...sel.options].some((o) => o.value === S.activeTarget)) {
    S.activeTarget = S.items.at(-1)?.target || known[0]?.target || "";
  }
  sel.value = S.activeTarget;
}

async function loadPlanes() {
  const res = await api("GET", "/planes");
  S.planes = res.planes;
  renderPlaneList();
}

function renderPlaneList() {
  const sel = $("plane-select");
  sel.innerHTML = S.planes.map((p) => {
    const sub = [`${p.leds} LEDs`];
    if (p.warnings) sub.push(`${p.warnings} warning${p.warnings > 1 ? "s" : ""}`);
    if (p.testing) sub.push("on lights");
    if (p.playing) sub.push(`▶ ${p.playing}`);
    return `<option value="${esc(p.id)}" title="${esc(`${fmt(p.width, 0)}×${fmt(p.height, 0)} cm`)}">${esc(p.name)} · ${esc(sub.join(" · "))}</option>`;
  }).join("") || `<option value="">No planes yet</option>`;
  sel.disabled = !S.planes.length;
  if (S.plane) sel.value = S.plane.id;
  $("empty-state").hidden = S.planes.length > 0;
}

async function openPlane(id, { keepView = false } = {}) {
  if (S.plane && S.plane.id !== id) {
    await stopTest(true);
    endNudge(false);
    if (indOnStrip) { indOnStrip = false; api("DELETE", `/planes/${encodeURIComponent(S.plane.id)}/highlight`).catch(() => {}); }
  }
  const plane = await api("GET", `/planes/${encodeURIComponent(id)}`);
  applyPlane(plane, { resetHistory: true });
  history.replaceState(null, "", `#${encodeURIComponent(id)}`);
  restorePrefs();
  refreshIndicators(0);
  if (!keepView) fitView();
  renderPlaneList();
  renderTargetSelect();
  $("next-index").value = nextIndex(S.items, S.activeTarget);
  loadShader();
  refreshMap();
}

/** Take a plane from the server as the working copy (selection kept where the items still exist). */
function applyPlane(plane, { resetHistory = false } = {}) {
  S.plane = plane;
  S.items = clone(plane.items);
  S.guide = plane.guide ? clone(plane.guide) : null;
  S.selection = new Set([...S.selection].filter((id) => S.items.some((i) => i.id === id)));
  S.test = plane.test || null;
  if (resetHistory) {
    S.undo = [];
    S.redo = [];
    S.selection.clear();
  }
  loadGuideImage();
  recompute();
  renderInspector();
  renderTestStatus();
  draw();
}

function loadGuideImage() {
  const g = S.guide;
  const key = g ? `${S.plane.id}:${g.file}:${g.version}` : "";
  if (key === S.guideKey) return;
  S.guideKey = key;
  S.guideImg = null;
  if (!g) return;
  const img = new Image();
  img.onload = () => { if (S.guideKey === key) { S.guideImg = img; draw(); } };
  img.src = `${API}/planes/${encodeURIComponent(S.plane.id)}/guide?v=${g.version}`;
}

async function refreshMap() {
  if (!S.plane) return;
  try {
    S.map = await api("GET", `/planes/${encodeURIComponent(S.plane.id)}/map`);
  } catch {
    S.map = null;
  }
  renderInspector();
  draw();
}

// ---------- prefs (per plane, in localStorage) ----------

function prefsKey() { return `planes:${S.plane?.id}`; }

function restorePrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(prefsKey()) || "{}");
    if (p.grid) $("grid-size").value = p.grid;
    if (typeof p.snap === "boolean") $("snap").checked = p.snap;
    if (p.target) S.activeTarget = p.target;
    if (p.spacing) $("run-spacing").value = p.spacing;
    if (p.layout) $("run-layout").value = p.layout === "fit" ? "pixel" : p.layout;
    if (typeof p.lock === "boolean") $("lock-length").checked = p.lock;
    S.ind = new Set((p.ind || []).filter((id) => S.items.some((i) => i.id === id)));
  } catch { /* fresh */ }
}

function savePrefs() {
  if (!S.plane) return;
  localStorage.setItem(prefsKey(), JSON.stringify({
    grid: Number($("grid-size").value), snap: $("snap").checked, target: S.activeTarget,
    spacing: Number($("run-spacing").value), layout: $("run-layout").value, lock: $("lock-length").checked,
    ind: [...S.ind],
  }));
}

// ---------- edits, undo, save ----------

function snapshot() {
  return { items: clone(S.items), guide: S.guide ? clone(S.guide) : null };
}

/** Record the state before an edit (call once per user action, before changing S.items / S.guide). */
function checkpoint() {
  S.undo.push(snapshot());
  if (S.undo.length > UNDO_LIMIT) S.undo.shift();
  S.redo = [];
}

function commit() {
  recompute();
  renderInspector();
  draw();
  scheduleSave();
}

/** Put a snapshot's guide placement back (the photo itself, its file and version, stay the current ones). */
function restoreGuide(snapGuide) {
  if (!snapGuide || !S.guide) return;
  const { corners, ...rest } = S.guide;
  S.guide = { ...rest, ...clone(snapGuide), file: S.guide.file, version: S.guide.version };
}

function undo() {
  if (!S.undo.length) return;
  S.redo.push(snapshot());
  const snap = S.undo.pop();
  S.items = snap.items;
  restoreGuide(snap.guide);
  commit();
}

function redo() {
  if (!S.redo.length) return;
  S.undo.push(snapshot());
  const snap = S.redo.pop();
  S.items = snap.items;
  restoreGuide(snap.guide);
  commit();
}

function scheduleSave() {
  S.dirty = true;
  setSaveStatus("unsaved…");
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(save, 350);
}

async function save() {
  if (!S.plane || !S.dirty) return;
  if (S.saving) { S.saveTimer = setTimeout(save, 150); return; }
  S.saving = true;
  S.dirty = false;
  setSaveStatus("saving…");
  const body = { items: S.items, rev: S.plane.rev };
  if (S.guide && S.plane.guide) {
    const { x, y, width, rotation, opacity, locked, visible } = S.guide;
    body.guide = { x, y, width, rotation, opacity, locked, visible, corners: S.guide.corners || null };
  }
  try {
    const plane = await api("PATCH", `/planes/${encodeURIComponent(S.plane.id)}`, body);
    S.plane = plane;
    S.test = plane.test || null;
    if (!S.dirty) {
      // Server ids/values win (it may have cleaned a value), but keep any edits made while saving.
      S.items = clone(plane.items);
      recompute();
    }
    setSaveStatus(`saved · rev ${plane.rev}`);
    updateListEntry();
    refreshMap();
  } catch (e) {
    if (e.status === 409) {
      banner("This plane changed somewhere else, so it was reloaded. Your last edit wasn't saved.", "err");
      const plane = await api("GET", `/planes/${encodeURIComponent(S.plane.id)}`);
      applyPlane(plane);
    } else {
      banner(`Couldn't save: ${e.message}`);
      S.dirty = true;
    }
    setSaveStatus("not saved");
  } finally {
    S.saving = false;
  }
}

function updateListEntry() {
  const entry = S.planes.find((p) => p.id === S.plane?.id);
  if (entry) {
    entry.leds = S.resolved.leds.size;
    entry.items = S.items.length;
    entry.name = S.plane.name;
    entry.width = S.plane.width;
    entry.height = S.plane.height;
    entry.testing = !!S.test;
    entry.warnings = S.map?.warnings?.length ?? entry.warnings;
    renderPlaneList();
  }
}

async function poll() {
  if (!S.plane || S.dirty || S.saving || S.drag || document.hidden) return;
  try {
    const plane = await api("GET", `/planes/${encodeURIComponent(S.plane.id)}`);
    S.test = plane.test || null;
    renderTestStatus();
    if (plane.rev !== S.plane.rev && !S.dirty && !S.saving && !S.drag) {
      applyPlane(plane);
      setSaveStatus(`updated elsewhere · rev ${plane.rev}`);
      refreshMap();
      updateListEntry();
    }
  } catch { /* offline for a moment */ }
}

function recompute() {
  S.resolved = resolveItems(S.items);
  renderTargetSelect();
  pushPreviewCoords();
}

// ---------- view ----------

const canvas = $("canvas");
const ctx = canvas.getContext("2d");

function resize() {
  const r = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
  if (S.fitted) fitView();
  else draw();
}

function fitView() {
  if (!S.plane) return;
  const r = canvas.getBoundingClientRect();
  const pad = 30;
  const k = Math.min((r.width - 2 * pad) / S.plane.width, (r.height - 2 * pad) / S.plane.height);
  S.view.scale = Math.max(0.05, k);
  S.view.ox = (r.width - S.plane.width * S.view.scale) / 2;
  S.view.oy = (r.height - S.plane.height * S.view.scale) / 2;
  S.fitted = true;
  draw();
}

const toScreen = (x, y) => [x * S.view.scale + S.view.ox, y * S.view.scale + S.view.oy];
const toWorld = (sx, sy) => [(sx - S.view.ox) / S.view.scale, (sy - S.view.oy) / S.view.scale];

function eventPos(e) {
  const r = canvas.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function zoomAt(sx, sy, factor) {
  S.fitted = false;
  const [wx, wy] = toWorld(sx, sy);
  S.view.scale = Math.min(200, Math.max(0.05, S.view.scale * factor));
  S.view.ox = sx - wx * S.view.scale;
  S.view.oy = sy - wy * S.view.scale;
  draw();
}

// ---------- drawing ----------

const PALETTE = ["#5b93f0", "#e0a24a", "#4cc27d", "#c86bd8", "#ef6b6b", "#3cc3c3", "#d6c24a", "#8a8df0"];
function targetColor(target) {
  let h = 0;
  for (const c of target) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function css(name) {
  return getComputedStyle(document.body).getPropertyValue(name).trim();
}

let drawQueued = false;
function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawNow(); });
}

function drawNow() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = canvas.width / dpr, H = canvas.height / dpr;
  ctx.clearRect(0, 0, W, H);
  if (!S.plane) return;
  const { scale: k } = S.view;
  const [px, py] = toScreen(0, 0);
  const pw = S.plane.width * k, ph = S.plane.height * k;

  // plane
  ctx.fillStyle = css("--surface");
  ctx.fillRect(px, py, pw, ph);

  // guide photo
  const g = S.guide;
  if (g && S.guideImg && g.visible !== false) {
    if (g.corners) {
      drawWarpedGuide(S.guideImg, g.corners.map(([x, y]) => toScreen(x, y)), g.opacity ?? 0.6);
    } else {
      const gw = g.width, gh = g.width * (g.aspect || S.guideImg.naturalHeight / S.guideImg.naturalWidth);
      const [cx, cy] = toScreen(g.x + gw / 2, g.y + gh / 2);
      ctx.save();
      ctx.globalAlpha = g.opacity ?? 0.6;
      ctx.translate(cx, cy);
      ctx.rotate(((g.rotation || 0) * Math.PI) / 180);
      ctx.drawImage(S.guideImg, (-gw / 2) * k, (-gh / 2) * k, gw * k, gh * k);
      ctx.restore();
    }
  }

  // dim everything outside the plane, so its edge reads clearly over the photo
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.rect(px, py, pw, ph);
  ctx.fillStyle = css("--surface-2");
  ctx.globalAlpha = 0.72;
  ctx.fill("evenodd");
  ctx.restore();

  // grid
  const grid = Number($("grid-size").value) || 0;
  if (grid > 0 && grid * k >= 6) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(px, py, pw, ph);
    ctx.clip();
    ctx.strokeStyle = css("--border");
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= S.plane.width + 1e-6; x += grid) { const sx = Math.round(px + x * k) + 0.5; ctx.moveTo(sx, py); ctx.lineTo(sx, py + ph); }
    for (let y = 0; y <= S.plane.height + 1e-6; y += grid) { const sy = Math.round(py + y * k) + 0.5; ctx.moveTo(px, sy); ctx.lineTo(px + pw, sy); }
    ctx.stroke();
    ctx.restore();
  }
  ctx.strokeStyle = css("--border-strong");
  ctx.lineWidth = 1;
  ctx.strokeRect(px + 0.5, py + 0.5, pw, ph);

  // items
  const previewing = $("preview-on").checked && S.preview.ok;
  const ledR = Math.max(1.6, Math.min(5, 0.45 * k));
  const showIdx = k >= 14;
  for (const item of S.items) {
    if (item.hidden) continue;
    const selected = S.selection.has(item.id);
    const hovered = S.hover === item.id;
    const color = targetColor(item.target);
    const { leds } = expandItem(item);
    const marks = item.kind === "run" && S.ind.has(item.id) ? indicatorMarks(item) : null;
    if (item.kind === "run") {
      ctx.beginPath();
      traceRun(item.points, item.handles);
      ctx.strokeStyle = color;
      ctx.globalAlpha = selected || hovered ? 0.9 : 0.45;
      ctx.lineWidth = selected ? 3 : hovered ? 2.5 : 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (item.layout === "spacing") drawStripEnds(item, selected || hovered);
      // direction: arrow at the start-index end
      const first = leds.find((l) => l.index === item.start);
      const second = leds.find((l) => l.index === item.start + 1);
      if (first && second) drawArrow(toScreen(first.x, first.y), toScreen(second.x, second.y), color);
    }
    for (const led of leds) {
      const [sx, sy] = toScreen(led.x, led.y);
      const key = `${item.target}#${led.index}`;
      if (led.off) { // a strip LED with no path under it: carries on straight off the end
        ctx.beginPath();
        ctx.arc(sx, sy, ledR, 0, Math.PI * 2);
        ctx.strokeStyle = css("--err");
        ctx.lineWidth = 1.2;
        ctx.stroke();
        if (!marks?.has(led.index)) continue;
      }
      const mark = marks?.get(led.index);
      if (marks && !mark) { // indicator mode: everything that isn't an indicator steps back
        ctx.globalAlpha = 0.22;
        ctx.beginPath();
        ctx.arc(sx, sy, ledR * 0.8, 0, Math.PI * 2);
        ctx.fillStyle = previewing ? S.preview.colors.get(key) || "#000" : color;
        ctx.fill();
        ctx.globalAlpha = 1;
        continue;
      }
      if (mark) {
        const nudged = S.nudge?.id === item.id && S.nudge.index0 === led.index;
        ctx.globalAlpha = nudged ? 0.35 : 1;
        ctx.beginPath();
        ctx.arc(sx, sy, ledR + 2, 0, Math.PI * 2);
        ctx.fillStyle = mark.color;
        ctx.fill();
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        if (mark.custom >= 0) { ctx.beginPath(); ctx.arc(sx, sy, ledR + 5, 0, Math.PI * 2); ctx.strokeStyle = mark.color; ctx.stroke(); }
        ctx.globalAlpha = 1;
        drawTag(`#${led.index}${mark.label ? ` ${mark.label}` : ""}`, sx + ledR + 5, sy - ledR - 3, mark.color);
        continue;
      }
      let fill = color;
      if (previewing) fill = S.preview.colors.get(key) || "#000";
      ctx.beginPath();
      ctx.arc(sx, sy, ledR, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      if (previewing) { ctx.strokeStyle = "rgba(128,128,128,0.6)"; ctx.lineWidth = 0.5; ctx.stroke(); }
      if (S.resolved.overlaps.has(key)) {
        ctx.beginPath();
        ctx.arc(sx, sy, ledR + 2.5, 0, Math.PI * 2);
        ctx.strokeStyle = css("--err");
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      if (showIdx && (k >= 30 || led.index % 5 === 0)) {
        ctx.fillStyle = css("--muted");
        ctx.font = "10px ui-monospace, monospace";
        ctx.fillText(String(led.index), sx + ledR + 2, sy - ledR - 1);
      }
    }
    if (item.kind === "led" && (selected || hovered)) {
      const [sx, sy] = toScreen(item.x, item.y);
      ctx.beginPath();
      ctx.arc(sx, sy, ledR + 4, 0, Math.PI * 2);
      ctx.strokeStyle = css("--accent");
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    if (item.kind === "run" && selected && S.selection.size === 1 && S.tool === "select") {
      const pins = isPixel(item) ? pinsOf(item) : null;
      item.points.forEach(([x, y], i) => {
        const [sx, sy] = toScreen(x, y);
        const picked = S.vertex?.id === item.id && S.vertex.index === i;
        ctx.fillStyle = picked ? css("--accent") : css("--surface");
        ctx.strokeStyle = css("--accent");
        ctx.lineWidth = 1.5;
        const curved = item.handles?.[i];
        if (pins && pins[i] !== null) { // pinned to an LED: a diamond, labelled with the LED
          ctx.beginPath();
          ctx.moveTo(sx, sy - 6); ctx.lineTo(sx + 6, sy); ctx.lineTo(sx, sy + 6); ctx.lineTo(sx - 6, sy); ctx.closePath();
          ctx.fill(); ctx.stroke();
          drawTag(`#${indexOfK(item, pins[i])}`, sx + 8, sy + 14, css("--accent"));
        } else if (curved) { ctx.beginPath(); ctx.arc(sx, sy, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
        else { ctx.fillRect(sx - 4, sy - 4, 8, 8); ctx.strokeRect(sx - 4, sy - 4, 8, 8); }
      });
      for (const h of handleKnobs(item)) {
        ctx.strokeStyle = css("--accent");
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(...h.from);
        ctx.lineTo(...h.at);
        ctx.stroke();
        ctx.fillStyle = css("--surface");
        ctx.beginPath();
        ctx.arc(...h.at, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  // the indicator being nudged: a pulsing ring on its spot, a small ring on where the nudged LED is mapped now
  if (S.nudge) {
    const n = S.nudge, item = S.items.find((i) => i.id === n.id);
    if (item) {
      const [sx, sy] = toScreen(...n.pos);
      const r = ledR + 6 + 3 * (0.5 + 0.5 * Math.sin(performance.now() / 160));
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.strokeStyle = n.color;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      const now = expandItem(item).leds.find((l) => l.index === n.index);
      if (now && n.index !== n.index0) {
        const [nx, ny] = toScreen(now.x, now.y);
        ctx.beginPath();
        ctx.arc(nx, ny, ledR + 3, 0, Math.PI * 2);
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      drawTag(`#${n.index}`, sx + r + 3, sy + 4, n.color);
    }
  }

  // selection box with rotate/scale handles
  const handles = selectionHandles();
  if (handles) drawHandles(handles);
  const gh = guideHandles();
  if (gh) drawHandles(gh);

  // run being drawn
  if (S.runDraft && S.runDraft.length) {
    const { points: pts, handles: hs } = draftShape();
    ctx.beginPath();
    traceRun(pts, hs);
    ctx.strokeStyle = css("--accent");
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.setLineDash([]);
    (S.runDraftH || []).forEach((h, i) => {
      if (!h) return;
      const p = S.runDraft[i];
      for (const v of [h.in, h.out]) {
        if (!v) continue;
        const a = toScreen(...p), b = toScreen(p[0] + v[0], p[1] + v[1]);
        ctx.strokeStyle = css("--accent");
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
        ctx.beginPath(); ctx.arc(...b, 3, 0, Math.PI * 2); ctx.stroke();
      }
    });
    const draftRun = draftItem(pts, hs);
    if (draftRun) {
      ctx.fillStyle = targetColor(S.activeTarget);
      for (const led of expandItem(draftRun).leds) {
        const [sx, sy] = toScreen(led.x, led.y);
        ctx.beginPath();
        ctx.arc(sx, sy, ledR, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // box select
  if (S.drag?.type === "box") {
    const { a, b } = S.drag;
    const [ax, ay] = toScreen(...a), [bx, by] = toScreen(...b);
    ctx.fillStyle = "rgba(91,147,240,0.12)";
    ctx.strokeStyle = css("--accent");
    ctx.lineWidth = 1;
    ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    ctx.strokeRect(Math.min(ax, bx) + 0.5, Math.min(ay, by) + 0.5, Math.abs(bx - ax), Math.abs(by - ay));
  }
}

/** A small label with a dark backing, readable over the photo. */
function drawTag(text, x, y, color) {
  ctx.save();
  ctx.font = "11px ui-monospace, monospace";
  const w = ctx.measureText(text).width;
  ctx.fillStyle = "rgba(10,10,20,0.72)";
  ctx.fillRect(x - 2, y - 10, w + 4, 13);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

/** Part of a polyline from d0 to d1 cm along it. */
function slicePath(path, d0, d1) {
  const out = [];
  let at = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], seg = dist(a, b);
    const lerpAt = (d) => { const k = seg ? (d - at) / seg : 0; return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]; };
    if (at + seg >= d0 && at <= d1) {
      if (!out.length) out.push(lerpAt(Math.max(d0, at)));
      out.push(at + seg <= d1 ? b : lerpAt(d1));
    }
    at += seg;
  }
  return out;
}

/** A path run's strip on its curve: a tick where the strip ends (and starts, with an offset) and the path the strip
 *  doesn't reach dashed over. */
function drawStripEnds(item, strong) {
  const path = itemPath(item);
  const L = pathLength(path), off = item.offset || 0, end = fixedLength(item);
  ctx.save();
  ctx.strokeStyle = css("--muted");
  ctx.globalAlpha = strong ? 1 : 0.7;
  const dashed = (d0, d1) => {
    const part = slicePath(path, d0, d1);
    if (part.length < 2) return;
    ctx.beginPath();
    part.forEach((p, i) => (i ? ctx.lineTo(...toScreen(...p)) : ctx.moveTo(...toScreen(...p))));
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.setLineDash([]);
  };
  const tick = (d) => {
    const a = toScreen(...slicePath(path, Math.max(0, d - 0.5), d)[0] || path[0]);
    const b = toScreen(...(slicePath(path, d, Math.min(L, d + 0.5)).at(-1) || path.at(-1)));
    let nx = -(b[1] - a[1]), ny = b[0] - a[0];
    const l = Math.hypot(nx, ny) || 1;
    nx = (nx / l) * 9; ny = (ny / l) * 9;
    const m = toScreen(...slicePath(path, d, d)[0] || path.at(-1));
    ctx.beginPath(); ctx.moveTo(m[0] - nx, m[1] - ny); ctx.lineTo(m[0] + nx, m[1] + ny);
    ctx.lineWidth = 2; ctx.stroke();
  };
  if (off > 0.5 && off < L) { dashed(0, off); tick(off); }
  if (end < L - 0.5) { dashed(Math.max(0, end), L); tick(Math.max(0, end)); }
  ctx.restore();
}

/** Add a run's line to the current canvas path: straight segments as lines, curves as real beziers. */
function traceRun(points, handles) {
  points.forEach(([x, y], i) => {
    const [sx, sy] = toScreen(x, y);
    if (!i) { ctx.moveTo(sx, sy); return; }
    const ho = handles?.[i - 1]?.out, hi = handles?.[i]?.in;
    if (ho || hi) {
      const a = points[i - 1];
      const c1 = toScreen(a[0] + (ho?.[0] || 0), a[1] + (ho?.[1] || 0)), c2 = toScreen(x + (hi?.[0] || 0), y + (hi?.[1] || 0));
      ctx.bezierCurveTo(...c1, ...c2, sx, sy);
    } else ctx.lineTo(sx, sy);
  });
}

function drawArrow([ax, ay], [bx, by], color) {
  const ang = Math.atan2(by - ay, bx - ax);
  const len = 9;
  ctx.save();
  ctx.translate(ax, ay);
  ctx.rotate(ang);
  ctx.beginPath();
  ctx.moveTo(len + 4, 0);
  ctx.lineTo(4, -4);
  ctx.lineTo(4, 4);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function drawHandles(h) {
  ctx.save();
  ctx.strokeStyle = css("--accent");
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  h.box.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(...h.topMid);
  ctx.lineTo(...h.rotate);
  ctx.stroke();
  ctx.fillStyle = css("--surface");
  ctx.beginPath();
  ctx.arc(...h.rotate, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  if (h.scale) {
    ctx.fillRect(h.scale[0] - 5, h.scale[1] - 5, 10, 10);
    ctx.strokeRect(h.scale[0] - 5, h.scale[1] - 5, 10, 10);
  }
  for (const [x, y] of h.corners || []) { // guide corners: a bit bigger, they're dragged a lot (and by fingers)
    const r = coarse?.matches ? 8 : 6;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    ctx.strokeRect(x - r, y - r, 2 * r, 2 * r);
  }
  for (const [, [x, y]] of Object.entries(h.edges || {})) {
    ctx.fillRect(x - 4, y - 4, 8, 8);
    ctx.strokeRect(x - 4, y - 4, 8, 8);
  }
  ctx.restore();
}

/** Screen-space handles for the selection: dashed box, rotate knob above, scale square bottom-right, and a stretch
 *  handle on the middle of each edge. */
function selectionHandles() {
  if (S.tool !== "select" || !S.selection.size) return null;
  const sel = S.items.filter((i) => S.selection.has(i.id));
  const b = bounds(sel);
  if (!b) return null;
  if (sel.length === 1 && sel[0].kind === "led") return null; // a single LED has nothing to rotate or scale
  const pad = 8;
  const [x0, y0] = toScreen(b.x0, b.y0), [x1, y1] = toScreen(b.x1, b.y1);
  const box = [[x0 - pad, y0 - pad], [x1 + pad, y0 - pad], [x1 + pad, y1 + pad], [x0 - pad, y1 + pad]];
  const topMid = [(x0 + x1) / 2, y0 - pad];
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const edges = {};
  if (b.x1 - b.x0 > 1e-6) { edges.left = [x0 - pad, my]; edges.right = [x1 + pad, my]; }
  if (b.y1 - b.y0 > 1e-6) { edges.top = [mx, y0 - pad]; edges.bottom = [mx, y1 + pad]; }
  return { kind: "selection", box, topMid, rotate: [topMid[0], topMid[1] - 22], scale: [x1 + pad, y1 + pad], edges,
           center: toScreen(b.cx, b.cy), worldCenter: [b.cx, b.cy], worldBounds: b };
}

/** The bezier handle knobs to show for the picked run point (and its neighbours' handles facing it). */
function handleKnobs(item) {
  if (!S.vertex || S.vertex.id !== item.id || item.kind !== "run") return [];
  const out = [];
  const i = S.vertex.index;
  for (const [j, side] of [[i, "in"], [i, "out"], [i - 1, "out"], [i + 1, "in"]]) {
    const p = item.points[j];
    const v = item.handles?.[j]?.[side];
    if (!p || !v || (!v[0] && !v[1])) continue;
    out.push({ index: j, side, from: toScreen(...p), at: toScreen(p[0] + v[0], p[1] + v[1]) });
  }
  return out;
}

function hitHandle(sx, sy) {
  if (!S.vertex || S.selection.size !== 1) return null;
  const item = S.items.find((i) => i.id === S.vertex.id);
  if (!item || !S.selection.has(item.id)) return null;
  for (const h of handleKnobs(item)) if (near([sx, sy], h.at, 6)) return { item, index: h.index, side: h.side };
  return null;
}

function guideCorners(g) {
  const gw = g.width, gh = g.width * (g.aspect || 1);
  const cx = g.x + gw / 2, cy = g.y + gh / 2;
  const a = ((g.rotation || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const rot = ([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  return { cx, cy, corners: [[g.x, g.y], [g.x + gw, g.y], [g.x + gw, g.y + gh], [g.x, g.y + gh]].map(rot), rot, gh };
}

/** Where the photo's TL, TR, BR, BL corners land on the plane (cm): the perspective corners when set, else the
 *  rotated rectangle from x, y, width, rotation. */
function guideQuad(g) {
  return g.corners ? g.corners.map((p) => [...p]) : guideCorners(g).corners;
}

const centroid = (q) => [q.reduce((s, p) => s + p[0], 0) / q.length, q.reduce((s, p) => s + p[1], 0) / q.length];

/** Screen-space handles for the Guide tool: the photo's outline, a knob on every corner (drag: skew that corner,
 *  Shift-drag: scale about the opposite one) and a round rotate knob off the top edge. */
function guideHandles() {
  if (S.tool !== "guide" || !S.guide || S.guide.locked) return null;
  const quad = guideQuad(S.guide);
  const box = quad.map(([x, y]) => toScreen(x, y));
  const c = toScreen(...centroid(quad));
  const topMid = [(box[0][0] + box[1][0]) / 2, (box[0][1] + box[1][1]) / 2];
  let nx = topMid[0] - c[0], ny = topMid[1] - c[1];
  const len = Math.hypot(nx, ny) || 1;
  nx /= len; ny /= len;
  return { kind: "guide", box, topMid, rotate: [topMid[0] + nx * 22, topMid[1] + ny * 22], corners: box, center: c,
           worldCenter: centroid(quad), quad };
}

/** Knob hit radius: bigger for fingers. */
const coarse = window.matchMedia?.("(pointer: coarse)");
const knobR = () => (coarse?.matches ? 16 : 8);

/** A projective map from the unit square ((0,0) TL, (1,0) TR, (1,1) BR, (0,1) BL) onto a quad (Heckbert). */
function squareToQuad(q) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let a, b, d, e, g = 0, h = 0;
  const den = dx1 * dy2 - dx2 * dy1;
  if ((Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) || Math.abs(den) < 1e-12) { // a parallelogram: affine
    a = x1 - x0; b = x3 - x0; d = y1 - y0; e = y3 - y0;
  } else {
    g = (dx3 * dy2 - dx2 * dy3) / den;
    h = (dx1 * dy3 - dx3 * dy1) / den;
    a = x1 - x0 + g * x1; b = x3 - x0 + h * x3;
    d = y1 - y0 + g * y1; e = y3 - y0 + h * y3;
  }
  return (u, v) => {
    const w = g * u + h * v + 1;
    return [(a * u + b * v + x0) / w, (d * u + e * v + y0) / w];
  };
}

const MESH = 16; // cells per side when drawing the warped photo
let warpCache = { key: "", canvas: null };

/** A triangle with every edge pushed out by d px (mitred corners, capped at 3d), so neighbouring triangles overlap
 *  and their anti-aliased clip edges don't let the background show through as seams. */
function offsetTri(pts, d) {
  const area = (pts[1][0] - pts[0][0]) * (pts[2][1] - pts[0][1]) - (pts[1][1] - pts[0][1]) * (pts[2][0] - pts[0][0]);
  const sgn = area >= 0 ? 1 : -1;
  const normals = pts.map((p, i) => {
    const q = pts[(i + 1) % 3], ex = q[0] - p[0], ey = q[1] - p[1], l = Math.hypot(ex, ey) || 1;
    return [(sgn * ey) / l, (-sgn * ex) / l]; // outward normal of the edge p_i -> p_i+1
  });
  return pts.map((p, i) => {
    const n1 = normals[(i + 2) % 3], n2 = normals[i];
    let k = d / Math.max(1e-6, 1 + n1[0] * n2[0] + n1[1] * n2[1]);
    const len = Math.hypot(n1[0] + n2[0], n1[1] + n2[1]) * k;
    if (len > 3 * d) k *= (3 * d) / len;
    return [p[0] + (n1[0] + n2[0]) * k, p[1] + (n1[1] + n2[1]) * k];
  });
}

/** Draw the guide photo warped onto a screen-space quad: canvas 2D has no projective transforms, so the photo is cut
 *  into MESH x MESH cells, two triangles each, every one drawn with its own affine transform and a clip pushed out by
 *  a pixel to hide the seams. Cached on an offscreen canvas until the quad, view or image changes. */
function drawWarpedGuide(img, quadScreen, alpha) {
  const dpr = window.devicePixelRatio || 1;
  const key = `${S.guideKey}|${canvas.width}x${canvas.height}|${quadScreen.map((p) => p.map((v) => v.toFixed(2)).join(",")).join(";")}`;
  if (warpCache.key !== key) {
    const off = warpCache.canvas || document.createElement("canvas");
    off.width = canvas.width;
    off.height = canvas.height;
    const o = off.getContext("2d");
    o.setTransform(1, 0, 0, 1, 0, 0);
    o.clearRect(0, 0, off.width, off.height);
    const map = squareToQuad(quadScreen);
    const iw = img.naturalWidth, ih = img.naturalHeight;
    const pts = [];
    for (let j = 0; j <= MESH; j++) for (let i = 0; i <= MESH; i++) pts.push(map(i / MESH, j / MESH));
    const P = (i, j) => pts[j * (MESH + 1) + i];
    const cw = iw / MESH, ch = ih / MESH;
    const tri = (A, B, C, s, ax, ay) => {
      // affine taking source (s) -> A, s + (ax, 0) -> B, s + (0, ay) -> C
      const a = (B[0] - A[0]) / ax, b = (B[1] - A[1]) / ax, c = (C[0] - A[0]) / ay, d = (C[1] - A[1]) / ay;
      if (![a, b, c, d].every(Number.isFinite)) return;
      o.save();
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.beginPath();
      offsetTri([A, B, C], 1).forEach((p, k) => (k ? o.lineTo(p[0] * dpr, p[1] * dpr) : o.moveTo(p[0] * dpr, p[1] * dpr)));
      o.closePath();
      o.clip();
      o.setTransform(a * dpr, b * dpr, c * dpr, d * dpr, (A[0] - a * s[0] - c * s[1]) * dpr, (A[1] - b * s[0] - d * s[1]) * dpr);
      // Source rect: the cell plus ~2 screen px of its neighbours, so the grown clip has photo under it everywhere.
      const px = 2 / Math.max(1e-6, Math.hypot(a, b)), py = 2 / Math.max(1e-6, Math.hypot(c, d));
      const sx = Math.max(0, Math.min(s[0], s[0] + ax) - px), sy = Math.max(0, Math.min(s[1], s[1] + ay) - py);
      const sw = Math.min(iw - sx, Math.abs(ax) + 2 * px), sh = Math.min(ih - sy, Math.abs(ay) + 2 * py);
      o.drawImage(img, sx, sy, sw, sh, sx, sy, sw, sh);
      o.restore();
    };
    for (let j = 0; j < MESH; j++) {
      for (let i = 0; i < MESH; i++) {
        const s00 = [i * cw, j * ch], s11 = [(i + 1) * cw, (j + 1) * ch];
        tri(P(i, j), P(i + 1, j), P(i, j + 1), s00, cw, ch);
        tri(P(i + 1, j + 1), P(i, j + 1), P(i + 1, j), s11, -cw, -ch);
      }
    }
    warpCache = { key, canvas: off };
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = alpha;
  ctx.drawImage(warpCache.canvas, 0, 0);
  ctx.restore();
}

S.debug = { selectionHandles, guideHandles, handleKnobs, toScreen, toWorld, guideQuad, squareToQuad, warp: () => warpCache }; // used by the browser tests

// ---------- hit testing ----------

function hitItem(sx, sy) {
  const p = toWorld(sx, sy);
  const tol = HIT_PX / S.view.scale;
  for (let i = S.items.length - 1; i >= 0; i--) {
    const item = S.items[i];
    if (item.hidden) continue;
    if (item.kind === "led") {
      if (dist(p, [item.x, item.y]) <= tol) return item;
    } else if (nearestSegment(itemPath(item), p).d <= tol) {
      return item;
    }
  }
  return null;
}

function hitVertex(sx, sy) {
  if (S.selection.size !== 1) return null;
  const item = S.items.find((i) => S.selection.has(i.id));
  if (!item || item.kind !== "run") return null;
  for (let i = item.points.length - 1; i >= 0; i--) {
    const [px, py] = toScreen(...item.points[i]);
    if (Math.abs(px - sx) <= 6 && Math.abs(py - sy) <= 6) return { item, index: i };
  }
  return null;
}

const near = (a, b, r = 8) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= r;

/** The point of a run under the pointer: the selected run's first, then any run's. */
function hitAnyVertex(sx, sy) {
  const runs = S.items.filter((i) => i.kind === "run" && !i.hidden);
  runs.sort((a, b) => S.selection.has(b.id) - S.selection.has(a.id));
  for (const item of runs) {
    for (let i = item.points.length - 1; i >= 0; i--) if (near(toScreen(...item.points[i]), [sx, sy], 7)) return { item, index: i };
  }
  return null;
}

/** The LED dot under the pointer (nearest within reach), selected items first: {item, led}. */
function hitLed(sx, sy) {
  const reach = Math.max(HIT_PX, Math.min(5, 0.45 * S.view.scale) + 3);
  let best = null, bestD = reach;
  for (const item of S.items) {
    if (item.hidden) continue;
    const bonus = S.selection.has(item.id) ? 2 : 0;
    for (const led of expandItem(item).leds) {
      const d = Math.hypot(...toScreen(led.x, led.y).map((v, i) => v - [sx, sy][i])) - bonus;
      if (d < bestD) { bestD = d; best = { item, led }; }
    }
  }
  return best;
}

// ---------- snapping ----------

function snapPoint([x, y], { exclude } = {}) {
  if (!$("snap").checked) return [r3(x), r3(y)];
  const tol = HIT_PX / S.view.scale;
  let best = null, bestD = tol;
  for (const item of S.items) {
    if (item.hidden || item.id === exclude) continue;
    for (const p of itemPoints(item)) {
      const d = dist(p, [x, y]);
      if (d < bestD) { best = p; bestD = d; }
    }
  }
  if (best) return [best[0], best[1]];
  const g = Number($("grid-size").value) || 0;
  return [r3(snapTo(x, g)), r3(snapTo(y, g))];
}

function snapDelta(dx, dy) {
  if (!$("snap").checked) return [dx, dy];
  const g = Number($("grid-size").value) || 0;
  return [snapTo(dx, g), snapTo(dy, g)];
}

// ---------- tools ----------

function setTool(tool) {
  if (S.runDraft && tool !== "run") finishRun();
  S.tool = tool;
  if (tool !== "select") S.vertex = null;
  for (const b of $("tools").querySelectorAll("button")) b.classList.toggle("on", b.dataset.tool === tool);
  $("canvas-wrap").className = `pl-canvas-wrap tool-${tool}`;
  $("run-opts").hidden = tool !== "run";
  if (tool === "guide" && !S.guide) banner("Upload a guide photo first (inspector → Guide).", "ok", 4000);
  renderInspector();
  draw();
}

/** Layout, spacing and count of the run being drawn. Path runs map the whole strip (the Count field, or what's left
 *  of the strip from Next #): when the path is shorter, the rest shows past its end. */
function draftSpec() {
  const layout = $("run-layout").value === "spacing" ? "spacing" : "pixel";
  const spacing = Number($("run-spacing").value) || DEFAULT_SPACING;
  const start = Math.max(0, Number($("next-index").value) || 0);
  const countField = Math.round(Number($("run-count").value));
  const stripLen = S.targets.get(S.activeTarget)?.length;
  const fixedCount = countField >= 1 ? countField : stripLen ? Math.max(1, stripLen - start) : null;
  return { layout, spacing, start, countField, fixedCount };
}

/** The draft's points and handles, with the cursor as the next point. */
function draftShape() {
  const points = [...S.runDraft];
  const handles = [...(S.runDraftH || S.runDraft.map(() => null))];
  if (S.cursor && !S.drag) {
    points.push(snapPoint(S.cursor));
    handles.push(null);
  }
  return { points, handles: handles.some(Boolean) ? handles : null };
}

function draftItem(points, handles = null) {
  if (!S.activeTarget || points.length < 2) return null;
  const { layout, spacing, start, countField, fixedCount } = draftSpec();
  const length = pathLength(flatten(points, handles));
  let count;
  if (countField >= 1) count = countField;
  else if (layout === "pixel") count = Math.max(2, fitCount(length, spacing));
  else count = fixedCount || fitCount(length, spacing);
  const item = { id: "draft", kind: "run", target: S.activeTarget, start, count, points: points.map((p) => p.map(r3)),
                 layout, spacing: r3(spacing), offset: 0, reverse: false };
  if (handles) item.handles = handles.map((h) => (h ? { in: h.in && h.in.map(r3), out: h.out && h.out.map(r3) } : null));
  return fixPins(item);
}

function finishRun() {
  const pts = S.runDraft;
  const hs = S.runDraftH;
  S.runDraft = null;
  S.runDraftH = null;
  if (!pts || pts.length < 2) { draw(); return; }
  const item = draftItem(pts, hs && hs.some(Boolean) ? hs : null);
  if (!item) { draw(); return; }
  checkpoint();
  item.id = newId();
  S.items.push(item);
  S.selection = new Set([item.id]);
  $("next-index").value = item.start + item.count;
  commit();
}

function placeLed(p) {
  if (!S.activeTarget) { banner("Pick a strip first."); return; }
  checkpoint();
  const index = Math.max(0, Number($("next-index").value) || 0);
  const item = { id: newId(), kind: "led", target: S.activeTarget, index, x: p[0], y: p[1] };
  S.items.push(item);
  S.selection = new Set([item.id]);
  $("next-index").value = index + 1;
  commit();
  identify([item.id]);
}

// ---------- pointer ----------

const pointers = new Map();
let spaceDown = false;
let lastDown = { t: 0, pos: [0, 0] };

/** Our own double-click detection: pointerdown's detail isn't a click count in every browser. */
function isDoubleDown(pos) {
  const now = performance.now();
  const dbl = now - lastDown.t < 350 && near(pos, lastDown.pos, 6);
  lastDown = { t: dbl ? 0 : now, pos };
  return dbl;
}

canvas.addEventListener("pointerdown", (e) => {
  canvas.focus();
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, eventPos(e));
  if (!S.plane) return;
  const pos = eventPos(e);
  const world = toWorld(...pos);

  if (pointers.size === 2) { // two fingers: pinch/pan
    const [a, b] = [...pointers.values()];
    S.drag = { type: "pinch", d0: Math.hypot(a[0] - b[0], a[1] - b[1]), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], view: { ...S.view } };
    return;
  }
  closeMenu();
  if (e.button === 1 || spaceDown) {
    S.drag = { type: "pan", start: pos, view: { ...S.view } };
    $("canvas-wrap").classList.add("panning");
    e.preventDefault();
    return;
  }
  if (e.button === 2) { // right: a click opens the menu, a drag pans (as it always did)
    S.drag = { type: "rpan", start: pos, view: { ...S.view }, moved: false, chord: (e.buttons & 1) === 1 };
    e.preventDefault();
    return;
  }
  if (e.button !== 0) return;
  if (S.nudge) endNudge();
  const dbl = isDoubleDown(pos);

  if (S.tool === "led") { placeLed(snapPoint(world)); return; }
  if (S.tool === "run") {
    const p = snapPoint(world);
    if (!S.runDraft) { S.runDraft = [p]; S.runDraftH = [null]; }
    else {
      const last = S.runDraft.at(-1);
      if (dbl || near(toScreen(...last), toScreen(...p), 4)) { finishRun(); return; }
      S.runDraft.push(p);
      S.runDraftH.push(null);
    }
    // Click-drag pulls out bezier handles for this point (Illustrator style).
    S.drag = { type: "draft-handle", index: S.runDraft.length - 1, start: pos };
    draw();
    return;
  }
  if (S.tool === "guide") {
    const h = guideHandles();
    if (!h) return;
    const r = knobR();
    if (near(pos, h.rotate, r)) { startTransform("rotate", h, pos, true); return; }
    // the nearest corner knob within reach
    let ci = -1, best = r;
    h.corners.forEach((c, i) => { const d = Math.hypot(pos[0] - c[0], pos[1] - c[1]); if (d <= best) { best = d; ci = i; } });
    if (ci >= 0) {
      checkpoint();
      const quad = h.quad;
      if (e.shiftKey) { // scale the whole photo about the opposite corner, keeping any warp
        const anchor = quad[(ci + 2) % 4];
        S.drag = { type: "guide-cscale", index: ci, anchor, d0: Math.max(1e-6, dist(anchor, world)),
                   origGuide: clone(S.guide), moved: false };
      } else { // skew: just this corner moves
        S.drag = { type: "guide-corner", index: ci, start: world, quad, origGuide: clone(S.guide), moved: false };
      }
      return;
    }
    checkpoint();
    S.drag = { type: "guide-move", start: world, orig: { x: S.guide.x, y: S.guide.y },
               origCorners: S.guide.corners ? clone(S.guide.corners) : null, moved: false };
    return;
  }

  // select tool
  const hh = hitHandle(...pos);
  if (hh) {
    checkpoint();
    S.drag = { type: "handle", id: hh.item.id, index: hh.index, side: hh.side, orig: clone(hh.item), moved: false };
    return;
  }
  const h = selectionHandles();
  if (h && near(pos, h.rotate)) { startTransform("rotate", h, pos, false); return; }
  if (h && near(pos, h.scale)) { startTransform("scale", h, pos, false); return; }
  const edge = h && Object.entries(h.edges).find(([, at]) => near(pos, at, 6))?.[0];
  if (edge) {
    checkpoint();
    S.drag = { type: "stretch", edge, bounds: h.worldBounds, orig: clone(S.items), moved: false };
    return;
  }
  const v = hitVertex(...pos);
  if (v) {
    if (dbl && !e.altKey) { // double-click a point: drop its handles, or give a corner point smooth ones
      checkpoint();
      replaceItem(v.item.handles?.[v.index] ? clearHandles(v.item, v.index) : smoothHandles(v.item, v.index));
      S.vertex = { id: v.item.id, index: v.index };
      commit();
      return;
    }
    checkpoint();
    S.vertex = { id: v.item.id, index: v.index };
    // Alt: a click deletes the point, a drag pulls the run like a rope (every piece keeps its length)
    S.drag = { type: "vertex", id: v.item.id, index: v.index, orig: clone(v.item), moved: false, rope: e.altKey };
    renderInspector();
    draw();
    return;
  }
  const hit = hitItem(...pos);
  if (hit && dbl && hit.kind === "run") { // double-click a run's line: insert a point there (curves keep their shape)
    const seg = nearestRunSegment(hit, world);
    checkpoint();
    replaceItem(insertPoint(hit, seg.index, world, snapPoint(world, { exclude: hit.id })));
    S.selection = new Set([hit.id]);
    S.vertex = { id: hit.id, index: seg.index + 1 };
    commit();
    return;
  }
  if (hit) {
    if (S.vertex?.id !== hit.id) S.vertex = null;
    if (e.shiftKey) {
      S.selection.has(hit.id) ? S.selection.delete(hit.id) : S.selection.add(hit.id);
      renderInspector();
      draw();
      return;
    }
    if (!S.selection.has(hit.id)) S.selection = new Set([hit.id]);
    checkpoint();
    S.drag = { type: "move", start: world, orig: clone(S.items), moved: false };
    renderInspector();
    draw();
    return;
  }
  if (!e.shiftKey) { S.selection.clear(); S.vertex = null; }
  S.drag = { type: "box", a: world, b: world, add: e.shiftKey };
  renderInspector();
  draw();
});

/** Put a changed copy of an item back in its place (by id). */
function replaceItem(item) {
  S.items = S.items.map((i) => (i.id === item.id ? item : i));
}

/** Edge-stretch drag: the dragged edge follows the pointer (snapped to the grid), the opposite edge stays put.
 *  Shift stretches both axes by the same factor (anchored on the opposite edge's middle). */
function stretchMove(d, world, uniform) {
  const b = d.bounds;
  const horiz = d.edge === "left" || d.edge === "right";
  const g = $("snap").checked ? Number($("grid-size").value) || 0 : 0;
  const anchor = { left: b.x1, right: b.x0, top: b.y1, bottom: b.y0 }[d.edge];
  const size = horiz ? b.x1 - b.x0 : b.y1 - b.y0;
  const edgeAt = snapTo(horiz ? world[0] : world[1], g);
  const sign = d.edge === "left" || d.edge === "top" ? -1 : 1;
  const k = Math.max(0.01, (sign * (edgeAt - anchor)) / size);
  const kx = horiz || uniform ? k : 1, ky = !horiz || uniform ? k : 1;
  const at = horiz ? [anchor, uniform ? b.cy : 0] : [uniform ? b.cx : 0, anchor];
  // Lock length: a path run's strip can't stretch, so pulling one way squeezes the other (taller = narrower)
  const locked = $("lock-length").checked && !uniform;
  S.items = d.orig.map((i) => {
    if (!S.selection.has(i.id)) return i;
    if (locked && i.kind === "run" && i.layout === "spacing") return lockedStretch(i, horiz ? "x" : "y", anchor, k);
    return stretchXY(i, at, kx, ky);
  });
  d.moved = true;
  d.size = [(b.x1 - b.x0) * kx, (b.y1 - b.y0) * ky];
  recompute();
  updateReadout(world);
  draw();
}

function startTransform(kind, h, pos, guide) {
  checkpoint();
  const c = h.center;
  S.drag = {
    type: guide ? `guide-${kind}` : kind, center: c, worldCenter: h.worldCenter,
    a0: Math.atan2(pos[1] - c[1], pos[0] - c[0]), d0: Math.max(1, Math.hypot(pos[0] - c[0], pos[1] - c[1])),
    orig: clone(S.items), origGuide: S.guide ? clone(S.guide) : null, moved: false,
  };
}

canvas.addEventListener("pointermove", (e) => {
  const pos = eventPos(e);
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, pos);
  const world = toWorld(...pos);
  S.cursor = world;
  updateReadout(world);
  const d = S.drag;
  if (!d) {
    updateHover(pos);
    if (S.runDraft) draw();
    return;
  }
  if (d.type === "rpan") {
    if (e.buttons & 1) d.chord = true;
    if (!d.moved && !near(pos, d.start, 4)) { d.moved = true; $("canvas-wrap").classList.add("panning"); }
    if (d.moved) {
      S.fitted = false;
      S.view.ox = d.view.ox + pos[0] - d.start[0];
      S.view.oy = d.view.oy + pos[1] - d.start[1];
      draw();
    }
    return;
  }
  if ((e.buttons & 3) === 3 && d.type !== "pan" && d.type !== "pinch") { // left + right together: pan
    if (d.orig && ["move", "stretch", "rotate", "scale"].includes(d.type)) S.items = d.orig;
    else if (d.orig && ["vertex", "handle"].includes(d.type)) replaceItem(d.orig);
    if (d.origGuide && S.guide) S.guide = { ...S.guide, ...d.origGuide };
    if (["move", "vertex", "handle", "stretch", "rotate", "scale", "guide-move", "guide-rotate", "guide-cscale", "guide-corner"].includes(d.type)) S.undo.pop();
    if (d.type === "draft-handle" && S.runDraftH) S.runDraftH[d.index] = null;
    recompute();
    S.drag = { type: "rpan", start: pos, view: { ...S.view }, moved: true, chord: true };
    $("canvas-wrap").classList.add("panning");
    return;
  }
  if (d.type === "pinch" && pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    const dd = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    S.view = { ...d.view };
    S.view.ox += mid[0] - d.mid[0];
    S.view.oy += mid[1] - d.mid[1];
    zoomAt(mid[0], mid[1], dd / d.d0);
    return;
  }
  if (d.type === "pan") {
    S.fitted = false;
    S.view.ox = d.view.ox + pos[0] - d.start[0];
    S.view.oy = d.view.oy + pos[1] - d.start[1];
    draw();
    return;
  }
  if (d.type === "box") { d.b = world; draw(); return; }
  if (d.type === "move") {
    const [dx, dy] = snapDelta(world[0] - d.start[0], world[1] - d.start[1]);
    d.moved = d.moved || dx !== 0 || dy !== 0;
    S.items = d.orig.map((i) => (S.selection.has(i.id) ? translate(i, dx, dy) : i));
    recompute();
    draw();
    return;
  }
  if (d.type === "vertex") {
    const to = snapPoint(world, { exclude: d.id });
    if (!d.moved && near(toScreen(...to), toScreen(...d.orig.points[d.index]), 0.5)) return;
    // Alt-drag: like a rope, the neighbours follow and every piece keeps its length. Otherwise just this point moves
    // (pixel runs: its LEDs re-spread between their pins; path runs: the LEDs re-flow along the new curve).
    const next = d.rope ? ropeDrag(d.orig, d.index, to)
      : { ...d.orig, points: d.orig.points.map((p, i) => (i === d.index ? to : p)) };
    replaceItem(next);
    d.moved = true;
    recompute();
    draw();
    return;
  }
  if (d.type === "handle") {
    replaceItem(setHandle(d.orig, d.index, d.side, snapPoint(world, { exclude: d.id }), { corner: e.altKey }));
    d.moved = true;
    recompute();
    draw();
    return;
  }
  if (d.type === "draft-handle") {
    if (!S.runDraft || !near(pos, d.start, 4) || d.pulled) {
      const p = S.runDraft?.[d.index];
      if (!p) return;
      const v = [r3(world[0] - p[0]), r3(world[1] - p[1])];
      d.pulled = true;
      S.runDraftH[d.index] = { in: [-v[0], -v[1]], out: v };
      draw();
    }
    return;
  }
  if (d.type === "stretch") {
    stretchMove(d, world, e.shiftKey);
    return;
  }
  if (d.type === "rotate" || d.type === "guide-rotate") {
    let ang = Math.atan2(pos[1] - d.center[1], pos[0] - d.center[0]) - d.a0;
    if (e.shiftKey) ang = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12);
    d.moved = true;
    if (d.type === "rotate") {
      S.items = d.orig.map((i) => (S.selection.has(i.id) ? rotate(i, d.worldCenter[0], d.worldCenter[1], ang) : i));
      recompute();
    } else if (d.origGuide.corners) { // a warped photo: turn its four corners about their centroid
      const [cx, cy] = d.worldCenter, c = Math.cos(ang), s = Math.sin(ang);
      S.guide.corners = d.origGuide.corners.map(([x, y]) => [r3(cx + (x - cx) * c - (y - cy) * s), r3(cy + (x - cx) * s + (y - cy) * c)]);
    } else {
      S.guide.rotation = r3(((d.origGuide.rotation || 0) + (ang * 180) / Math.PI) % 360);
    }
    renderInspector();
    draw();
    return;
  }
  if (d.type === "scale") {
    const k = Math.max(0.01, Math.hypot(pos[0] - d.center[0], pos[1] - d.center[1]) / d.d0);
    d.moved = true;
    S.items = d.orig.map((i) => (S.selection.has(i.id) ? scale(i, d.worldCenter[0], d.worldCenter[1], k) : i));
    recompute();
    renderInspector();
    draw();
    return;
  }
  if (d.type === "guide-cscale") { // Shift-drag a corner: scale about the opposite corner
    const k = Math.max(0.01, dist(d.anchor, world) / d.d0);
    const [ax, ay] = d.anchor;
    const og = d.origGuide;
    d.moved = true;
    S.guide.width = r3(Math.max(0.1, og.width * k));
    if (og.corners) {
      S.guide.corners = og.corners.map(([x, y]) => [r3(ax + (x - ax) * k), r3(ay + (y - ay) * k)]);
    } else { // the plain rectangle: its centre moves away from the anchor by the same factor
      const { cx, cy } = guideCorners(og);
      const nx = ax + (cx - ax) * k, ny = ay + (cy - ay) * k;
      const gh = og.width * (og.aspect || 1) * k;
      S.guide.x = r3(nx - S.guide.width / 2);
      S.guide.y = r3(ny - gh / 2);
    }
    renderInspector();
    draw();
    return;
  }
  if (d.type === "guide-corner") { // plain drag on a corner: perspective (the first skew turns the rectangle into corners)
    const q = d.quad.map((p) => [...p]);
    q[d.index] = [r3(d.quad[d.index][0] + world[0] - d.start[0]), r3(d.quad[d.index][1] + world[1] - d.start[1])];
    S.guide.corners = q.map((p) => p.map(r3));
    d.moved = true;
    renderInspector();
    draw();
    return;
  }
  if (d.type === "guide-move") {
    const [dx, dy] = [world[0] - d.start[0], world[1] - d.start[1]];
    S.guide.x = r3(d.orig.x + dx);
    S.guide.y = r3(d.orig.y + dy);
    if (d.origCorners) S.guide.corners = d.origCorners.map(([x, y]) => [r3(x + dx), r3(y + dy)]);
    d.moved = true;
    draw();
  }
});

function endDrag(e) {
  pointers.delete(e.pointerId);
  const d = S.drag;
  if (!d) return;
  if (d.type === "pinch" && pointers.size) return;
  S.drag = null;
  $("canvas-wrap").classList.remove("panning");
  if (d.type === "rpan") {
    if (!d.moved && !d.chord) openMenu(eventPos(e));
    return;
  }
  if (d.type === "vertex" && d.rope && !d.moved) { // Alt-click a point: remove it (a run keeps at least 2)
    const it = S.items.find((i) => i.id === d.id);
    if (it && it.points.length > 2) { replaceItem(removePoint(it, d.index)); S.vertex = null; commit(); }
    else S.undo.pop();
    return;
  }
  if (d.type === "box") {
    const x0 = Math.min(d.a[0], d.b[0]), x1 = Math.max(d.a[0], d.b[0]);
    const y0 = Math.min(d.a[1], d.b[1]), y1 = Math.max(d.a[1], d.b[1]);
    if (!d.add) S.selection.clear();
    if (x1 - x0 > 0.5 / S.view.scale || y1 - y0 > 0.5 / S.view.scale) {
      for (const item of S.items) {
        if (item.hidden) continue;
        // Window selection: an item is picked when all of it is inside the box (CAD convention)
        if (itemPath(item).every(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) S.selection.add(item.id);
      }
    }
    renderInspector();
    draw();
    return;
  }
  if (d.type === "draft-handle") { draw(); return; }
  if (["move", "vertex", "handle", "stretch", "rotate", "scale", "guide-move", "guide-rotate", "guide-cscale", "guide-corner"].includes(d.type)) {
    if (d.moved) commit();
    else S.undo.pop(); // a click without a drag isn't an edit
  }
}
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("pointerleave", () => { S.cursor = null; S.hover = null; updateReadout(null); draw(); });

canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const pos = eventPos(e);
  const px = e.deltaMode === 1 ? 16 : 1; // lines -> pixels
  if (!e.ctrlKey && !e.metaKey && (e.shiftKey || Math.abs(e.deltaX) > 0)) {
    // trackpad two-finger scroll (or shift + wheel): pan
    S.fitted = false;
    S.view.ox -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * px;
    if (!e.shiftKey) S.view.oy -= e.deltaY * px;
    draw();
    return;
  }
  // mouse wheel, or trackpad pinch (ctrl + wheel): zoom at the pointer
  zoomAt(...pos, Math.exp(-e.deltaY * px * (e.ctrlKey ? 0.01 : 0.0015)));
}, { passive: false });

canvas.addEventListener("dblclick", (e) => e.preventDefault());

function updateReadout(world) {
  const el = $("cursor-readout");
  if (!world || !S.plane) { el.textContent = ""; return; }
  let text = `${fmt(world[0])}, ${fmt(world[1])} cm`;
  if (S.drag?.type === "stretch" && S.drag.size) text += ` · ${fmt(S.drag.size[0])} × ${fmt(S.drag.size[1])} cm`;
  if (S.runDraft?.length) {
    const { points, handles } = draftShape();
    const item = draftItem(points, handles);
    const spec = draftSpec();
    text += ` · run ${fmt(pathLength(flatten(points, handles)))} cm`;
    if (item) text += `, ${item.count} LEDs from #${item.start}`;
    if (item && spec.layout === "spacing") text += ` · ${stripFit(item)}`;
  }
  el.textContent = text;
}

/** How a path run's strip fits its curve, in words: "fits", "slack 12 cm", "short by 46 cm (14 LEDs off the end)". */
function stripFit(item) {
  const L = runLength(item), need = fixedLength(item);
  const gap = L - need;
  if (Math.abs(gap) < Math.max(0.5, item.spacing / 4)) return "strip fits the path";
  if (gap > 0) return `slack ${fmt(gap)} cm`;
  const off = expandItem(item).leds.filter((l) => l.off).length;
  return `short by ${fmt(-gap)} cm (${off} LED${off === 1 ? "" : "s"} off the end)`;
}

function updateHover(pos) {
  if (S.tool !== "select") { if (S.hover) { S.hover = null; draw(); } return; }
  const hit = hitItem(...pos);
  const id = hit?.id || null;
  if (id === S.hover) return;
  S.hover = id;
  draw();
  clearTimeout(S.hoverTimer);
  if (id && $("hover-identify").checked) S.hoverTimer = setTimeout(() => identify([id]), 350);
}

// ---------- keyboard ----------

function typing(e) {
  const t = e.target;
  return t.closest?.("input, textarea, select, .CodeMirror");
}

document.addEventListener("keydown", (e) => {
  if (e.key === " " && !typing(e)) { spaceDown = true; e.preventDefault(); return; }
  if (S.menu && e.key === "Escape") { e.preventDefault(); closeMenu(); return; }
  if (typing(e) || !S.plane) return;
  if (S.nudge) { // while nudging, the arrows only nudge
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); moveNudge(e.shiftKey ? -5 : -1); return; }
    if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); moveNudge(e.shiftKey ? 5 : 1); return; }
    if (e.key === "Enter") { e.preventDefault(); commitNudge(e.shiftKey); return; }
    if (e.key === "Escape") { e.preventDefault(); endNudge(); return; }
  }
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && key === "y") { e.preventDefault(); redo(); return; }
  if (mod && key === "a") { e.preventDefault(); S.selection = new Set(S.items.filter((i) => !i.hidden).map((i) => i.id)); renderInspector(); draw(); return; }
  if (mod && key === "d") { e.preventDefault(); duplicate(); return; }
  if (mod && key === "c") { copySelection(); return; }
  if (mod && key === "v") { e.preventDefault(); paste(); return; }
  if (mod) return;
  if (e.key === "Escape") {
    if (S.runDraft) { S.runDraft = null; S.runDraftH = null; draw(); return; }
    if (S.vertex) { S.vertex = null; renderInspector(); draw(); return; }
    S.selection.clear(); renderInspector(); draw(); return;
  }
  if (e.key === "Enter" && S.runDraft) { finishRun(); return; }
  if ((e.key === "Backspace" || e.key === "Delete") && S.runDraft) {
    S.runDraft.pop();
    S.runDraftH?.pop();
    if (!S.runDraft.length) { S.runDraft = null; S.runDraftH = null; }
    draw();
    return;
  }
  if ((e.key === "Backspace" || e.key === "Delete") && S.selection.size) { e.preventDefault(); deleteSelection(); return; }
  if (e.key.startsWith("Arrow") && S.selection.size) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    nudge(dx, dy);
    return;
  }
  const tools = { v: "select", l: "led", p: "run", g: "guide" };
  if (tools[key]) { setTool(tools[key]); return; }
  if (key === "r" && S.selection.size) { reverseSelection(); return; }
  if (key === "i" && S.selection.size) {
    const runs = selected().filter((i) => i.kind === "run").map((i) => i.id);
    if (runs.length) setIndicatorMode(runs, !runs.every((id) => S.ind.has(id)));
    return;
  }
  if (key === "h" && S.selection.size) { identify([...S.selection], 5); return; }
  if (key === "0") { fitView(); return; }
  if (key === "+" || key === "=") { const r = canvas.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.25); return; }
  if (key === "-") { const r = canvas.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 0.8); }
});
document.addEventListener("keyup", (e) => { if (e.key === " ") spaceDown = false; });

// ---------- context menu (right-click) ----------

function closeMenu() {
  if (!S.menu) return;
  S.menu.remove();
  S.menu = null;
}

/** What's under the pointer, most specific first: a run point, an indicator, an LED, a run's line, or nothing. */
function menuContext(pos) {
  const world = toWorld(...pos);
  const v = hitAnyVertex(...pos);
  // the selected run's points win (they're drawn); otherwise an indicator beats the point it may sit on
  if (v && S.selection.has(v.item.id) && S.selection.size === 1) return { kind: "point", item: v.item, index: v.index, world };
  const l = hitLed(...pos);
  const marks = l?.item.kind === "run" && S.ind.has(l.item.id) ? indicatorMarks(l.item) : null;
  if (l && marks?.has(l.led.index)) return { kind: "indicator", item: l.item, led: l.led, mark: marks.get(l.led.index), world };
  if (v) return { kind: "point", item: v.item, index: v.index, world };
  if (l) return { kind: "led", item: l.item, led: l.led, world };
  const hit = hitItem(...pos);
  if (hit) return { kind: hit.kind === "run" ? "line" : "led", item: hit, world, led: hit.kind === "led" ? { index: hit.index, k: 0, x: hit.x, y: hit.y } : null };
  const sel = selected();
  return { kind: "canvas", item: sel.length === 1 ? sel[0] : null, world };
}

/** Apply a change to one run as one undoable edit. */
function editRun(item, f) {
  const cur = S.items.find((i) => i.id === item.id);
  if (!cur) return;
  const next = f(cur);
  if (!next || next === cur) return;
  if (next.error) { banner(next.error, "err", 5000); return; }
  checkpoint();
  replaceItem(next.item || next);
  commit();
}

function menuEntries(c) {
  const out = [];
  const it = c.item;
  const run = it?.kind === "run" ? it : null;
  const name = it ? S.targets.get(it.target)?.name || it.target : "";
  if (c.kind === "point") {
    const pins = isPixel(run) ? pinsOf(run) : null;
    const k = pins?.[c.index] ?? null;
    const h = run.handles?.[c.index];
    const mode = h ? h.mode || "smooth" : "straight";
    const end = c.index === 0 || c.index === run.points.length - 1;
    out.push({ head: `Point ${c.index}${k !== null ? ` · LED #${indexOfK(run, k)}` : ""} · ${name}` });
    out.push({ row: "Curve", items: [
      { label: "Smooth", on: mode === "smooth", title: "Handles stay in line, each keeps its length", run: () => editRun(run, (r) => setHandleMode(r, c.index, "smooth")) },
      { label: "Symmetric", on: mode === "symmetric", title: "Handles mirror each other exactly", run: () => editRun(run, (r) => setHandleMode(r, c.index, "symmetric")) },
      { label: "Corner", on: mode === "corner", title: "Each handle moves on its own", run: () => editRun(run, (r) => setHandleMode(r, c.index, "corner")) },
      { label: "Straight", on: mode === "straight", title: "No handles", run: () => editRun(run, (r) => clearHandles(r, c.index)) },
    ] });
    if (pins) {
      out.push({ input: { label: "Pin to LED #", type: "number", value: k === null ? "" : indexOfK(run, k), disabled: end,
        title: end ? "The ends are always the run's first and last LED" : "The LED that really sits on this point (empty: unpin)",
        apply: (v) => editRun(run, (r) => setPin(r.layout === "pixel" ? r : toPixel(r), c.index, v === "" ? null : kOfIndex(r, Number(v)))) } });
    } else {
      const d = knotDistances(run)[c.index];
      const kk = Math.round((d - (run.offset || 0)) / run.spacing);
      out.push({ label: `LED ≈ #${kk >= 0 && kk < run.count ? indexOfK(run, kk) : "–"} sits here`, disabled: true, title: "Path runs: switch to Pixel to pin LEDs to points" });
    }
    out.push({ label: "Delete point", disabled: run.points.length <= 2, run: () => editRun(run, (r) => removePoint(r, c.index)) });
    out.push({ label: "Split run here", disabled: end, run: () => splitAt(run, c.index) });
    out.push({ label: "Reverse run direction", run: () => editRun(run, (r) => ({ ...r, reverse: !r.reverse })) });
  } else if (c.kind === "indicator") {
    const m = c.mark;
    out.push({ head: `Indicator LED #${c.led.index}${m.label ? ` · ${m.label}` : ""}` });
    out.push({ label: "Nudge indicator…", title: "Arrow keys move the lit LED down/up the strand until it sits on this spot", run: () => startNudge(run, c.led.index) });
    if (m.custom >= 0) {
      out.push({ input: { label: "Color", type: "color", value: m.color,
        apply: (v) => updateIndicators(run, (ind) => { ind.custom[m.custom] = { ...ind.custom[m.custom], color: v }; }) } });
      out.push({ input: { label: "Label", type: "text", value: m.label || "",
        apply: (v) => updateIndicators(run, (ind) => { const x = { ...ind.custom[m.custom] }; if (v.trim()) x.label = v.trim(); else delete x.label; ind.custom[m.custom] = x; }) } });
    } else {
      out.push({ label: "Make it a custom indicator", title: "Its own color and label", run: () => addIndicator(run, c.led.index, m.color) });
    }
    out.push({ label: "Pin here", disabled: !isPixel(run), title: isPixel(run) ? "Add a pinned point at this LED" : "Pixel layout only", run: () => pinLedHere(run, c.led) });
    if (m.custom >= 0) out.push({ label: "Remove indicator", run: () => updateIndicators(run, (ind) => ind.custom.splice(m.custom, 1)) });
  } else if (c.kind === "led") {
    out.push({ head: `LED #${c.led.index} · ${name}` });
    if (run) {
      out.push({ label: "Add indicator", run: () => addIndicator(run, c.led.index) });
      out.push({ label: "Pin this LED here", disabled: !isPixel(run), title: isPixel(run) ? "Add a pinned point at this LED, then drag it" : "Pixel layout only", run: () => pinLedHere(run, c.led) });
    }
    out.push({ label: "Light it up", run: () => { S.lastHighlight = 0; identify([it.id], 3, [c.led.index]); } });
  } else if (c.kind === "line") {
    const seg = nearestRunSegment(run, c.world);
    out.push({ head: `Run · ${name}` });
    out.push({ label: "Add point here", run: () => editRun(run, (r) => insertPoint(r, seg.index, c.world, snapPoint(c.world, { exclude: r.id }))) });
    out.push({ label: "Add indicator at nearest LED", run: () => {
      const led = expandItem(run).leds.reduce((a, b) => (dist([a.x, a.y], c.world) <= dist([b.x, b.y], c.world) ? a : b));
      addIndicator(run, led.index);
    } });
    const curved = !!(run.handles?.[seg.index]?.out || run.handles?.[seg.index + 1]?.in);
    out.push({ label: "Straighten this segment", disabled: !curved, run: () => editRun(run, (r) => straightenSegment(r, seg.index)) });
  }
  if (run) {
    out.push({ sep: true });
    out.push({ label: "Indicator mode", on: S.ind.has(run.id), check: true, title: "I", run: () => setIndicatorMode([run.id], !S.ind.has(run.id)) });
    const every = everyOf(run);
    out.push({ row: "Every", items: [
      ...[5, 10, 20].map((n) => ({ label: String(n), on: every === n, run: () => { if (!S.ind.has(run.id)) setIndicatorMode([run.id], true); updateIndicators(run, (ind) => { ind.every = n; }); } })),
      { label: "off", on: every === 0, run: () => updateIndicators(run, (ind) => { ind.every = 0; }) },
    ], input: { type: "number", value: every, title: "Custom N", apply: (v) => updateIndicators(run, (ind) => { ind.every = Math.max(0, Math.round(Number(v) || 0)); }) } });
    out.push({ row: "Layout", items: [
      { label: "Pixel", on: isPixel(run), run: () => editRun(run, (r) => (isPixel(r) ? r : toPixel(r))) },
      { label: "Path", on: run.layout === "spacing", run: () => editRun(run, (r) => (r.layout === "spacing" ? r : toFixedSpacing(r))) },
    ] });
    if (run.layout === "spacing") {
      out.push({ row: "Match strip length", items: [
        { label: "↔", title: "Stretch sideways", run: () => matchStripLength(run, "x") },
        { label: "↕", title: "Stretch up and down", run: () => matchStripLength(run, "y") },
        { label: "Both", run: () => matchStripLength(run, "both") },
      ] });
      out.push({ label: stripFit(run), disabled: true });
    }
  }
  if (out.length) out.push({ sep: true });
  out.push({ label: "Fit view", title: "0", run: () => fitView() });
  return out;
}

function pinLedHere(run, led) {
  editRun(run, (r) => pinAtDistance(r, led.k, ledDistance(r, led.k)));
  S.selection = new Set([run.id]);
  renderInspector();
}

function splitAt(run, index) {
  const parts = splitRun(run, index, newId);
  if (!parts) { banner("Nothing to split there: one side would have no LEDs.", "err", 4000); return; }
  checkpoint();
  const at = S.items.findIndex((i) => i.id === run.id);
  S.items = [...S.items.slice(0, at), ...parts, ...S.items.slice(at + 1)];
  if (S.ind.delete(run.id)) parts.forEach((p) => S.ind.add(p.id));
  S.selection = new Set([parts[0].id]);
  S.vertex = null;
  commit();
  banner(`Split into LEDs #${Math.min(parts[0].start, parts[1].start)}… and #${Math.max(parts[0].start, parts[1].start)}…`, "ok", 3000);
}

function openMenu(pos) {
  closeMenu();
  if (!S.plane) return;
  const c = menuContext(pos);
  if (c.item && c.kind !== "canvas" && !S.selection.has(c.item.id)) { S.selection = new Set([c.item.id]); S.vertex = null; }
  if (c.kind === "point") S.vertex = { id: c.item.id, index: c.index };
  renderInspector();
  draw();
  const el = document.createElement("div");
  el.className = "pl-menu";
  el.setAttribute("role", "menu");
  const act = (f) => () => { closeMenu(); f(); };
  const button = (e) => {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", e.check ? "menuitemcheckbox" : "menuitem");
    if (e.check) b.setAttribute("aria-checked", String(!!e.on));
    b.className = e.on ? "on" : "";
    b.textContent = (e.check ? (e.on ? "✓ " : "  ") : "") + e.label;
    if (e.title) b.title = e.title;
    b.disabled = !!e.disabled || !e.run;
    if (e.run) b.addEventListener("click", act(e.run));
    return b;
  };
  const input = (spec) => {
    const inp = document.createElement("input");
    inp.type = spec.type;
    inp.value = spec.value ?? "";
    if (spec.title) inp.title = spec.title;
    if (spec.disabled) inp.disabled = true;
    if (spec.type === "number") { inp.step = "1"; inp.min = "0"; }
    const apply = () => { const v = inp.value; closeMenu(); spec.apply(v); };
    if (spec.type === "color") inp.addEventListener("change", apply);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); apply(); } if (e.key === "Escape") closeMenu(); });
    return inp;
  };
  for (const e of menuEntries(c)) {
    if (e.sep) { el.appendChild(Object.assign(document.createElement("div"), { className: "sep" })); continue; }
    if (e.head) { el.appendChild(Object.assign(document.createElement("div"), { className: "head", textContent: e.head })); continue; }
    if (e.row || e.input) {
      const row = document.createElement("div");
      row.className = "row";
      const label = e.row || e.input.label;
      if (label) row.appendChild(Object.assign(document.createElement("span"), { textContent: label }));
      for (const sub of e.items || []) row.appendChild(button(sub));
      const spec = e.row ? e.input : e.input;
      if (spec) row.appendChild(input(spec));
      el.appendChild(row);
      continue;
    }
    el.appendChild(button(e));
  }
  document.body.appendChild(el);
  const r = canvas.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = `${Math.max(4, Math.min(window.innerWidth - w - 4, r.left + pos[0] + 2))}px`;
  el.style.top = `${Math.max(4, Math.min(window.innerHeight - h - 4, r.top + pos[1] + 2))}px`;
  S.menu = el;
  el.querySelector("button:not([disabled])")?.focus({ preventScroll: true });
}

document.addEventListener("pointerdown", (e) => { if (S.menu && !S.menu.contains(e.target)) closeMenu(); }, true);
window.addEventListener("blur", closeMenu);
window.addEventListener("resize", closeMenu);

// ---------- item operations ----------

const selected = () => S.items.filter((i) => S.selection.has(i.id));

function nudge(dx, dy) {
  checkpoint();
  S.items = S.items.map((i) => (S.selection.has(i.id) ? translate(i, dx, dy) : i));
  commit();
}

function deleteSelection() {
  if (!S.selection.size) return;
  checkpoint();
  S.items = S.items.filter((i) => !S.selection.has(i.id));
  S.selection.clear();
  commit();
}

function duplicate() {
  const sel = selected();
  if (!sel.length) return;
  checkpoint();
  const off = Number($("grid-size").value) || 5;
  const copies = sel.map((i) => ({ ...translate(clone(i), off, off), id: newId() }));
  S.items.push(...copies);
  S.selection = new Set(copies.map((i) => i.id));
  commit();
}

function copySelection() {
  const sel = selected();
  if (sel.length) S.clipboard = clone(sel);
}

function paste() {
  if (!S.clipboard?.length) return;
  checkpoint();
  const off = Number($("grid-size").value) || 5;
  const copies = S.clipboard.map((i) => ({ ...translate(clone(i), off, off), id: newId() }));
  S.clipboard = clone(copies);
  S.items.push(...copies);
  S.selection = new Set(copies.map((i) => i.id));
  commit();
}

function reverseSelection() {
  checkpoint();
  S.items = S.items.map((i) => (S.selection.has(i.id) && i.kind === "run" ? { ...i, reverse: !i.reverse } : i));
  commit();
}

function explodeSelection() {
  checkpoint();
  const out = [];
  const ids = new Set();
  for (const i of S.items) {
    if (S.selection.has(i.id) && i.kind === "run") {
      const leds = explode(i, newId);
      leds.forEach((l) => ids.add(l.id));
      out.push(...leds);
    } else out.push(i);
  }
  S.items = out;
  S.selection = ids;
  commit();
}

function updateItem(id, patch) {
  checkpoint();
  S.items = S.items.map((i) => (i.id === id ? { ...i, ...patch } : i));
  commit();
}

function updateSelection(patch) {
  checkpoint();
  S.items = S.items.map((i) => (S.selection.has(i.id) ? { ...i, ...patch } : i));
  commit();
}

// ---------- identify on the real strips ----------

async function identify(itemIds, seconds = 2.5, only = null) {
  if (!S.plane || !itemIds.length) return;
  const now = Date.now();
  if (now - S.lastHighlight < 400) return;
  S.lastHighlight = now;
  try {
    // Unsaved items aren't on the server yet: send their LEDs directly. `only`: just these LED indices.
    const leds = [];
    for (const id of itemIds) {
      const item = S.items.find((i) => i.id === id);
      if (item) for (const led of expandItem(item).leds) if (!only || only.includes(led.index)) leds.push([item.target, led.index, "#ffffff"]);
    }
    if (!leds.length) return;
    // Indicators stay lit alongside; they come back on their own once the identify is over.
    await api("POST", `/planes/${encodeURIComponent(S.plane.id)}/highlight`, { leds: [...indicatorLeds(), ...leds], seconds });
    if (indicatorsLive()) { clearTimeout(identify.t); identify.t = setTimeout(() => refreshIndicators(0), seconds * 1000 + 100); }
  } catch (e) {
    banner(`Couldn't light it up: ${e.message}`, "err", 3000);
  }
}

// ---------- indicators ----------

const RGB = ["#ff0000", "#00ff00", "#0000ff"];
const DEFAULT_EVERY = 10;
const IND_SECONDS = 30; // each push lights them this long; the editor re-sends every 20 s while they're on
let indPush = null, indKeep = null, indOnStrip = false;

const everyOf = (item) => item.indicators?.every ?? DEFAULT_EVERY;

/** A run's indicators by LED index: every Nth (R, G, B in turn) and its custom ones (which win). */
function indicatorMarks(item) {
  const out = new Map();
  const every = everyOf(item);
  const lo = item.start, hi = item.start + item.count - 1;
  if (every > 0) {
    for (let i = Math.ceil(lo / every) * every; i <= hi; i += every) out.set(i, { color: RGB[(i / every) % 3], custom: -1 });
  }
  (item.indicators?.custom || []).forEach((c, idx) => out.set(c.index, { color: c.color, label: c.label, custom: idx }));
  return out;
}

const indicatorsLive = () => S.ind.size > 0 || !!S.nudge;

/** What the strips show while indicators are on: [target, index, color] for every indicator of every run in
 *  indicator mode, the nudged one moved to where it's being nudged. */
function indicatorLeds() {
  const out = [];
  for (const item of S.items) {
    if (item.kind !== "run" || item.hidden || (!S.ind.has(item.id) && S.nudge?.id !== item.id)) continue;
    const marks = S.ind.has(item.id) ? indicatorMarks(item) : new Map();
    if (S.nudge?.id === item.id) { marks.delete(S.nudge.index0); marks.set(S.nudge.index, { color: S.nudge.color }); }
    for (const [index, m] of marks) if (index >= item.start && index < item.start + item.count) out.push([item.target, index, m.color]);
  }
  return out;
}

function refreshIndicators(delay = 150) {
  clearTimeout(indPush);
  indPush = setTimeout(pushIndicators, delay);
}

async function pushIndicators() {
  if (!S.plane) return;
  const leds = indicatorLeds();
  const path = `/planes/${encodeURIComponent(S.plane.id)}/highlight`;
  try {
    if (!leds.length) {
      if (indKeep) { clearInterval(indKeep); indKeep = null; }
      if (indOnStrip) { indOnStrip = false; await api("DELETE", path); }
      return;
    }
    await api("POST", path, { leds, seconds: IND_SECONDS });
    indOnStrip = true;
    if (!indKeep) indKeep = setInterval(() => refreshIndicators(0), 20000);
  } catch (e) {
    banner(`Couldn't show the indicators: ${e.message}`, "err", 3000);
  }
}

function setIndicatorMode(ids, on) {
  for (const id of ids) on ? S.ind.add(id) : S.ind.delete(id);
  savePrefs();
  refreshIndicators(0);
  renderInspector();
  draw();
}

/** Change a run's indicator settings (saved with the run). */
function updateIndicators(item, change) {
  const ind = { every: everyOf(item), custom: [...(item.indicators?.custom || [])] };
  change(ind);
  updateItem(item.id, { indicators: ind });
  refreshIndicators();
}

function addIndicator(item, index, color = "#ffffff") {
  if (!S.ind.has(item.id)) setIndicatorMode([item.id], true);
  if ((item.indicators?.custom || []).some((c) => c.index === index)) return;
  updateIndicators(item, (ind) => ind.custom.push({ index, color }));
}

// ---------- nudge: find which real LED sits on a spot ----------

let nudgePulse = null;

function startNudge(item, index) {
  endNudge(false);
  const k0 = kOfIndex(item, index);
  const led = expandItem(item).leds.find((l) => l.index === index);
  if (!led) return;
  const mark = indicatorMarks(item).get(index);
  S.nudge = { id: item.id, index0: index, index, k0, d: ledDistance(item, k0), pos: [led.x, led.y],
              color: mark?.color || "#ffffff", custom: mark?.custom ?? -1 };
  S.selection = new Set([item.id]);
  nudgePulse = setInterval(draw, 60);
  renderNudge();
  refreshIndicators(0);
  canvas.focus();
  renderInspector();
}

function moveNudge(delta) {
  const n = S.nudge, item = S.items.find((i) => i.id === n?.id);
  if (!item) return;
  n.index = Math.max(item.start, Math.min(item.start + item.count - 1, n.index + delta));
  renderNudge();
  refreshIndicators(0);
  draw();
}

function endNudge(redraw = true) {
  if (!S.nudge) return;
  S.nudge = null;
  clearInterval(nudgePulse);
  renderNudge();
  if (redraw) { refreshIndicators(0); draw(); }
}

/** Enter: LED n.index really sits on the spot. Pixel runs pin it there; path runs shift their offset (Shift: change
 *  the spacing instead, keeping LED 0 where it is). A custom indicator follows the LED. */
function commitNudge(changeSpacing) {
  const n = S.nudge, item = S.items.find((i) => i.id === n?.id);
  if (!item) { endNudge(); return; }
  if (n.index === n.index0) { endNudge(); return; }
  const k = kOfIndex(item, n.index);
  let next;
  if (isPixel(item)) {
    const res = pinAtDistance(item, k, n.d);
    if (res.error) { banner(res.error, "err", 5000); return; }
    next = res.item;
  } else if (changeSpacing) {
    const off = item.offset || 0;
    if (k <= 0 || n.d - off <= 0) { banner("Fixing the spacing needs an LED after the strip's first one.", "err", 4000); return; }
    next = { ...item, spacing: Math.round(((n.d - off) / k) * 10000) / 10000 };
  } else {
    next = { ...item, offset: Math.round((n.d - k * item.spacing) * 1000) / 1000 };
  }
  if (n.custom >= 0 && next.indicators?.custom?.[n.custom]) {
    const custom = next.indicators.custom.map((c, i) => (i === n.custom ? { ...c, index: n.index } : c));
    next = { ...next, indicators: { ...next.indicators, custom } };
  }
  checkpoint();
  replaceItem(next);
  endNudge(false);
  commit();
  refreshIndicators(0);
  banner(isPixel(item) ? `LED #${n.index} is pinned to that spot now.` : changeSpacing ? `Spacing is ${next.spacing} cm now.` : `Offset is ${next.offset} cm now.`, "ok", 3000);
}

function renderNudge() {
  const el = $("nudge-pill");
  const n = S.nudge;
  el.hidden = !n;
  if (!n) return;
  const item = S.items.find((i) => i.id === n.id);
  const path = item && !isPixel(item);
  el.innerHTML = `Nudging <b>LED #${n.index}</b>${n.index !== n.index0 ? ` (was #${n.index0})` : ""} ·
    <span class="kbd">←</span> <span class="kbd">→</span> down / up the strand (<span class="kbd">Shift</span> 5) ·
    <span class="kbd">Enter</span> ${path ? "it's this one (moves the offset)" : "pin it here"}${path ? ` · <span class="kbd">Shift+Enter</span> fix the spacing instead` : ""} ·
    <span class="kbd">Esc</span> cancel`;
}

// ---------- inspector ----------

function field(label, html) {
  return `<label class="f"><span>${esc(label)}</span>${html}</label>`;
}
const numInput = (name, value, attrs = "") => `<input type="number" step="any" data-f="${name}" value="${esc(value)}" ${attrs}>`;

function targetOptions(current) {
  const opts = [...S.targets.values()].map((t) => `<option value="${esc(t.target)}" ${t.target === current ? "selected" : ""}>${esc(t.name)} · ${esc(t.target)}</option>`);
  if (current && !S.targets.has(current)) opts.unshift(`<option value="${esc(current)}" selected>${esc(current)} (unknown)</option>`);
  return opts.join("");
}

function renderInspector() {
  const el = $("inspector");
  if (!S.plane) { el.innerHTML = `<p class="hint">No plane open.</p>`; return; }
  const sel = selected();
  let html = "";
  if (sel.length === 1) html += itemInspector(sel[0]);
  else if (sel.length > 1) html += multiInspector(sel);
  else html += planeInspector();
  el.innerHTML = html;
  renderGuideSwitch();
}

/** The tray's Guide switch mirrors the guide's Visible flag (hidden when the plane has no photo). */
function renderGuideSwitch() {
  $("guide-switch").hidden = !S.guide;
  $("guide-on").checked = !!S.guide && S.guide.visible !== false;
}

function itemInspector(item) {
  const leds = expandItem(item);
  let html = `<section><h3>${item.kind === "run" ? "Run" : "LED"}</h3>`;
  html += field("Strip", `<select data-f="target">${targetOptions(item.target)}</select>`);
  if (item.kind === "led") {
    html += field("Index", numInput("index", item.index, 'min="0" step="1"'));
    html += `<div class="pair">${field("x", numInput("x", item.x))}${field("y", numInput("y", item.y))}</div>`;
  } else {
    const len = runLength(item);
    const fixed = item.layout === "spacing";
    const pins = fixed ? null : pinsOf(item);
    html += `<div class="pair">${field("Start #", numInput("start", item.start, 'min="0" step="1"'))}${field("Count", numInput("count", item.count, 'min="1" step="1"'))}</div>`;
    html += `<div class="f"><span>Layout</span><div class="seg seg-small" role="group" aria-label="Layout">
      <button type="button" data-layout="pixel" class="${fixed ? "" : "on"}" title="The LEDs decide: pin points to the LEDs that really sit there; the LEDs in between spread evenly">Pixel</button>
      <button type="button" data-layout="spacing" class="${fixed ? "on" : ""}" title="The curve decides: the LEDs sit a fixed spacing apart along it, however you shape it">Path</button></div></div>`;
    if (fixed) {
      html += `<div class="pair">${field("Spacing (cm)", numInput("spacing", item.spacing, 'min="0.01"'))}${field("Offset", numInput("offset", item.offset || 0))}</div>`;
      html += `<p class="hint">Path ${fmt(len)} cm · strip ${fmt(fixedLength(item))} cm · <b>${esc(stripFit(item))}</b> · LEDs #${item.start}–#${item.start + item.count - 1}</p>`;
      html += `<div class="actions"><span class="hint">Match strip length:</span>
        <button type="button" class="btn btn-small" data-match="x" title="Stretch it sideways until the path is as long as the strip">↔</button>
        <button type="button" class="btn btn-small" data-match="y" title="Stretch it up and down (deeper wiggles) until the path is as long as the strip">↕</button>
        <button type="button" class="btn btn-small" data-match="both" title="Scale it both ways until the path is as long as the strip">Both</button></div>`;
    } else {
      const pinned = pins.filter((k) => k !== null).length;
      html += `<p class="hint">Path ${fmt(len)} cm · ${fmt(item.count > 1 ? len / (item.count - 1) : 0, 2)} cm apart on average · ${pinned} pinned point${pinned === 1 ? "" : "s"} · LEDs #${item.start}–#${item.start + item.count - 1}</p>`;
    }
    html += field("Reverse", `<input type="checkbox" data-f="reverse" ${item.reverse ? "checked" : ""}>`);
    const v = S.vertex?.id === item.id && item.points[S.vertex.index] ? S.vertex.index : null;
    const last = item.points.length - 1;
    html += `<h3>Points</h3><div class="points${pins ? " with-pins" : ""}">` + item.points.map((p, i) => `<div class="pt${i === v ? " on" : ""}"><span class="idx" title="${item.handles?.[i] ? "curve point" : "corner"}">${i}${item.handles?.[i] ? "~" : ""}</span>
      <input type="number" step="any" data-pt="${i}" data-axis="0" value="${p[0]}" aria-label="point ${i} x">
      <input type="number" step="any" data-pt="${i}" data-axis="1" value="${p[1]}" aria-label="point ${i} y">
      ${pins ? `<input type="number" step="1" data-pin="${i}" value="${pins[i] === null ? "" : indexOfK(item, pins[i])}" placeholder="free" aria-label="LED pinned to point ${i}" title="${i === 0 || i === last ? "The ends are always the run's first and last LED" : "The LED that really sits on this point (empty: a plain shape point)"}" ${i === 0 || i === last ? "disabled" : ""}>` : ""}
      <button type="button" class="btn btn-ghost btn-small" data-del-pt="${i}" ${item.points.length <= 2 ? "disabled" : ""} title="Remove point">×</button></div>`).join("") + `</div>`;
    if (v !== null) {
      html += `<div class="actions"><span class="hint">Point ${v}:</span>
        <button type="button" class="btn btn-small" data-act="pt-smooth" ${item.handles?.[v] ? "disabled" : ""}>Curve</button>
        <button type="button" class="btn btn-small" data-act="pt-corner" ${item.handles?.[v] ? "" : "disabled"}>Straight</button></div>`;
    }
    html += `<p class="hint">Drag a point to move it (<span class="kbd">Alt</span>-drag: pull the run like a rope), double-click the line to add one, <span class="kbd">Alt</span>-click a point to remove it.
      Double-click a point to curve it or straighten it; drag its round handles to bend the line. Right-click anything for more.
      ${pins ? "Pinned points (diamonds) hold their LED: drag one and only the LEDs between its neighbouring pins re-spread." : "The LEDs re-flow along the curve as you shape it; stretch the box or use Match strip length when it's short or slack."}</p>`;
    html += indicatorSection(item);
  }
  html += field("Label", `<input type="text" data-f="label" value="${esc(item.label || "")}" maxlength="200">`);
  html += field("Hidden", `<input type="checkbox" data-f="hidden" ${item.hidden ? "checked" : ""}>`);
  html += `<div class="actions">
    <button type="button" class="btn btn-small" data-act="identify" title="Light it on the strip (H)">Light it up</button>
    ${item.kind === "run" ? `${item.layout === "spacing" ? `<button type="button" class="btn btn-small" data-act="fill" title="Count = as many as fit on the path">Fill count</button>` : ""}
    <button type="button" class="btn btn-small" data-act="reverse" title="R">Reverse</button>
    <button type="button" class="btn btn-small" data-act="explode" title="Turn into single LEDs">Explode</button>` : ""}
    <button type="button" class="btn btn-small" data-act="duplicate" title="Ctrl+D">Duplicate</button>
    <button type="button" class="btn btn-small btn-danger" data-act="delete" title="Delete">Delete</button></div></section>`;
  return html + warningsSection(item.id);
}

function indicatorSection(item) {
  const on = S.ind.has(item.id);
  const custom = item.indicators?.custom || [];
  let html = `<h3>Indicators</h3>
    ${field("Indicator mode", `<input type="checkbox" data-ind-on ${on ? "checked" : ""} title="Light the indicators on the canvas and on the real strip (I)">`)}
    ${field("Every Nth LED", `<input type="number" min="0" step="1" data-ind-every value="${everyOf(item)}" title="LED 0, N, 2N… light red, green, blue in turn (0: off)">`)}`;
  html += `<div class="ind-list">` + custom.map((c, i) => `<div class="ind-row">
      <input type="number" min="0" step="1" data-ind-idx="${i}" value="${c.index}" aria-label="indicator LED">
      <input type="color" data-ind-color="${i}" value="${esc(c.color)}" aria-label="indicator color">
      <input type="text" data-ind-label="${i}" value="${esc(c.label || "")}" placeholder="label" maxlength="60" aria-label="indicator label">
      <button type="button" class="btn btn-small" data-ind-nudge="${i}" title="Nudge it: arrows move the lit LED down/up the strand">Nudge</button>
      <button type="button" class="btn btn-ghost btn-small" data-ind-del="${i}" title="Remove">×</button></div>`).join("") + `</div>
    <div class="actions"><input type="number" min="0" step="1" id="ind-new" placeholder="LED #" aria-label="new indicator LED" class="ind-new">
      <button type="button" class="btn btn-small" data-act="ind-add">Add indicator</button></div>
    <p class="hint">Right-click an LED to add one there, or right-click an indicator to nudge it until the real lit LED sits on its spot.</p>`;
  return html;
}

function multiInspector(sel) {
  const leds = sel.reduce((n, i) => n + expandItem(i).leds.length, 0);
  const targets = [...new Set(sel.map((i) => i.target))];
  const b = bounds(sel);
  return `<section><h3>${sel.length} items</h3><p class="hint">${leds} LEDs on ${targets.length} strip${targets.length > 1 ? "s" : ""}${b ? ` · ${fmt(b.x1 - b.x0)} × ${fmt(b.y1 - b.y0)} cm` : ""}</p>
    ${field("Strip", `<select data-multi="target">${targets.length > 1 ? `<option value="">(mixed)</option>` : ""}${targetOptions(targets.length === 1 ? targets[0] : "")}</select>`)}
    <div class="actions">
      <button type="button" class="btn btn-small" data-act="identify">Light them up</button>
      <button type="button" class="btn btn-small" data-act="reverse">Reverse runs</button>
      <button type="button" class="btn btn-small" data-act="explode">Explode runs</button>
      <button type="button" class="btn btn-small" data-act="duplicate">Duplicate</button>
      <button type="button" class="btn btn-small btn-danger" data-act="delete">Delete</button></div>
    <p class="hint">Drag the box to move, the round knob to rotate (<span class="kbd">Shift</span>: 15° steps), the corner square to scale,
      an edge square to stretch that way (<span class="kbd">Shift</span>: both ways). Path runs keep their spacing, so their LEDs re-flow;
      with <b>Lock length</b> on, stretching one way squeezes the other so the path stays as long as the strip.</p></section>`;
}

function planeInspector() {
  const p = S.plane;
  let html = `<section><h3>Plane</h3>
    ${field("Name", `<input type="text" data-plane="name" value="${esc(p.name)}" maxlength="100">`)}
    <div class="pair">${field("Width", `<input type="number" step="any" min="1" data-plane="width" value="${p.width}">`)}${field("Height", `<input type="number" step="any" min="1" data-plane="height" value="${p.height}">`)}</div>
    <p class="hint">cm. Patterns get x, y from 0 to 1 (y down) and p.width / p.height in cm.</p></section>`;
  html += `<section><h3>Guide photo</h3>`;
  if (S.guide) {
    const g = S.guide;
    html += `<label class="f"><span>Opacity</span><input type="range" min="0" max="1" step="0.05" data-guide="opacity" value="${g.opacity ?? 0.6}"></label>
      <div class="pair">${field("x", `<input type="number" step="any" data-guide="x" value="${g.x}">`)}${field("y", `<input type="number" step="any" data-guide="y" value="${g.y}">`)}</div>
      <div class="pair">${field("Width", `<input type="number" step="any" min="0.1" data-guide="width" value="${g.width}">`)}${field("Rotate", `<input type="number" step="any" data-guide="rotation" value="${g.rotation || 0}">`)}</div>
      <div class="pair">${field("Locked", `<input type="checkbox" data-guide="locked" ${g.locked ? "checked" : ""}>`)}${field("Visible", `<input type="checkbox" data-guide="visible" ${g.visible !== false ? "checked" : ""}>`)}</div>
      <p class="hint">${g.pixel_width ? `${g.pixel_width}×${g.pixel_height} px. ` : ""}Guide tool (<span class="kbd">G</span>): drag a corner to skew it and take the perspective out,
        <span class="kbd">Shift</span>-drag a corner to scale, drag the photo to move it, the round knob to rotate.${g.corners ? " Perspective is on." : ""}</p>
      <div class="actions"><button type="button" class="btn btn-small" data-act="guide-upload">Replace…</button>
      <button type="button" class="btn btn-small" data-act="guide-fit" title="${g.corners ? "Pin the photo's four corners to the plane's corners" : "Photo at 0, 0, as wide as the plane"}">Fit to plane</button>
      ${g.corners ? `<button type="button" class="btn btn-small" data-act="guide-unwarp" title="Back to the plain rectangle (x, y, width, rotate)">Reset perspective</button>` : ""}
      <button type="button" class="btn btn-small btn-danger" data-act="guide-delete">Remove</button></div>`;
  } else {
    html += `<p class="hint">A photo of the wall to trace over (JPEG, PNG or WebP, under 25 MB).</p>
      <div class="actions"><button type="button" class="btn btn-small" data-act="guide-upload">Upload photo…</button></div>`;
  }
  html += `</section>`;
  html += coverageSection();
  html += warningsSection(null);
  html += `<section><h3>History</h3><div class="actions"><button type="button" class="btn btn-small" data-act="history">Revisions…</button></div><div id="history-list"></div></section>`;
  html += `<section><h3>Keys</h3><p class="hint"><span class="kbd">V</span> select · <span class="kbd">L</span> LED · <span class="kbd">P</span> run · <span class="kbd">G</span> guide ·
    <span class="kbd">Space</span>-drag, middle-drag, right-drag or left+right drag to pan · right-click for the menu · wheel to zoom · <span class="kbd">0</span> fit · arrows nudge 1 cm (<span class="kbd">Shift</span> 10) ·
    <span class="kbd">Ctrl+D</span> duplicate · <span class="kbd">R</span> reverse · <span class="kbd">H</span> light up · <span class="kbd">I</span> indicators · <span class="kbd">Ctrl+Z</span> undo ·
    Guide tool: drag a corner to skew, <span class="kbd">Shift</span>-drag a corner to scale</p></section>`;
  html += `<section><div class="actions"><button type="button" class="btn btn-small btn-danger" data-act="plane-delete">Delete plane…</button></div></section>`;
  return html;
}

function coverageSection() {
  const cov = S.map?.coverage || {};
  const rows = Object.entries(cov).map(([t, c]) => {
    const info = S.targets.get(t);
    return `<tr><td>${esc(info?.name || t)}</td><td class="mono">${c.mapped}${c.total != null ? ` / ${c.total}` : ""}</td></tr>`;
  });
  return `<section><h3>Coverage</h3>${rows.length ? `<table>${rows.join("")}</table>` : `<p class="hint">No LEDs mapped yet. Pick a strip, then use the LED or Run tool.</p>`}</section>`;
}

function warningsSection(itemId) {
  const all = S.map?.warnings || [];
  const list = itemId ? all.filter((w) => w.item === itemId || w.items?.includes(itemId)) : all;
  if (itemId && !list.length) return "";
  const items = list.slice(0, 30).map((w) => `<li data-warn-items="${esc((w.items || [w.item]).join(","))}">${esc(w.message)}</li>`);
  if (!itemId && !list.length) items.push(`<li class="ok">No problems found.</li>`);
  return `<section><h3>Checks</h3><ul class="warnings">${items.join("")}</ul>${list.length > 30 ? `<p class="hint">…and ${list.length - 30} more</p>` : ""}</section>`;
}

$("inspector").addEventListener("change", (e) => {
  const t = e.target;
  const item = selected().length === 1 ? selected()[0] : null;
  if (t.dataset.f && item) {
    let v = t.type === "checkbox" ? t.checked : t.type === "number" ? Number(t.value) : t.value;
    if (t.type === "number" && !Number.isFinite(v)) { renderInspector(); return; }
    if (["index", "start", "count"].includes(t.dataset.f)) v = Math.max(t.dataset.f === "count" ? 1 : 0, Math.round(v));
    if (t.dataset.f === "label" && !v) v = undefined;
    if (t.dataset.f === "hidden" && v) S.selection.delete(item.id);
    if (t.dataset.f === "spacing" && !(v >= 0.01)) { renderInspector(); return; }
    if (item.kind === "run" && t.dataset.f === "count") { // pixel runs: pins past the new end become shape points
      checkpoint();
      replaceItem(fixPins({ ...item, count: v }));
      commit();
      refreshIndicators();
      return;
    }
    updateItem(item.id, { [t.dataset.f]: v });
    if (t.dataset.f === "target") S.activeTarget = v;
    return;
  }
  if (t.dataset.pt !== undefined && item) {
    const v = Number(t.value);
    if (!Number.isFinite(v)) { renderInspector(); return; }
    checkpoint();
    const i = Number(t.dataset.pt);
    const to = [...item.points[i]];
    to[Number(t.dataset.axis)] = r3(v);
    replaceItem({ ...item, points: item.points.map((p, j) => (j === i ? to : p)) });
    commit();
    return;
  }
  if (t.dataset.pin !== undefined && item) {
    const raw = t.value.trim();
    const res = setPin(isPixel(item) && item.layout !== "pixel" ? toPixel(item) : item, Number(t.dataset.pin), raw === "" ? null : kOfIndex(item, Number(raw)));
    if (res.error || (raw !== "" && !Number.isFinite(Number(raw)))) { banner(res.error || "That's not an LED number.", "err", 4000); renderInspector(); return; }
    checkpoint();
    replaceItem(res.item);
    commit();
    return;
  }
  if (item && t.dataset.indEvery !== undefined) {
    const n = Math.max(0, Math.round(Number(t.value) || 0));
    updateIndicators(item, (ind) => { ind.every = n; });
    return;
  }
  if (item && (t.dataset.indIdx !== undefined || t.dataset.indColor !== undefined || t.dataset.indLabel !== undefined)) {
    const i = Number(t.dataset.indIdx ?? t.dataset.indColor ?? t.dataset.indLabel);
    updateIndicators(item, (ind) => {
      const c = { ...ind.custom[i] };
      if (t.dataset.indIdx !== undefined) c.index = Math.max(0, Math.round(Number(t.value) || 0));
      if (t.dataset.indColor !== undefined) c.color = t.value;
      if (t.dataset.indLabel !== undefined) { if (t.value.trim()) c.label = t.value.trim(); else delete c.label; }
      ind.custom[i] = c;
    });
    return;
  }
  if (item && t.dataset.indOn !== undefined) { setIndicatorMode([item.id], t.checked); return; }
  if (t.dataset.multi === "target" && t.value) { updateSelection({ target: t.value }); return; }
  if (t.dataset.plane) { savePlaneField(t.dataset.plane, t.type === "number" ? Number(t.value) : t.value.trim()); return; }
  if (t.dataset.guide && S.guide) {
    const key = t.dataset.guide;
    const v = t.type === "checkbox" ? t.checked : Number(t.value);
    if (t.type !== "checkbox" && !Number.isFinite(v)) { renderInspector(); return; }
    if (key === "width" && !(v >= 0.1)) { renderInspector(); return; }
    checkpoint();
    const g = S.guide;
    if (g.corners && ["x", "y", "width", "rotation"].includes(key)) {
      // A warped photo: the fields move, scale and turn its four corners (x, y about the TL corner's old spot).
      const [cx, cy] = centroid(g.corners);
      if (key === "x" || key === "y") {
        const dx = key === "x" ? v - g.x : 0, dy = key === "y" ? v - g.y : 0;
        g.corners = g.corners.map(([x, y]) => [r3(x + dx), r3(y + dy)]);
      } else if (key === "width") {
        const k = v / (g.width || v);
        g.corners = g.corners.map(([x, y]) => [r3(cx + (x - cx) * k), r3(cy + (y - cy) * k)]);
      } else {
        const a = ((v - (g.rotation || 0)) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
        g.corners = g.corners.map(([x, y]) => [r3(cx + (x - cx) * c - (y - cy) * s), r3(cy + (x - cx) * s + (y - cy) * c)]);
      }
    }
    g[key] = v;
    commit();
  }
});

$("inspector").addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset.guide === "opacity" && S.guide) { S.guide.opacity = Number(t.value); draw(); }
});

$("inspector").addEventListener("click", async (e) => {
  const warn = e.target.closest("[data-warn-items]");
  if (warn) {
    const ids = warn.dataset.warnItems.split(",").filter((id) => S.items.some((i) => i.id === id));
    if (ids.length) { S.selection = new Set(ids); setTool("select"); }
    return;
  }
  const delPt = e.target.closest("[data-del-pt]");
  if (delPt) {
    const item = selected()[0];
    if (item?.points.length > 2) { checkpoint(); replaceItem(removePoint(item, Number(delPt.dataset.delPt))); S.vertex = null; commit(); }
    return;
  }
  const lay = e.target.closest("[data-layout]");
  if (lay) {
    const item = selected()[0];
    if (!item || item.kind !== "run" || item.layout === lay.dataset.layout) return;
    const want = lay.dataset.layout;
    if (want === "pixel" ? isPixel(item) : item.layout === "spacing") return;
    checkpoint();
    // Both ways keep the LEDs where they are: Pixel -> Path takes today's average spacing; Path -> Pixel trims the
    // curve to the strip (or extends it straight) and pins its ends.
    replaceItem(want === "spacing" ? toFixedSpacing(item) : toPixel(item));
    commit();
    return;
  }
  const match = e.target.closest("[data-match]");
  if (match) { matchStripLength(selected()[0], match.dataset.match); return; }
  const indDel = e.target.closest("[data-ind-del]");
  if (indDel) { const it = selected()[0]; updateIndicators(it, (ind) => ind.custom.splice(Number(indDel.dataset.indDel), 1)); return; }
  const indNudge = e.target.closest("[data-ind-nudge]");
  if (indNudge) {
    const it = selected()[0], c = it.indicators?.custom?.[Number(indNudge.dataset.indNudge)];
    if (c) { if (!S.ind.has(it.id)) setIndicatorMode([it.id], true); startNudge(it, c.index); }
    return;
  }
  const rev = e.target.closest("[data-restore]");
  if (rev) { restoreRevision(Number(rev.dataset.restore)); return; }
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  const sel = selected();
  switch (act) {
    case "identify": identify(sel.map((i) => i.id), 5); break;
    case "ind-add": {
      const it = sel[0], v = Math.round(Number($("ind-new")?.value));
      if (!it || !Number.isFinite(v) || $("ind-new").value === "") break;
      if (v < it.start || v >= it.start + it.count) { banner(`This run has LEDs #${it.start}–#${it.start + it.count - 1}.`, "err", 3000); break; }
      addIndicator(it, v);
      break;
    }
    case "fill": {
      const it = sel[0];
      updateItem(it.id, { count: fitCount(runLength(it), it.spacing, Math.max(0, it.offset || 0)) });
      break;
    }
    case "pt-smooth":
    case "pt-corner": {
      const it = sel[0];
      if (!it || S.vertex?.id !== it.id) break;
      checkpoint();
      replaceItem(act === "pt-smooth" ? smoothHandles(it, S.vertex.index) : clearHandles(it, S.vertex.index));
      commit();
      break;
    }
    case "reverse": reverseSelection(); break;
    case "explode": explodeSelection(); break;
    case "duplicate": duplicate(); break;
    case "delete": deleteSelection(); break;
    case "guide-upload": $("guide-file").click(); break;
    case "guide-fit":
      checkpoint();
      if (S.guide.corners) { // a warped photo: pin its corners to the plane's (the perspective comes out)
        const { width: W, height: H } = S.plane;
        S.guide.corners = [[0, 0], [W, 0], [W, H], [0, H]];
      } else Object.assign(S.guide, { x: 0, y: 0, width: S.plane.width, rotation: 0 });
      commit();
      break;
    case "guide-unwarp":
      checkpoint();
      delete S.guide.corners;
      commit();
      break;
    case "guide-delete":
      if (!confirm("Remove the guide photo?")) break;
      try { applyPlane(await api("DELETE", `/planes/${encodeURIComponent(S.plane.id)}/guide`)); } catch (err) { banner(err.message); }
      break;
    case "history": showHistory(); break;
    case "plane-delete": deletePlane(); break;
  }
});

function matchStripLength(item, axis) {
  if (!item || item.layout !== "spacing") return;
  const next = matchLength(item, axis);
  if (!next) {
    banner(axis === "both" ? "Couldn't match the strip length." : `Stretching ${axis === "x" ? "sideways" : "up and down"} can't make this path ${fmt(fixedLength(item))} cm long: try the other way.`, "err", 5000);
    return;
  }
  checkpoint();
  replaceItem(next);
  commit();
  banner(`Path is ${fmt(runLength(next))} cm now, as long as the strip.`, "ok", 3000);
}

async function savePlaneField(key, value) {
  if ((key === "width" || key === "height") && !(value >= 1)) { renderInspector(); return; }
  if (key === "name" && !value) { renderInspector(); return; }
  await flushSave();
  try {
    const plane = await api("PATCH", `/planes/${encodeURIComponent(S.plane.id)}`, { [key]: value, rev: S.plane.rev });
    S.plane = plane;
    updateListEntry();
    renderInspector();
    draw();
    refreshMap();
  } catch (e) {
    banner(e.message);
  }
}

async function flushSave() {
  if (S.dirty) { clearTimeout(S.saveTimer); await save(); }
  while (S.saving) await new Promise((r) => setTimeout(r, 50));
}

async function showHistory() {
  try {
    const res = await api("GET", `/planes/${encodeURIComponent(S.plane.id)}/history`);
    const box = $("history-list");
    if (!box) return;
    box.innerHTML = `<table>${res.history.slice(0, 25).map((h) => `<tr><td class="mono">rev ${h.rev}</td>
      <td>${new Date(h.updated * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
      <td>${h.items} items</td><td>${h.rev === S.plane.rev ? "current" : `<button type="button" class="btn btn-small" data-restore="${h.rev}">Restore</button>`}</td></tr>`).join("")}</table>`;
  } catch (e) {
    banner(e.message);
  }
}

async function restoreRevision(rev) {
  await flushSave();
  try {
    const plane = await api("POST", `/planes/${encodeURIComponent(S.plane.id)}/history/${rev}/restore`);
    checkpoint();
    applyPlane(plane);
    refreshMap();
    banner(`Restored revision ${rev}.`, "ok", 3000);
  } catch (e) {
    banner(e.message);
  }
}

async function deletePlane() {
  if (!confirm(`Delete plane "${S.plane.name}"? (Its revisions stay on disk.)`)) return;
  try {
    await stopTest(true);
    await api("DELETE", `/planes/${encodeURIComponent(S.plane.id)}`);
    S.plane = null;
    S.items = [];
    history.replaceState(null, "", "#");
    await loadPlanes();
    if (S.planes[0]) openPlane(S.planes[0].id);
    else { renderInspector(); draw(); }
  } catch (e) {
    banner(e.message);
  }
}

// ---------- guide upload ----------

$("guide-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !S.plane) return;
  if (file.size > 25 * 1024 * 1024) { banner("That photo is over 25 MB."); return; }
  setSaveStatus("uploading photo…");
  try {
    await flushSave();
    const plane = await api("PUT", `/planes/${encodeURIComponent(S.plane.id)}/guide`, undefined, file);
    applyPlane(plane);
    setSaveStatus(`saved · rev ${plane.rev}`);
    setTool("guide");
  } catch (err) {
    banner(`Upload failed: ${err.message}`);
    setSaveStatus("");
  }
});

// ---------- new plane ----------

function showNewPlane(open) {
  $("new-plane-form").hidden = !open;
  $("new-plane-btn").setAttribute("aria-expanded", String(open));
  if (open) $("np-name").focus();
}
$("new-plane-btn").addEventListener("click", () => showNewPlane($("new-plane-form").hidden));
$("np-cancel").addEventListener("click", () => showNewPlane(false));
// The popover closes on Escape or a click anywhere else (while there's a plane to go back to).
$("new-plane-form").addEventListener("keydown", (e) => { if (e.key === "Escape" && S.planes.length) { e.stopPropagation(); showNewPlane(false); } });
document.addEventListener("pointerdown", (e) => {
  if ($("new-plane-form").hidden || !S.planes.length || e.target.closest?.(".pl-new-wrap")) return;
  showNewPlane(false);
});
$("new-plane-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const plane = await api("POST", "/planes", {
      name: $("np-name").value.trim(), width: Number($("np-width").value), height: Number($("np-height").value),
      shader: { source: EXAMPLES["x sweep"], params: {} },
    });
    showNewPlane(false);
    $("np-name").value = "";
    await loadPlanes();
    openPlane(plane.id);
  } catch (err) {
    banner(err.message);
  }
});

$("plane-select").addEventListener("change", (e) => {
  const id = e.target.value;
  if (id && id !== S.plane?.id) flushSave().then(() => openPlane(id));
});

// ---------- toolbar ----------

$("tools").addEventListener("click", (e) => { const b = e.target.closest("[data-tool]"); if (b) setTool(b.dataset.tool); });
$("active-target").addEventListener("change", (e) => {
  S.activeTarget = e.target.value;
  $("next-index").value = nextIndex(S.items, S.activeTarget);
  savePrefs();
});
for (const id of ["grid-size", "snap", "run-spacing", "run-layout", "lock-length"]) $(id).addEventListener("change", () => { savePrefs(); draw(); });
$("undo-btn").addEventListener("click", undo);
$("redo-btn").addEventListener("click", redo);
$("fit-btn").addEventListener("click", fitView);

// ---------- shader: editor, preview (wasmoon), plane test ----------

let editor = null;
let lua = null;
let shaderSaveTimer = null;
let testPushTimer = null;
let heartbeatTimer = null;

function initEditor() {
  editor = CodeMirror($("editor"), {
    mode: "lua", lineNumbers: true, matchBrackets: true, indentUnit: 2, tabSize: 2, value: "",
    extraKeys: { Tab: (cm) => cm.execCommand("indentMore"), "Shift-Tab": (cm) => cm.execCommand("indentLess") },
  });
  editor.on("change", () => {
    compilePreview();
    clearTimeout(shaderSaveTimer);
    shaderSaveTimer = setTimeout(saveShader, 1000);
    if (S.test && !S.loadingShader) { clearTimeout(testPushTimer); testPushTimer = setTimeout(() => S.preview.ok && sendTest(), 600); }
  });
  const sel = $("example-select");
  sel.innerHTML += Object.keys(EXAMPLES).map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join("");
  sel.addEventListener("change", () => {
    if (!sel.value) return;
    if (editor.getValue().trim() && !confirm("Replace the code with this example?")) { sel.value = ""; return; }
    S.preview.values = {};
    editor.setValue(EXAMPLES[sel.value]);
    sel.value = "";
  });
}

// ---------- shader <-> library ----------

let libraryPlanes = []; // library patterns that define plane()
let shaderFrom = ""; // the library pattern the drawer's code came from (the default name for Save to library)

async function loadLibraryList() {
  try {
    const res = await api("GET", "/patterns");
    libraryPlanes = res.patterns.filter((p) => p.kind === "plane" || p.kind === "both").map((p) => p.name);
  } catch { return; }
  const sel = $("library-select");
  sel.innerHTML = `<option value="">${libraryPlanes.length ? "Load from library…" : "No plane patterns in the library yet"}</option>`
    + libraryPlanes.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
}

$("library-select").addEventListener("change", async (e) => {
  const name = e.target.value;
  e.target.value = "";
  if (!name || !editor) return;
  if (editor.getValue().trim() && !confirm(`Replace the drawer's code with ${name} from the library?`)) return;
  try {
    const p = await api("GET", `/patterns/${encodeURIComponent(name)}`);
    S.preview.values = {};
    editor.setValue(p.source);
    shaderFrom = name;
    banner(`Loaded ${name}. Edits stay in this plane's scratch copy until you Save to library.`, "ok", 3500);
  } catch (err) {
    banner(`Couldn't load ${name}: ${err.message}`);
  }
});

$("lib-save-btn").addEventListener("click", async () => {
  if (!editor || !S.preview.ok) { banner("Fix the shader first: it doesn't compile."); return; }
  const first = (editor.getValue().split("\n").find((l) => l.trim().startsWith("--")) || "").replace(/^\s*-+\s*/, "");
  const guess = shaderFrom || first.toLowerCase().match(/[a-z0-9]+/g)?.slice(0, 2).join("-") || `${S.plane?.id || "plane"}-pattern`;
  const name = (prompt("Save to the library as (lowercase letters, digits, - and _):", guess) || "").trim();
  if (!name) return;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) { banner("Pattern names use lowercase letters, digits, - and _."); return; }
  try {
    const existing = await api("GET", "/patterns").then((r) => r.patterns.find((p) => p.name === name)).catch(() => null);
    if (existing && !confirm(`A pattern named ${name} exists. Replace it?`)) return;
    await api("PUT", `/patterns/${encodeURIComponent(name)}`, { source: editor.getValue() });
    shaderFrom = name;
    banner(`Saved ${name} to the library: it's on the Lights page now, ready for the deck and scenes.`, "ok", 4000);
    loadLibraryList();
  } catch (err) {
    banner(`Not saved: ${err.message}`);
  }
});

function loadShader() {
  if (!editor || !S.plane) return;
  const sh = S.plane.shader || { source: "", params: {} };
  S.preview.values = { ...(sh.params || {}) };
  S.loadingShader = true;
  editor.setValue(sh.source || EXAMPLES["x sweep"]);
  S.loadingShader = false;
  editor.clearHistory();
  compilePreview();
}

async function saveShader() {
  if (!S.plane || S.loadingShader) return;
  const shader = { source: editor.getValue(), params: S.preview.values };
  const cur = S.plane.shader || {};
  if (cur.source === shader.source && JSON.stringify(cur.params || {}) === JSON.stringify(shader.params)) return;
  await flushSave();
  try {
    S.plane = await api("PATCH", `/planes/${encodeURIComponent(S.plane.id)}`, { shader, rev: S.plane.rev });
  } catch (e) {
    if (e.status === 409) { clearTimeout(shaderSaveTimer); shaderSaveTimer = setTimeout(saveShader, 500); await poll(); }
  }
}

async function initPreview() {
  const factory = new LuaFactory(WASM_URL);
  lua = await factory.createEngine();
  const runtime = await (await fetch(`${API}/runtime.lua`)).text();
  lua.global.set("RUNTIME_SRC", runtime);
  await lua.doString(`
    RT = assert(load(RUNTIME_SRC, "=runtime"))()
    local env, p
    local values = {}
    local chans = {} -- { {count, xs, ys, strip}, ... } in pv_set order
    local W, H = 100, 100
    function pv_compile(src)
      local e, err = RT.compile(src)
      if not e then env = nil; return tostring(err) end
      local ok, pp = pcall(RT.params, e, values)
      if not ok then env = nil; return "params: " .. tostring(pp) end
      env, p = e, pp
      return ""
    end
    function pv_clear_params() values = {}; if env then p = RT.params(env, values) end end
    function pv_param(k, v) values[k] = v; if env then p = RT.params(env, values) end end
    -- spec: one line per channel: "count|n,x,y;n,x,y;..."
    function pv_set(spec, w, h)
      W, H = w, h
      chans = {}
      for line in spec:gmatch("[^\\n]+") do
        local count, rest = line:match("^(%d+)|(.*)$")
        count = tonumber(count)
        local xs, ys = {}, {}
        for i = 1, count do xs[i] = false; ys[i] = false end
        for n, x, y in rest:gmatch("(%d+),([%d%.e%-]+),([%d%.e%-]+)") do
          n = tonumber(n)
          if n < count then xs[n + 1] = tonumber(x); ys[n + 1] = tonumber(y) end
        end
        chans[#chans + 1] = { count = count, xs = xs, ys = ys }
      end
    end
    function pv_render(t)
      if not env then return "" end
      local out = {}
      for i, c in ipairs(chans) do
        p.strip, p.strips, p.width, p.height = i - 1, #chans, W, H
        local ok, data = RT.render_plane_hex(env, c.count, c.xs, c.ys, t, p, false, false)
        if not ok then return "!" .. tostring(data) end
        out[i] = data
      end
      return table.concat(out, "|")
    end
    -- The square: plane() on an N x N grid of cell centres (x, y in 0..1, n = 0), one hex string, row by row.
    local sq = { n = 0 }
    function pv_square(n, t)
      if not env or type(env.plane) ~= "function" then return "" end
      if sq.n ~= n then
        sq = { n = n, xs = {}, ys = {} }
        for j = 0, n - 1 do for i = 0, n - 1 do
          sq.xs[#sq.xs + 1] = (i + 0.5) / n; sq.ys[#sq.ys + 1] = (j + 0.5) / n
        end end
      end
      local orig = env.plane
      env.plane = function(x, y, tt, pp, _) return orig(x, y, tt, pp, 0) end
      p.strip, p.strips, p.width, p.height = 0, 1, W, H
      local ok, data = RT.render_plane_hex(env, n * n, sq.xs, sq.ys, t, p, false, false)
      env.plane = orig
      if not ok then return "!" .. tostring(data) end
      return data
    end
    -- For the AI prompt: "" when the code compiles, has plane() and renders with its default params, else the error.
    function pv_check(src, t)
      local e, err = RT.compile(src)
      if not e then return tostring(err) end
      if type(e.plane) ~= "function" then return "the code has no plane(x, y, t, p, n) function" end
      local ok, pp = pcall(RT.params, e, {})
      if not ok then return "params: " .. tostring(pp) end
      pp.strip, pp.strips, pp.width, pp.height = 0, 1, W, H
      local xs, ys = { 0, 0.5, 1, 0.25, 0.9 }, { 0, 0.5, 1, 0.75, 0.1 }
      for i = 1, 3 do
        local ok2, data = RT.render_plane_hex(e, #xs, xs, ys, t + i * 7.3, pp, false, false)
        if not ok2 then return tostring(data) end
      end
      return ""
    end
    function pv_schema()
      if not env then return "{}" end
      local function json(v)
        local ty = type(v)
        if ty == "table" then
          local o = {}
          if #v > 0 then for i, x in ipairs(v) do o[i] = json(x) end return "[" .. table.concat(o, ",") .. "]" end
          for k, x in pairs(v) do o[#o + 1] = json(tostring(k)) .. ":" .. json(x) end
          return "{" .. table.concat(o, ",") .. "}"
        elseif ty == "string" then return '"' .. (v:gsub('[%c"\\\\]', function(c) return string.format('\\\\u%04x', c:byte()) end)) .. '"'
        elseif ty == "number" or ty == "boolean" then return tostring(v) end
        return "null"
      end
      return json(RT.schema(env))
    end
  `);
  S.preview.compile = lua.global.get("pv_compile");
  S.preview.clearParams = lua.global.get("pv_clear_params");
  S.preview.setParam = lua.global.get("pv_param");
  S.preview.set = lua.global.get("pv_set");
  S.preview.render = lua.global.get("pv_render");
  S.preview.schemaFn = lua.global.get("pv_schema");
  S.preview.square = lua.global.get("pv_square");
  S.preview.check = lua.global.get("pv_check");
  S.preview.ready = true;
  pushPreviewCoords();
  compilePreview();
  requestAnimationFrame(previewLoop);
}

/** Channels the preview renders, in order: [{target, count}] (count from lightd, or one past the highest mapped). */
let previewChannels = [];
function pushPreviewCoords() {
  if (!S.preview.ready || !S.plane) return;
  const byTarget = new Map();
  for (const led of S.resolved.leds.values()) {
    if (!byTarget.has(led.target)) byTarget.set(led.target, []);
    byTarget.get(led.target).push(led);
  }
  previewChannels = [];
  const lines = [];
  for (const [target, leds] of [...byTarget.entries()].sort()) {
    const count = S.targets.get(target)?.length ?? Math.max(...leds.map((l) => l.index)) + 1;
    previewChannels.push({ target, count });
    lines.push(`${count}|` + leds.map((l) => `${l.index},${(l.x / S.plane.width).toFixed(5)},${(l.y / S.plane.height).toFixed(5)}`).join(";"));
  }
  S.preview.set(lines.join("\n"), S.plane.width, S.plane.height);
}

function compilePreview() {
  if (!S.preview.ready || !editor) return;
  const err = S.preview.compile(editor.getValue());
  S.preview.ok = !err;
  showShaderError(err || null);
  if (!err) {
    try { S.preview.schema = JSON.parse(S.preview.schemaFn() || "{}"); } catch { S.preview.schema = {}; }
    const reserved = ["width", "height", "strip", "strips"].filter((k) => k in S.preview.schema);
    if (reserved.length) showShaderError(`Heads up: p.${reserved.join(", p.")} ${reserved.length > 1 ? "are" : "is"} set by the plane (size in cm / strip number), so a param with that name is ignored. Rename it.`);
    pushParams();
    renderParams();
  }
  draw();
}

function pushParams() {
  S.preview.clearParams();
  for (const [k, v] of Object.entries(S.preview.values)) {
    if (v === null || v === undefined) continue;
    S.preview.setParam(k, v);
  }
}

let errorMark = null;
function showShaderError(message) {
  if (errorMark !== null) { editor.removeLineClass(errorMark, "background", "error-line"); errorMark = null; }
  const box = $("shader-error");
  box.hidden = !message;
  box.textContent = message || "";
  const m = message && /^pattern:(\d+):/.exec(message);
  if (m) errorMark = editor.addLineClass(Number(m[1]) - 1, "background", "error-line");
}

function renderParams() {
  const box = $("shader-params");
  const entries = Object.entries(S.preview.schema).filter(([, s]) => s.type !== "api").sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) { box.innerHTML = `<p class="muted small">No params. Add a <code>params = {...}</code> table for sliders.</p>`; return; }
  box.innerHTML = entries.map(([name, s]) => {
    const v = S.preview.values[name] ?? s.default;
    const label = esc(s.label || name);
    if (s.type === "number") {
      const min = s.min ?? 0, max = s.max ?? Math.max(1, (Number(s.default) || 1) * 2), step = s.step ?? (max - min) / 200;
      return `<label>${label}<span class="prow"><input type="range" data-param="${esc(name)}" min="${min}" max="${max}" step="${step}" value="${v}">
        <input type="number" step="any" data-param="${esc(name)}" value="${v}"></span></label>`;
    }
    if (s.type === "boolean") return `<label class="prow"><input type="checkbox" data-param="${esc(name)}" ${v ? "checked" : ""}> ${label}</label>`;
    if (s.type === "color") return `<label>${label}<input type="color" data-param="${esc(name)}" value="${esc(typeof v === "string" ? v : s.default)}"></label>`;
    if (s.type === "choice") return `<label>${label}<select data-param="${esc(name)}">${(s.options || []).map((o) => `<option ${o === v ? "selected" : ""}>${esc(o)}</option>`).join("")}</select></label>`;
    return `<label>${label}<input type="text" data-param="${esc(name)}" value="${esc(v ?? "")}"></label>`;
  }).join("");
}

$("shader-params").addEventListener("input", (e) => {
  const t = e.target;
  const name = t.dataset.param;
  if (!name) return;
  const s = S.preview.schema[name] || {};
  const v = t.type === "checkbox" ? t.checked : s.type === "number" ? Number(t.value) : t.value;
  if (s.type === "number" && !Number.isFinite(v)) return;
  S.preview.values[name] = v;
  for (const other of $("shader-params").querySelectorAll(`[data-param="${CSS.escape(name)}"]`)) if (other !== t) other.value = v;
  pushParams();
  clearTimeout(shaderSaveTimer);
  shaderSaveTimer = setTimeout(saveShader, 1000);
  if (S.test) {
    clearTimeout(testPushTimer);
    testPushTimer = setTimeout(() => api("PATCH", `/planes/${encodeURIComponent(S.plane.id)}/test`, { params: { [name]: v } }).catch(() => {}), 120);
  }
});

function hex2(h, i) { return parseInt(h.slice(i, i + 2), 16); }

let lastFrame = 0;
let lastSquare = 0;
const SQUARE_N = 64; // the square's grid: SQUARE_N x SQUARE_N samples of plane(), drawn crisp (image-rendering: pixelated)
let squareImage = null;

/** plane() on every cell of a square, ~8 fps (it's SQUARE_N² calls), with p.width / p.height the plane's real cm. */
function drawSquare() {
  if (performance.now() - lastSquare < 125) return;
  lastSquare = performance.now();
  const t0 = performance.now();
  const hex = S.preview.square(SQUARE_N, Date.now() / 1000);
  if (!hex || hex.startsWith("!")) return;
  const cv = $("plane-square");
  const sctx = cv.getContext("2d");
  if (cv.width !== SQUARE_N) { cv.width = SQUARE_N; cv.height = SQUARE_N; }
  if (!squareImage) squareImage = sctx.createImageData(SQUARE_N, SQUARE_N);
  const d = squareImage.data;
  for (let i = 0; i < SQUARE_N * SQUARE_N; i++) {
    d[i * 4] = parseInt(hex.substr(i * 6, 2), 16);
    d[i * 4 + 1] = parseInt(hex.substr(i * 6 + 2, 2), 16);
    d[i * 4 + 2] = parseInt(hex.substr(i * 6 + 4, 2), 16);
    d[i * 4 + 3] = 255;
  }
  sctx.putImageData(squareImage, 0, 0);
  $("square-info").textContent = `${fmt(S.plane.width, 0)}×${fmt(S.plane.height, 0)} cm · ${(performance.now() - t0).toFixed(0)} ms`;
}

function previewLoop(ts) {
  requestAnimationFrame(previewLoop);
  if (!$("preview-on").checked || !S.preview.ok || !S.plane || document.hidden) return;
  if (ts - lastFrame < 33) return;
  lastFrame = ts;
  if (!$("shader").classList.contains("collapsed")) drawSquare();
  const out = S.preview.render(Date.now() / 1000);
  if (!out) return;
  if (out.startsWith("!")) { S.preview.ok = false; showShaderError(out.slice(1)); draw(); return; }
  const parts = out.split("|");
  const colors = new Map();
  previewChannels.forEach(({ target }, ci) => {
    const hex = parts[ci] || "";
    for (const led of S.resolved.leds.values()) {
      if (led.target !== target) continue;
      const i = led.index * 6;
      if (i + 6 > hex.length) continue;
      colors.set(`${target}#${led.index}`, `rgb(${hex2(hex, i)},${hex2(hex, i + 2)},${hex2(hex, i + 4)})`);
    }
  });
  S.preview.colors = colors;
  draw();
}

function renderTestStatus() {
  const el = $("test-status");
  const btn = $("send-btn");
  if (S.test) {
    el.textContent = S.test.error ? `error on lights: ${S.test.error.message}` : `on the lights · ${S.test.targets.length} strip${S.test.targets.length > 1 ? "s" : ""}`;
    el.className = `pill ${S.test.error ? "err" : "live"}`;
    btn.textContent = "Stop";
    btn.classList.remove("btn-primary");
  } else {
    el.textContent = "not on the lights";
    el.className = "pill plain";
    btn.textContent = "Send to lights";
    btn.classList.add("btn-primary");
  }
  if (S.test && !heartbeatTimer) heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  if (!S.test && heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

async function sendTest() {
  if (!S.plane) return;
  if (!S.preview.ok) { banner("Fix the shader first: it doesn't compile."); return; }
  await flushSave();
  try {
    S.test = await api("POST", `/planes/${encodeURIComponent(S.plane.id)}/test`, {
      source: editor.getValue(), params: S.preview.values, show_unmapped: $("show-unmapped").checked,
    });
  } catch (e) {
    banner(e.status === 409 ? e.message : `Couldn't send: ${e.message}`);
    S.test = null;
  }
  renderTestStatus();
  updateListEntry();
}

async function stopTest(quiet = false) {
  if (!S.plane || !S.test) return;
  try {
    await api("DELETE", `/planes/${encodeURIComponent(S.plane.id)}/test`);
  } catch (e) {
    if (!quiet && e.status !== 404) banner(e.message);
  }
  S.test = null;
  renderTestStatus();
  updateListEntry();
}

async function heartbeat() {
  if (!S.plane || !S.test) return;
  try {
    S.test = await api("POST", `/planes/${encodeURIComponent(S.plane.id)}/test/heartbeat`);
  } catch (e) {
    if (e.status === 404) S.test = null; // ended elsewhere (a scene took the strips, or it was stopped)
  }
  renderTestStatus();
}

$("send-btn").addEventListener("click", () => (S.test ? stopTest() : sendTest()));
$("show-unmapped").addEventListener("change", () => {
  if (S.test) api("PATCH", `/planes/${encodeURIComponent(S.plane.id)}/test`, { show_unmapped: $("show-unmapped").checked }).catch((e) => banner(e.message));
});
$("preview-on").addEventListener("change", draw);
$("guide-on").addEventListener("change", (e) => {
  if (!S.guide) return;
  checkpoint();
  S.guide.visible = e.target.checked;
  commit();
});
$("shader-toggle").addEventListener("click", () => {
  const sh = $("shader");
  sh.classList.toggle("collapsed");
  $("shader-toggle").setAttribute("aria-expanded", String(!sh.classList.contains("collapsed")));
  resize();
  if (!sh.classList.contains("collapsed")) editor.refresh();
});

// Closing the tab gives the strips back right away (the server would anyway after 10 minutes without a heartbeat).
window.addEventListener("pagehide", () => {
  if (S.plane && S.test) fetch(`${API}/planes/${encodeURIComponent(S.plane.id)}/test`, { method: "DELETE", keepalive: true });
  if (S.plane && indOnStrip) fetch(`${API}/planes/${encodeURIComponent(S.plane.id)}/highlight`, { method: "DELETE", keepalive: true });
});

// ---------- AI prompt (under the editor) ----------

let aiBusy = false;
function aiStatus(text, err = false) {
  const el = $("ai-status");
  el.hidden = !text;
  el.textContent = text || "";
  el.classList.toggle("err", err);
}

async function sendAi(e) {
  e?.preventDefault();
  const text = $("ai-input").value.trim();
  if (!text || aiBusy || !editor) return;
  aiBusy = true;
  $("ai-send").disabled = true;
  aiStatus("Asking the assistant…");
  let res;
  try {
    res = await askQuick(text, (msg) => aiStatus(msg));
  } catch (err) {
    res = { applied: false, error: err.message };
  }
  aiBusy = false;
  $("ai-send").disabled = false;
  if (res.error) aiStatus(res.error, true);
  else if (res.applied) {
    $("ai-input").value = "";
    aiStatus("Applied ✓ (Ctrl-Z in the editor undoes it)");
    setTimeout(() => { if (!aiBusy && $("ai-status").textContent.startsWith("Applied")) aiStatus(""); }, 6000);
  } else aiStatus(res.note || "No working code came back. Try asking differently.", true);
}

function initAi() {
  initAssistant({
    getSource: () => editor?.getValue() ?? "",
    getName: () => shaderFrom || S.plane?.name || "",
    // Replace the shader right away; setValue is one undo step in CodeMirror, so Ctrl-Z there undoes it.
    apply: (code) => { editor.setValue(code); },
    applyAsNew: (code) => { editor.setValue(code); return true; },
    // "" if the code compiles, has plane() and renders, else the error; null while the preview runtime loads.
    check: (code) => (S.preview.check ? S.preview.check(code, Date.now() / 1000) : null),
    banner,
  }, { panel: false }).then((enabled) => { $("ai-form").hidden = !enabled; });
  $("ai-form").addEventListener("submit", sendAi);
}

// ---------- start ----------

async function main() {
  new ResizeObserver(resize).observe($("canvas-wrap"));
  initEditor();
  setTool("select");
  await loadControllers();
  try {
    await loadPlanes();
  } catch (e) {
    banner(`Couldn't load planes: ${e.message}`);
  }
  const want = decodeURIComponent(location.hash.slice(1));
  const first = S.planes.find((p) => p.id === want) || S.planes[0];
  if (first) await openPlane(first.id);
  else { renderInspector(); showNewPlane(true); }
  initPreview().catch((e) => showShaderError(`Preview unavailable: ${e.message}`));
  initAi();
  loadLibraryList();
  setInterval(poll, POLL_MS);
  setInterval(loadControllers, 30000);
}

main();
