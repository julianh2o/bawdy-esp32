/**
 * Interface (/interface, also /patterns): pick a pattern or scene, tune it, stage it on deck, then Send it to the
 * strips.
 *
 *  - Selected panel: a working copy of one pattern (code, params, brightness). Clicking a Library pattern, a deck
 *    line or a ▶ run on a light selects it; the ✕ in its header or Esc deselects. Edits only touch the copy.
 *  - On deck: one line per strip, kept in localStorage. Nothing reaches the strips until Send. Click an empty deck
 *    slot to place the selected pattern on it (the selection stays, so you can fill several strips in a row); click
 *    a staged slot to select it; its × clears it. Staging a scene replaces the whole deck.
 *  - Planes: plane patterns (Lua with plane(x, y, t, p, n)) go on plane lines, keyed "plane:<id>" on the deck, in a
 *    collapsible group above the strips. A plane takes only the LEDs it maps; strip patterns keep the rest (the deck
 *    warns about the overlap). Plane patterns preview on the plane's dots and on a plain square.
 *  - Send: one POST /runs per group of identical lines, one POST /runs {plane} per plane line (or POST
 *    /scenes/<name>/activate when the deck is exactly a saved scene). Lines already matching what's playing are
 *    skipped.
 *  - Editor modal: the CodeMirror editor, the full preview and the assistant chat, all on the working copy.
 *
 * Talks to lightd through the web server's /engine/* proxy. Previews run lightd's own runtime.lua in wasmoon
 * (Lua 5.4 in WASM), so they render exactly what the LEDs will show.
 */

import { LuaFactory } from "https://cdn.jsdelivr.net/npm/wasmoon@1.16.0/+esm";
import { initOutputSwitch, showOutput } from "./output_switch.js";
import { initAssistant, askQuick } from "./assistant.js?v=2";
import { icon, iconize } from "./icons.js?v=1";

const API = "/engine/api";
const PARAMS_OPEN_KEY = "lightd.params.open";
const ZONES_OPEN_KEY = "lightd.deck.zonesOpen"; // zone id -> false when folded
const DRIVE_MS = 125; // live drive: at most ~8 sends a second while a slider drags
const LONG_PRESS_MS = 500;
const UNDO_MS = 8000;
const DRIVE_TIP = "Live drive: your edits play on these lights as you make them";
const WASM_URL = "https://cdn.jsdelivr.net/npm/wasmoon@1.16.0/dist/glue.wasm";
const POLL_MS = 2000;
const PREVIEW_FPS = 30;
const MINI_FPS = 10; // deck-line and live-bar previews
const API_VALUES_MS = 100; // how often the preview fetches values for type = "api" params
const DECK_KEY = "lightd.deck";
const NAME_RE = /^[a-z0-9_-]{1,64}$/;
const NEW_EXAMPLE = "solid"; // + New → Strip pattern starts from this example
const PLANES_OPEN_KEY = "lightd.deck.planesOpen";
const LIB_FILTER_KEY = "lightd.library.filter";
const SQUARE_KEY = "lightd.preview.square";
const SQUARE_N = 64; // the square preview's grid (SQUARE_N x SQUARE_N samples of plane(); 96 cost ~60 ms a frame)
const PLANE_PREFIX = "plane:";
const isPlaneKey = (key) => key.startsWith(PLANE_PREFIX);
const planeIdOf = (key) => key.slice(PLANE_PREFIX.length);
// + New → Plane pattern starts here (the planes editor's "x sweep" example).
const NEW_PLANE_CODE = `-- A soft bar sweeping left to right across the plane
-- plane(x, y, t, p, n): x, y from 0 to 1 (y down), p.width / p.height = the plane's size in cm, n = the LED's index
params = { speed = { default = 0.25, min = 0, max = 2 }, band = { default = 0.08, min = 0.01, max = 0.5 },
           color = "#ffb040" }
function plane(x, y, t, p, n)
  local d = math.abs(x - (t * p.speed) % 1)
  local k = math.max(0, 1 - d / p.band)
  return p.color.r * k, p.color.g * k, p.color.b * k
end
`;
const PLANE_ICON = '<svg class="plane-icon" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 4.5 8 2l6 2.5L8 7z"/><path d="M2 8.2 8 10.7l6-2.5"/><path d="M2 11.7 8 14.2l6-2.5"/></svg>';

const S = {
  library: [],
  sources: new Map(), // library pattern name -> its saved source
  controllers: [],
  runs: [],
  scenes: [],
  planes: [], // GET /planes: {id, name, leds, coverage: {target: {mapped, total}}, ...}
  planeMaps: new Map(), // plane id -> {width, height, leds: [{target, index, x, y}], rev}
  planeRuns: [], // GET /runs plane_runs
  superseded: {}, // GET /runs superseded: target -> LEDs a plane run takes from its strip run
  kind: "strip", // what the working copy's code defines: strip (pixel), plane (plane) or both
  previewPlane: "", // the plane the plane preview draws on
  planesOpen: true,
  zones: [], // GET /controllers zones: [{id, name, area}] in display order
  zonesOpen: {}, // zone id -> false when folded (remembered)
  paramsOpen: false, // the full param controls (else one line of chips); remembered
  libFilter: "all",
  libSearch: "",
  // Live drive. live: strip/plane keys armed on the Lights side (never stored: no surprise pushes after a reload).
  // deck: deck keys that follow the selection (stored with the deck).
  drive: { live: new Set(), deck: new Set(), runs: new Map(), timer: null, last: 0, busy: false, again: false },
  online: false,
  schema: {}, // params declared by the working copy's code (last version that compiled)
  apiValues: {}, // the values API (/values), fed to type = "api" params in the preview
  // The working copy: {name, source: library|deck|live|new, target, scene, code, params, brightness,
  //                    base: {name, code, params, brightness}, builtin, modified}
  sel: null,
  deck: {}, // target -> {pattern, code (unsaved source, or null for the library pattern), params, brightness, from}
  deckScene: null, // the scene the deck was staged from (shown as "scene: x · modified")
  sentCode: new Map(), // run id -> source, for ad-hoc runs this page started (lightd doesn't report run source)
  scenePick: "", // the scene picked in the narrow-screen dropdown
  wizBusy: false,
  boardSig: "",
  preview: { compile: null, render: null, clearParams: null, setParam: null, schema: null, check: null, ok: false, playing: true, pausedAt: 0, last: 0, lastMini: 0, error: null },
  mini: { compile: null, clear: null, param: null, render: null, ids: new Map(), errors: new Map(), next: 1 },
};
let editor = null;
let errorMark = null;
let settingEditor = false; // true while the page (not the user) changes the editor's text

// ---------- helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k in node && typeof v !== "string") node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false || c === "") continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const $ = (id) => document.getElementById(id);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Fill a <select> with [{value, label}], keeping the user's choice. Rebuilt only when the options change, so the
// 2-second poll doesn't close a dropdown someone has open.
function syncSelect(select, options, value) {
  const sig = JSON.stringify(options);
  if (select.dataset.sig !== sig) {
    select.replaceChildren(...options.map((o) => el("option", { value: o.value, disabled: o.disabled }, o.label)));
    select.dataset.sig = sig;
  }
  select.value = value;
}

async function api(method, path, body) {
  const resp = await fetch(API + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!resp.ok) {
    const err = new Error(data.message || `${resp.status} ${resp.statusText}`);
    err.line = data.line;
    throw err;
  }
  return data;
}

let bannerTimer = null;
function banner(message, kind = "", ms = 0) {
  const b = $("banner");
  clearTimeout(bannerTimer);
  if (!message) { b.hidden = true; return; }
  b.hidden = false;
  b.className = `banner ${kind}`;
  b.textContent = message;
  if (ms) bannerTimer = setTimeout(() => { b.hidden = true; }, ms);
}

// ---------- params comparison ----------

function schemaFor(pattern) {
  return S.library.find((p) => p.name === pattern)?.params || {};
}

// Params with defaults filled in (api params left out: they're live values), as a comparable string.
function paramsKey(params, schema) {
  const out = {};
  for (const [k, spec] of Object.entries(schema || {})) {
    if (spec.type === "api") continue;
    const v = params?.[k];
    out[k] = v === undefined || v === null ? spec.default : v;
  }
  for (const [k, v] of Object.entries(params || {})) if (!(k in out) && schema?.[k]?.type !== "api") out[k] = v;
  return JSON.stringify(Object.keys(out).sort().map((k) => [k, typeof out[k] === "string" ? out[k].toLowerCase() : out[k]]));
}
const sameParams = (a, b, schema) => paramsKey(a, schema) === paramsKey(b, schema);
const sameLevel = (a, b) => Math.abs((a ?? 1) - (b ?? 1)) < 0.005;

// ---------- the working copy ----------

const codeChanged = (s = S.sel) => !!s && s.code !== s.base.code;
const paramsChanged = (s = S.sel) => !!s && (!sameParams(s.params, s.base.params, S.schema) || !sameLevel(s.brightness, s.base.brightness));
const inLibrary = (name) => S.library.some((p) => p.name === name);
// The working copy's code isn't the saved library pattern of its name (so deck lines must carry the code itself).
const unsavedCode = (s = S.sel) => !!s && (!inLibrary(s.name) || S.sources.get(s.name) !== s.code);

// Ask before throwing away code edits that live nowhere else (not on deck, not in the library).
function confirmDiscard() {
  const s = S.sel;
  if (!s || !codeChanged(s)) return true;
  if (S.sources.get(s.name) === s.code) return true;
  if (Object.values(S.deck).some((l) => l?.code === s.code)) return true;
  return confirm(`Discard the code changes to ${s.name}? Put it on a deck line or save it to the library to keep them.`);
}

async function patternSource(name) {
  if (S.sources.has(name)) return S.sources.get(name);
  const p = await api("GET", `/patterns/${encodeURIComponent(name)}`);
  S.sources.set(name, p.source);
  return p.source;
}

// Fetch the sources of library patterns used on deck or playing, for their mini previews.
let fetching = new Set();
function ensureSources() {
  const names = new Set([...Object.values(S.deck).filter((l) => l && !l.code).map((l) => l.pattern),
    ...[...S.runs, ...S.planeRuns].filter((r) => r.pattern).map((r) => r.pattern)]);
  for (const name of names) {
    if (S.sources.has(name) || fetching.has(name) || !inLibrary(name)) continue;
    fetching.add(name);
    patternSource(name).catch(() => {}).finally(() => { fetching.delete(name); });
  }
}

function setSel(sel, { count, reversed } = {}) {
  S.sel = sel;
  S.wizOpen = false;
  $("wiz").hidden = true;
  $("wiz-status").hidden = true;
  if (count) $("preview-count").value = count;
  if (reversed !== undefined) $("preview-reversed").checked = !!reversed;
  S.schema = sel ? (sel.code === S.sources.get(sel.name) ? schemaFor(sel.name) : S.schema) : {};
  settingEditor = true;
  editor.setValue(sel ? sel.code : "");
  editor.clearHistory();
  settingEditor = false;
  $("name-input").value = sel ? sel.name : "";
  compilePreview();
  renderSelected();
  renderLibrary();
  renderBoard(true);
  selectionChanged();
}

function makeSel(fields) {
  const sel = { target: null, scene: null, params: {}, brightness: 1, builtin: false, modified: false, ...fields };
  sel.params = { ...sel.params };
  sel.base = { name: sel.name, code: sel.code, params: { ...sel.params }, brightness: sel.brightness };
  const lib = S.library.find((p) => p.name === sel.name);
  if (lib && S.sources.get(sel.name) === sel.code) { sel.builtin = lib.builtin; sel.modified = lib.modified; }
  return sel;
}

async function selectLibrary(name) {
  if (!confirmDiscard()) return false;
  try {
    S.sources.delete(name); // fresh copy: it may have been saved elsewhere
    const code = await patternSource(name);
    setSel(makeSel({ name, source: "library", code }));
    return true;
  } catch (e) {
    banner(`Could not open ${name}: ${e.message}`, "err");
    return false;
  }
}

async function selectDeck(target) {
  const line = S.deck[target];
  if (!line || !confirmDiscard()) return;
  let code = line.code;
  if (code === null) {
    try { code = await patternSource(line.pattern); } catch (e) { banner(`Could not open ${line.pattern}: ${e.message}`, "err"); return; }
  }
  const ch = isPlaneKey(target) ? null : channel(target);
  if (isPlaneKey(target)) { S.previewPlane = planeIdOf(target); renderPlanePicker(); }
  setSel(makeSel({ name: line.pattern, source: "deck", target, code, params: line.params, brightness: line.brightness ?? 1,
    from: line.from }), { count: ch?.length, reversed: ch?.reversed });
}

async function selectLive(target) {
  const run = runOn(target);
  if (!run || !confirmDiscard()) return;
  let code = run.pattern ? null : S.sentCode.get(run.id);
  if (run.pattern) {
    try { code = await patternSource(run.pattern); } catch (e) { banner(`Could not open ${run.pattern}: ${e.message}`, "err"); return; }
  }
  if (code == null) return; // ad-hoc code started elsewhere: lightd doesn't hand its source out
  const ch = isPlaneKey(target) ? null : channel(target);
  if (isPlaneKey(target)) { S.previewPlane = planeIdOf(target); renderPlanePicker(); }
  setSel(makeSel({ name: run.pattern || "untitled", source: "live", target, scene: run.scene, code, params: run.params || {},
    brightness: isPlaneKey(target) ? run.brightness ?? 1 : ch?.brightness ?? 1 }), { count: ch?.length, reversed: ch?.reversed });
}

// Deselect: the ✕ on the Selected panel or Esc. Edits are guarded like any other selection change.
function deselect() {
  if (!S.sel || !confirmDiscard()) return;
  setSel(null);
}

// + New opens a small menu: a strip pattern (pixel) or a plane pattern (plane), each from its own starting code.
function toggleNewMenu(open = $("new-menu").hidden) {
  $("new-menu").hidden = !open;
  $("new-btn").setAttribute("aria-expanded", String(open));
  if (open) $("new-menu").querySelector("button")?.focus();
}

async function newPattern(kind = "strip") {
  toggleNewMenu(false);
  if (!confirmDiscard()) return;
  let code = null;
  if (kind === "plane") code = NEW_PLANE_CODE;
  else {
    try { code = (await api("GET", `/examples/${NEW_EXAMPLE}`)).source; } catch { /* older lightd without examples */ }
    if (code == null) {
      try { code = await patternSource(NEW_EXAMPLE); } catch { code = "function pixel(n, t, p)\n  return 1, 0.5, 0\nend\n"; }
    }
  }
  setSel(makeSel({ name: "untitled", source: "new", code }));
  openEditor();
  $("name-input").select();
}

// Example picked in the editor: a new, unsaved working copy with its code.
function loadExample(ex) {
  if (!confirmDiscard()) return;
  setSel(makeSel({ name: ex.name, source: "new", code: ex.source }));
  banner(`Loaded example ${ex.name}. Click an empty deck slot to try it, or save it to the library to keep it.`, "ok", 3500);
}

// ---------- the Selected panel ----------

const SOURCE_TAGS = {
  library: ["library pattern", "lib"],
  deck: ["on deck", "warn"],
  live: ["live", "ok"],
  new: ["new · unsaved", ""],
};

function renderSelected() {
  const s = S.sel;
  const panel = $("selp");
  panel.classList.toggle("empty", !s);
  if (!s) {
    $("sel-name").textContent = "";
    $("sel-tag").textContent = "";
    $("sel-dirty").textContent = "";
    $("sel-sub").textContent = "Pick a pattern from the library, a deck slot, or a playing strip.";
    $("params-form").replaceChildren();
    updateSelButtons();
    return;
  }
  $("sel-name").textContent = s.name;
  const [tag, kind] = SOURCE_TAGS[s.source];
  $("sel-tag").textContent = tag;
  $("sel-tag").className = `tag ${kind}`;
  const where = {
    library: () => `saved in the library${s.modified ? " (edited built-in)" : s.builtin ? " (built-in)" : ""} · defaults loaded`,
    deck: () => `from ${chName(s.target)}'s deck line${s.from ? ` (${s.from})` : ""}`,
    live: () => `playing on ${chName(s.target)}${s.scene ? ` · scene ${s.scene}` : ""}`,
    new: () => "not in the library yet · Save to library to keep it",
  }[s.source]();
  $("sel-sub").textContent = where;
  updateSelMarkers();
  renderParams();
}

function updateSelMarkers() {
  const s = S.sel;
  const marks = s ? [paramsChanged(s) ? "params changed" : null, codeChanged(s) ? "code changed" : null].filter(Boolean) : [];
  $("sel-dirty").textContent = marks.map((m) => `· ${m}`).join(" ");
  $("dirty-indicator").textContent = marks.length ? marks.join(" · ") : "";
  if (s) {
    const [tag] = SOURCE_TAGS[s.source];
    $("source-tag").textContent = s.source === "deck" || s.source === "live" ? `${tag} · ${chName(s.target)}` : tag;
  } else $("source-tag").textContent = "";
  updateSelButtons();
}

function updateSelButtons() {
  const s = S.sel;
  const overwrite = s?.source === "library" && s.name === s.base.name;
  for (const id of ["save-lib-btn", "save-btn"]) {
    const b = $(id);
    b.disabled = !s || (overwrite && !codeChanged(s));
    (b.querySelector(".lbl") || b).textContent = overwrite ? "Save to library" : "Save to library…";
    b.title = overwrite ? (codeChanged(s) ? `Overwrite ${s.name} in the library` : "No code changes to save (params aren't stored in patterns)")
      : "Save as a new library pattern";
  }
  $("open-editor-btn").disabled = !s;
  $("ask-ai-btn").disabled = !s;
  $("params-reset").disabled = !s || !paramsChanged(s);
  const del = $("delete-btn");
  const lib = s && S.library.find((p) => p.name === s.name);
  const deletable = s?.source === "library" && lib && (!lib.builtin || lib.modified);
  del.hidden = !deletable;
  (del.querySelector(".lbl") || del).textContent = lib?.modified ? "Revert" : "Delete";
  del.title = lib?.modified ? "Go back to the original built-in version" : `Delete ${s?.name || ""} from the library`;
  $("ed-reset-btn").disabled = !codeChanged(s);
}

// ---------- params panel ----------

function renderParams() {
  const s = S.sel;
  if (!s) { $("params-form").replaceChildren(); $("params-chips").replaceChildren(); return; }
  const names = Object.keys(S.schema).filter((name) => S.schema[name].type !== "api").sort();
  renderParamChips(s, names);
  const rows = names.flatMap((name) => {
    const spec = S.schema[name];
    const isSet = Object.hasOwn(s.params, name);
    const value = isSet ? s.params[name] : spec.default;
    const label = el("span", { class: `pe-param-name${isSet ? " set" : ""}`, title: name }, spec.label || name);
    const reset = el("button", {
      class: `btn btn-small btn-ghost pe-reset${isSet ? " set" : ""}`, type: "button",
      title: `Back to the default (${spec.default})`,
      "aria-label": `Reset ${spec.label || name}`,
      onclick: () => { delete s.params[name]; pushPreviewParams(); renderParams(); updateSelMarkers(); selectionChanged(); },
    }, "↺");
    const set = (v) => {
      s.params[name] = v;
      label.classList.add("set");
      reset.classList.add("set");
      pushPreviewParams();
      updateSelMarkers();
      renderParamChips(s, names);
      selectionChanged();
    };
    return [label, paramInput(spec, value, set, spec.label || name), reset];
  });
  const pct = Math.round(s.brightness * 100);
  const num = el("span", { class: "num" }, `${pct}%`);
  rows.push(
    el("span", { class: "pe-param-name", title: "Channel brightness, applied on Send" }, "Brightness"),
    el("span", { class: "pe-value" },
      el("input", {
        type: "range", min: 0, max: 100, value: pct, "aria-label": "Brightness",
        oninput: (e) => {
          s.brightness = e.target.value / 100;
          num.textContent = `${e.target.value}%`;
          updateSelMarkers();
          renderParamChips(s, names);
          selectionChanged();
        },
      }),
      num),
    el("span"));
  if (!names.length) rows.unshift(el("span", { class: "muted small pe-noparams" }, "This pattern has no params."));
  $("params-form").replaceChildren(...rows);
}

// Collapsed params: one line of name/value chips (no controls); the Params toggle opens the full controls.
function renderParamChips(s, names) {
  const chip = (name, value, title, swatch) => el("span", { class: "chip", title: title || name },
    el("span", { class: "chip-k" }, name),
    swatch ? el("span", { class: "chip-sw", style: `background:${swatch}` }) : null,
    el("span", { class: "chip-v" }, value));
  const chips = names.map((name) => {
    const spec = S.schema[name];
    const v = Object.hasOwn(s.params, name) ? s.params[name] : spec.default;
    const label = name; // the compact param name; the long label goes in the tooltip
    const long = spec.label || name;
    if (spec.type === "color") return chip(label, String(v || "").toLowerCase(), `${long}: ${v}`, v || "#000");
    if (spec.type === "boolean") return chip(label, v ? "on" : "off", long);
    if (spec.type === "number") return chip(label, fmt(Number(v)), `${long}: ${v}`);
    return chip(label, String(v ?? ""), long);
  });
  chips.push(chip("brightness", `${Math.round(s.brightness * 100)}%`, "Channel brightness, applied on Send"));
  $("params-chips").replaceChildren(...chips);
}

function setParamsOpen(open) {
  S.paramsOpen = open;
  try { localStorage.setItem(PARAMS_OPEN_KEY, open ? "1" : "0"); } catch { /* storage unavailable */ }
  $("params-form").hidden = !open;
  $("params-chips").hidden = open;
  const t = $("params-toggle");
  t.setAttribute("aria-expanded", String(open));
  t.title = open ? "Collapse the params to one line" : "Show every param's control";
  t.querySelector("svg")?.replaceWith(icon(open ? "chevron-down" : "chevron-right", { size: 14 }));
}

function paramInput(spec, value, set, label) {
  if (spec.type === "number") {
    if (spec.min !== undefined && spec.max !== undefined) {
      // The slider covers min..max; the box takes any number, beyond the slider's range too.
      const outside = (v) => v < spec.min || v > spec.max;
      const slider = el("input", {
        type: "range", min: spec.min, max: spec.max, step: spec.step ?? "any", value, "aria-label": label,
        oninput: (e) => { box.value = fmt(Number(e.target.value)); box.classList.remove("out"); set(Number(e.target.value)); },
      });
      const box = el("input", {
        type: "number", class: `num-box${outside(value) ? " out" : ""}`, value: fmt(value), step: "any",
        "aria-label": `${label} (any number)`, title: `Slider range ${spec.min} to ${spec.max}; type any number`,
        oninput: (e) => {
          const v = Number(e.target.value);
          if (e.target.value === "" || !Number.isFinite(v)) return;
          slider.value = v;
          box.classList.toggle("out", outside(v));
          set(v);
        },
      });
      return el("span", { class: "pe-value" }, slider, box);
    }
    return el("input", { type: "number", value, step: spec.step ?? "any", "aria-label": label, oninput: (e) => set(Number(e.target.value)) });
  }
  if (spec.type === "color") {
    return el("span", { class: "pe-value" },
      el("input", { type: "color", value: value || "#000000", "aria-label": label, oninput: (e) => set(e.target.value) }));
  }
  if (spec.type === "boolean") {
    return el("span", { class: "pe-value" },
      el("input", { type: "checkbox", checked: !!value, "aria-label": label, onchange: (e) => set(e.target.checked) }));
  }
  if (spec.type === "choice" && Array.isArray(spec.options)) {
    return el("select", { "aria-label": label, onchange: (e) => set(e.target.value) },
      spec.options.map((o) => el("option", { value: o, selected: o === value }, o)));
  }
  return el("input", { type: "text", value: value ?? "", "aria-label": label, oninput: (e) => set(e.target.value) });
}

function fmt(v) {
  return Number.isInteger(v) ? String(v) : Number(v).toFixed(2).replace(/\.?0+$/, "");
}

// Reset: params and brightness back to where the selection came from.
function resetParams() {
  const s = S.sel;
  if (!s) return;
  s.params = { ...s.base.params };
  s.brightness = s.base.brightness;
  pushPreviewParams();
  renderParams();
  updateSelMarkers();
  selectionChanged();
}

// ---------- place on a deck line / load here / Save to library ----------

// Why the selection can't go on this deck key ("" if it can).
function placeProblem(target, s = S.sel) {
  if (!s) return "Select a pattern first";
  if (S.preview.compile && !S.preview.ok) return "The code doesn't compile yet; fix it in the editor first.";
  const onPlane = isPlaneKey(target);
  if (onPlane && S.kind === "strip") {
    return `${s.name} has no plane(x, y, t, p, n) function, so it can't play on a plane. Pick a plane pattern (the ones with the plane icon), or + New → Plane pattern.`;
  }
  if (!onPlane && S.kind === "plane") {
    return `${s.name} is a plane pattern (it only has plane()), so it plays on planes, not along a strip.`;
  }
  if (onPlane && !S.planes.some((p) => p.id === planeIdOf(target))) return "That plane is gone.";
  if (!onPlane && !channel(target)?.on_board) return "This channel isn't on the board.";
  return "";
}

// Write the working copy onto a deck line (no checks, no render).
function putOn(target) {
  const s = S.sel;
  const edited = codeChanged(s) || paramsChanged(s);
  const from = s.source === "new" ? "new" : edited ? "edited" : s.source === "library" ? "library" : "copied";
  const code = unsavedCode(s) ? s.code : null;
  S.deck[target] = { pattern: s.name, code, params: { ...s.params }, brightness: s.brightness, from };
}

// Clicking an empty deck slot writes the working copy onto that line. The selection stays, so several
// strips can be filled in a row. Replacing a staged line: its load-here arrow (or its ×, then a click).
function placeOn(target) {
  const s = S.sel;
  if (!s) return;
  const why = placeProblem(target);
  if (why) { banner(why, "err", 6000); return; }
  putOn(target);
  saveDeck();
  renderBoard(true);
  banner(`Placed ${s.name} on ${chName(target)}'s deck line. Send ▶ to play it.`, "ok", 2500);
}

// Load here (↳): the selection onto these deck lines at once, replacing what was there.
function loadHere(keys, label) {
  const s = S.sel;
  const ok = keys.filter((k) => !placeProblem(k));
  if (!s || !ok.length) return;
  for (const k of ok) putOn(k);
  saveDeck();
  renderBoard(true);
  banner(`Loaded ${s.name} into ${ok.length === 1 ? `${chName(ok[0])}'s deck line` : `${plural(ok.length, "deck line")} (${label})`}. Send ▶ to play.`, "ok", 2500);
}

// ---------- live drive ----------

// Deck side: a slot armed with ⚡ follows the selection (deck only; nothing plays until Send).
function toggleDeckDrive(t) {
  const on = !S.drive.deck.has(t);
  if (on) S.drive.deck.add(t);
  else S.drive.deck.delete(t);
  if (on && S.sel && !placeProblem(t)) putOn(t);
  saveDeck();
  renderBoard(true);
  banner(on ? `${chName(t)}'s deck line now follows the selection.` : `${chName(t)}'s deck line stopped following the selection.`, "ok", 2200);
}

// Lights side: armed strips/planes play the selection as you edit it (no Send). Arming is kept when the selection
// changes, so you can browse the library on the live lights.
function toggleLiveDrive(keys, label) {
  if (!keys.length) return;
  const off = keys.every((k) => S.drive.live.has(k));
  for (const k of keys) {
    if (off) S.drive.live.delete(k);
    else S.drive.live.add(k);
  }
  if (!S.drive.live.size) S.drive.runs.clear();
  renderBoard(true);
  if (off) banner(`Live drive off for ${label}. What's playing stays.`, "ok", 2200);
  else {
    banner(S.sel ? `Live drive on for ${label}: ${S.sel.name} plays there as you edit it.` : `Live drive armed for ${label}: pick a pattern and it plays there.`, "warn", 3500);
    scheduleDrive();
  }
}

function updateDriveButtons() {
  const keys = allDriveKeys();
  const on = keys.length > 0 && keys.every((k) => S.drive.live.has(k));
  const some = S.drive.live.size > 0;
  for (const id of ["drive-all-btn", "selbar-drive"]) {
    const b = $(id);
    if (!b) continue;
    b.classList.toggle("on", on);
    b.classList.toggle("some", some && !on);
    b.setAttribute("aria-pressed", String(on));
    b.title = on ? "Live drive is on for every light. Click to stop" : some ? `${DRIVE_TIP} (${S.drive.live.size} armed; click to arm every light)` : `${DRIVE_TIP} (every light)`;
    b.setAttribute("aria-label", on ? "Stop live drive on every light" : "Live drive every light");
  }
  document.body.classList.toggle("driving", some);
}

// Something about the selection changed (picked, a param, brightness, code): follow it on armed deck lines and
// push it to armed lights, throttled.
function selectionChanged() {
  if (!S.drive.deck.size && !S.drive.live.size) return;
  scheduleDrive();
}

function scheduleDrive() {
  if (S.drive.timer) return;
  const wait = Math.max(0, DRIVE_MS - (performance.now() - S.drive.last));
  S.drive.timer = setTimeout(driveTick, wait);
}

async function driveTick() {
  S.drive.timer = null;
  if (S.drive.busy) { S.drive.again = true; return; }
  S.drive.last = performance.now();
  if (S.sel && S.drive.deck.size) followOnDeck();
  if (!S.sel || !S.drive.live.size) return;
  S.drive.busy = true;
  try {
    await driveSend();
  } finally {
    S.drive.busy = false;
    if (S.drive.again) { S.drive.again = false; scheduleDrive(); }
  }
}

function followOnDeck() {
  let changed = false;
  for (const t of S.drive.deck) {
    if (placeProblem(t)) continue;
    const before = JSON.stringify(S.deck[t] || null);
    putOn(t);
    if (JSON.stringify(S.deck[t]) !== before) changed = true;
  }
  if (changed) { saveDeck(); renderBoard(true); }
}

// Every non-api param with its current value (defaults filled in): PATCH merges, so a reset param must be sent too.
function fullParams(s) {
  const out = { ...s.params };
  for (const [k, spec] of Object.entries(S.schema)) {
    if (spec.type === "api") { delete out[k]; continue; }
    if (out[k] === undefined || out[k] === null) out[k] = spec.default;
  }
  for (const k of Object.keys(out)) if (out[k] === undefined || out[k] === null) delete out[k];
  return out;
}

let driveRefreshTimer = null;
function refreshSoon() {
  clearTimeout(driveRefreshTimer);
  driveRefreshTimer = setTimeout(refreshLive, 600);
}

// Live drive's only write path. Params (and brightness) go over PATCH /runs/<id>, cheap and without a restart; a new
// pattern, new code or new targets re-POST the run, and only once the code compiles in the browser preview. The first
// push always starts a fresh run, so a scene's run stops being the scene's, like any edit.
async function driveSend() {
  const s = S.sel;
  if (!s || (S.preview.compile && !S.preview.ok)) return;
  const params = fullParams(s);
  const pkey = JSON.stringify(params);
  const unsaved = unsavedCode(s);
  const ident = unsaved ? `code:${s.code}` : `lib:${s.name}`;
  const groups = [];
  if (S.kind !== "plane") {
    const strips = [...S.drive.live].filter((k) => !isPlaneKey(k) && channel(k)?.on_board).sort();
    if (strips.length) groups.push({ key: "strips", targets: strips, sig: strips.join(",") });
  }
  if (S.kind !== "strip") {
    for (const k of [...S.drive.live].filter(isPlaneKey).sort()) {
      if (S.planes.some((p) => p.id === planeIdOf(k))) groups.push({ key: k, plane: planeIdOf(k), sig: k });
    }
  }
  const errors = [];
  for (const g of groups) {
    const have = S.drive.runs.get(g.key);
    let alive = false;
    if (have && have.sig === g.sig && have.ident === ident) {
      const r = (g.plane ? S.planeRuns : S.runs).find((x) => x.id === have.id);
      if (r) have.seen = true;
      alive = r ? (g.plane ? true : g.targets.every((t) => r.targets.includes(t))) : !have.seen && Date.now() - have.at < 6000;
    }
    try {
      if (alive) {
        if (have.params === pkey && sameLevel(have.brightness, s.brightness)) continue;
        const body = { params };
        if (g.plane) body.brightness = s.brightness;
        await api("PATCH", `/runs/${encodeURIComponent(have.id)}`, body);
        if (!g.plane && !sameLevel(have.brightness, s.brightness)) await api("PUT", "/brightness", { targets: g.targets, brightness: s.brightness });
        Object.assign(have, { params: pkey, brightness: s.brightness });
      } else {
        const body = g.plane ? { plane: g.plane, params, brightness: s.brightness } : { targets: g.targets, params };
        if (unsaved) body.source = s.code;
        else body.pattern = s.name;
        const run = await api("POST", "/runs", body);
        if (unsaved) S.sentCode.set(run.id, s.code);
        if (!g.plane) await api("PUT", "/brightness", { targets: g.targets, brightness: s.brightness });
        S.drive.runs.set(g.key, { id: run.id, sig: g.sig, ident, params: pkey, brightness: s.brightness, at: Date.now(), seen: false });
      }
    } catch (e) {
      S.drive.runs.delete(g.key);
      errors.push(`${s.name} on ${g.plane ? planeName(g.plane) : plural(g.targets.length, "strip")}: ${e.message}`);
    }
  }
  if (errors.length) banner(`Live drive: ${errors.join("; ")}`, "err", 5000);
  if (groups.length) refreshSoon();
}

// ---------- undo toast (Clear, Stop all, per-strip stop) ----------

let toastTimer = null;
function toast(text, undo) {
  const t = $("toast");
  clearTimeout(toastTimer);
  $("toast-text").textContent = text;
  const btn = $("toast-undo");
  btn.hidden = !undo;
  btn.onclick = async () => { t.hidden = true; clearTimeout(toastTimer); await undo(); };
  t.hidden = false;
  toastTimer = setTimeout(() => { t.hidden = true; }, UNDO_MS);
}

// What's playing (on these strips, or everywhere), in a form Undo can re-post.
function snapshotRuns(targets = null) {
  const strips = [];
  for (const r of S.runs) {
    const ts = targets ? r.targets.filter((t) => targets.includes(t)) : r.targets;
    if (!ts.length) continue;
    strips.push({ targets: ts, pattern: r.pattern || null, code: r.pattern ? null : S.sentCode.get(r.id) ?? null,
      params: r.params || {}, scene: r.scene || null, levels: Object.fromEntries(ts.map((t) => [t, channel(t)?.brightness ?? 1])) });
  }
  const planes = targets ? [] : S.planeRuns.map((r) => ({ plane: r.plane, pattern: r.pattern || null,
    code: r.pattern ? null : S.sentCode.get(r.id) ?? null, params: r.params || {}, brightness: r.brightness ?? 1, scene: r.scene || null }));
  const scenes = targets ? [] : S.scenes.filter((sc) => sc.active).map((sc) => sc.name);
  return { strips, planes, scenes };
}

async function restoreRuns(snap) {
  const errors = [];
  let lost = 0;
  for (const name of snap.scenes) {
    try { await api("POST", `/scenes/${encodeURIComponent(name)}/activate`); } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  const viaScene = (r) => r.scene && snap.scenes.includes(r.scene);
  for (const r of snap.strips) {
    if (viaScene(r)) continue;
    if (!r.pattern && !r.code) { lost += r.targets.length; continue; }
    const body = { targets: r.targets, params: r.params };
    if (r.code) body.source = r.code;
    else body.pattern = r.pattern;
    try {
      const run = await api("POST", "/runs", body);
      if (r.code) S.sentCode.set(run.id, r.code);
      const byLevel = new Map();
      for (const [t, lv] of Object.entries(r.levels)) byLevel.set(lv, [...(byLevel.get(lv) || []), t]);
      for (const [lv, ts] of byLevel) await api("PUT", "/brightness", { targets: ts, brightness: lv });
    } catch (e) {
      errors.push(`${r.pattern || "editor code"}: ${e.message}`);
    }
  }
  for (const r of snap.planes) {
    if (viaScene(r)) continue;
    if (!r.pattern && !r.code) { lost++; continue; }
    const body = { plane: r.plane, params: r.params, brightness: r.brightness };
    if (r.code) body.source = r.code;
    else body.pattern = r.pattern;
    try {
      const run = await api("POST", "/runs", body);
      if (r.code) S.sentCode.set(run.id, r.code);
    } catch (e) {
      errors.push(`${r.pattern || "editor code"} on ${planeName(r.plane)}: ${e.message}`);
    }
  }
  await refreshLive();
  if (errors.length) banner(`Undo: not everything came back: ${errors.join("; ")}`, "err");
  else if (lost) banner(`Back, except ${plural(lost, "light")} that played code started elsewhere (lightd doesn't hand that code out).`, "warn", 6000);
  else banner("Back as it was.", "ok", 2000);
}

async function saveToLibrary() {
  const s = S.sel;
  if (!s) return;
  const typed = ($("name-input").value.trim() || s.name).toLowerCase();
  let name = s.name;
  const overwrite = s.source === "library" && s.name === s.base.name;
  if (!overwrite) {
    name = (prompt("Save to the library as (lowercase letters, digits, - and _):", typed === "untitled" ? "" : typed) || "").trim();
    if (!name) return;
    if (!NAME_RE.test(name)) { banner("Pattern names use lowercase letters, digits, - and _.", "err"); return; }
    const existing = S.library.find((p) => p.name === name);
    if (existing?.builtin && !existing.modified) {
      if (!confirm(`Replace the built-in pattern '${name}' with this code? Revert brings the original back.`)) return;
    } else if (existing && !confirm(`A pattern named ${name} exists. Replace it?`)) return;
  } else if (s.builtin && !s.modified &&
      !confirm(`Replace the built-in pattern '${name}' with this code? Revert brings the original back.`)) return;
  const code = s.code;
  try {
    const res = await api("PUT", `/patterns/${encodeURIComponent(name)}`, { source: code });
    S.sources.set(name, code);
    await loadLibrary();
    // Deck lines carrying this exact code now hold the saved pattern instead.
    for (const line of Object.values(S.deck)) {
      if (line?.code === code) { line.code = null; line.pattern = name; }
    }
    saveDeck();
    s.name = name;
    s.source = "library";
    s.builtin = res.builtin;
    s.modified = res.modified;
    s.base = { name, code, params: { ...s.base.params }, brightness: s.base.brightness };
    $("name-input").value = name;
    banner(`Saved ${name} to the library.`, "ok", 2500);
    renderSelected();
    renderBoard(true);
  } catch (e) {
    showError(e.message, e.line);
    banner(`Not saved: ${e.message}`, "err");
  }
}

// Delete a user pattern, or revert an edited built-in to the original.
async function deletePattern() {
  const s = S.sel;
  const lib = s && S.library.find((p) => p.name === s.name);
  if (!lib || (lib.builtin && !lib.modified)) return;
  const question = lib.modified
    ? `Revert ${s.name} to the built-in version? Your edits are lost; runs already playing them keep going.`
    : `Delete ${s.name}? Runs already playing it keep going; deck lines keep a copy of its code.`;
  if (!confirm(question)) return;
  const old = S.sources.get(s.name);
  try {
    await api("DELETE", `/patterns/${encodeURIComponent(s.name)}`);
    S.sources.delete(s.name);
    await loadLibrary();
    if (lib.modified) {
      await selectLibrary(s.name);
    } else {
      for (const line of Object.values(S.deck)) if (line && line.pattern === s.name && !line.code && old) line.code = old;
      saveDeck();
      s.source = "new";
      s.base = { ...s.base, name: s.name };
      renderSelected();
      renderLibrary();
      renderBoard(true);
    }
  } catch (e) {
    banner(`Could not delete: ${e.message}`, "err");
  }
}

// ---------- Ask AI (the small prompt in the panel) ----------

function toggleWiz(open = $("wiz").hidden) {
  $("wiz").hidden = !open;
  if (open) {
    $("wiz-input").placeholder = `make ${S.sel?.name || "it"} slower and more purple…`;
    $("wiz-input").focus();
  }
}

async function sendWiz(e) {
  e?.preventDefault();
  const text = $("wiz-input").value.trim();
  if (!text || S.wizBusy || !S.sel) return;
  S.wizBusy = true;
  $("wiz-send").disabled = true;
  const status = $("wiz-status");
  status.hidden = false;
  status.className = "muted small";
  status.textContent = "Asking the assistant…";
  const res = await askQuick(text, (msg) => { status.textContent = msg; });
  S.wizBusy = false;
  $("wiz-send").disabled = false;
  if (res.error) {
    status.className = "small err";
    status.textContent = res.error;
  } else if (res.applied) {
    $("wiz-input").value = "";
    status.textContent = "Applied to the selected pattern ✓ (the chat is in the editor; Ctrl-Z there undoes it)";
  } else {
    status.textContent = res.note || "No working code came back. Open the editor to see the reply.";
  }
}

// ---------- errors in the editor ----------

function showError(message, line) {
  if (errorMark !== null) { editor.removeLineClass(errorMark, "background", "error-line"); errorMark = null; }
  for (const id of ["error-bar", "sel-error"]) {
    const bar = $(id);
    bar.hidden = !message;
    bar.textContent = message || "";
  }
  if (!message) return;
  const m = line ?? /^pattern:(\d+):/.exec(message)?.[1];
  if (m) errorMark = editor.addLineClass(Number(m) - 1, "background", "error-line");
}

// ---------- preview (wasmoon) ----------

async function initPreview() {
  const factory = new LuaFactory(WASM_URL);
  const lua = await factory.createEngine();
  const runtime = await (await fetch(`${API}/runtime.lua`)).text();
  lua.global.set("RUNTIME_SRC", runtime);
  await lua.doString(`
    RT = assert(load(RUNTIME_SRC, "=runtime"))()
    local env, p
    local values = {}
    function preview_compile(src)
      local e, err = RT.compile(src)
      if not e then env = nil; return tostring(err) end
      env, p = e, RT.params(e, values)
      return ""
    end
    -- Param values: cleared, then set one by one. (wasmoon can't take null arguments.)
    function preview_clear_params()
      values = {}
      if env then p = RT.params(env, values) end
    end
    function preview_param(k, v)
      values[k] = v
      if env then p = RT.params(env, values) end
    end
    local function json(v)
      local ty = type(v)
      if ty == "table" then
        local out = {}
        if #v > 0 then
          for i, x in ipairs(v) do out[i] = json(x) end
          return "[" .. table.concat(out, ",") .. "]"
        end
        for k, x in pairs(v) do out[#out + 1] = json(tostring(k)) .. ":" .. json(x) end
        return "{" .. table.concat(out, ",") .. "}"
      elseif ty == "string" then
        return '"' .. v:gsub('[%c"\\\\\\\\]', function(c) return string.format("\\\\\\\\u%04x", c:byte()) end) .. '"'
      elseif ty == "number" or ty == "boolean" then
        return tostring(v)
      end
      return "null"
    end
    function preview_schema()
      if not env then return "" end
      return json(RT.schema(env))
    end
    function preview_render(count, t, reversed)
      if not env then return "" end
      local ok, data = RT.render_hex(env, count, t, p, reversed)
      if not ok then return "!" .. tostring(data) end
      return data
    end
    -- For the assistant: compile code in its own environment and render a few frames with default params,
    -- on RGB and RGBW strips. "" if it works, else the error. Doesn't touch the editor's preview.
    function preview_check(src, count, t)
      local e, err = RT.compile(src)
      if not e then return tostring(err) end
      local ok, perr = pcall(RT.params, e, {})
      if not ok then return "params: " .. tostring(perr) end
      local cases = { { 1, false, false }, { count, false, false }, { count, true, true } }
      for i, c in ipairs(cases) do
        local ok2, data = RT.render_hex(e, c[1], t + i * 7.3, perr, c[2], c[3])
        if not ok2 then return tostring(data) end
      end
      return ""
    end
    -- Mini previews (deck lines, live bars): one compiled environment per distinct source.
    local minis = {}
    function mini_compile(id, src)
      local e, err = RT.compile(src)
      if not e then minis[id] = nil; return tostring(err) end
      minis[id] = { env = e, values = {} }
      return ""
    end
    function mini_clear(id)
      local m = minis[id]
      if m then m.values = {} end
    end
    function mini_param(id, k, v)
      local m = minis[id]
      if m then m.values[k] = v end
    end
    function mini_render(id, count, t, reversed)
      local m = minis[id]
      if not m then return "" end
      local okp, pp = pcall(RT.params, m.env, m.values)
      if not okp then return "!" .. tostring(pp) end
      local ok, data = RT.render_hex(m.env, count, t, pp, reversed)
      if not ok then return "!" .. tostring(data) end
      return data
    end
    -- What the working copy defines: "plane", "both" or "strip" (pixel only, or nothing yet).
    function preview_kind()
      if not env then return "" end
      local hp, hx = type(env.plane) == "function", type(env.pixel) == "function"
      if hp then return hx and "both" or "plane" end
      return "strip"
    end
    -- Planes for plane previews, by key: { W, H, chans = { {count, xs, ys}, ... } }.
    -- spec: one line per channel, "count|n,x,y;n,x,y;..." (x, y in 0..1).
    local planes = {}
    function plane_set(key, spec, w, h)
      local chans = {}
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
      planes[key] = { W = w, H = h, chans = chans }
    end
    local function render_on_plane(e, pp, key, t)
      local pl = planes[key]
      if not e or not pl then return "" end
      local out = {}
      for i, c in ipairs(pl.chans) do
        pp.strip, pp.strips, pp.width, pp.height = i - 1, #pl.chans, pl.W, pl.H
        local ok, data = RT.render_plane_hex(e, c.count, c.xs, c.ys, t, pp, false, false)
        if not ok then return "!" .. tostring(data) end
        out[i] = data
      end
      return table.concat(out, "|")
    end
    function preview_plane_render(key, t)
      if not env or type(env.plane) ~= "function" then return "" end
      return render_on_plane(env, p, key, t)
    end
    -- The square preview: plane() over an N x N grid (cell centres, x, y in 0..1, n = 0) as one hex string, row by row.
    local sq = { n = 0 }
    function preview_square(n, t, w, h)
      if not env or type(env.plane) ~= "function" then return "" end
      if sq.n ~= n then
        sq = { n = n, xs = {}, ys = {} }
        for j = 0, n - 1 do for i = 0, n - 1 do
          sq.xs[#sq.xs + 1] = (i + 0.5) / n; sq.ys[#sq.ys + 1] = (j + 0.5) / n
        end end
      end
      local orig = env.plane
      env.plane = function(x, y, tt, pp, _) return orig(x, y, tt, pp, 0) end
      p.strip, p.strips, p.width, p.height = 0, 1, w, h
      local ok, data = RT.render_plane_hex(env, n * n, sq.xs, sq.ys, t, p, false, false)
      env.plane = orig
      if not ok then return "!" .. tostring(data) end
      return data
    end
    function mini_plane_render(id, key, t)
      local m = minis[id]
      if not m or type(m.env.plane) ~= "function" then return "" end
      local okp, pp = pcall(RT.params, m.env, m.values)
      if not okp then return "!" .. tostring(pp) end
      return render_on_plane(m.env, pp, key, t)
    end
    function mini_kind(id)
      local m = minis[id]
      if not m then return "" end
      local hp, hx = type(m.env.plane) == "function", type(m.env.pixel) == "function"
      if hp then return hx and "both" or "plane" end
      return "strip"
    end
  `);
  S.preview.compile = lua.global.get("preview_compile");
  S.preview.render = lua.global.get("preview_render");
  S.preview.kindFn = lua.global.get("preview_kind");
  S.preview.planeSet = lua.global.get("plane_set");
  S.preview.planeRender = lua.global.get("preview_plane_render");
  S.preview.square = lua.global.get("preview_square");
  S.mini.planeRender = lua.global.get("mini_plane_render");
  S.mini.kind = lua.global.get("mini_kind");
  S.preview.clearParams = lua.global.get("preview_clear_params");
  S.preview.setParam = lua.global.get("preview_param");
  S.preview.schema = lua.global.get("preview_schema");
  S.preview.check = lua.global.get("preview_check");
  S.mini.compile = lua.global.get("mini_compile");
  S.mini.clear = lua.global.get("mini_clear");
  S.mini.param = lua.global.get("mini_param");
  S.mini.render = lua.global.get("mini_render");
}

function compilePreview() {
  if (!S.preview.compile) return;
  const code = S.sel?.code ?? "";
  if (!code.trim()) {
    S.preview.ok = false;
    S.preview.error = null;
    if (!S.sel) S.schema = {};
    S.kind = "strip";
    updatePreviewMode();
    showError(null);
    renderParams();
    updateSelButtons();
    return;
  }
  const err = S.preview.compile(code);
  S.preview.ok = !err;
  S.preview.error = err || null;
  showError(err || null);
  if (!err) {
    try { S.schema = JSON.parse(S.preview.schema() || "{}"); } catch { /* keep the last schema */ }
    S.kind = S.preview.kindFn() || "strip";
    pushPreviewParams();
    renderParams();
  }
  updatePreviewMode();
  updateSelMarkers();
  if (!err) selectionChanged(); // code edits play on live-driven lights once they compile
}

function pushPreviewParams() {
  if (!S.preview.setParam) return;
  S.preview.clearParams();
  for (const [k, v] of Object.entries(S.sel?.params || {})) if (v !== null && v !== undefined) S.preview.setParam(k, v);
  for (const name of apiParams()) {
    const spec = S.schema[name];
    const v = S.apiValues[spec.key || name] ?? spec.default;
    if (v !== null && v !== undefined) S.preview.setParam(name, v);
  }
}

// type = "api" params come from the values API, not the Params panel.
function apiParams() {
  return Object.keys(S.schema).filter((name) => S.schema[name].type === "api");
}

// While the pattern has api params, keep the preview fed with the server's current values.
async function pollApiValues() {
  if (apiParams().length) {
    try {
      S.apiValues = (await api("GET", "/values")).values;
      pushPreviewParams();
    } catch { /* keep the last values */ }
  }
  setTimeout(pollApiValues, API_VALUES_MS);
}

// Wall-clock time, like lightd, so the preview is in step with the LEDs.
function previewTime() {
  return S.preview.playing ? Date.now() / 1000 : S.preview.pausedAt;
}

// Paint a hex frame ("rrggbb" per pixel) onto a canvas. gaps: separate the pixels when there's room.
function paintStrip(canvas, data, count, { gaps = false } = {}) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#07080a";
  ctx.fillRect(0, 0, w, h);
  if (!data) return;
  const cell = w / count;
  const gap = gaps && cell >= 4 ? Math.max(1, cell * 0.15) : 0;
  const height = gaps ? Math.round(h * 0.6) : h;
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = `#${data.substr(i * 6, 6)}`;
    ctx.fillRect(i * cell + gap / 2, (h - height) / 2, Math.max(1, cell - gap + (gap ? 0 : 0.6)), height);
  }
}

const modalOpen = () => !$("ed-scrim").hidden;

function drawPreview(now) {
  requestAnimationFrame(drawPreview);
  if (document.hidden) return;
  if (now - S.preview.lastMini >= 1000 / MINI_FPS) { S.preview.lastMini = now; drawMinis(); }
  if (now - S.preview.last < 1000 / PREVIEW_FPS) return;
  S.preview.last = now;
  const big = $("sel-canvas");
  const full = $("preview-canvas");
  const showFull = modalOpen();
  if (!S.preview.render || !S.preview.ok || !S.sel) {
    paintStrip(big, null, 1);
    if (showFull) paintStrip(full, null, 1);
    return;
  }
  if (S.kind !== "strip") drawPlanePreview(showFull);
  if (S.kind === "plane") return; // no pixel(): nothing to show along a strip
  const count = Math.max(1, Math.min(2000, parseInt($("preview-count").value, 10) || 150));
  const t = previewTime();
  const t0 = performance.now();
  const data = S.preview.render(count, t, $("preview-reversed").checked);
  const ms = performance.now() - t0;
  if (data.startsWith("!")) {
    if (S.preview.error !== data.slice(1)) { S.preview.error = data.slice(1); showError(S.preview.error); }
    return;
  }
  if (S.preview.error) { S.preview.error = null; showError(null); }
  paintStrip(big, data, count);
  if (!$("selbar").hidden) paintStrip($("selbar-canvas"), data, count);
  if (showFull) {
    paintStrip(full, data, count, { gaps: true });
    $("preview-time").textContent = `t = ${t.toFixed(1)} (${new Date(t * 1000).toLocaleTimeString()})`;
    $("preview-perf").textContent = `${count} px · ${ms.toFixed(1)} ms/frame`;
  }
}

// ---------- planes: data, plane previews (dots + square) ----------

async function loadPlanes() {
  try {
    S.planes = (await api("GET", "/planes")).planes || [];
  } catch {
    return; // older lightd or offline: keep what we had
  }
  for (const p of S.planes) {
    const have = S.planeMaps.get(p.id);
    if (!have || have.rev !== p.rev) loadPlaneMap(p.id);
  }
  for (const id of [...S.planeMaps.keys()]) if (!S.planes.some((p) => p.id === id)) S.planeMaps.delete(id);
  for (const key of Object.keys(S.deck)) {
    if (isPlaneKey(key) && !S.planes.some((p) => p.id === planeIdOf(key))) delete S.deck[key]; // plane deleted
  }
  renderPlanePicker();
}

const mapLoads = new Set();
async function loadPlaneMap(id) {
  if (mapLoads.has(id)) return;
  mapLoads.add(id);
  try {
    const m = await api("GET", `/planes/${encodeURIComponent(id)}/map`);
    S.planeMaps.set(id, { width: m.width, height: m.height, rev: m.rev, leds: m.leds });
    pushPlaneToLua(id);
  } catch { /* try again on the next poll */ } finally {
    mapLoads.delete(id);
  }
}

/** Channels a plane maps, in the order the Lua previews render them: [{target, count}]. */
function planeChannels(id) {
  const m = S.planeMaps.get(id);
  if (!m) return [];
  const by = new Map();
  for (const l of m.leds) by.set(l.target, Math.max(by.get(l.target) ?? 0, l.index + 1));
  return [...by.keys()].sort().map((t) => ({ target: t, count: Math.max(channel(t)?.length ?? 0, by.get(t)) }));
}

function pushPlaneToLua(id) {
  const m = S.planeMaps.get(id);
  if (!m || !S.preview.planeSet) return;
  const chans = planeChannels(id);
  const lines = chans.map(({ target, count }) => `${count}|` + m.leds.filter((l) => l.target === target)
    .map((l) => `${l.index},${(l.x / m.width).toFixed(5)},${(l.y / m.height).toFixed(5)}`).join(";"));
  S.preview.planeSet(id, lines.join("\n"), m.width, m.height);
  m.chans = chans;
}

function planeName(id) {
  return S.planes.find((p) => p.id === id)?.name || id;
}

function renderPlanePicker() {
  const sel = $("preview-plane");
  const options = S.planes.map((p) => ({ value: p.id, label: `${p.name} · ${p.leds} LEDs` }));
  if (!S.previewPlane || !S.planes.some((p) => p.id === S.previewPlane)) S.previewPlane = S.planes[0]?.id || "";
  syncSelect(sel, options.length ? options : [{ value: "", label: "No planes yet", disabled: true }], S.previewPlane);
}

// Which previews show: strips for pixel(), the plane panes for plane() (both for patterns with both).
function updatePreviewMode() {
  const plane = S.kind === "plane" || S.kind === "both";
  $("plane-preview").hidden = !plane;
  $("plane-preview").classList.toggle("no-square", !$("square-on").checked);
  $("sel-plane-canvas").hidden = !plane;
  $("sel-canvas").hidden = S.kind === "plane";
  for (const id of ["preview-canvas", "preview-count"]) {
    const node = $(id);
    (id === "preview-count" ? node.closest("label") : node).hidden = S.kind === "plane";
  }
  $("preview-reversed").closest("label").hidden = S.kind === "plane";
}

/** Draw a plane's LEDs (hex frames per channel, from the Lua previews) as dots, fitted into the canvas. */
function paintPlane(canvas, id, out, { dot } = {}) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#07080a";
  ctx.fillRect(0, 0, w, h);
  const m = S.planeMaps.get(id);
  if (!m || !m.chans) return;
  const pad = 4 * dpr;
  const k = Math.min((w - 2 * pad) / m.width, (h - 2 * pad) / m.height);
  const ox = (w - m.width * k) / 2, oy = (h - m.height * k) / 2;
  const parts = out && !out.startsWith("!") ? out.split("|") : null;
  const idx = new Map(m.chans.map((c, i) => [c.target, i]));
  const r = dot ?? Math.max(1, Math.min(3.5 * dpr, k * 1.2));
  for (const l of m.leds) {
    const hex = parts?.[idx.get(l.target)];
    ctx.fillStyle = hex && hex.length >= l.index * 6 + 6 ? `#${hex.substr(l.index * 6, 6)}` : "#1c1f26";
    ctx.fillRect(ox + l.x * k - r / 2, oy + l.y * k - r / 2, r, r);
  }
}

let squareImage = null;
function paintSquare(canvas, hex, n) {
  const ctx = canvas.getContext("2d");
  if (canvas.width !== n) { canvas.width = n; canvas.height = n; }
  if (!squareImage || squareImage.width !== n) squareImage = ctx.createImageData(n, n);
  const d = squareImage.data;
  for (let i = 0; i < n * n; i++) {
    d[i * 4] = parseInt(hex.substr(i * 6, 2), 16);
    d[i * 4 + 1] = parseInt(hex.substr(i * 6 + 2, 2), 16);
    d[i * 4 + 2] = parseInt(hex.substr(i * 6 + 4, 2), 16);
    d[i * 4 + 3] = 255;
  }
  ctx.putImageData(squareImage, 0, 0);
}

let lastSquare = 0;
function drawPlanePreview(showFull) {
  const id = S.previewPlane;
  const t = previewTime();
  const t0 = performance.now();
  const out = id && S.planeMaps.get(id)?.chans ? S.preview.planeRender(id, t) : "";
  if (out.startsWith("!")) {
    if (S.preview.error !== out.slice(1)) { S.preview.error = out.slice(1); showError(S.preview.error); }
    return;
  }
  paintPlane($("sel-plane-canvas"), id, out);
  if (!showFull) return;
  paintPlane($("plane-dots"), id, out);
  let msg = id ? `${planeName(id)} · ${(performance.now() - t0).toFixed(1)} ms/frame` : "make a plane on /planes to preview on its LEDs";
  if ($("square-on").checked && performance.now() - lastSquare > 125) { // the square at ~8 fps: it's SQUARE_N² calls
    lastSquare = performance.now();
    const m = S.planeMaps.get(id);
    const t1 = performance.now();
    const sq = S.preview.square(SQUARE_N, t, m?.width ?? 100, m?.height ?? 100);
    if (sq && !sq.startsWith("!")) {
      paintSquare($("plane-square"), sq, SQUARE_N);
      msg += ` · square ${(performance.now() - t1).toFixed(1)} ms`;
    }
    $("plane-perf").textContent = msg;
  } else if (!$("square-on").checked) $("plane-perf").textContent = msg;
}

// ---------- mini previews ----------

function miniId(code) {
  let id = S.mini.ids.get(code);
  if (id === undefined) {
    id = S.mini.next++;
    S.mini.ids.set(code, id);
    const err = S.mini.compile(id, code);
    if (err) S.mini.errors.set(id, err);
  }
  return id;
}

function drawMinis() {
  if (!S.mini.render) return;
  const t0 = performance.now();
  const t = Date.now() / 1000;
  const frames = new Map();
  for (const canvas of document.querySelectorAll("canvas.mini")) {
    const spec = canvas._spec;
    if (!spec) continue;
    const code = spec.code ?? (spec.pattern ? S.sources.get(spec.pattern) : null);
    if (!code) { paintStrip(canvas, null, 1); continue; }
    const id = miniId(code);
    if (S.mini.errors.has(id)) { paintStrip(canvas, null, 1); canvas.title = S.mini.errors.get(id); continue; }
    if (spec.plane) { // a plane line: the plane's dots
      const key = `p|${id}|${spec.plane}|${JSON.stringify(spec.params || {})}`;
      if (!frames.has(key)) {
        S.mini.clear(id);
        for (const [k, v] of Object.entries(spec.params || {})) if (v !== null && v !== undefined) S.mini.param(id, k, v);
        const data = S.planeMaps.get(spec.plane)?.chans ? S.mini.planeRender(id, spec.plane, t) : "";
        frames.set(key, data.startsWith("!") ? null : data);
      }
      paintPlane(canvas, spec.plane, frames.get(key), { dot: 1.5 * (window.devicePixelRatio || 1) });
      continue;
    }
    const count = Math.max(1, Math.min(2000, spec.count || 60));
    const key = `${id}|${count}|${spec.reversed ? 1 : 0}|${JSON.stringify(spec.params || {})}`;
    if (!frames.has(key)) {
      S.mini.clear(id);
      for (const [k, v] of Object.entries(spec.params || {})) if (v !== null && v !== undefined) S.mini.param(id, k, v);
      const data = S.mini.render(id, count, t, !!spec.reversed);
      frames.set(key, data.startsWith("!") ? null : data);
    }
    paintStrip(canvas, frames.get(key), count);
  }
  S.preview.miniMs = performance.now() - t0;
}

function miniCanvas(spec, cls = "") {
  const c = el("canvas", { class: `mini ${cls}`, height: 8 });
  c._spec = spec;
  return c;
}

// ---------- library & scenes (left column) ----------

async function loadLibrary() {
  try {
    S.library = (await api("GET", "/patterns")).patterns;
  } catch (e) {
    banner(`Could not load patterns: ${e.message}`, "err");
    S.library = [];
  }
  renderLibrary();
}

function renderLibrary() {
  const all = S.library;
  const planeKinds = new Set(["plane", "both"]);
  // The all / strips / planes chip shows once there are plane patterns and enough patterns to want filtering.
  const showFilter = all.some((p) => planeKinds.has(p.kind)) && all.length > 6;
  $("library-filter").hidden = !showFilter;
  const filter = showFilter ? S.libFilter : "all";
  for (const b of $("library-filter").querySelectorAll("[data-filter]")) b.classList.toggle("on", b.dataset.filter === filter);
  const mine = all.filter((p) => filter === "all" || (filter === "planes" ? planeKinds.has(p.kind) : p.kind !== "plane"))
    .filter((p) => !S.libSearch || p.name.includes(S.libSearch));
  const current = S.sel?.source === "library" ? S.sel.name : null;
  const icon = (p) => {
    if (!planeKinds.has(p.kind)) return null;
    const span = el("span", { title: p.kind === "both" ? "Plane pattern (also plays on strips)" : "Plane pattern: plays on planes" });
    span.innerHTML = PLANE_ICON;
    return span.firstChild;
  };
  const item = (p) =>
    el("button", {
      class: `pe-item${p.name === current ? " current sel" : ""}`, type: "button",
      onclick: () => selectLibrary(p.name),
      title: p.error ? p.error.message : `Select ${p.name}${planeKinds.has(p.kind) ? " (plane pattern)" : ""}`,
    }, icon(p), p.name,
    p.name === current ? el("span", { class: "tag sel-on" }, "selected") : null,
    p.modified ? el("span", { class: "tag", title: "Your edited copy is used instead of the built-in" }, "edited") : null,
    p.error ? el("span", { class: "tag err" }, "error") : null);
  $("library-list").replaceChildren(
    ...(mine.length ? mine.map(item) : [el("div", { class: "muted small" }, S.libSearch ? `Nothing matches “${S.libSearch}”.` : all.length ? "None of that kind." : "Nothing saved yet.")]),
  );
  // Narrow screens: the same library as a dropdown; picking a pattern selects it.
  const label = (p) => `${planeKinds.has(p.kind) ? "▦ " : ""}${p.name}${p.modified ? " (edited)" : ""}${p.error ? " (error)" : ""}`;
  const options = [
    { value: "", label: "Library pattern…", disabled: true },
    ...all.map((p) => ({ value: p.name, label: label(p) })),
  ];
  syncSelect($("library-select"), options, current && all.some((p) => p.name === current) ? current : "");
}

async function loadScenes() {
  try {
    S.scenes = (await api("GET", "/scenes")).scenes;
    if (S.deckScene && !S.scenes.some((sc) => sc.name === S.deckScene)) { S.deckScene = null; saveDeck(); }
  } catch {
    /* keep the last list */
  }
  renderScenes();
}

function renderScenes() {
  const items = S.scenes.map((sc) =>
    el("div", { class: "pe-scene" },
      el("button", {
        class: "btn btn-small btn-ghost pe-scene-play", type: "button",
        title: `Play ${sc.name} now`, "aria-label": `Play ${sc.name} now`,
        onclick: () => activateScene(sc.name),
      }, "▶"),
      el("button", {
        class: `pe-item${sc.name === S.deckScene ? " current" : ""}`, type: "button",
        title: `Stage on deck: ${sc.entries.map((e) => `${e.pattern} on ${entryKeys(e).map(chName).join(", ")}`).join("; ")}`,
        onclick: () => stageScene(sc.name),
      }, sc.name, sc.active ? el("span", { class: "tag ok" }, "active") : null)));
  $("scene-list").replaceChildren(...(items.length ? items
    : [el("div", { class: "muted small" }, "None yet. Fill the deck, then “Save as…” on the On deck header.")]));
  // Narrow screens: a dropdown that stages, with ▶ to play the picked one.
  if (S.scenePick && !S.scenes.some((sc) => sc.name === S.scenePick)) S.scenePick = "";
  const options = [
    { value: "", label: S.scenes.length ? "Scene…" : "No scenes yet", disabled: true },
    ...S.scenes.map((sc) => ({ value: sc.name, label: `${sc.name}${sc.active ? " · active" : ""}` })),
  ];
  syncSelect($("scene-select"), options, S.scenePick || "");
  $("scene-play").hidden = !S.scenePick;
}

// Staging a scene replaces the whole deck: lines it doesn't cover become empty.
function stageScene(name) {
  const sc = S.scenes.find((x) => x.name === name);
  if (!sc) return;
  S.deck = {};
  for (const e of sc.entries) {
    for (const t of entryKeys(e)) {
      S.deck[t] = { pattern: e.pattern, code: null, params: { ...(e.params || {}) }, brightness: e.brightness ?? 1, from: `scene ${name}` };
    }
  }
  S.deckScene = name;
  saveDeck();
  ensureSources();
  renderScenes();
  renderBoard(true);
}

async function activateScene(name) {
  try {
    const res = await api("POST", `/scenes/${encodeURIComponent(name)}/activate`);
    if (res.errors.length) banner(`${name} started, except: ${res.errors.join("; ")}`, "err");
    else banner(`Playing ${name}.`, "ok", 2000);
  } catch (e) {
    banner(`${name} didn't start: ${e.message}`, "err");
  }
  await refreshLive();
}

// ---------- deck state ----------

function saveDeck() {
  try {
    const runIds = new Set([...S.runs, ...S.planeRuns].map((r) => r.id));
    localStorage.setItem(DECK_KEY, JSON.stringify({
      deck: S.deck, scene: S.deckScene, drive: [...S.drive.deck],
      sent: [...S.sentCode].filter(([id]) => runIds.has(id) || !S.runs.length),
    }));
  } catch { /* storage unavailable or full */ }
}

function loadDeck() {
  try {
    const d = JSON.parse(localStorage.getItem(DECK_KEY) || "{}");
    S.deck = d.deck && typeof d.deck === "object" ? d.deck : {};
    // Stored "on" (the old orange deck boxes) is ignored: deck slots are clicked directly now.
    S.deckScene = d.scene || null;
    S.sentCode = new Map(Array.isArray(d.sent) ? d.sent : []);
    // Deck-slot live drive is remembered with the deck (it only stages; nothing plays until Send).
    S.drive.deck = new Set(Array.isArray(d.drive) ? d.drive.filter((k) => typeof k === "string") : []);
  } catch { /* start empty */ }
  for (const [t, l] of Object.entries(S.deck)) if (!l || !l.pattern) delete S.deck[t];
}

function clearDeck() {
  const before = { deck: JSON.parse(JSON.stringify(S.deck)), scene: S.deckScene };
  const n = Object.values(S.deck).filter(Boolean).length;
  S.deck = {};
  S.deckScene = null;
  saveDeck();
  renderScenes();
  renderBoard(true);
  if (n || before.scene) toast(`Cleared the deck (${plural(n, "line")}).`, () => restoreDeck(before));
}

// Clear just these deck lines (a zone's), with undo.
function clearKeys(keys, label) {
  const before = { deck: JSON.parse(JSON.stringify(S.deck)), scene: S.deckScene };
  const n = keys.filter((k) => S.deck[k]).length;
  for (const k of keys) delete S.deck[k];
  saveDeck();
  renderBoard(true);
  if (n) toast(`Cleared ${label}'s deck lines (${n}).`, () => restoreDeck(before));
}

function restoreDeck(before) {
  S.deck = before.deck;
  S.deckScene = before.scene;
  saveDeck();
  renderScenes();
  renderBoard(true);
}

function unstage(target) {
  delete S.deck[target];
  saveDeck();
  renderBoard(true);
}

// The deck as scene entries: one per pattern + params + brightness. unsaved: lines holding unsaved code.
function deckEntries() {
  const groups = new Map();
  const unsaved = [];
  const planes = [];
  for (const [t, l] of Object.entries(S.deck)) {
    if (!l) continue;
    if (l.code) { unsaved.push(t); continue; }
    if (isPlaneKey(t)) { // one entry per plane
      const e = { plane: planeIdOf(t), pattern: l.pattern, params: { ...l.params } };
      if ((l.brightness ?? 1) < 1) e.brightness = l.brightness;
      planes.push(e);
      continue;
    }
    const key = JSON.stringify([l.pattern, paramsKey(l.params, schemaFor(l.pattern)), l.brightness ?? 1]);
    if (!groups.has(key)) groups.set(key, { targets: [], pattern: l.pattern, params: { ...l.params }, brightness: l.brightness ?? 1 });
    groups.get(key).targets.push(t);
  }
  return { entries: [...planes, ...groups.values()], unsaved };
}

// A scene entry's deck keys: its targets, or "plane:<id>".
const entryKeys = (e) => (e.plane ? [PLANE_PREFIX + e.plane] : e.targets || []);

// The deck is exactly this saved scene: the same lines, nothing more.
function deckIsScene(name) {
  const sc = S.scenes.find((x) => x.name === name);
  if (!sc) return false;
  const want = {};
  for (const e of sc.entries) for (const t of entryKeys(e)) want[t] = e;
  const targets = new Set([...Object.keys(want), ...Object.keys(S.deck).filter((t) => S.deck[t])]);
  for (const t of targets) {
    const e = want[t];
    const l = S.deck[t];
    if (!e || !l || l.code || l.pattern !== e.pattern || !sameLevel(l.brightness, e.brightness) ||
        !sameParams(l.params, e.params, schemaFor(e.pattern))) return false;
  }
  return true;
}

const deckModified = () => !!S.deckScene && !deckIsScene(S.deckScene);

function describeEntries(entries) {
  return entries.map((e) => `• ${e.pattern} on ${e.plane ? `plane ${planeName(e.plane)}` : e.targets.map(chName).join(", ")}` +
    (e.brightness < 1 ? ` at ${Math.round(e.brightness * 100)}%` : "")).join("\n");
}

// The deck's entries, or null (after saying why) when it can't become a scene.
function sceneEntriesOrExplain() {
  const { entries, unsaved } = deckEntries();
  if (unsaved.length) {
    const names = [...new Set(unsaved.map((t) => S.deck[t].pattern))];
    alert(`Only library patterns can go in a scene. Save ${names.join(", ")} to the library first ` +
      `(click the deck line, then Save to library), then save the scene.\n\nUnsaved code on: ${unsaved.map(chName).join(", ")}`);
    return null;
  }
  if (!entries.length) { banner("The deck is empty: select a pattern, then click a deck slot.", "err"); return null; }
  return entries;
}

// Scenes can't mix inside and outside lights unless they say zone "both".
function zoneFor(entries, existing) {
  const zones = new Set(entries.flatMap((e) => (e.plane ? Object.keys(S.planes.find((p) => p.id === e.plane)?.coverage || {}) : e.targets))
    .map((t) => channel(t)?.zone).filter(Boolean));
  if (zones.size < 2) return existing?.zone ?? undefined;
  if (existing?.zone === "both") return "both";
  return confirm("This deck mixes inside and outside lights. Save the scene for both zones?") ? "both" : null;
}

async function storeScene(name, entries, existing) {
  const zone = zoneFor(entries, existing);
  if (zone === null) return false;
  let res;
  try {
    res = await api("PUT", `/scenes/${encodeURIComponent(name)}`, zone ? { entries, zone } : { entries });
  } catch (e) {
    banner(`Scene not saved: ${e.message}`, "err");
    return false;
  }
  S.deckScene = name;
  saveDeck();
  if (res.warnings?.length) banner(`Saved scene ${name}. Heads up: ${res.warnings.join("; ")}.`, "warn", 8000);
  else banner(`Saved scene ${name}.`, "ok", 2500);
  await loadScenes();
  renderBoard(true);
  return true;
}

async function saveScene() {
  const name = S.deckScene;
  if (!name) return saveSceneAs();
  const entries = sceneEntriesOrExplain();
  if (!entries) return;
  const was = S.scenes.find((sc) => sc.name === name);
  const question = `Overwrite scene ${name} with the deck?\n\nNew:\n${describeEntries(entries)}` +
    (was ? `\n\nReplaces:\n${describeEntries(was.entries)}` : "");
  if (!confirm(question)) return;
  await storeScene(name, entries, was);
}

async function saveSceneAs() {
  const entries = sceneEntriesOrExplain();
  if (!entries) return;
  const name = (prompt("New scene name (lowercase letters, digits, - and _):", "") || "").trim();
  if (!name) return;
  if (!NAME_RE.test(name)) { banner("Scene names use lowercase letters, digits, - and _.", "err"); return; }
  const was = S.scenes.find((sc) => sc.name === name);
  if (was && !confirm(`Overwrite scene ${name} with the deck?\n\n${describeEntries(entries)}`)) return;
  await storeScene(name, entries, was);
}

async function deleteScene() {
  const name = S.deckScene;
  if (!name || !confirm(`Delete scene ${name}? Whatever it started keeps playing, and the deck stays as it is.`)) return;
  try {
    await api("DELETE", `/scenes/${encodeURIComponent(name)}`);
    S.deckScene = null;
    saveDeck();
    banner(`Deleted scene ${name}.`, "ok", 2500);
  } catch (e) {
    banner(`Could not delete: ${e.message}`, "err");
  }
  await loadScenes();
  renderBoard(true);
}

// ---------- controllers, runs & lights ----------

// Polls and post-action refreshes overlap; only the newest request's answer is kept, so a slow poll that started
// before a Send can't put stale runs back on screen.
const latest = { controllers: [0, 0], runs: [0, 0] };
async function fresh(kind, load, apply) {
  const n = ++latest[kind][0];
  let value;
  try { value = await load(); } catch (e) { value = e; }
  if (n <= latest[kind][1]) return;
  latest[kind][1] = n;
  apply(value);
}

async function loadControllers() {
  await fresh("controllers", () => api("GET", "/controllers"), (res) => {
    if (res instanceof Error) { S.online = false; return; }
    S.controllers = res.controllers;
    if (Array.isArray(res.zones)) S.zones = res.zones;
    S.online = true;
  });
}

async function loadRuns() {
  await fresh("runs", () => api("GET", "/runs"), (res) => {
    S.runs = res instanceof Error ? [] : res.runs;
    S.planeRuns = res instanceof Error ? [] : res.plane_runs || [];
    S.superseded = res instanceof Error ? {} : res.superseded || {};
  });
}

function channels() {
  return S.controllers.flatMap((c) => c.channels);
}

function channel(target) {
  for (const c of S.controllers) {
    const ch = c.channels.find((x) => x.target === target);
    if (ch) return ch;
  }
  return null;
}

function chName(target) {
  if (isPlaneKey(target)) return planeName(planeIdOf(target));
  const ch = channel(target);
  return ch?.name || ch?.segment_name || target;
}

function runOn(target) {
  if (isPlaneKey(target)) return S.planeRuns.find((r) => r.plane === planeIdOf(target));
  return S.runs.find((r) => r.targets.includes(target));
}

// A deck key that can be sent: a strip on its board, or a plane that still exists.
const usableKey = (key) => (isPlaneKey(key) ? S.planes.some((p) => p.id === planeIdOf(key)) : !!channel(key)?.on_board);

// The deck line already matches what's playing on its strip (so Send would change nothing there).
function lineMatches(target, line) {
  const run = runOn(target);
  if (!run || !line) return false;
  if (line.code ? run.pattern || S.sentCode.get(run.id) !== line.code : run.pattern !== line.pattern) return false;
  return sameParams(line.params, run.params, run.schema || schemaFor(line.pattern)) &&
    sameLevel(line.brightness, isPlaneKey(target) ? run.brightness : channel(target)?.brightness);
}

function pendingTargets() {
  return Object.keys(S.deck).filter((t) => S.deck[t] && usableKey(t) && !lineMatches(t, S.deck[t]));
}

/** Planes covering a strip channel (staged on deck or playing): [{id, name, mapped, total}]. */
function coveringPlanes(target) {
  const out = [];
  for (const p of S.planes) {
    const cov = p.coverage?.[target];
    if (!cov?.mapped) continue;
    if (!S.deck[PLANE_PREFIX + p.id] && !S.planeRuns.some((r) => r.plane === p.id)) continue;
    out.push({ id: p.id, name: p.name, mapped: cov.mapped, total: cov.total ?? channel(target)?.length });
  }
  return out;
}

const coverText = (c, strip = "") => `${c.name} covers ${c.mapped}${c.total ? ` of ${c.total}` : ""} LEDs${strip ? ` of ${strip}` : ""}; the plane pattern wins there`;

// ---------- the board: planes, then zones; one row per strip ----------

const DEFAULT_ZONES = [{ id: "inside", name: "Inside", area: "inside" }, { id: "outside", name: "Outside", area: "outside" }];
const zoneList = () => (S.zones.length ? S.zones : DEFAULT_ZONES);
// A strip's zone; anything unknown sits in the built-in Inside zone (what lightd reports too).
const zoneOf = (ch) => (zoneList().some((z) => z.id === ch.zone) ? ch.zone : "inside");
const zoneOpen = (zid) => S.zonesOpen[zid] !== false;
const controllerOf = (target) => S.controllers.find((c) => c.id === target.split("/")[0]);
const allDriveKeys = () => [...S.planes.map((p) => PLANE_PREFIX + p.id), ...channels().filter((ch) => ch.on_board).map((ch) => ch.target)];

function toggleZone(zid) {
  if (zoneOpen(zid)) S.zonesOpen[zid] = false;
  else delete S.zonesOpen[zid];
  try { localStorage.setItem(ZONES_OPEN_KEY, JSON.stringify(S.zonesOpen)); } catch { /* storage unavailable */ }
  renderBoard(true);
}

function togglePlanes() {
  S.planesOpen = !S.planesOpen;
  try { localStorage.setItem(PLANES_OPEN_KEY, S.planesOpen ? "1" : "0"); } catch { /* storage unavailable */ }
  renderBoard(true);
}

/** An icon button. off: looks disabled but still explains itself on click (disabled buttons show no tooltip). */
function actBtn(name, label, onclick, { cls = "", off = false, pressed, title } = {}) {
  const b = el("button", {
    class: `btn btn-small btn-ghost btn-icon ${cls}${off ? " is-off" : ""}`, type: "button",
    "aria-label": label, title: title || label, "aria-disabled": off ? "true" : undefined,
    onclick: (e) => { e.stopPropagation(); onclick(e); },
  });
  if (pressed !== undefined) b.setAttribute("aria-pressed", String(!!pressed));
  b.append(icon(name));
  return b;
}

function offlineDot(target) {
  const c = controllerOf(target);
  if (!c || c.online) return null;
  return el("span", { class: "off-dot", title: `${c.name || c.id} is offline${c.error ? `: ${c.error}` : ""}`, "aria-label": "board offline" });
}

function loadHereBtn(keys, label) {
  const okKeys = keys.filter((k) => !placeProblem(k));
  const why = !S.sel ? "Select a pattern first" : okKeys.length ? "" : placeProblem(keys[0]) || "Nothing here can take it";
  return actBtn("corner-down-right", okKeys.length ? `Load ${S.sel.name} here (${label})` : `Load here: ${why}`,
    () => (okKeys.length ? loadHere(okKeys, label) : banner(why, "err", 4000)), { cls: "lh-btn", off: !okKeys.length });
}

function deckDriveBtn(t, name) {
  const on = S.drive.deck.has(t);
  return actBtn("zap", on ? `Stop following the selection on ${name}'s deck line` : `Live drive this deck line: the selection loads into it as you change it (shift-click or long-press the slot too)`,
    () => toggleDeckDrive(t), { cls: `drive-btn${on ? " on" : ""}`, pressed: on });
}

function liveDriveBtn(keys, label) {
  const usable = keys.filter((k) => (isPlaneKey(k) ? true : channel(k)?.on_board));
  const on = usable.length > 0 && usable.every((k) => S.drive.live.has(k));
  return actBtn("zap", on ? `Live drive is on for ${label}. Click to stop` : `${DRIVE_TIP} (${label})`,
    () => toggleLiveDrive(usable, label), { cls: `drive-btn${on ? " on" : ""}`, pressed: on, off: !usable.length });
}

function renderBoard(force = false) {
  const sig = JSON.stringify([S.online, S.controllers, S.zones, S.zonesOpen, S.runs.map((r) => [r.id, r.targets, r.pattern, r.scene, r.params, !!r.error]),
    S.deck, S.deckScene, S.sel && [S.sel.source, S.sel.target, S.sel.name, S.kind, S.preview.ok], [...S.sources.keys()].length, S.scenes.map((s) => s.name),
    S.planes.map((p) => [p.id, p.name, p.leds, p.rev]), S.planeRuns.map((r) => [r.id, r.plane, r.pattern, r.scene, r.params, r.brightness, !!r.error]),
    S.superseded, S.planesOpen, [...S.drive.live], [...S.drive.deck]]);
  if (!force && sig === S.boardSig) return;
  S.boardSig = sig;
  const rows = [];
  if (!S.online) {
    rows.push(el("div", { class: "board-empty" }, "lightd isn't reachable."));
  } else if (!S.controllers.length) {
    rows.push(el("div", { class: "board-empty" }, "No controllers."));
  } else {
    if (S.planes.length) {
      // Planes first, in their own group that folds away (remembered).
      const staged = S.planes.filter((p) => S.deck[PLANE_PREFIX + p.id]).length;
      const playing = S.planes.filter((p) => S.planeRuns.some((r) => r.plane === p.id)).length;
      rows.push(groupHead({
        open: S.planesOpen, toggle: togglePlanes, name: "Planes", icon: true,
        deckNote: [plural(S.planes.length, "plane"), staged ? `${staged} on deck` : ""].filter(Boolean).join(" · "),
        liveNote: `${playing} playing`, keys: S.planes.map((p) => PLANE_PREFIX + p.id), label: "every plane",
      }));
      if (S.planesOpen) for (const p of S.planes) rows.push(planeRow(p));
    }
    const all = channels();
    for (const z of zoneList()) {
      const strips = all.filter((ch) => zoneOf(ch) === z.id);
      if (!strips.length) continue; // empty zones stay hidden
      const keys = strips.map((ch) => ch.target);
      const staged = keys.filter((k) => S.deck[k]).length;
      rows.push(groupHead({
        open: zoneOpen(z.id), toggle: () => toggleZone(z.id), name: z.name, zone: z,
        deckNote: staged ? `${staged} on deck` : "", liveNote: `${strips.filter((ch) => runOn(ch.target)).length} playing`,
        keys, label: z.name,
      }));
      if (zoneOpen(z.id)) for (const ch of strips) rows.push(stripRow(ch));
    }
    const dark = S.controllers.filter((c) => !c.channels.length);
    if (dark.length) {
      rows.push(el("div", { class: "grp-note muted small" },
        `Not reachable yet (strips appear once they answer): ${dark.map((c) => c.name || c.id).join(", ")}`));
    }
  }
  $("board-rows").replaceChildren(...rows);
  // Every row gets an explicit grid row (--r). The Send rail, both header rails and both panel frames span every row,
  // so the headers and Send stay pinned (sticky) inside them while the board scrolls.
  rows.forEach((r, i) => r.style.setProperty("--r", String(i + 2)));
  for (const id of ["send-rail", "bh-deck", "bh-lights", "tint-deck", "tint-live"]) $(id).style.gridRow = `1 / span ${rows.length + 1}`;
  renderDeckHead();
  updateSendButton();
  updateDriveButtons();
  ensureSources();
}

// A zone (or the planes group) heading: fold toggle, name, counts; load here + clear on the deck side, ⚡ on the live side.
function groupHead({ open, toggle, name, zone, icon: planeIcon, deckNote, liveNote, keys, label }) {
  const disclose = el("button", {
    class: "grp-toggle", type: "button", "aria-expanded": String(open),
    title: open ? `Fold ${name} away` : `Show ${name}`, onclick: toggle,
  }, icon(open ? "chevron-down" : "chevron-right", { size: 14 }), planeIcon ? planeIconEl() : null, el("strong", {}, name));
  const staged = keys.filter((k) => S.deck[k]);
  const deckSide = el("div", { class: "grp-head zh-deck" },
    disclose,
    zone?.area === "outside" && zone.id !== "outside" ? el("span", { class: "tag area-tag", title: "Counts as outside for scenes" }, "outside") : null,
    deckNote ? el("span", { class: "muted small grp-note-text" }, deckNote) : null,
    el("span", { class: "spacer" }),
    loadHereBtn(keys, label),
    actBtn("brush", staged.length ? `Clear ${name}'s deck lines` : `Nothing on deck in ${name}`,
      () => (staged.length ? clearKeys(staged, name) : null), { cls: "clear-btn", off: !staged.length }));
  const liveSide = el("div", { class: "grp-head zh-live" },
    el("strong", { class: "zh-name" }, name),
    el("span", { class: "muted small grp-note-text" }, liveNote),
    el("span", { class: "spacer" }),
    // same three slots as a row's actions, so the bolts line up in one column
    el("span", { class: "pe-acts" }, liveDriveBtn(keys, label), el("span", { class: "pe-stop-slot" }), el("span", { class: "pe-stop-slot" })));
  return el("div", { class: `dk-row grp-row${zone ? "" : " planes-head"}`, dataset: { zone: zone?.id || "planes" } }, deckSide, liveSide);
}

function planeIconEl() {
  const span = el("span");
  span.innerHTML = PLANE_ICON;
  return span.firstChild;
}

// A deck slot: the strip (or plane) name first, then what's staged, with load here / live drive / clear on the right.
// Empty slots: click to place the selection. Staged: click to select. Shift-click or long-press: deck live drive.
function deckSlot(t, { name, usable, count, reversed, plane }) {
  const line = S.deck[t];
  const isSel = S.sel?.source === "deck" && S.sel.target === t;
  const armed = S.drive.deck.has(t);
  const why = S.sel ? placeProblem(t) : "";
  const placeable = !line && !!S.sel && !why;
  const activate = (e) => {
    if (e.shiftKey) { toggleDeckDrive(t); return; }
    if (line) selectDeck(t);
    else if (placeable) placeOn(t);
    else if (S.sel && why) banner(why, "err", 4000);
  };
  const head = el("span", { class: "dk-strip" },
    offlineDot(plane ? "" : t),
    el("span", { class: "dk-strip-name" }, name),
    isSel ? el("span", { class: "tag sel-on" }, "selected") : null,
    armed ? el("span", { class: "tag drive-tag", title: "This deck line follows the selection" }, "follows") : null);
  const body = line
    ? [el("span", { class: "dk-name" }, line.pattern,
        el("span", { class: "muted small" }, ` · ${line.from || "on deck"}`),
        line.code ? el("span", { class: "tag warn dk-unsaved", title: "Unsaved code: Send plays it, but it can't go in a scene until it's saved to the library" }, "unsaved") : null,
        (line.brightness ?? 1) < 1 ? el("span", { class: "muted small" }, ` · ${Math.round(line.brightness * 100)}%`) : null,
        ...(plane ? [] : coveringPlanes(t).map((c) => el("span", { class: "tag cover", title: coverText(c) }, `${c.name}: ${c.mapped} LEDs`)))),
      miniCanvas(plane
        ? { plane, pattern: line.code ? null : line.pattern, code: line.code, params: line.params }
        : { pattern: line.code ? null : line.pattern, code: line.code, params: line.params, count, reversed }, plane ? "plane-mini" : "")]
    : [el("span", { class: "dk-blank" }, !usable ? "not on board" : placeable ? "" : "empty"),
      placeable ? el("span", { class: "dk-hint" }, `put ${S.sel.name} here`) : null];
  const acts = el("span", { class: "dk-acts" },
    usable ? loadHereBtn([t], name) : null,
    usable ? deckDriveBtn(t, name) : null,
    line ? actBtn("x", `Empty ${name}'s deck line (Send leaves it alone)`, () => unstage(t), { cls: "dk-x" }) : null);
  const slot = el("div", {
    class: `dk ${line ? "staged" : "empty"}${placeable ? " placeable" : ""}${isSel ? " sel" : ""}${armed ? " armed" : ""}`,
    role: usable ? "button" : undefined, tabindex: usable ? 0 : undefined,
    title: line ? `${line.pattern} · click to select it · shift-click or long-press: live drive`
      : !usable ? "This channel isn't on the board" : placeable ? `Put ${S.sel.name} on ${name}` : S.sel ? why : "Select a pattern first",
    "aria-label": `${name} deck line: ${line ? line.pattern : "empty"}`,
    onclick: (e) => { if (!usable || e.target.closest("button") || slot._longPressed) { slot._longPressed = false; return; } activate(e); },
    onkeydown: (e) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); activate(e); } },
  }, el("div", { class: "dk-main" }, head, ...body), acts);
  if (usable) onLongPress(slot, () => toggleDeckDrive(t));
  return slot;
}

/** Long-press (LONG_PRESS_MS, with a little haptic tap where supported). The click that follows is swallowed. */
function onLongPress(node, fn) {
  let timer = null, x = 0, y = 0;
  const cancel = () => { clearTimeout(timer); timer = null; };
  node.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    x = e.clientX; y = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      node._longPressed = true;
      try { navigator.vibrate?.(15); } catch { /* not supported */ }
      fn();
    }, LONG_PRESS_MS);
  });
  node.addEventListener("pointermove", (e) => { if (timer && Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel(); });
  for (const ev of ["pointerup", "pointercancel", "pointerleave"]) node.addEventListener(ev, cancel);
  node.addEventListener("contextmenu", (e) => { if (node._longPressed) e.preventDefault(); });
}

// A plane's row: its deck line (plane patterns only), the arrow, and what it plays now.
function planeRow(p) {
  const t = PLANE_PREFIX + p.id;
  const line = S.deck[t];
  const run = runOn(t);
  const pending = line && !lineMatches(t, line);
  const isLiveSel = S.sel?.source === "live" && S.sel.target === t;
  const armed = S.drive.live.has(t);
  const arrow = el("div", {
    class: `dk-arrow${pending ? " on" : ""}`,
    title: !line ? "Nothing on deck for this plane" : pending ? "Send changes this plane" : "Already playing",
    "aria-hidden": "true",
  }, pending ? "➜" : "→");
  const chans = Object.keys(p.coverage || {}).length;
  const light = el("div", { class: `pe-chan${isLiveSel ? " sel" : ""}${armed ? " armed" : ""}`, title: `plane ${p.id}` },
    el("span", { class: "pe-chan-text" },
      el("span", { class: "pe-chan-name" }, p.name,
        isLiveSel ? el("span", { class: "tag sel-on" }, "selected") : null),
      run ? playingTag(run, t) : el("span", { class: "idle" }, "no plane pattern"),
      miniCanvas({ plane: p.id, pattern: run?.pattern || null, code: run ? (run.pattern ? null : S.sentCode.get(run.id) ?? null) : null,
        params: run?.params }, "live-bar plane-mini")),
    el("span", { class: "meta" }, `${p.leds} LEDs · ${plural(chans, "strip")}${run && run.brightness < 1 ? ` · ${Math.round(run.brightness * 100)}%` : ""}`),
    el("span", { class: "pe-acts" },
      liveDriveBtn([t], p.name),
      el("span", { class: "pe-stop-slot" }),
      run ? actBtn("square", `Stop ${run.pattern || "editor code"} on ${p.name} (its LEDs go back to their strip patterns)`, () => stopPlane(run), { cls: "pe-stop" })
        : el("span", { class: "pe-stop-slot" })));
  return el("div", { class: "dk-row plane-row", dataset: { target: t } },
    deckSlot(t, { name: p.name, usable: true, plane: p.id }), arrow, light);
}

function stripRow(ch) {
  const t = ch.target;
  const usable = ch.on_board;
  const line = S.deck[t];
  const run = runOn(t);
  const pending = usable && line && !lineMatches(t, line);
  const isLiveSel = S.sel?.source === "live" && S.sel.target === t;
  const armed = S.drive.live.has(t);
  const name = ch.name || ch.segment_name || `Ch ${ch.number}`;

  const arrow = el("div", {
    class: `dk-arrow${pending ? " on" : ""}`,
    title: !line ? "Nothing on deck for this strip" : pending ? "Send changes this strip" : "Already playing",
    "aria-hidden": "true",
  }, pending ? "➜" : "→");

  const light = el("div", { class: `pe-chan${usable ? "" : " disabled"}${isLiveSel ? " sel" : ""}${armed ? " armed" : ""}`, title: t },
    el("span", { class: "pe-chan-text" },
      el("span", { class: "pe-chan-name" }, offlineDot(t), name,
        isLiveSel ? el("span", { class: "tag sel-on" }, "selected") : null),
      run ? playingTag(run, t) : el("span", { class: "idle" }, usable ? "off" : ""),
      S.superseded[t] ? el("span", { class: "idle", title: "A plane pattern plays on these LEDs of this strip; the strip pattern keeps the rest" },
        `plane pattern on ${S.superseded[t]} LEDs`) : null,
      run ? miniCanvas({ pattern: run.pattern, code: run.pattern ? null : S.sentCode.get(run.id) ?? null, params: run.params, count: ch.length, reversed: ch.reversed }, "live-bar") : null),
    el("span", { class: "meta" }, usable
      // a linked Govee white segment makes the channel RGBW too
      ? `${ch.length}px ${ch.rgbw || ch.linked ? "RGBW" : "RGB"}${ch.reversed ? " · rev" : ""}${ch.brightness < 1 ? ` · ${Math.round(ch.brightness * 100)}%` : ""}`
      : "not on board"),
    usable ? el("span", { class: "pe-acts" },
      liveDriveBtn([t], name),
      rowMenu(t, name),
      run ? actBtn("square", `Stop ${run.pattern || "editor code"} on ${name} (it goes black; Undo brings it back)`, () => stopTargets([t]), { cls: "pe-stop" })
        : el("span", { class: "pe-stop-slot" })) : null);

  return el("div", { class: `dk-row${usable ? "" : " disabled"}`, dataset: { target: t } },
    deckSlot(t, { name, usable, count: ch.length, reversed: ch.reversed }), arrow, light);
}

// The ⋮ menu on a strip's light: Identify (blink it so you can spot it).
function rowMenu(t, name) {
  const wrap = el("span", { class: "row-menu-wrap" });
  const menu = el("span", { class: "row-menu", role: "menu", hidden: true },
    el("button", {
      type: "button", role: "menuitem", title: `Blink ${name} for a few seconds so you can spot it`,
      onclick: (e) => { e.stopPropagation(); menu.hidden = true; identify(t, name); },
    }, icon("lightbulb", { size: 14 }), "Identify"));
  const btn = actBtn("more", `More for ${name}`, () => {
    const open = menu.hidden;
    for (const m of document.querySelectorAll(".row-menu")) m.hidden = true;
    menu.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  }, { cls: "menu-btn" });
  btn.setAttribute("aria-haspopup", "menu");
  wrap.append(btn, menu);
  return wrap;
}

async function identify(target, name) {
  try {
    await api("POST", "/identify", { target });
    banner(`Blinking ${name}…`, "ok", 3000);
  } catch (e) {
    banner(`Identify failed: ${e.message}`, "err");
  }
}

// "▶ pattern · scene" on a playing strip; click it to select the live run.
function playingTag(run, target) {
  const label = `▶ ${run.pattern || "editor code"}${run.scene ? ` · ${run.scene}` : ""}`;
  const known = run.pattern || S.sentCode.has(run.id);
  const title = run.error ? `Error: ${run.error.message}` : known ? "Playing now. Click to select it" : "Playing now (code started elsewhere)";
  if (!known) return el("span", { class: `busy${run.error ? " err" : ""}`, title }, label);
  return el("button", {
    class: `busy${run.error ? " err" : ""}`, type: "button", title,
    onclick: () => selectLive(target),
  }, label);
}

function renderDeckHead() {
  const name = S.deckScene;
  const modified = deckModified();
  const label = $("deck-scene");
  label.replaceChildren(...(name
    ? [el("span", {}, "scene: "), el("strong", {}, name), modified ? el("span", { class: "deck-mod" }, " · modified") : ""]
    : [Object.keys(S.deck).length ? "not a saved scene" : ""]));
  const any = Object.values(S.deck).some(Boolean);
  $("scene-save-btn").disabled = !S.online || !name || !modified;
  $("scene-save-btn").title = name ? (modified ? `Overwrite ${name} with the deck` : `The deck is exactly ${name}`) : "Stage a scene first (or use Save as…)";
  $("scene-saveas-btn").disabled = !S.online || !any;
  $("scene-delete-btn").disabled = !S.online || !name;
  $("scene-delete-btn").title = name ? `Delete scene ${name}` : "";
  $("deck-clear-btn").disabled = !any && !name;
  $("stop-all-btn").disabled = !S.online || !(S.runs.length || S.planeRuns.length);
}

function updateSendButton() {
  const n = pendingTargets().length;
  const btn = $("send-btn");
  btn.disabled = !S.online || !n;
  btn.querySelector(".lbl").textContent = n ? `Send ${n}` : "Send";
  const scene = S.deckScene && !deckModified() ? S.deckScene : null;
  btn.title = !Object.values(S.deck).some(Boolean) ? "Nothing on deck"
    : !n ? "Everything on deck is already playing"
    : scene ? `Plays scene ${scene} (${plural(n, "line")} change)` : `Plays the deck on ${plural(n, "line")}`;
}

// ---------- Send / Stop ----------

async function send() {
  const targets = pendingTargets();
  if (!targets.length) return;
  $("send-btn").disabled = true;
  const errors = [];
  const scene = S.deckScene && deckIsScene(S.deckScene) ? S.deckScene : null;
  if (scene) {
    // Exactly a saved scene: activate it, so lightd (and Home Assistant) see the scene as active.
    try {
      const res = await api("POST", `/scenes/${encodeURIComponent(scene)}/activate`);
      errors.push(...(res.errors || []));
    } catch (e) {
      errors.push(e.message);
    }
  } else {
    const groups = new Map();
    for (const t of targets.filter(isPlaneKey)) { // plane lines: one plane run each
      const l = S.deck[t];
      const body = { plane: planeIdOf(t), params: l.params || {}, brightness: l.brightness ?? 1 };
      if (l.code) body.source = l.code;
      else body.pattern = l.pattern;
      try {
        const run = await api("POST", "/runs", body);
        if (l.code) S.sentCode.set(run.id, l.code);
      } catch (e) {
        errors.push(`${l.pattern} on ${chName(t)}: ${e.message}`);
      }
    }
    for (const t of targets.filter((x) => !isPlaneKey(x))) {
      const l = S.deck[t];
      const key = JSON.stringify([l.pattern, l.code, paramsKey(l.params, schemaFor(l.pattern)), l.brightness ?? 1]);
      if (!groups.has(key)) groups.set(key, { line: l, targets: [] });
      groups.get(key).targets.push(t);
    }
    for (const { line, targets: ts } of groups.values()) {
      const body = { targets: ts, params: line.params || {} };
      if (line.code) body.source = line.code;
      else body.pattern = line.pattern;
      try {
        const run = await api("POST", "/runs", body);
        if (line.code) S.sentCode.set(run.id, line.code);
        await api("PUT", "/brightness", { targets: ts, brightness: line.brightness ?? 1 });
      } catch (e) {
        errors.push(`${line.pattern} on ${ts.map(chName).join(", ")}: ${e.message}`);
      }
    }
  }
  await refreshLive();
  // The overlap note: strips the deck sent that a plane covers (the plane pattern wins on those LEDs).
  const covered = targets.filter((t) => !isPlaneKey(t)).flatMap((t) => coveringPlanes(t).map((c) => coverText(c, chName(t))));
  const sentWhat = [plural(targets.filter((t) => !isPlaneKey(t)).length, "strip"), plural(targets.filter(isPlaneKey).length, "plane")]
    .filter((x) => !x.startsWith("0 ")).join(" and ");
  if (errors.length) banner(`Not everything started: ${errors.join("; ")}`, "err");
  else if (covered.length) banner(`${scene ? `Playing scene ${scene}` : `Sent to ${sentWhat}`}. Heads up: ${covered.join("; ")}.`, "warn", 8000);
  else banner(scene ? `Playing scene ${scene}.` : `Sent to ${sentWhat}.`, "ok", 2000);
  saveDeck();
}

// Stop just these channels (they go black); other channels of the same run keep playing. Undo re-posts them.
async function stopTargets(targets) {
  const snap = snapshotRuns(targets);
  try {
    await api("POST", "/stop", { targets });
  } catch (e) {
    banner(`Could not stop: ${e.message}`, "err");
    return;
  }
  for (const t of targets) S.drive.live.delete(t);
  await refreshLive();
  toast(`Stopped ${targets.map(chName).join(", ")}.`, () => restoreRuns(snap));
}

// Stop a plane's plane run: its LEDs go back to whatever their strips play.
async function stopPlane(run) {
  const snap = { strips: [], scenes: [], planes: [{ plane: run.plane, pattern: run.pattern || null,
    code: run.pattern ? null : S.sentCode.get(run.id) ?? null, params: run.params || {}, brightness: run.brightness ?? 1 }] };
  try {
    await api("DELETE", `/runs/${encodeURIComponent(run.id)}`);
  } catch (e) {
    banner(`Could not stop: ${e.message}`, "err");
    return;
  }
  S.drive.live.delete(PLANE_PREFIX + run.plane);
  await refreshLive();
  toast(`Stopped ${planeName(run.plane)}.`, () => restoreRuns(snap));
}

async function stopAll() {
  if (!confirm("Stop everything? Every channel, inside and outside, goes black. (Undo brings it back for a few seconds.)")) return;
  const snap = snapshotRuns();
  try {
    await api("POST", "/blackout");
  } catch (e) {
    banner(`Could not stop: ${e.message}`, "err");
    return;
  }
  S.drive.live.clear();
  S.drive.runs.clear();
  await refreshLive();
  toast("Stopped everything.", () => restoreRuns(snap));
}

// ---------- editor modal ----------

let lastFocus = null;
function openEditor() {
  if (!S.sel) return;
  lastFocus = document.activeElement;
  $("ed-scrim").hidden = false;
  document.body.classList.add("modal-open");
  $("name-input").value = S.sel.name;
  updateSelMarkers();
  setTimeout(() => { editor.refresh(); editor.focus(); }, 0); // CodeMirror measures nothing while hidden
}

function closeEditor() {
  if (!modalOpen()) return;
  $("ed-scrim").hidden = true;
  document.body.classList.remove("modal-open");
  renderSelected();
  lastFocus?.focus?.();
}

// Reset in the editor: the code back to where the selection came from (Ctrl-Z undoes it).
function resetCode() {
  const s = S.sel;
  if (!s || !codeChanged(s)) return;
  editor.setValue(s.base.code);
}

// ---------- polling ----------

async function pollStatus() {
  const pill = $("lightd-status");
  try {
    const s = await api("GET", "/status");
    S.online = true;
    // With the switch's label gone, the pill says when output is off (boards showing their own WLED effects).
    pill.className = s.output === false ? "pill warn" : "pill ok";
    pill.textContent = `lightd · ${s.output === false ? "output off" : `${Math.round(s.actual_fps)} fps`} · ${s.controllers.online}/${s.controllers.total} online`;
    showOutput(s.output);
    updateLiveDot(true, s.output !== false);
  } catch {
    S.online = false;
    pill.className = "pill err";
    pill.textContent = "lightd offline";
    updateLiveDot(false, false);
  }
}

// The pulsing green dot on the Lights header: green while output is live, still while it isn't.
function updateLiveDot(online, live) {
  const dot = $("live-dot");
  dot.classList.toggle("on", online && live);
  dot.title = !online ? "lightd offline" : live ? "live output: what's on the Lights side is on the strips" : "output is off: nothing is reaching the strips";
}

async function refreshLive() {
  await Promise.all([loadControllers(), loadRuns(), loadScenes()]);
  renderBoard(true);
}

let pollCount = 0;
async function poll() {
  await pollStatus();
  // Planes change rarely: every 5th poll (their LED maps only when a plane's rev moves).
  await Promise.all([loadControllers(), loadRuns(), loadScenes(), ++pollCount % 5 === 0 ? loadPlanes() : null]);
  renderBoard();
}

// Pausing freezes t; playing again jumps back to the current time.
function togglePlay() {
  const p = S.preview;
  if (p.playing) p.pausedAt = Date.now() / 1000;
  p.playing = !p.playing;
  $("preview-play").textContent = p.playing ? "Pause" : "Play";
}

async function loadExamples() {
  let examples = [];
  try {
    examples = (await api("GET", "/examples")).examples;
  } catch { /* older lightd without examples */ }
  const select = $("example-select");
  select.hidden = !examples.length;
  select.replaceChildren(
    el("option", { value: "", disabled: true, selected: true }, "start from an example ▾"),
    ...examples.map((e) => el("option", { value: e.name }, e.name)));
  select.onchange = () => {
    const ex = examples.find((e) => e.name === select.value);
    select.value = "";
    if (ex) loadExample(ex);
  };
}

// ---------- boot ----------

// Icons on the page's buttons, the params toggle, library search, live drive buttons, the sticky offsets and the
// phone's mini Selected bar.
function initChrome() {
  iconize($("open-editor-btn"), "pencil");
  iconize($("ask-ai-btn"), "sparkles");
  iconize($("new-btn"), "plus");
  iconize($("save-lib-btn"), "save");
  iconize($("save-btn"), "save");
  iconize($("delete-btn"), "trash");
  iconize($("sel-clear-btn"), "x", { only: true, label: "Deselect" });
  iconize($("wiz-send"), "sparkles");
  iconize($("params-reset"), "reset", { only: true, label: "Reset params and brightness" });
  iconize($("scene-save-btn"), "save");
  iconize($("scene-saveas-btn"), "save-plus");
  iconize($("deck-clear-btn"), "brush", { only: true, label: "Clear the whole deck" });
  iconize($("scene-delete-btn"), "trash", { only: true, label: "Delete this scene" });
  iconize($("stop-all-btn"), "square");
  iconize($("send-btn"), "play");
  iconize($("drive-all-btn"), "zap", { only: true, label: "Live drive every light" });
  iconize($("selbar-drive"), "zap", { only: true, label: "Live drive every light" });
  iconize($("params-toggle"), "chevron-right", { size: 14 });
  for (const id of ["drive-all-btn", "selbar-drive"]) {
    $(id).addEventListener("click", () => toggleLiveDrive(allDriveKeys(), "every light"));
  }
  updateDriveButtons();

  try {
    S.paramsOpen = localStorage.getItem(PARAMS_OPEN_KEY) === "1";
    S.zonesOpen = JSON.parse(localStorage.getItem(ZONES_OPEN_KEY) || "{}") || {};
  } catch { /* storage unavailable */ }
  setParamsOpen(S.paramsOpen);
  $("params-toggle").addEventListener("click", () => setParamsOpen(!S.paramsOpen));
  $("params-chips").addEventListener("click", () => setParamsOpen(true));

  $("library-search").addEventListener("input", (e) => {
    S.libSearch = e.target.value.trim().toLowerCase();
    renderLibrary();
  });
  $("library-search").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && e.target.value) { e.stopPropagation(); e.target.value = ""; S.libSearch = ""; renderLibrary(); }
    if (e.key === "Enter") $("library-list").querySelector(".pe-item")?.click();
  });

  // Row menus close on any outside click.
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".row-menu-wrap")) for (const m of document.querySelectorAll(".row-menu")) m.hidden = true;
  });

  // Sticky offsets: the board's headers and Send pin just under the Selected card (desktop) or the mini bar (phone).
  const selp = $("selp");
  const narrow = window.matchMedia("(max-width: 900px)");
  const setOffsets = () => {
    const top = narrow.matches ? (!$("selbar").hidden ? $("selbar").offsetHeight : 0) : Math.floor(selp.getBoundingClientRect().height);
    document.documentElement.style.setProperty("--stick-top", `${top}px`);
  };
  new ResizeObserver(setOffsets).observe(selp);
  // Row 1 is as tall as the taller board header (they wrap on phones).
  const heads = [...document.querySelectorAll(".head-rail .board-head")];
  const fitHeadSpace = () => {
    document.querySelector(".bh-space").style.height = `${Math.max(...heads.map((h) => h.offsetHeight)) + 4}px`;
  };
  const ro = new ResizeObserver(fitHeadSpace);
  for (const h of heads) ro.observe(h);
  narrow.addEventListener("change", setOffsets);
  // Phone: once the Selected card scrolls away, a one-line bar (name, preview, ⚡, back) sticks to the top.
  new IntersectionObserver(([entry]) => {
    const show = narrow.matches && !entry.isIntersecting && entry.boundingClientRect.bottom < 0 && !!S.sel;
    $("selbar").hidden = !show;
    if (show) $("selbar-name").textContent = S.sel.name;
    setOffsets();
  }, { threshold: 0 }).observe(selp);
  $("selbar-open").addEventListener("click", () => selp.scrollIntoView({ behavior: "smooth", block: "start" }));
  setOffsets();
}

async function bootstrap() {
  editor = CodeMirror($("editor"), {
    value: "",
    mode: "lua",
    lineNumbers: true,
    indentUnit: 2,
    tabSize: 2,
    matchBrackets: true,
    extraKeys: {
      "Ctrl-S": () => saveToLibrary(),
      "Cmd-S": () => saveToLibrary(),
      Tab: (cm) => cm.replaceSelection("  "),
    },
  });
  let timer = null;
  editor.on("change", () => {
    if (settingEditor || !S.sel) return;
    S.sel.code = editor.getValue();
    updateSelMarkers();
    clearTimeout(timer);
    timer = setTimeout(compilePreview, 250);
  });

  $("new-btn").addEventListener("click", (e) => { e.stopPropagation(); toggleNewMenu(); });
  $("new-menu").addEventListener("click", (e) => { const b = e.target.closest("[data-new]"); if (b) newPattern(b.dataset.new); });
  $("new-menu").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); toggleNewMenu(false); $("new-btn").focus(); } });
  document.addEventListener("click", (e) => { if (!$("new-menu").hidden && !e.target.closest(".new-wrap")) toggleNewMenu(false); });
  $("library-filter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    S.libFilter = b.dataset.filter;
    try { localStorage.setItem(LIB_FILTER_KEY, S.libFilter); } catch { /* storage unavailable */ }
    renderLibrary();
  });
  $("square-on").addEventListener("change", () => {
    try { localStorage.setItem(SQUARE_KEY, $("square-on").checked ? "1" : "0"); } catch { /* storage unavailable */ }
    updatePreviewMode();
  });
  $("preview-plane").addEventListener("change", (e) => { S.previewPlane = e.target.value; });
  try {
    S.planesOpen = localStorage.getItem(PLANES_OPEN_KEY) !== "0";
    S.libFilter = localStorage.getItem(LIB_FILTER_KEY) || "all";
    $("square-on").checked = localStorage.getItem(SQUARE_KEY) !== "0";
  } catch { /* storage unavailable */ }
  $("open-editor-btn").addEventListener("click", openEditor);
  $("ask-ai-btn").addEventListener("click", () => toggleWiz());
  $("wiz").addEventListener("submit", sendWiz);
  $("wiz-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) sendWiz(e);
    if (e.key === "Escape") { e.stopPropagation(); toggleWiz(false); }
  });
  $("wiz-close").addEventListener("click", () => toggleWiz(false));
  $("save-lib-btn").addEventListener("click", saveToLibrary);
  $("save-btn").addEventListener("click", saveToLibrary);
  $("sel-clear-btn").addEventListener("click", deselect);
  $("params-reset").addEventListener("click", resetParams);
  $("delete-btn").addEventListener("click", deletePattern);
  $("ed-reset-btn").addEventListener("click", resetCode);
  $("ed-done").addEventListener("click", closeEditor);
  $("ed-close").addEventListener("click", closeEditor);
  $("ed-scrim").addEventListener("mousedown", (e) => { if (e.target === e.currentTarget) closeEditor(); });
  // Esc: the editor keeps its own; the ✨ Ask AI box keeps its own (it stops propagation); otherwise deselect.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("new-menu").hidden) { toggleNewMenu(false); return; }
    if (modalOpen()) { closeEditor(); return; }
    if (!$("wiz").hidden) return;
    deselect();
  });
  $("name-input").addEventListener("input", () => {
    if (!S.sel) return;
    S.sel.name = $("name-input").value.trim().toLowerCase() || "untitled";
    $("sel-name").textContent = S.sel.name;
    updateSelButtons();
  });
  $("send-btn").addEventListener("click", send);
  $("stop-all-btn").addEventListener("click", stopAll);
  $("scene-save-btn").addEventListener("click", saveScene);
  $("scene-saveas-btn").addEventListener("click", saveSceneAs);
  $("scene-delete-btn").addEventListener("click", deleteScene);
  $("deck-clear-btn").addEventListener("click", clearDeck);
  initChrome();
  initOutputSwitch(api, (msg) => banner(msg, "err"));
  $("preview-play").addEventListener("click", togglePlay);
  $("library-select").addEventListener("change", async (e) => {
    if (!(await selectLibrary(e.target.value))) renderLibrary(); // cancelled: put the dropdown back
  });
  $("scene-select").addEventListener("change", (e) => {
    S.scenePick = e.target.value;
    stageScene(S.scenePick);
  });
  $("scene-play").addEventListener("click", () => { if (S.scenePick) activateScene(S.scenePick); });
  window.addEventListener("beforeunload", (e) => {
    const s = S.sel;
    if (s && codeChanged(s) && S.sources.get(s.name) !== s.code && !Object.values(S.deck).some((l) => l?.code === s.code)) e.preventDefault();
  });

  loadDeck();
  renderSelected();

  try {
    await initPreview();
  } catch (e) {
    banner(`Preview unavailable: ${e.message}`, "err");
  }
  requestAnimationFrame(drawPreview);

  initAssistant({
    getSource: () => S.sel?.code ?? "",
    getName: () => S.sel?.name ?? "",
    // Replace the working copy's code; undoable with Ctrl-Z in the editor.
    apply: (code) => {
      if (!S.sel) { setSel(makeSel({ name: "untitled", source: "new", code })); return; }
      editor.setValue(code);
      if (modalOpen()) editor.focus();
    },
    // Start a new working copy with this code (for "make me a new pattern" answers).
    applyAsNew: (code) => {
      if (!confirmDiscard()) return false;
      setSel(makeSel({ name: "untitled", source: "new", code }));
      return true;
    },
    // "" if the code compiles and renders, else the error; null if the preview runtime isn't loaded.
    check: (code) => {
      if (!S.preview.check) return null;
      const count = Math.max(1, Math.min(2000, parseInt($("preview-count").value, 10) || 150));
      return S.preview.check(code, count, Date.now() / 1000);
    },
    banner,
  }).then((enabled) => { $("ask-ai-btn").hidden = !enabled; });

  await Promise.all([loadLibrary(), poll(), loadExamples(), loadPlanes()]);
  for (const id of S.planeMaps.keys()) pushPlaneToLua(id);
  renderScenes();
  renderBoard(true);
  setInterval(poll, POLL_MS);
  pollApiValues();
}

bootstrap();
