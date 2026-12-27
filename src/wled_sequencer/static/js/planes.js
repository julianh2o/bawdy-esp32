/**
 * Planes editor (/planes): lay LEDs out on flat 2D planes over a guide photo, then try 2D Lua shaders on them.
 *
 *  - Left: the planes. Centre: the canvas (tools: select, LED, run, guide) and the shader drawer. Right: inspector.
 *  - Every edit is saved to lightd (PATCH /planes/<id> with the plane's rev) shortly after it's made; a 409 means
 *    someone else (often Iris, through the API) changed the plane, so it reloads. The page polls the rev, so API
 *    edits show up live.
 *  - The shader preview runs lightd's runtime.lua in wasmoon on the canvas; "Send to lights" starts a plane test
 *    (lightd borrows the plane's strips and gives them back untouched when it stops).
 * Geometry lives in plane-geom.js (pure, tested with node).
 */

import { LuaFactory } from "https://cdn.jsdelivr.net/npm/wasmoon@1.16.0/+esm";
import {
  DEFAULT_SPACING, bounds, clampDraft, clearHandles, dist, expandItem, explode, fitCount, fixedLength, flatten,
  insertPoint, itemPath, itemPoints, nearestRunSegment, nearestSegment, nextIndex, pathLength, resolveItems, ropeDrag,
  rotate, runLength, scale, setHandle, setPathLength, smoothHandles, snapTo, stretchXY, toFixedSpacing, translate,
} from "./plane-geom.js?v=6";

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
  const ul = $("plane-list");
  ul.innerHTML = S.planes.map((p) => {
    const sub = [`${fmt(p.width, 0)}×${fmt(p.height, 0)} cm`, `${p.leds} LEDs`];
    if (p.warnings) sub.push(`<span class="warn">${p.warnings} warning${p.warnings > 1 ? "s" : ""}</span>`);
    if (p.testing) sub.push(`<span class="live">on lights</span>`);
    if (p.playing) sub.push(`<span class="live" title="A plane pattern plays on this plane (Interface → Planes)">▶ ${esc(p.playing)}</span>`);
    return `<li><button type="button" data-plane="${esc(p.id)}" class="${S.plane?.id === p.id ? "on" : ""}">
      <span class="pl-name">${esc(p.name)}</span><span class="pl-sub">${sub.join(" · ")}</span></button></li>`;
  }).join("");
  $("empty-state").hidden = S.planes.length > 0;
}

async function openPlane(id, { keepView = false } = {}) {
  if (S.plane && S.plane.id !== id) await stopTest(true);
  const plane = await api("GET", `/planes/${encodeURIComponent(id)}`);
  applyPlane(plane, { resetHistory: true });
  history.replaceState(null, "", `#${encodeURIComponent(id)}`);
  restorePrefs();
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
    if (p.layout) $("run-layout").value = p.layout;
  } catch { /* fresh */ }
}

function savePrefs() {
  if (!S.plane) return;
  localStorage.setItem(prefsKey(), JSON.stringify({
    grid: Number($("grid-size").value), snap: $("snap").checked, target: S.activeTarget,
    spacing: Number($("run-spacing").value), layout: $("run-layout").value,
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

function undo() {
  if (!S.undo.length) return;
  S.redo.push(snapshot());
  const snap = S.undo.pop();
  S.items = snap.items;
  if (snap.guide && S.guide) S.guide = { ...S.guide, ...snap.guide, file: S.guide.file, version: S.guide.version };
  commit();
}

function redo() {
  if (!S.redo.length) return;
  S.undo.push(snapshot());
  const snap = S.redo.pop();
  S.items = snap.items;
  if (snap.guide && S.guide) S.guide = { ...S.guide, ...snap.guide, file: S.guide.file, version: S.guide.version };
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
    body.guide = { x, y, width, rotation, opacity, locked, visible };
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
    const gw = g.width, gh = g.width * (g.aspect || S.guideImg.naturalHeight / S.guideImg.naturalWidth);
    const [cx, cy] = toScreen(g.x + gw / 2, g.y + gh / 2);
    ctx.save();
    ctx.globalAlpha = g.opacity ?? 0.6;
    ctx.translate(cx, cy);
    ctx.rotate(((g.rotation || 0) * Math.PI) / 180);
    ctx.drawImage(S.guideImg, (-gw / 2) * k, (-gh / 2) * k, gw * k, gh * k);
    ctx.restore();
  }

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
    if (item.kind === "run") {
      ctx.beginPath();
      traceRun(item.points, item.handles);
      ctx.strokeStyle = color;
      ctx.globalAlpha = selected || hovered ? 0.9 : 0.45;
      ctx.lineWidth = selected ? 3 : hovered ? 2.5 : 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
      // direction: arrow at the start-index end
      const first = leds.find((l) => l.index === item.start);
      const second = leds.find((l) => l.index === item.start + 1);
      if (first && second) drawArrow(toScreen(first.x, first.y), toScreen(second.x, second.y), color);
    }
    for (const led of leds) {
      const [sx, sy] = toScreen(led.x, led.y);
      const key = `${item.target}#${led.index}`;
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
      item.points.forEach(([x, y], i) => {
        const [sx, sy] = toScreen(x, y);
        const picked = S.vertex?.id === item.id && S.vertex.index === i;
        ctx.fillStyle = picked ? css("--accent") : css("--surface");
        ctx.strokeStyle = css("--accent");
        ctx.lineWidth = 1.5;
        const curved = item.handles?.[i];
        if (curved) { ctx.beginPath(); ctx.arc(sx, sy, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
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
  ctx.fillRect(h.scale[0] - 5, h.scale[1] - 5, 10, 10);
  ctx.strokeRect(h.scale[0] - 5, h.scale[1] - 5, 10, 10);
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

function guideHandles() {
  if (S.tool !== "guide" || !S.guide || S.guide.locked) return null;
  const { cx, cy, corners, rot, gh } = guideCorners(S.guide);
  const box = corners.map(([x, y]) => toScreen(x, y));
  const topMid = toScreen(...rot([cx, S.guide.y]));
  const above = rot([cx, S.guide.y - 22 / S.view.scale]);
  return { kind: "guide", box, topMid, rotate: toScreen(...above), scale: box[2], center: toScreen(cx, cy),
           worldCenter: [cx, cy], gh };
}

S.debug = { selectionHandles, guideHandles, handleKnobs, toScreen, toWorld }; // used by the browser tests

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

/** Spacing, count and (in fixed mode) the longest path the run being drawn may have. */
function draftSpec() {
  const layout = $("run-layout").value;
  const spacing = Number($("run-spacing").value) || DEFAULT_SPACING;
  const start = Math.max(0, Number($("next-index").value) || 0);
  const countField = Math.round(Number($("run-count").value));
  const stripLen = S.targets.get(S.activeTarget)?.length;
  // Fixed spacing: the strip is as long as it is, so the path can't outgrow it: count LEDs (or what's left of the strip).
  const fixedCount = countField >= 1 ? countField : stripLen ? Math.max(1, stripLen - start) : null;
  const limit = layout === "spacing" && fixedCount ? (fixedCount - 1) * spacing : Infinity;
  return { layout, spacing, start, countField, fixedCount, limit };
}

/** The draft's points and handles, with the cursor as the next point (held back in fixed mode). */
function draftShape() {
  const points = [...S.runDraft];
  const handles = [...(S.runDraftH || S.runDraft.map(() => null))];
  if (S.cursor && !S.drag) {
    const { limit } = draftSpec();
    let c = snapPoint(S.cursor);
    if (Number.isFinite(limit)) c = clampDraft(points, c, limit, handles);
    points.push(c);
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
  else if (layout === "fit") count = Math.max(2, fitCount(length, spacing));
  else count = Math.min(fitCount(length, spacing), fixedCount || Infinity);
  const item = { id: "draft", kind: "run", target: S.activeTarget, start, count, points: points.map((p) => p.map(r3)),
                 layout, spacing: r3(spacing), offset: 0, reverse: false };
  if (handles) item.handles = handles.map((h) => (h ? { in: h.in && h.in.map(r3), out: h.out && h.out.map(r3) } : null));
  return item;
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
  if (e.button === 1 || spaceDown || e.button === 2) {
    S.drag = { type: "pan", start: pos, view: { ...S.view } };
    $("canvas-wrap").classList.add("panning");
    e.preventDefault();
    return;
  }
  if (e.button !== 0) return;
  const dbl = isDoubleDown(pos);

  if (S.tool === "led") { placeLed(snapPoint(world)); return; }
  if (S.tool === "run") {
    let p = snapPoint(world);
    if (!S.runDraft) { S.runDraft = [p]; S.runDraftH = [null]; }
    else {
      const last = S.runDraft.at(-1);
      if (dbl || near(toScreen(...last), toScreen(...p), 4)) { finishRun(); return; }
      const { limit } = draftSpec();
      if (Number.isFinite(limit)) {
        p = clampDraft(S.runDraft, p, limit, S.runDraftH).map(r3);
        if (near(toScreen(...last), toScreen(...p), 1)) { banner("That's the whole strip: finish the run (Enter or double-click).", "ok", 2500); draw(); return; }
      }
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
    if (near(pos, h.rotate)) { startTransform("rotate", h, pos, true); return; }
    if (near(pos, h.scale)) { startTransform("scale", h, pos, true); return; }
    checkpoint();
    S.drag = { type: "guide-move", start: world, orig: { x: S.guide.x, y: S.guide.y }, moved: false };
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
    if (e.altKey) { // alt-click deletes a point (a run keeps at least 2)
      if (v.item.points.length > 2) {
        checkpoint();
        replaceItem(removePoint(v.item, v.index));
        S.vertex = null;
        commit();
      }
      return;
    }
    if (dbl) { // double-click a point: drop its handles, or give a corner point smooth ones
      checkpoint();
      let next = v.item.handles?.[v.index] ? clearHandles(v.item, v.index) : smoothHandles(v.item, v.index);
      if (next.layout === "spacing") next = setPathLength(next, fixedLength(next));
      replaceItem(next);
      S.vertex = { id: v.item.id, index: v.index };
      commit();
      return;
    }
    checkpoint();
    S.vertex = { id: v.item.id, index: v.index };
    S.drag = { type: "vertex", id: v.item.id, index: v.index, orig: clone(v.item), moved: false };
    renderInspector();
    draw();
    return;
  }
  const hit = hitItem(...pos);
  if (hit && dbl && hit.kind === "run") { // double-click a run's line: insert a point there (curves keep their shape)
    const seg = nearestRunSegment(hit, world);
    checkpoint();
    replaceItem(insertPoint(hit, seg.index, world, snapPoint(world, { exclude: hit.id })));
    const ins = S.items.find((i) => i.id === hit.id);
    if (ins.layout === "spacing") replaceItem(setPathLength(ins, fixedLength(ins)));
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

/** A run without point i (its handle goes with it); fixed-spacing runs get their length back at the tail. */
function removePoint(item, i) {
  const points = item.points.filter((_, j) => j !== i);
  let out = { ...item, points };
  if (item.handles) {
    const handles = item.handles.filter((_, j) => j !== i);
    out.handles = handles.some(Boolean) ? handles : undefined;
    if (!out.handles) delete out.handles;
  }
  if (out.layout === "spacing") out = setPathLength(out, fixedLength(out));
  return out;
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
  S.items = d.orig.map((i) => (S.selection.has(i.id) ? stretchXY(i, at, kx, ky) : i));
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
    // Fixed spacing: the strip can't stretch, so the point drags its neighbours along like a rope.
    const next = d.orig.layout === "spacing" ? ropeDrag(d.orig, d.index, to)
      : { ...d.orig, points: d.orig.points.map((p, i) => (i === d.index ? to : p)) };
    replaceItem(next);
    d.moved = true;
    recompute();
    draw();
    return;
  }
  if (d.type === "handle") {
    let next = setHandle(d.orig, d.index, d.side, snapPoint(world, { exclude: d.id }), { corner: e.altKey });
    if (next.layout === "spacing") next = setPathLength(next, fixedLength(next)); // the tail grows or trims
    replaceItem(next);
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
    } else {
      S.guide.rotation = r3(((d.origGuide.rotation || 0) + (ang * 180) / Math.PI) % 360);
    }
    renderInspector();
    draw();
    return;
  }
  if (d.type === "scale" || d.type === "guide-scale") {
    const k = Math.max(0.01, Math.hypot(pos[0] - d.center[0], pos[1] - d.center[1]) / d.d0);
    d.moved = true;
    if (d.type === "scale") {
      S.items = d.orig.map((i) => (S.selection.has(i.id) ? scale(i, d.worldCenter[0], d.worldCenter[1], k) : i));
      recompute();
    } else {
      const og = d.origGuide, gh = og.width * (og.aspect || 1);
      const cx = og.x + og.width / 2, cy = og.y + gh / 2;
      S.guide.width = r3(og.width * k);
      S.guide.x = r3(cx - (og.width * k) / 2);
      S.guide.y = r3(cy - (gh * k) / 2);
    }
    renderInspector();
    draw();
    return;
  }
  if (d.type === "guide-move") {
    const [dx, dy] = [world[0] - d.start[0], world[1] - d.start[1]];
    S.guide.x = r3(d.orig.x + dx);
    S.guide.y = r3(d.orig.y + dy);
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
  if (["move", "vertex", "handle", "stretch", "rotate", "scale", "guide-move", "guide-rotate", "guide-scale"].includes(d.type)) {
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
    if (item && spec.layout === "spacing" && spec.fixedCount) {
      const placed = Math.min(spec.fixedCount, fitCount(pathLength(flatten(points, handles)), spec.spacing));
      text += `, ${placed} of ${spec.fixedCount} LEDs placed from #${item.start}`;
    } else if (item) text += `, ${item.count} LEDs from #${item.start}`;
  }
  el.textContent = text;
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
  if (typing(e) || !S.plane) return;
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
  if (key === "h" && S.selection.size) { identify([...S.selection], 5); return; }
  if (key === "0") { fitView(); return; }
  if (key === "+" || key === "=") { const r = canvas.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.25); return; }
  if (key === "-") { const r = canvas.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 0.8); }
});
document.addEventListener("keyup", (e) => { if (e.key === " ") spaceDown = false; });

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

async function identify(itemIds, seconds = 2.5) {
  if (!S.plane || !itemIds.length) return;
  const now = Date.now();
  if (now - S.lastHighlight < 400) return;
  S.lastHighlight = now;
  try {
    // Unsaved items aren't on the server yet: send their LEDs directly.
    const leds = [];
    for (const id of itemIds) {
      const item = S.items.find((i) => i.id === id);
      if (item) for (const led of expandItem(item).leds) leds.push([item.target, led.index]);
    }
    if (leds.length) await api("POST", `/planes/${encodeURIComponent(S.plane.id)}/highlight`, { leds, seconds });
  } catch (e) {
    banner(`Couldn't light it up: ${e.message}`, "err", 3000);
  }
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
    html += `<div class="pair">${field("Start #", numInput("start", item.start, 'min="0" step="1"'))}${field("Count", numInput("count", item.count, 'min="1" step="1"'))}</div>`;
    html += `<div class="f"><span>Layout</span><div class="seg seg-small" role="group" aria-label="Layout">
      <button type="button" data-layout="fit" class="${fixed ? "" : "on"}" title="Spread the LEDs evenly over the whole path, however long it is">Fit</button>
      <button type="button" data-layout="spacing" class="${fixed ? "on" : ""}" title="The strip keeps its LED spacing: the path is exactly as long as the strip, and dragging pulls it like a rope">Fixed spacing</button></div></div>`;
    if (fixed) {
      html += `<div class="pair">${field("Spacing (cm)", numInput("spacing", item.spacing, 'min="0.01"'))}${field("Offset", numInput("offset", item.offset || 0, 'min="0"'))}</div>`;
    }
    html += `<p class="hint">Path ${fmt(len)} cm${fixed ? ` (fixed at ${fmt(fixedLength(item))} cm)` : ` · ${fmt(item.count > 1 ? len / (item.count - 1) : 0, 2)} cm apart`} · LEDs #${item.start}–#${item.start + item.count - 1}${leds.overflow ? ` · <b>${item.count} at ${item.spacing} cm don't fit</b>` : ""}</p>`;
    html += field("Reverse", `<input type="checkbox" data-f="reverse" ${item.reverse ? "checked" : ""}>`);
    const v = S.vertex?.id === item.id && item.points[S.vertex.index] ? S.vertex.index : null;
    html += `<h3>Points</h3><div class="points">` + item.points.map((p, i) => `<div class="pt${i === v ? " on" : ""}"><span class="idx" title="${item.handles?.[i] ? "curve point" : "corner"}">${i}${item.handles?.[i] ? "~" : ""}</span>
      <input type="number" step="any" data-pt="${i}" data-axis="0" value="${p[0]}" aria-label="point ${i} x">
      <input type="number" step="any" data-pt="${i}" data-axis="1" value="${p[1]}" aria-label="point ${i} y">
      <button type="button" class="btn btn-ghost btn-small" data-del-pt="${i}" ${item.points.length <= 2 ? "disabled" : ""} title="Remove point">×</button></div>`).join("") + `</div>`;
    if (v !== null) {
      html += `<div class="actions"><span class="hint">Point ${v}:</span>
        <button type="button" class="btn btn-small" data-act="pt-smooth" ${item.handles?.[v] ? "disabled" : ""}>Curve</button>
        <button type="button" class="btn btn-small" data-act="pt-corner" ${item.handles?.[v] ? "" : "disabled"}>Straight</button></div>`;
    }
    html += `<p class="hint">Drag the points to move them${fixed ? " (fixed spacing: like a rope, the strip keeps its length)" : ""}, double-click the line to add one, <span class="kbd">Alt</span>-click a point to remove it.
      Double-click a point to curve it or straighten it; drag its round handles to bend the line (<span class="kbd">Alt</span>-drag: corner, the other handle stays).</p>`;
  }
  html += field("Label", `<input type="text" data-f="label" value="${esc(item.label || "")}" maxlength="200">`);
  html += field("Hidden", `<input type="checkbox" data-f="hidden" ${item.hidden ? "checked" : ""}>`);
  html += `<div class="actions">
    <button type="button" class="btn btn-small" data-act="identify" title="Light it on the strip (H)">Light it up</button>
    ${item.kind === "run" ? `<button type="button" class="btn btn-small" data-act="fill" title="Count = as many as fit">Fill count</button>
    <button type="button" class="btn btn-small" data-act="reverse" title="R">Reverse</button>
    <button type="button" class="btn btn-small" data-act="explode" title="Turn into single LEDs">Explode</button>` : ""}
    <button type="button" class="btn btn-small" data-act="duplicate" title="Ctrl+D">Duplicate</button>
    <button type="button" class="btn btn-small btn-danger" data-act="delete" title="Delete">Delete</button></div></section>`;
  return html + warningsSection(item.id);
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
      an edge square to stretch that way (<span class="kbd">Shift</span>: both ways). Stretching moves fixed-spacing runs but never changes their spacing.</p></section>`;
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
      <p class="hint">${g.pixel_width ? `${g.pixel_width}×${g.pixel_height} px. ` : ""}Use the Guide tool (<span class="kbd">G</span>) to drag, scale and rotate it.</p>
      <div class="actions"><button type="button" class="btn btn-small" data-act="guide-upload">Replace…</button>
      <button type="button" class="btn btn-small" data-act="guide-fit">Fit to plane</button>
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
    <span class="kbd">Space</span>-drag or right-drag to pan · wheel to zoom · <span class="kbd">0</span> fit · arrows nudge 1 cm (<span class="kbd">Shift</span> 10) ·
    <span class="kbd">Ctrl+D</span> duplicate · <span class="kbd">R</span> reverse · <span class="kbd">H</span> light up · <span class="kbd">Ctrl+Z</span> undo</p></section>`;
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
    if (item.kind === "run" && item.layout === "spacing" && ["count", "spacing", "offset"].includes(t.dataset.f)) {
      // Fixed spacing: a longer or shorter strip grows or trims the path at its tail.
      if (t.dataset.f === "spacing" && !(v >= 0.01)) { renderInspector(); return; }
      checkpoint();
      const next = { ...item, [t.dataset.f]: v };
      replaceItem(setPathLength(next, fixedLength(next)));
      commit();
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
    replaceItem(item.layout === "spacing" ? ropeDrag(item, i, to)
      : { ...item, points: item.points.map((p, j) => (j === i ? to : p)) });
    commit();
    return;
  }
  if (t.dataset.multi === "target" && t.value) { updateSelection({ target: t.value }); return; }
  if (t.dataset.plane) { savePlaneField(t.dataset.plane, t.type === "number" ? Number(t.value) : t.value.trim()); return; }
  if (t.dataset.guide && S.guide) {
    checkpoint();
    S.guide[t.dataset.guide] = t.type === "checkbox" ? t.checked : Number(t.value);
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
    checkpoint();
    // Fit -> Fixed keeps the current look: today's spacing becomes the strip's spacing.
    replaceItem(lay.dataset.layout === "spacing" ? toFixedSpacing(item) : { ...item, layout: "fit" });
    commit();
    return;
  }
  const rev = e.target.closest("[data-restore]");
  if (rev) { restoreRevision(Number(rev.dataset.restore)); return; }
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  const sel = selected();
  switch (act) {
    case "identify": identify(sel.map((i) => i.id), 5); break;
    case "fill": {
      const it = sel[0];
      updateItem(it.id, { count: fitCount(runLength(it), it.spacing, it.offset || 0), layout: "spacing" });
      break;
    }
    case "pt-smooth":
    case "pt-corner": {
      const it = sel[0];
      if (!it || S.vertex?.id !== it.id) break;
      checkpoint();
      let next = act === "pt-smooth" ? smoothHandles(it, S.vertex.index) : clearHandles(it, S.vertex.index);
      if (next.layout === "spacing") next = setPathLength(next, fixedLength(next));
      replaceItem(next);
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
      Object.assign(S.guide, { x: 0, y: 0, width: S.plane.width, rotation: 0 });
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

$("new-plane-btn").addEventListener("click", () => { $("new-plane-form").hidden = false; $("np-name").focus(); });
$("np-cancel").addEventListener("click", () => { $("new-plane-form").hidden = true; });
$("new-plane-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const plane = await api("POST", "/planes", {
      name: $("np-name").value.trim(), width: Number($("np-width").value), height: Number($("np-height").value),
      shader: { source: EXAMPLES["x sweep"], params: {} },
    });
    $("new-plane-form").hidden = true;
    $("np-name").value = "";
    await loadPlanes();
    openPlane(plane.id);
  } catch (err) {
    banner(err.message);
  }
});

$("plane-list").addEventListener("click", (e) => {
  const b = e.target.closest("[data-plane]");
  if (b && b.dataset.plane !== S.plane?.id) flushSave().then(() => openPlane(b.dataset.plane));
});

// ---------- toolbar ----------

$("tools").addEventListener("click", (e) => { const b = e.target.closest("[data-tool]"); if (b) setTool(b.dataset.tool); });
$("active-target").addEventListener("change", (e) => {
  S.activeTarget = e.target.value;
  $("next-index").value = nextIndex(S.items, S.activeTarget);
  savePrefs();
});
for (const id of ["grid-size", "snap", "run-spacing", "run-layout"]) $(id).addEventListener("change", () => { savePrefs(); draw(); });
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
    banner(`Saved ${name} to the library: it's on the Interface page now, ready for the deck and scenes.`, "ok", 4000);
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
function previewLoop(ts) {
  requestAnimationFrame(previewLoop);
  if (!$("preview-on").checked || !S.preview.ok || !S.plane || document.hidden) return;
  if (ts - lastFrame < 33) return;
  lastFrame = ts;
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
});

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
  else { renderInspector(); $("new-plane-form").hidden = false; }
  initPreview().catch((e) => showShaderError(`Preview unavailable: ${e.message}`));
  loadLibraryList();
  setInterval(poll, POLL_MS);
  setInterval(loadControllers, 30000);
}

main();
