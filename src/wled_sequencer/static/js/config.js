/**
 * Lighting setup page (/config): adopted controllers with their channels, plus discovery.
 *
 * lightd owns the configuration: everything here goes through its REST API (via the web
 * server's /engine/* proxy). Edits stay in a local draft until "Save & apply", which sends
 * controllers.json to lightd (PUT /api/config); lightd validates, saves and applies it.
 * A channel is one of the board's LED outputs; its name is stored as
 * {"channels": [{"name": ...}, ...]} in output order.
 */

const API = "/engine/api";
const POLL_MS = 3000;
const STATUS_POLL_MS = 5000;
const IDENTIFY_SECONDS = 6;
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const S = {
  meta: null, // last GET /api/config: {path, writable, error, controllers, zones}
  original: {}, // controllers as loaded, for Revert
  originalZones: null, // zone list as loaded
  controllers: [], // [{key, id, ip, port, channels: [{name, ...}], extra}]
  zones: [], // draft zone list [{key, id, name, area}], display order
  saved: "",
  savedZones: "",
  live: [], // GET /api/controllers: what lightd knows about each saved controller's board
  discovery: { boards: [] },
  open: new Set(), // controller keys whose channels are expanded
  identifying: new Map(), // "ip:port" -> {timer, channel}
};
let nextKey = 1;

// ---------- helpers ----------

// A board's IP as a link to its own WLED page (new tab). It doesn't toggle the controller card it sits in.
function wledLink(ip) {
  return el("a", {
    class: "wled-link", href: `http://${ip}/`, target: "_blank", rel: "noopener",
    title: `Open WLED on ${ip}`, onclick: (e) => e.stopPropagation(),
  }, ip);
}

// ["a", node, null, "b"] -> [a, " · ", node, " · ", b]: a meta line that can hold links.
function joinMeta(parts) {
  return parts.filter(Boolean).flatMap((p, i) => (i ? [" · ", p] : [p]));
}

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
const tag = (text, kind = "", title) => el("span", { class: `tag ${kind}`, title }, text);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function normMac(mac) {
  return (mac || "").toLowerCase().replace(/[^0-9a-f]/g, "");
}

function fmtMac(mac) {
  const m = normMac(mac);
  return m.length === 12 ? m.match(/../g).join(":") : mac || "";
}

function suggestId(name) {
  const s = (name || "").toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "controller";
}

// Key-order-independent JSON, so reordered-but-equal drafts don't look dirty.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function banner(message, kind = "") {
  const b = $("banner");
  if (!message) {
    b.hidden = true;
    return;
  }
  b.hidden = false;
  b.className = `banner ${kind}`;
  b.replaceChildren(...(Array.isArray(message) ? message : [message]));
}

async function api(method, path, body) {
  const resp = await fetch(API + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.message || `${resp.status} ${resp.statusText}`);
  return data;
}

// ---------- draft <-> file ----------

function controllersFromFile(controllers) {
  return Object.entries(controllers || {}).map(([id, entry]) => {
    const { ip, port, channels, ...extra } = entry;
    return {
      key: nextKey++,
      id,
      ip: ip || "",
      port: port ?? 4048,
      channels: (channels || []).map((ch) => ({ ...ch, name: ch.name || "" })),
      extra,
    };
  });
}

function controllersToFile() {
  const out = {};
  for (const c of S.controllers) {
    const entry = { ...c.extra, ip: c.ip.trim(), port: Number(c.port) };
    // Keep channels up to the last one that has a name (or other saved keys).
    const channels = c.channels.map(({ name, ...rest }) => ({ ...rest, name: name.trim() }));
    while (channels.length && !channels[channels.length - 1].name && Object.keys(channels[channels.length - 1]).length === 1) {
      channels.pop();
    }
    if (channels.length) entry.channels = channels;
    out[c.id.trim()] = entry;
  }
  return out;
}

const isDirty = () => canonical(controllersToFile()) !== S.saved || canonical(zonesToFile()) !== S.savedZones;

// ---------- zones ----------

const BUILTIN_ZONES = ["inside", "outside"];
const ZONE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function zonesFromFile(zones) {
  const list = (zones && zones.length ? zones : [
    { id: "inside", name: "Inside", area: "inside" }, { id: "outside", name: "Outside", area: "outside" },
  ]).map((z) => ({ key: nextKey++, id: z.id, name: z.name || z.id, area: z.area || "inside" }));
  for (const id of BUILTIN_ZONES) {
    if (!list.some((z) => z.id === id)) list.push({ key: nextKey++, id, name: id === "inside" ? "Inside" : "Outside", area: id });
  }
  return list;
}

function zonesToFile() {
  return S.zones.map((z) => ({ id: z.id, name: z.name.trim() || z.id, area: BUILTIN_ZONES.includes(z.id) ? z.id : z.area }));
}

// Channels (draft) that sit in a zone, as "controller/n Name" labels. Channels with no zone are Inside.
function channelsInZone(zid) {
  const out = [];
  for (const c of S.controllers) {
    c.channels.forEach((ch, i) => {
      if ((ch.zone || "inside") === zid) out.push(`${c.id.trim()}/${i + 1}${ch.name.trim() ? ` ${ch.name.trim()}` : ""}`);
    });
  }
  return out;
}

function zoneIdFor(name) {
  const base = (name || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 28) || "zone";
  const taken = new Set(S.zones.map((z) => z.id));
  if (!taken.has(base) && ZONE_ID_RE.test(base)) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now() % 1000}`;
}

function addZone() {
  const name = (prompt("New zone name (e.g. Kitchen):") || "").trim().slice(0, 40);
  if (!name) return;
  S.zones.push({ key: nextKey++, id: zoneIdFor(name), name, area: "inside" });
  renderAll();
}

function deleteZone(z) {
  const members = channelsInZone(z.id);
  const msg = members.length
    ? `Delete zone "${z.name}"? Its ${plural(members.length, "strip")} move to Inside:\n\n${members.join("\n")}`
    : `Delete zone "${z.name}"?`;
  if (!confirm(msg)) return;
  for (const c of S.controllers) for (const ch of c.channels) if (ch.zone === z.id) delete ch.zone;
  S.zones = S.zones.filter((x) => x !== z);
  renderAll();
}

function moveZone(z, delta) {
  const i = S.zones.indexOf(z);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= S.zones.length) return;
  [S.zones[i], S.zones[j]] = [S.zones[j], S.zones[i]];
  renderAll();
}

let dragZone = null;

function renderZones() {
  const list = $("zones-list");
  if (!list) return;
  if (list.contains(document.activeElement) && document.activeElement.matches("input[type=text]")) return;
  list.replaceChildren(...S.zones.map((z, i) => {
    const builtin = BUILTIN_ZONES.includes(z.id);
    const count = channelsInZone(z.id).length;
    const area = el("div", { class: "seg", role: "group", "aria-label": `${z.name} area` },
      ...["inside", "outside"].map((a) => el("button", {
        type: "button",
        class: `seg-btn${(builtin ? z.id : z.area) === a ? " on" : ""}`,
        disabled: builtin,
        title: builtin ? "Built-in zone: its area is fixed" : `Counts as ${a} for scenes (scenes may not mix inside and outside)`,
        "aria-pressed": String((builtin ? z.id : z.area) === a),
        onclick: () => { z.area = a; renderAll(); },
      }, a)));
    const row = el("div", {
      class: "zone-row", draggable: "true",
      ondragstart: (e) => { dragZone = z; e.dataTransfer.effectAllowed = "move"; row.classList.add("dragging"); },
      ondragend: () => { dragZone = null; row.classList.remove("dragging"); },
      ondragover: (e) => { if (dragZone && dragZone !== z) { e.preventDefault(); row.classList.add("drop"); } },
      ondragleave: () => row.classList.remove("drop"),
      ondrop: (e) => {
        e.preventDefault();
        row.classList.remove("drop");
        if (!dragZone || dragZone === z) return;
        S.zones = S.zones.filter((x) => x !== dragZone);
        S.zones.splice(S.zones.indexOf(z), 0, dragZone);
        renderAll();
      },
    },
      el("span", { class: "zone-grip", title: "Drag to reorder", "aria-hidden": "true" }, "⋮⋮"),
      el("input", {
        type: "text", class: "zone-name", value: z.name, maxlength: "40", "aria-label": `Zone ${z.id} name`,
        oninput: (e) => { z.name = e.target.value; renderHeader(); },
        onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); },
      }),
      el("span", { class: "zone-count muted small", title: `${plural(count, "strip")} in this zone` }, String(count)),
      area,
      el("button", { type: "button", class: "btn btn-small btn-ghost", title: "Move up", "aria-label": `Move ${z.name} up`, disabled: i === 0, onclick: () => moveZone(z, -1) }, "↑"),
      el("button", { type: "button", class: "btn btn-small btn-ghost", title: "Move down", "aria-label": `Move ${z.name} down`, disabled: i === S.zones.length - 1, onclick: () => moveZone(z, 1) }, "↓"),
      builtin
        ? el("span", { class: "zone-lock muted small", title: "Built-in zone: rename it, but it can't be deleted" }, "built-in")
        : el("button", { type: "button", class: "btn btn-small btn-danger btn-ghost", title: "Delete zone (its strips move to Inside)", "aria-label": `Delete ${z.name}`, onclick: () => deleteZone(z) }, "Delete"),
    );
    return row;
  }));
}

// ---------- board matching ----------

function nodeForController(c) {
  const nodes = S.discovery.boards || [];
  const mac = normMac(c.extra.mac);
  const host = (c.extra.host || "").toLowerCase();
  const byIdentity =
    (mac && nodes.find((n) => normMac(n.mac || n.info?.mac) === mac)) ||
    (host && nodes.find((n) => (n.hostname || "").toLowerCase() === host)) ||
    null;
  const byIp = nodes.find((n) => n.ip === c.ip.trim()) || null;
  return { node: byIdentity || byIp, moved: byIdentity && byIdentity.ip !== c.ip.trim() ? byIdentity.ip : null };
}

function controllerForNode(n) {
  const mac = normMac(n.mac || n.info?.mac);
  const host = (n.hostname || "").toLowerCase();
  return S.controllers.find(
    (c) =>
      c.ip.trim() === n.ip ||
      (mac && normMac(c.extra.mac) === mac) ||
      (host && (c.extra.host || "").toLowerCase() === host),
  );
}

// What's known about a draft controller's board: lightd's live view when the controller is saved
// with this IP, otherwise whatever discovery found. channels: [{start, length, pins}] or [].
function boardFor(c) {
  const live = S.live.find((l) => l.id === c.id.trim() && l.configured_ip === c.ip.trim() && l.port === Number(c.port));
  if (live) {
    return {
      known: live.online || !!live.board,
      online: live.online,
      error: live.error,
      ledCount: live.board?.led_count,
      channels: live.channels.filter((ch) => ch.on_board),
      moved: live.ip !== live.configured_ip ? live.ip : null,
    };
  }
  const { node, moved } = nodeForController(c);
  const info = node?.info || {};
  return {
    known: !!node,
    online: !!node?.online,
    error: node?.probe_error,
    ledCount: info.led_count,
    channels: info.channels || [],
    moved,
  };
}

// ---------- identify ----------

async function identify(ip, port, { ledCount, ledStart = 0, ranges, channel = null } = {}) {
  const key = `${ip}:${port}`;
  const current = S.identifying.get(key);
  const stopping = current && current.channel === channel;
  try {
    await api("POST", "/identify", {
      ip,
      port,
      led_count: ledCount || undefined,
      led_start: ledStart || undefined,
      ranges,
      seconds: IDENTIFY_SECONDS,
      stop: stopping || undefined,
    });
    clearTimeout(current?.timer);
    S.identifying.delete(key);
    if (!stopping) {
      const timer = setTimeout(() => { S.identifying.delete(key); renderControllers(); renderDiscovery(); }, IDENTIFY_SECONDS * 1000);
      S.identifying.set(key, { timer, channel });
    }
  } catch (e) {
    banner(`Identify failed: ${e.message}`, "err");
  }
  renderControllers();
  renderDiscovery();
}

// channel: null for the whole board, else the channel index being blinked.
function identifyButton(ip, port, opts = {}) {
  if (!ip) return null;
  const channel = opts.channel ?? null;
  const current = S.identifying.get(`${ip}:${port}`);
  const active = !!current && current.channel === channel;
  return el("button", {
    class: `btn btn-small${active ? " active" : ""}`,
    title: active ? "Stop blinking" : channel === null ? "Blink this board's LEDs so you can spot it" : "Blink only this output's LEDs",
    onclick: (e) => { e.stopPropagation(); identify(ip, Number(port) || 4048, { ...opts, channel }); },
  }, active ? "Blinking…" : "Identify");
}

// ---------- rendering: controllers ----------

function renderControllers() {
  const list = $("controllers-list");
  const typing = list.contains(document.activeElement) && document.activeElement.matches("input[type=text]");
  if (typing) return; // don't clobber a name being typed
  list.replaceChildren(
    ...(S.controllers.length
      ? S.controllers.map(renderControllerCard)
      : [el("div", { class: "empty" }, "No controllers yet. Adopt a board found on the network below, or add one by hand.")]),
  );
}

function renderControllerCard(c) {
  const board = boardFor(c);
  const { moved } = board;
  const outputs = board.channels;
  const open = S.open.has(c.key);
  const ip = c.ip.trim();

  let status;
  if (moved) status = el("span", { class: "pill warn", title: `This board now answers at ${moved}` }, `moved to ${moved}`);
  else if (S.live.find((l) => l.id === c.id.trim())?.segments?.reset) status = el("span", { class: "pill warn", title: "WLED lost its segments; restore them below" }, "segments reset");
  else if (board.online) status = el("span", { class: "pill ok" }, "online");
  else if (board.known) status = el("span", { class: "pill warn", title: board.error || "" }, "offline");
  else status = el("span", { class: "pill", title: board.error || "" }, "not seen");

  const count = Math.max(outputs.length, c.channels.length);
  const named = c.channels.filter((ch) => ch.name.trim()).length;
  const meta = joinMeta([
    ip ? wledLink(ip) : "no IP",
    c.extra.name,
    board.ledCount ? `${board.ledCount} LEDs` : null,
    count ? `${plural(count, "channel")}${named ? `, ${named} named` : ""}` : null,
  ]);

  const head = el("div", { class: "ctrl-head", onclick: () => { open ? S.open.delete(c.key) : S.open.add(c.key); renderControllers(); } },
    el("span", { class: "chev" }, "▸"),
    el("div", { style: "min-width:0" },
      el("div", { class: "ctrl-id" }, c.id),
      el("div", { class: "ctrl-meta" }, meta)),
    el("span", { class: "spacer" }),
    status,
    identifyButton(ip, c.port, { ledCount: board.ledCount }),
    el("button", { class: "btn btn-small btn-ghost", title: "Edit controller", onclick: (e) => { e.stopPropagation(); openControllerDialog({ mode: "edit", controller: c }); } }, "Edit"),
  );

  const notes = [];
  const live = S.live.find((l) => l.id === c.id.trim());
  const seg = live?.segments || {};
  if (seg.reset) {
    const boot = el("input", { type: "checkbox", checked: true });
    notes.push(el("div", { class: "ctrl-note seg-reset" },
      tag("⚠ segments reset", "warn"), "Segments were reset (power cycle?).",
      el("button", {
        class: "btn btn-small btn-primary",
        title: "Send the saved Govee RGB / Govee White segments back to the board",
        onclick: (e) => { e.stopPropagation(); restoreSegments(c.id.trim(), boot.checked, e.target); },
      }, "Restore segments"),
      el("label", { class: "check small", title: "Also save the restored layout as a WLED preset and make it the boot preset, so the board comes up right by itself" },
        boot, "and make it the boot preset")));
  }
  if (moved) {
    notes.push(el("div", { class: "ctrl-note" },
      tag("IP changed", "warn"), `Board found at ${moved}.`,
      el("button", { class: "btn btn-small", onclick: () => { c.ip = moved; renderAll(); } }, "Use new IP")));
  }
  if (!outputs.length) {
    notes.push(el("div", { class: "ctrl-note muted" },
      board.online ? "The board didn't report its LED outputs." : "Board not reachable yet, so its LED outputs are unknown."));
  } else if (c.channels.length > outputs.length) {
    notes.push(el("div", { class: "ctrl-note" },
      tag("board", "warn"), `The board now has ${plural(outputs.length, "output")}; ${c.channels.length - outputs.length} named channel(s) have no output.`));
  }

  const channels = [];
  for (let ch = 0; ch < count; ch++) channels.push(renderChannel(c, ch, outputs[ch], ip));

  const body = el("div", { class: "ctrl-body" },
    notes,
    channels,
    !outputs.length
      ? el("div", { class: "row", style: "margin-top:8px" },
          el("button", { class: "btn btn-small btn-ghost", onclick: () => { c.channels.push({ name: "" }); renderAll(); } }, "+ Add channel"))
      : null,
    live?.online && outputs.length
      ? el("div", { class: "row small muted", style: "margin-top:8px" },
          seg.saved ? (seg.match ? "Segments match the saved known-good layout." : "Segments differ from the saved layout.")
            : "No known-good segment layout saved.",
          el("span", { class: "spacer" }),
          el("button", {
            class: "btn btn-small btn-ghost",
            title: "Remember the board's current WLED segments, so they can be restored after a power cycle",
            onclick: (e) => saveSegments(c.id.trim(), e.target),
          }, "Save as known-good"))
      : null,
  );

  return el("div", { class: `card ctrl${open ? " open" : ""}` }, head, body);
}

function renderChannel(c, ch, output, ip) {
  while (c.channels.length <= ch) c.channels.push({ name: "" });
  const entry = c.channels[ch];
  const nameInput = el("input", {
    type: "text",
    class: "channel-label",
    value: entry.name,
    maxlength: "64",
    placeholder: "Name this channel, e.g. Front truss",
    "aria-label": `Channel ${ch + 1} name`,
    oninput: (e) => { entry.name = e.target.value; renderHeader(); },
    onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); },
  });

  // Channels come from the board's segments; a Govee RGB + Govee White pair is one linked channel.
  const segName = output ? (output.segment_name ?? output.name) : null;
  const white = output?.white;
  const details = output
    ? [
        output.pins?.length ? `GPIO ${output.pins.join(",")}` : null,
        white ? `${output.length} RGB + ${white.length} white px` : `${output.length} px`,
        output.rgbw && !white ? "RGBW" : null,
      ].filter(Boolean).join(" · ")
    : "no output on board";
  if (segName && !white) nameInput.placeholder = `Name this channel (segment: ${segName})`;
  const linkedTag = white
    ? tag("linked", "", `Segments "${segName}" and its white segment are driven as one channel: the pattern's r, g, b go to the RGB LEDs, its w to the white LEDs`)
    : null;

  // The segment and its LED output disagree (e.g. the output was lengthened in WLED but not the segment).
  const warnTag = output?.warnings?.length
    ? tag("⚠ segment mismatch", "warn", output.warnings.join("\n\n"))
    : null;

  const extra = !output
    ? el("button", {
        class: "btn btn-small btn-ghost",
        title: "Forget this channel",
        onclick: () => { c.channels.splice(ch, 1); renderAll(); },
      }, "Remove")
    : identifyButton(ip, c.port, output.ranges?.length > 1
        ? { ranges: output.ranges, channel: ch } // spaced or linked segments: only the LEDs it lights
        : { ledStart: output.start, ledCount: output.length, channel: ch });

  // Stored only when true, so untouched channels stay {"name": ""} and get trimmed on save.
  const reversed = el("label", { class: "check small muted", title: "Pixel 0 is at the far end of the strip" },
    el("input", {
      type: "checkbox",
      checked: !!entry.reversed,
      onchange: (e) => {
        if (e.target.checked) entry.reversed = true;
        else delete entry.reversed;
        renderHeader();
      },
    }),
    "Reversed");

  // No zone = the built-in Inside zone; stored only when it's another zone, so untouched channels stay {"name": ""}
  // and get trimmed on save. Zones come from the Zones panel (S.zones, draft order).
  const current = entry.zone && S.zones.some((z) => z.id === entry.zone) ? entry.zone : "inside";
  const zoneSelect = el("select", {
    class: "channel-zone small",
    "aria-label": `Channel ${ch + 1} zone`,
    title: "Zone: groups strips on the Lights page; its area (inside/outside) keeps scenes from mixing the two",
    onchange: (e) => {
      if (e.target.value !== "inside") entry.zone = e.target.value;
      else delete entry.zone;
      renderHeader();
      renderZones();
    },
  },
    ...S.zones.map((z) => el("option", { value: z.id, selected: z.id === current }, z.name.trim() || z.id)),
  );

  return el("div", { class: "channel" },
    el("div", { class: "channel-top" },
      el("span", { class: "channel-name" }, `Ch ${ch + 1}`),
      nameInput,
      linkedTag,
      warnTag,
      el("span", { class: "channel-stat" }, details),
      zoneSelect,
      reversed,
      extra));
}

// ---------- known-good segments (Govee boards after a power cycle) ----------

async function restoreSegments(id, bootPreset, btn) {
  btn.disabled = true;
  btn.textContent = "Restoring…";
  try {
    const res = await api("POST", `/controllers/${encodeURIComponent(id)}/segments/restore`, { boot_preset: bootPreset });
    banner(`${id}: segments restored, linked channel is back${res.boot_preset ? ` (saved as boot preset ${res.boot_preset})` : ""}.`, "ok");
  } catch (e) {
    banner(`${id}: restore failed: ${e.message}`, "err");
  }
  await pollLive();
  renderControllers();
}

async function saveSegments(id, btn) {
  if (!confirm(`Save ${id}'s current WLED segments as its known-good layout? Restores will put these back.`)) return;
  btn.disabled = true;
  try {
    await api("POST", `/controllers/${encodeURIComponent(id)}/segments/save`);
    banner(`${id}: segments saved as known-good.`, "ok");
  } catch (e) {
    banner(`${id}: not saved: ${e.message}`, "err");
  }
  await pollLive();
  renderControllers();
}

// ---------- rendering: discovery ----------

function renderDiscovery() {
  const d = S.discovery;
  const unadopted = (d.boards || []).filter((n) => !controllerForNode(n));
  const summary = $("discovery-summary");
  if (!d.enabled) summary.textContent = "Discovery is off. Add boards by IP";
  else if (unadopted.length) summary.textContent = `${plural(unadopted.length, "unadopted board")} discovered`;
  else summary.textContent = "No unadopted boards found";

  const status = $("discovery-status");
  if (d.error) status.textContent = d.error;
  else if (d.enabled) status.textContent = "Browsing mDNS for WLED boards. Other subnets/VLANs need Add by IP.";
  else status.textContent = "";

  $("discovered-list").replaceChildren(
    ...(unadopted.length
      ? unadopted.map((n) => {
          const info = n.info || {};
          const outputs = info.channels || [];
          let st;
          if (!n.online && n.source === "mdns") st = tag("offline", "warn");
          else if (n.probe_error && !n.info) st = tag("no HTTP answer", "warn", n.probe_error);
          else if (!n.info) st = tag("probing…");
          return el("div", { class: "disc-item" },
            el("div", { class: "disc-info" },
              el("div", {}, info.name || n.instance || n.ip, " ", st),
              el("div", { class: "small muted" },
                joinMeta([n.hostname, n.ip ? wledLink(n.ip) : null, info.led_count ? `${info.led_count} LEDs` : null,
                  outputs.length ? plural(outputs.length, "output") : null]))),
            identifyButton(n.ip, 4048, { ledCount: info.led_count }),
            el("button", { class: "btn btn-small btn-primary", onclick: () => openControllerDialog({ mode: "adopt", node: n }) }, "Adopt…"));
        })
      : [el("div", { class: "muted small" }, "Every board found so far is adopted.")]),
  );
}

// ---------- rendering: header ----------

function renderHeader() {
  const dirty = isDirty();
  $("dirty-indicator").textContent = dirty ? "Unsaved changes" : "";
  $("save-btn").disabled = !dirty || !S.meta?.writable;
  $("revert-btn").disabled = !dirty;
  const path = S.meta?.path;
  $("file-paths").textContent = path ? `Controllers (managed by lightd): ${path}` : "";
}

function renderAll() {
  renderHeader();
  renderZones();
  renderControllers();
  renderDiscovery();
}

// ---------- controller dialog (adopt / add / edit) ----------

const cdlg = { mode: "adopt", node: null, controller: null };

function openControllerDialog({ mode, node = null, controller = null }) {
  Object.assign(cdlg, { mode, node, controller });
  const info = node?.info || {};
  if (mode === "edit") {
    $("c-title").textContent = `Edit ${controller.id}`;
    $("c-summary").textContent = [controller.extra.name, controller.extra.host, fmtMac(controller.extra.mac)].filter(Boolean).join(" · ");
    $("c-id").value = controller.id;
    $("c-ip").value = controller.ip;
    $("c-port").value = controller.port;
    $("c-ok").textContent = "Done";
    $("c-remove").hidden = false;
  } else {
    $("c-title").textContent = mode === "adopt" ? "Adopt board" : "Add controller";
    $("c-summary").textContent = node
      ? [info.name || node.instance, node.hostname, node.ip, info.led_count ? `${info.led_count} LEDs` : null].filter(Boolean).join(" · ")
      : "For a board discovery can't see.";
    $("c-id").value = suggestNewId(info.name || node?.instance);
    $("c-ip").value = node?.ip || "";
    $("c-port").value = 4048;
    $("c-ok").textContent = mode === "adopt" ? "Adopt" : "Add";
    $("c-remove").hidden = true;
  }
  $("c-errors").replaceChildren();
  $("controller-dialog").showModal();
}

function suggestNewId(name) {
  const taken = new Set(S.controllers.map((c) => c.id.trim()));
  if (name && !/^wled$/i.test(name) && !taken.has(suggestId(name))) return suggestId(name);
  for (let i = 1; i < 1000; i++) {
    const id = `wled_${String(i).padStart(2, "0")}`;
    if (!taken.has(id)) return id;
  }
  return suggestId(name);
}

function initControllerDialog() {
  $("c-cancel").addEventListener("click", () => $("controller-dialog").close());
  $("c-remove").addEventListener("click", () => {
    const c = cdlg.controller;
    if (!confirm(`Remove ${c.id}? Its channel names are removed too.`)) return;
    S.controllers = S.controllers.filter((x) => x !== c);
    $("controller-dialog").close();
    renderAll();
  });
  $("controller-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const id = $("c-id").value.trim();
    const ip = $("c-ip").value.trim();
    const port = parseInt($("c-port").value, 10);
    const errs = [];
    if (!ID_RE.test(id)) errs.push("ID can use letters, digits, '_', '-' and '.'");
    if (S.controllers.some((c) => c !== cdlg.controller && c.id.trim() === id)) errs.push(`"${id}" is already a controller`);
    if (!ip) errs.push("IP address is required");
    if (!(port >= 1 && port <= 65535)) errs.push("Port must be 1–65535");
    if (errs.length) {
      $("c-errors").replaceChildren(...errs.map((m) => el("li", {}, m)));
      return;
    }

    if (cdlg.mode === "edit") {
      Object.assign(cdlg.controller, { id, ip, port });
    } else {
      const node = cdlg.node;
      const info = node?.info || {};
      const extra = {};
      if (info.name || node?.instance) extra.name = info.name || node.instance;
      if (node?.mac || info.mac) extra.mac = fmtMac(node.mac || info.mac);
      if (node?.hostname) extra.host = node.hostname;
      const c = { key: nextKey++, id, ip, port, channels: [], extra };
      S.controllers.push(c);
      S.open.add(c.key); // show its channels straight away, ready for naming
    }
    $("controller-dialog").close();
    renderAll();
  });
}

// ---------- load / save / polling ----------

function showConfigProblems(meta) {
  if (meta.error) banner(`lightd can't read ${meta.path}: ${meta.error}`, "err");
  else if (!meta.writable) {
    banner([
      "lightd can't write ", el("code", {}, meta.path),
      ". Under Docker it runs as uid 10001: make the config directory writable, e.g. ",
      el("code", {}, "sudo chown -R 10001 config"), ".",
    ], "err");
  }
}

async function load() {
  const meta = await api("GET", "/config");
  S.meta = meta;
  S.original = meta.controllers || {};
  S.originalZones = meta.zones || null;
  resetDraft();
  showConfigProblems(meta);
}

function resetDraft() {
  S.controllers = controllersFromFile(S.original);
  S.saved = canonical(controllersToFile());
  S.zones = zonesFromFile(S.originalZones);
  S.savedZones = canonical(zonesToFile());
  S.open = new Set(S.controllers.map((c) => c.key));
}

async function save() {
  $("save-btn").disabled = true;
  try {
    const res = await api("PUT", "/config", { controllers: controllersToFile(), zones: zonesToFile() });
    S.meta = res;
    S.original = res.controllers;
    S.originalZones = res.zones || null;
    const openIds = new Set(S.controllers.filter((c) => S.open.has(c.key)).map((c) => c.id.trim()));
    resetDraft();
    S.open = new Set(S.controllers.filter((c) => openIds.has(c.id)).map((c) => c.key));
    banner("Saved and applied.", "ok");
    await pollLive();
    renderAll();
    pollStatus();
  } catch (e) {
    banner(`Not saved: ${e.message}`, "err");
    renderHeader();
  }
}

async function pollLive() {
  try {
    S.live = (await api("GET", "/controllers")).controllers;
  } catch {
    S.live = [];
  }
}

async function refreshBoards() {
  const btn = $("refresh-btn");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  try {
    S.live = (await api("POST", "/controllers/refresh")).controllers;
    const offline = S.live.filter((c) => !c.online);
    banner(offline.length
      ? `Refreshed. Couldn't reach ${offline.map((c) => c.id).join(", ")}.`
      : `Refreshed ${plural(S.live.length, "board")}.`, offline.length ? "err" : "ok");
    renderControllers();
    pollStatus();
  } catch (e) {
    banner(`Refresh failed: ${e.message}`, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh";
  }
}

async function pollDiscovery() {
  try {
    S.discovery = await api("GET", "/discovered");
  } catch (e) {
    S.discovery = { ...S.discovery, error: `lightd unreachable: ${e.message}` };
  }
}

async function poll() {
  await Promise.all([pollLive(), pollDiscovery()]);
  renderControllers();
  renderDiscovery();
}

async function pollStatus() {
  const pill = $("daemon-status");
  try {
    const s = await api("GET", "/status");
    pill.className = "pill ok";
    pill.textContent = `lightd · ${s.controllers.online}/${s.controllers.total} online`;
    pill.title = `${Math.round(s.actual_fps)} fps, ${plural(s.runs, "pattern")} running`;
  } catch {
    pill.className = "pill err";
    pill.textContent = "lightd offline";
    pill.title = "The configuration can't be loaded or saved until lightd is running";
  }
}

async function bootstrap() {
  initControllerDialog();
  $("save-btn").addEventListener("click", save);
  $("revert-btn").addEventListener("click", () => {
    resetDraft();
    banner(null);
    renderAll();
  });
  $("add-controller-btn").addEventListener("click", () => openControllerDialog({ mode: "add" }));
  $("add-zone-btn").addEventListener("click", addZone);
  // Zone names re-render the channel selects once editing ends.
  $("zones-list").addEventListener("focusout", (e) => setTimeout(() => {
    if (e.target.matches("input[type=text]") && document.activeElement !== e.target) renderAll();
  }));
  $("refresh-btn").addEventListener("click", refreshBoards);
  $("rescan-btn").addEventListener("click", async () => {
    try {
      await api("POST", "/discovered/rescan");
      await poll();
    } catch (e) {
      banner(`Rescan failed: ${e.message}`, "err");
    }
  });
  $("probe-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const ip = $("probe-ip").value.trim();
    if (!ip) return;
    try {
      await api("POST", "/discovered/probe", { ip });
      $("probe-ip").value = "";
      banner(null);
      await poll();
    } catch (err) {
      banner(err.message, "err");
    }
  });
  // Re-render once focus leaves a channel name (re-rendering is skipped while typing).
  $("controllers-list").addEventListener("focusout", (e) => setTimeout(() => {
    if (e.target.matches("input[type=text]") && document.activeElement !== e.target) renderAll();
  }));
  window.addEventListener("beforeunload", (e) => {
    if (S.meta && isDirty()) e.preventDefault();
  });

  pollStatus();
  setInterval(pollStatus, STATUS_POLL_MS);
  try {
    await load();
  } catch (e) {
    banner(`Could not load the configuration from lightd: ${e.message}`, "err");
    return;
  }
  renderAll();
  await poll();
  setInterval(poll, POLL_MS);
}

document.addEventListener("DOMContentLoaded", bootstrap);
