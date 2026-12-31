/**
 * Dashboard (/): per-area brightness sliders (live while dragging), long-press an area name for its scenes, and
 * whole-house scene buttons. Talks only to /api/dashboard on this server, which holds the Home Assistant token.
 */
(() => {
  "use strict";

  const API = "/api/dashboard";
  const LONG_PRESS_MS = 450;
  const SEND_EVERY_MS = 150;   // live updates while dragging, at most this often per area
  const POLL_MS = 5000;
  const QUIET_AFTER_TOUCH_MS = 4000;  // don't let polling yank a slider the user just moved
  const SETTLE_MS = 1500;  // after letting go, read the real state once HA has settled

  const $ = (id) => document.getElementById(id);
  const areas = new Map();  // id -> { el, slider, value, name, toggle, lastTouched, dragging, sender, settleTimer }
  const chips = new Map();  // house scene id -> chip button
  let activeHouseScene = null;
  let areaScenes = [];
  let toastTimer = 0;
  // ---------- music (telemeter on demeter, proxied by this server) ----------
  const BUSY_TEXT = { connecting_speaker: "Connecting to the Polk…", switching_output: "Switching audio…",
    launching_spotify: "Opening Spotify…", starting_playback: "Starting…" };
  const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>';
  const ICON_WAIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="18" cy="12" r="2"/></svg>';
  function setPlayIcon(state) {  // "play" | "pause" | "wait"
    const btn = $("music-play");
    btn.innerHTML = state === "pause" ? ICON_PAUSE : state === "wait" ? ICON_WAIT : ICON_PLAY;
    btn.setAttribute("aria-label", state === "pause" ? "Pause" : state === "wait" ? "Starting music" : "Play");
  }
  const music = { enabled: false, playing: false, pending: false, onScreen: true, volTouched: 0, volDragging: false,
    volSender: 0, volQueued: null, fastPoll: 0 };

  function renderMusic(s) {
    music.onScreen = !!s.on_screen;
    music.playing = s.state === "playing";
    $("music-title").textContent = s.track || "Nothing playing";
    $("music-artist").textContent = s.artist || "";
    const img = $("music-art");
    if (s.artwork_url) { if (img.getAttribute("src") !== s.artwork_url) img.src = s.artwork_url; img.hidden = false; $("music-art-ph").hidden = true; }
    else { img.hidden = true; img.removeAttribute("src"); $("music-art-ph").hidden = false; }
    const play = $("music-play");
    if (!music.pending) {
      setPlayIcon(music.playing ? "pause" : "play");
      play.classList.remove("busy");
    }
    const vol = $("music-volume");
    const quiet = music.volDragging || Date.now() - music.volTouched < QUIET_AFTER_TOUCH_MS;
    if (!quiet && typeof s.volume === "number") vol.value = s.volume;
    for (const id of ["music-prev", "music-play", "music-next", "music-volume"]) $(id).disabled = !music.onScreen;
    if (music.pending) $("music-play").disabled = true;
    const text = !music.onScreen ? "The shop account isn't on screen on demeter." : (s.busy ? (BUSY_TEXT[s.busy] || "Working…") : "");
    if (text && text !== music.lastStatus) toast(text, true);
    music.lastStatus = text;
    renderJam(s);
  }

  function renderJam(s) {
    const button = $("music-jam");
    const jam = s.jam || {};
    music.jamUrl = jam.url || "";
    music.jamStatus = jam.extension_online ? "Starting the Jam…" : "Jam unavailable (Spotify extension offline)";
    button.classList.toggle("dimmed", !music.jamUrl);
    button.setAttribute("aria-label", music.jamUrl ? "Open Spotify Jam (hold to copy link)" : "Spotify Jam unavailable");
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast("Link copied"); }
    catch (_) {
      const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); toast("Link copied"); } catch (e) { toast("Couldn't copy the link", true); }
      ta.remove();
    }
  }

  async function musicRefresh(force = false) {
    if (!music.enabled || (document.hidden && !force)) return;
    try { renderMusic(await call("GET", "/music")); }
    catch (_) { /* keep the dashboard usable during a transient poll failure */ }
  }

  async function musicAction(action) {
    try { renderMusic(await call("POST", `/music/${action}`, {})); }
    catch (e) { toast(e.message, true); }
  }

  async function musicPlayPause() {
    if (music.pending) return;
    if (music.playing) {  // optimistic pause
      music.playing = false; setPlayIcon("play");
      return musicAction("pause");
    }
    music.pending = true;
    const btn = $("music-play"); btn.classList.add("busy"); btn.disabled = true; setPlayIcon("wait");
    music.fastPoll = setInterval(() => musicRefresh(true), 1000);  // live step text while play runs (~30 s max)
    try { renderMusic(await call("POST", "/music/play", {})); }
    catch (e) { toast(e.message, true); }
    finally {
      clearInterval(music.fastPoll); music.pending = false;
      btn.disabled = !music.onScreen; btn.classList.remove("busy");
      setPlayIcon(music.playing ? "pause" : "play");
      musicRefresh(true);
    }
  }

  function sendVolume(value) {  // at most one PUT per SEND_EVERY_MS while dragging; the last value always goes out
    music.volQueued = value;
    if (music.volSender) return;
    const flush = () => {
      if (music.volQueued === null) { music.volSender = 0; return; }
      const v = music.volQueued; music.volQueued = null;
      call("PUT", "/music/volume", { volume: v }).catch((x) => toast(x.message, true));
      music.volSender = setTimeout(flush, SEND_EVERY_MS);
    };
    flush();
  }

  function setupMusic() {
    $("music-play").addEventListener("click", musicPlayPause);
    $("music-prev").addEventListener("click", () => musicAction("previous"));
    $("music-next").addEventListener("click", () => musicAction("next"));
    attachLongPress($("music-jam"), () => {
      if (music.jamUrl) copyText(music.jamUrl);
    }, () => {
      if (music.jamUrl) window.open(music.jamUrl, "_blank", "noopener");
      else toast(music.jamStatus);
    });
    const vol = $("music-volume");
    vol.addEventListener("pointerdown", () => { music.volDragging = true; music.volTouched = Date.now(); });
    const release = () => { music.volDragging = false; music.volTouched = Date.now(); };
    vol.addEventListener("pointerup", release); vol.addEventListener("pointercancel", release); vol.addEventListener("change", release);
    vol.addEventListener("input", () => { music.volTouched = Date.now(); sendVolume(Math.round(Number(vol.value))); });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) musicRefresh(); });
    setInterval(musicRefresh, POLL_MS);
    musicRefresh();
  }

  // ---------- visuals (Cantrip / NYE / Plex Visuals on the TV, via telemeter) ----------
  const VIS_KEY = "lights.visuals.pick";
  const VIS_BUSY = { closing_other_kiosk: "Closing the other screen on demeter…", starting_sunshine: "Starting Sunshine on demeter…",
    pinning_mic: "Picking the mic…", starting_cantrip: "Starting Cantrip…", starting_nye: "Starting the countdown…",
    waking_tv: "Waking the TV…", starting_stream: "Starting Moonlight on the TV…", waiting_for_stream: "Waiting for the stream…",
    ending_stream: "Ending the stream…", closing_kiosks: "Closing demeter's screens…", starting_plex: "Opening Plex on the TV…",
    waiting_for_plex: "Waiting for Plex…", resetting_tv: "Resetting the TV…",
    starting_peachcore: "Starting peachcore on demeter…", loading_peachcore: "Loading the pattern in peachcore…",
    closing_peachcore: "Closing peachcore…" };
  const VIS_GROUPS = { plex: "Plex Visuals", peachcore: "peachcore" };
  const VIS_ICONS = { cantrip: "/img/visuals/cantrip.svg", nye: "/img/visuals/nye.svg", plex: "/img/visuals/plex.svg",
    peachcore: "/img/visuals/peachcore.svg" };
  const vis = { enabled: false, pending: false, fastPoll: 0, itemsKey: "", plexWarned: false, peachWarned: false, last: null,
    value: "", items: [], open: false, cursor: -1, retry: null };
  // Play retries a launch that stalled (TV slow to wake, Moonlight or Cantrip not up in time: telemeter's 5xx timeouts
  // usually work on a second go). Never for these: they'd fail the same way again, or someone else is mid-launch.
  const VIS_TRIES = 3;
  const VIS_RETRY_PAUSE_MS = 3000;
  const VIS_NO_RETRY = new Set(["busy", "unknown_item", "not_on_screen", "not_configured", "not_deployed",
    "moonlight_app_missing"]);

  function visStatus(s) {
    if (s.busy) return [VIS_BUSY[s.busy] || "Working…", false];
    if (vis.retry) return [vis.retry, false];
    if (vis.pending) return ["Starting…", false];
    const a = s.active;
    if (a && (a.kind === "cantrip" || a.kind === "nye")) return [`Streaming ${a.title} from demeter`, true];
    if (a && a.kind === "peachcore") return [`Streaming ${a.title} (peachcore) from demeter`, true];
    if (a) return [`Playing ${a.title} on the TV`, true];
    if (!s.tv || !s.tv.on) return ["TV is off (Play turns it on)", false];
    return ["Nothing playing", false];
  }

  function visDuration(min) {
    if (typeof min !== "number" || min <= 0) return "";
    if (min < 60) return `${Math.round(min)} min`;
    const h = min / 60;
    return `${h < 10 ? Math.round(h * 10) / 10 : Math.round(h)} h`;
  }

  function visIcon(kind) {
    const img = document.createElement("img");
    img.className = "vpick-ico";
    img.alt = "";
    img.src = VIS_ICONS[kind] || "";
    if (!VIS_ICONS[kind]) img.hidden = true;
    return img;
  }

  // Custom picker (button + listbox) instead of a native <select>, so each row can carry its source's logo.
  function buildVisualsList(items) {
    const list = $("visuals-list");
    list.textContent = "";
    vis.items = [];
    let group = null;
    items.forEach((it) => {
      const label = VIS_GROUPS[it.kind];
      if (label && group !== it.kind) {
        group = it.kind;
        const h = document.createElement("div");
        h.className = "vpick-group";
        h.setAttribute("role", "presentation");
        h.textContent = label;
        list.appendChild(h);
      } else if (!label) group = null;
      const n = vis.items.length;
      const opt = document.createElement("div");
      opt.className = "vpick-opt" + (label ? " grouped" : "");
      opt.id = `vopt-${n}`;
      opt.setAttribute("role", "option");
      opt.dataset.value = `${it.kind}:${it.id}`;
      opt.dataset.index = String(n);
      opt.title = it.title;
      const title = document.createElement("span");
      title.className = "vpick-title";
      title.textContent = it.title;
      opt.append(visIcon(it.kind), title);
      const dur = visDuration(it.duration_min);
      if (dur) {
        const d = document.createElement("span");
        d.className = "vpick-dur";
        d.textContent = dur;
        opt.appendChild(d);
      }
      list.appendChild(opt);
      vis.items.push({ value: opt.dataset.value, kind: it.kind, title: it.title, el: opt });
    });
  }

  function setVisValue(value, remember = false) {
    const item = vis.items.find((i) => i.value === value) || null;
    vis.value = item ? item.value : "";
    for (const i of vis.items) i.el.setAttribute("aria-selected", i === item ? "true" : "false");
    $("visuals-pick-label").textContent = item ? item.title : (vis.items.length ? "Pick something" : "Nothing to show");
    $("visuals-pick").title = item ? item.title : "";
    const box = $("visuals-icon");
    box.classList.toggle("has-logo", Boolean(item && VIS_ICONS[item.kind]));
    if (item && VIS_ICONS[item.kind]) {
      let img = box.querySelector("img");
      if (!img) { img = document.createElement("img"); img.alt = ""; box.appendChild(img); }
      if (img.getAttribute("src") !== VIS_ICONS[item.kind]) img.src = VIS_ICONS[item.kind];
    }
    if (remember && vis.value) { try { localStorage.setItem(VIS_KEY, vis.value); } catch (_) { /* private mode */ } }
    if (vis.last) syncVisualsButtons(vis.last);
  }

  function visCursor(n) {
    if (!vis.items.length) return;
    vis.cursor = Math.max(0, Math.min(vis.items.length - 1, n));
    vis.items.forEach((i, k) => i.el.classList.toggle("active", k === vis.cursor));
    const el = vis.items[vis.cursor].el;
    $("visuals-list").setAttribute("aria-activedescendant", el.id);
    el.scrollIntoView({ block: "nearest" });
  }

  function openVisuals() {
    if (vis.open || !vis.items.length) return;
    vis.open = true;
    const list = $("visuals-list");
    list.hidden = false;
    $("visuals-pick").setAttribute("aria-expanded", "true");
    $("visuals-pick-wrap").classList.add("open");
    $("visuals-status").classList.add("covered");  // the list opens over it; don't let its top edge peek out
    const cur = vis.items.findIndex((i) => i.value === vis.value);
    // scroll the picked row to the middle of the list first, then mark it
    if (cur >= 0) { const el = vis.items[cur].el; list.scrollTop = el.offsetTop - list.clientHeight / 2 + el.offsetHeight / 2; }
    visCursor(cur >= 0 ? cur : 0);
    list.focus({ preventScroll: true });
  }

  function closeVisuals(refocus = true) {
    if (!vis.open) return;
    vis.open = false;
    $("visuals-list").hidden = true;
    $("visuals-pick").setAttribute("aria-expanded", "false");
    $("visuals-pick-wrap").classList.remove("open");
    $("visuals-status").classList.remove("covered");
    if (refocus) $("visuals-pick").focus({ preventScroll: true });
  }

  function syncVisualsButtons(s) {
    const working = vis.pending || Boolean(s.busy);
    $("visuals-play").disabled = working || !vis.value;
    $("visuals-stop").disabled = working;
    $("visuals-play").classList.toggle("busy", working);
  }

  function renderVisuals(s) {
    vis.last = s;
    const items = s.items || [];
    const key = JSON.stringify(items.map((i) => [i.kind, i.id, i.title, i.duration_min]));
    if (key !== vis.itemsKey) {
      vis.itemsKey = key;
      const want = vis.value || localStorage.getItem(VIS_KEY) || "";
      buildVisualsList(items);
      $("visuals-pick").disabled = !vis.items.length;
      setVisValue(vis.items.some((i) => i.value === want) ? want : (vis.items[0] ? vis.items[0].value : ""));
      if (vis.open) { if (vis.items.length) visCursor(vis.cursor); else closeVisuals(false); }
    }
    const [text, live] = visStatus(s);
    const st = $("visuals-status");
    st.textContent = text;
    st.classList.toggle("live", live);
    syncVisualsButtons(s);
    if (s.plex_error && !vis.plexWarned) { vis.plexWarned = true; toast(s.plex_error, true); }
    if (s.peachcore_error && !vis.peachWarned) { vis.peachWarned = true; toast(s.peachcore_error, true); }
  }

  async function visualsRefresh(force = false) {
    if (!vis.enabled || (document.hidden && !force)) return;
    try { renderVisuals(await call("GET", "/visuals")); }
    catch (e) {
      if (e.code === "not_deployed") { vis.enabled = false; $("visuals").hidden = true; return; }
      $("visuals-status").textContent = e.message;
    }
  }

  const visSleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visRetryable = (e) => !VIS_NO_RETRY.has(e.code) && !(e.status >= 400 && e.status < 500);

  // after a failed try: wait out a launch telemeter is still finishing (our proxy gives up at 75 s, it may not have),
  // then report whether the item we asked for ended up playing anyway
  async function visSettled(body) {
    const end = Date.now() + 90000;
    let s = null;
    while (Date.now() < end) {
      try { s = await call("GET", "/visuals"); } catch (_) { s = null; }
      if (s && !s.busy) break;
      await visSleep(1500);
    }
    if (s) renderVisuals(s);
    const a = s && s.active;
    return Boolean(a && body && a.kind === body.kind && String(a.id) === String(body.id));
  }

  async function visualsRun(path, body, { retry = false } = {}) {
    if (vis.pending) return;
    vis.pending = true;
    vis.retry = null;
    if (vis.last) renderVisuals(vis.last);
    vis.fastPoll = setInterval(() => visualsRefresh(true), 1000);  // live step text while it runs (up to ~60 s)
    try {
      for (let attempt = 1; ; attempt++) {
        try { renderVisuals(await call("POST", path, body)); break; }
        catch (e) {
          if (!retry || attempt >= VIS_TRIES || !visRetryable(e)) {
            toast(attempt > 1 ? `${e.message} (gave up after ${attempt} tries)` : e.message, true);
            break;
          }
          vis.retry = `Didn't take: ${e.message} Checking…`;
          if (vis.last) renderVisuals(vis.last);
          if (await visSettled(body)) break;  // it got there after all
          vis.retry = `Didn't take: ${e.message} Trying again (${attempt + 1} of ${VIS_TRIES})…`;
          if (vis.last) renderVisuals(vis.last);
          await visSleep(VIS_RETRY_PAUSE_MS);
        }
      }
    } finally {
      clearInterval(vis.fastPoll);
      vis.pending = false;
      vis.retry = null;
      visualsRefresh(true);
    }
  }

  function setupVisuals() {
    const btn = $("visuals-pick");
    const list = $("visuals-list");
    btn.addEventListener("click", () => (vis.open ? closeVisuals() : openVisuals()));
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); openVisuals(); }
    });
    list.addEventListener("click", (e) => {
      const opt = e.target.closest?.(".vpick-opt");
      if (!opt) return;
      setVisValue(opt.dataset.value, true);
      closeVisuals();
    });
    list.addEventListener("pointermove", (e) => {
      const opt = e.target.closest?.(".vpick-opt");
      if (opt && e.pointerType === "mouse") visCursor(Number(opt.dataset.index));
    });
    list.addEventListener("keydown", (e) => {
      const page = Math.max(1, Math.floor(list.clientHeight / 44));
      const moves = { ArrowDown: vis.cursor + 1, ArrowUp: vis.cursor - 1, Home: 0, End: vis.items.length - 1,
        PageDown: vis.cursor + page, PageUp: vis.cursor - page };
      if (e.key in moves) { e.preventDefault(); visCursor(moves[e.key]); return; }
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (vis.items[vis.cursor]) setVisValue(vis.items[vis.cursor].value, true);
        closeVisuals();
      } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeVisuals(); }
      else if (e.key === "Tab") closeVisuals(false);
    });
    document.addEventListener("pointerdown", (e) => {
      if (vis.open && !e.target.closest?.("#visuals-pick-wrap")) closeVisuals(false);
    });
    $("visuals-play").addEventListener("click", () => {
      const v = vis.value;
      const i = v.indexOf(":");
      if (i < 0) return;
      try { localStorage.setItem(VIS_KEY, v); } catch (_) { /* private mode */ }
      visualsRun("/visuals/launch", { kind: v.slice(0, i), id: v.slice(i + 1) }, { retry: true });
    });
    $("visuals-stop").addEventListener("click", () => visualsRun("/visuals/stop", {}));
    document.addEventListener("visibilitychange", () => { if (!document.hidden) visualsRefresh(); });
    setInterval(visualsRefresh, POLL_MS);
    visualsRefresh(true);  // fill the picker even if the page loads in a background tab
  }

  // ---------- helpers ----------

  async function call(method, path, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(API + path, opts);
    let data = null;
    try { data = await resp.json(); } catch (_) { /* empty body */ }
    if (!resp.ok) {
      const err = new Error((data && data.message) || `HTTP ${resp.status}`);
      err.code = data && data.code;
      err.status = resp.status;
      throw err;
    }
    if (data && data.warnings && data.warnings.length) toast(data.warnings[0], true);
    return data;
  }

  function toast(msg, isError = false) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.toggle("error", isError);
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), isError ? 4500 : 1800);
  }

  function banner(msg) {
    const b = $("banner");
    b.hidden = !msg;
    b.textContent = msg || "";
  }

  function buzz() {
    if (navigator.vibrate) navigator.vibrate(12);
  }

  function showValue(area, pct) {
    area.slider.style.setProperty("--pct", `${pct}%`);
    area.value.textContent = area.toggleOnly ? (pct > 0 ? "On" : "Off") : (pct > 0 ? `${pct}%` : "Off");
    area.value.classList.toggle("on", pct > 0);
    area.toggle.textContent = pct > 0 ? "Turn off" : "Turn on";
    area.toggle.setAttribute("aria-pressed", String(pct > 0));
  }

  /** Sends the latest value at most every SEND_EVERY_MS, never two requests in flight, and always the final value. */
  function makeSender(id) {
    let pending = null, inFlight = false, last = 0, timer = 0;
    async function flush() {
      timer = 0;
      if (inFlight || pending === null) return;
      const wait = SEND_EVERY_MS - (Date.now() - last);
      if (wait > 0) { timer = setTimeout(flush, wait); return; }
      const value = pending;
      pending = null;
      inFlight = true;
      last = Date.now();
      try {
        await call("PUT", `/areas/${encodeURIComponent(id)}/brightness`, { brightness: value });
      } catch (e) {
        toast(e.message, true);
      } finally {
        inFlight = false;
        if (pending !== null && !timer) flush();
      }
    }
    const send = (value) => {
      pending = value;
      if (!timer) flush();
    };
    send.busy = () => inFlight || pending !== null;
    return send;
  }

  /** Once the user lets go (and the last value is sent), wait for HA to settle, then show the real level. */
  function scheduleSettle(area) {
    clearTimeout(area.settleTimer);
    area.settleTimer = setTimeout(() => {
      if (area.dragging) return;
      if (area.sender.busy()) { scheduleSettle(area); return; }
      area.lastTouched = 0;
      refresh();
    }, SETTLE_MS);
  }

  // ---------- areas ----------

  function buildArea(info) {
    const el = document.createElement("div");
    el.className = "area";
    el.innerHTML = `
      <div class="area-head">
        <button type="button" class="area-name"><span class="label"></span><span class="scene-dot" hidden></span></button>
        <span class="area-value">–</span>
      </div>
      <input type="range" min="0" max="100" step="1" value="0">
      <button type="button" class="area-toggle" hidden>Turn on</button>`;
    const name = el.querySelector(".area-name");
    const slider = el.querySelector("input");
    const value = el.querySelector(".area-value");
    const toggle = el.querySelector(".area-toggle");
    name.querySelector(".label").textContent = info.name;
    slider.setAttribute("aria-label", `${info.name} brightness`);

    const area = { el, slider, value, name, toggle, toggleOnly: false, lastTouched: 0, dragging: false,
                   sender: makeSender(info.id), settleTimer: 0 };
    areas.set(info.id, area);

    slider.addEventListener("input", () => {
      const pct = Number(slider.value);
      area.lastTouched = Date.now();
      clearTimeout(area.settleTimer);
      showValue(area, pct);
      area.sender(pct);
    });
    slider.addEventListener("pointerdown", () => { area.dragging = true; clearTimeout(area.settleTimer); });
    const release = () => { area.dragging = false; area.lastTouched = Date.now(); scheduleSettle(area); };
    slider.addEventListener("pointerup", release);
    slider.addEventListener("pointercancel", release);
    slider.addEventListener("change", release);

    // Areas with only on/off lights get a toggle instead of a slider.
    toggle.addEventListener("click", () => {
      const pct = Number(slider.value) > 0 ? 0 : 100;
      slider.value = pct;
      area.lastTouched = Date.now();
      showValue(area, pct);
      area.sender(pct);
      scheduleSettle(area);
    });

    attachLongPress(name, () => openSheet(info), () => toast("Hold the name for scenes ✿"));
    return el;
  }

  /** Long press (touch or mouse) or right-click opens the scene sheet; a short tap gives a hint. */
  function attachLongPress(el, onLong, onTap = () => {}) {
    let timer = 0, fired = false, startX = 0, startY = 0;
    const cancel = () => { clearTimeout(timer); timer = 0; el.classList.remove("pressing"); };
    el.addEventListener("pointerdown", (e) => {
      fired = false;
      startX = e.clientX; startY = e.clientY;
      el.classList.add("pressing");
      timer = setTimeout(() => { fired = true; cancel(); buzz(); onLong(); }, LONG_PRESS_MS);
    });
    el.addEventListener("pointermove", (e) => {
      if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cancel();
    });
    el.addEventListener("pointerup", cancel);
    el.addEventListener("pointerleave", cancel);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!fired) { fired = true; cancel(); onLong(); } });
    el.addEventListener("click", (e) => {
      if (fired) { e.preventDefault(); return; }
      onTap();
    });
    el.addEventListener("keydown", (e) => {  // keyboard: Enter/Space opens scenes
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onLong(); }
    });
  }

  // ---------- scene sheet ----------

  function openSheet(info) {
    $("sheet-title").textContent = info.name;
    const box = $("sheet-scenes");
    box.innerHTML = "";
    for (const scene of areaScenes) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.scene = scene.id;
      b.textContent = scene.label;
      b.addEventListener("click", async () => {
        closeSheet();
        const area = areas.get(info.id);
        try {
          const res = await call("POST", `/areas/${encodeURIComponent(info.id)}/scenes/${encodeURIComponent(scene.id)}`);
          toast(`${info.name}: ${scene.label}`);
          showAreaScene(area, res && res.active_scene ? res.active_scene : scene.id);
          area.lastTouched = 0;
          setTimeout(refresh, 600);
        } catch (e) {
          toast(e.message, true);
        }
      });
      box.appendChild(b);
    }
    $("sheet-backdrop").hidden = false;
    $("sheet").hidden = false;
  }

  function closeSheet() {
    $("sheet-backdrop").hidden = true;
    $("sheet").hidden = true;
  }

  $("sheet-backdrop").addEventListener("click", closeSheet);
  $("sheet-cancel").addEventListener("click", closeSheet);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });

  // ---------- whole-house scenes ----------

  /** The chip of the house scene that's on now gets `active`; the others lose it. */
  function setActiveChip(id) {
    activeHouseScene = id || null;
    for (const [sid, chip] of chips) {
      chip.classList.toggle("active", sid === activeHouseScene);
      chip.setAttribute("aria-pressed", String(sid === activeHouseScene));
    }
  }

  /** A small dot after an area's name while one of its scenes (long-press sheet) is what it shows. */
  function showAreaScene(area, sceneId) {
    if (!area) return;
    const dot = area.name.querySelector(".scene-dot");
    const label = sceneId ? (areaScenes.find((s) => s.id === sceneId) || {}).label || sceneId : "";
    dot.hidden = !sceneId;
    dot.dataset.scene = sceneId || "";
    dot.title = label ? `Scene: ${label}` : "";
  }

  function buildHouseScenes(scenes) {
    const box = $("house-scenes");
    box.innerHTML = "";
    chips.clear();
    for (const scene of scenes) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.dataset.scene = scene.id;
      b.textContent = scene.label;
      b.setAttribute("aria-pressed", "false");
      chips.set(scene.id, b);
      b.addEventListener("click", async () => {
        if (b.classList.contains("busy")) return;
        const before = activeHouseScene;
        for (const c of chips.values()) c.classList.remove("active");
        b.classList.add("busy");
        try {
          // The server answers once HA's scene timestamp is newer than the click and lightd reports it active.
          const res = await call("POST", `/scenes/${encodeURIComponent(scene.id)}`);
          if (!res || !res.confirmed) throw new Error(`${scene.label} didn't confirm (Home Assistant or lightd didn't report it on)`);
          setActiveChip(scene.id);
          toast(`Whole house: ${scene.label}`);
          for (const a of areas.values()) { a.lastTouched = 0; showAreaScene(a, null); }
          setTimeout(refresh, 600);
        } catch (e) {
          setActiveChip(before);
          toast(e.message, true);
        } finally {
          b.classList.remove("busy");
        }
      });
      box.appendChild(b);
    }
  }

  // ---------- state ----------

  async function refresh() {
    if (document.hidden) return;
    let data;
    try {
      const resp = await fetch(API + "/state");
      data = await resp.json();
      if (!resp.ok) throw new Error(data.message || `HTTP ${resp.status}`);
    } catch (e) {
      banner(`Can't read light state: ${e.message}`);
      return;
    }
    banner(data.warnings && data.warnings.length ? data.warnings.join(" · ") : "");
    const anyBusy = [...chips.values()].some((c) => c.classList.contains("busy"));
    if (!anyBusy && "active_scene" in data) setActiveChip(data.active_scene);
    const now = Date.now();
    for (const [id, st] of Object.entries(data.areas || {})) {
      const area = areas.get(id);
      if (!area) continue;
      area.el.classList.toggle("unavailable", st.lights > 0 && st.available === 0 && st.brightness === null);
      showAreaScene(area, st.active_scene || null);
      const toggleOnly = st.dimmable === false;
      if (toggleOnly !== area.toggleOnly) {
        area.toggleOnly = toggleOnly;
        area.el.classList.toggle("toggle-only", toggleOnly);
        area.slider.hidden = toggleOnly;
        area.toggle.hidden = !toggleOnly;
      }
      if (area.dragging || now - area.lastTouched < QUIET_AFTER_TOUCH_MS) continue;
      if (st.brightness === null || st.brightness === undefined) {
        area.value.textContent = "–";
        continue;
      }
      const pct = toggleOnly ? (st.on ? 100 : 0) : st.brightness;
      area.slider.value = pct;
      showValue(area, pct);
    }
  }

  async function init() {
    let info;
    try {
      info = await call("GET", "");
    } catch (e) {
      banner(`Dashboard unavailable: ${e.message}`);
      return;
    }
    if (!info.ha) banner("Home Assistant isn't configured (HA_URL / HA_TOKEN), so only the LED strips will respond.");
    areaScenes = info.area_scenes || [];
    music.enabled = Boolean(info.music);
    $("music").hidden = !music.enabled;
    if (music.enabled) { setPlayIcon("play"); setupMusic(); }
    vis.enabled = Boolean(info.visuals);
    $("visuals").hidden = !vis.enabled;
    if (vis.enabled) setupVisuals();
    buildHouseScenes(info.house_scenes || []);
    const box = $("areas");
    for (const a of info.areas || []) box.appendChild(buildArea(a));
    await refresh();
    setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
  }

  init();
})();
