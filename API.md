# Driving the lights (for agents)

`lightd` runs Lua patterns on WLED boards. You control it over a JSON REST API at
**`https://lights.julianverse.net/engine/api`**. The web UI is at `https://lights.julianverse.net` (pattern editor; setup at `/config`).

Writing patterns? `GET https://lights.julianverse.net/docs` returns the full Lua pattern guide as markdown (runtime
contract, helpers, params, sandbox rules, common mistakes, examples, and the check → preview → save workflow).

## Concepts

- **Target**: `controller/channel`, 1-based, e.g. `wled_01/2`. A channel is a WLED segment. A Govee light's RGB and
  white segments are one linked channel (e.g. `govee_01/1`). List them with `GET /controllers`.
- **Pattern**: Lua defining `pixel(n, t, p)` that returns `r, g, b[, w]` in 0..1. `n` is 0..`COUNT-1`, `t` is Unix
  time in seconds, `p` holds params. Built-ins (used by scenes): `solid`, `white`, `rainbow`, `twinkle`. More examples
  (`chase`, `breathe`, `fire`, `gradient`, `scanner`, `strobe`, `wave`, …) are plain files in `patterns/examples/`,
  listed by `GET /examples` and `GET /examples/<name>`; they aren't runnable by name until saved as your own pattern.
  Leave `w` out and white LEDs are used automatically.
- **Run**: a pattern + params on one or more targets. Starting a run on a channel replaces whatever ran there.
- **Scene**: a saved set of runs, activated by name.
- **API value**: a key/value pair stored in lightd (in memory) and set over REST, e.g. live audio levels. Patterns
  read them through `type = "api"` params. See [Live values](#live-values-api-params).
- **Output switch**: when off, nothing is sent and the boards show their own WLED effects.
- **Plane**: a 2D map of LEDs on a flat surface, for patterns that work by position. See [Planes](#planes-planes-2d-led-maps).

## Common calls

```sh
API=https://lights.julianverse.net/engine/api

curl $API/status                      # fps, boards online, runs, errors
curl $API/controllers                 # boards, channels (target, name, length, linked, rgbw), brightness
curl -X POST $API/controllers/refresh  # re-read every board's segments and pixel counts now (else every 30 s)
curl $API/patterns                    # library with each pattern's params schema
curl $API/runs                        # what's playing
curl "$API/logs?level=warning&limit=100"   # recent log (also ?since=<seq>, ?format=text); web view at /logs
curl https://lights.julianverse.net/clock   # current Unix time, 2 decimals, plain text (e.g. 1760000000.12); the t patterns see

# Play a library pattern (params are optional; unknown ones fall back to defaults)
curl -X POST $API/runs -H 'Content-Type: application/json' \
  -d '{"targets": ["wled_01/1", "wled_01/2"], "pattern": "solid", "params": {"color": "#ff4000"}}'

curl -X PATCH  $API/runs/<id> -d '{"params": {"speed": 0.5}}'   # change params (or "brightness") live
curl -X DELETE $API/runs/<id>                                   # stop one run (its channels go black)
curl -X POST $API/runs -H 'Content-Type: application/json' \
  -d '{"plane": "laser-wall", "pattern": "rings"}'              # play on a plane's mapped LEDs (see Planes)
curl -X POST   $API/stop -d '{"targets": ["wled_01/2"]}'                 # stop just these channels; the rest of their runs keep playing
curl -X POST   $API/blackout                                    # stop everything

curl -X PUT $API/brightness -d '{"targets": ["wled_01/3"], "brightness": 0.4}'   # per channel, 0..1
curl -X PUT $API/output -d '{"enabled": false}'                                   # hand back to WLED

curl $API/scenes
curl -X POST $API/scenes/party/activate
curl -X PUT  $API/scenes/cozy -d '{"entries": [{"targets": ["wled_01/1"], "pattern": "white", "params": {"kelvin": 2400}, "brightness": 0.6}]}'

curl -X POST $API/patterns/check -d '{"source": "..."}'   # compile only; returns params schema or an error with line
curl -X PUT  $API/patterns/my_pattern -d '{"source": "..."}'   # save to the library
curl -X POST $API/identify -d '{"target": "wled_01/2"}'        # blink a channel to find it
curl -X PUT $API/values/audio.level -d '{"value": 0.8}'        # set a live value for api params

# Known-good segments (Govee boards lose their RGB/White segments on a power cycle)
curl $API/controllers/govee_01/segments                          # snapshot, live segments, match / reset
curl -X POST $API/controllers/govee_01/segments/save             # remember the live segments as known-good
curl -X POST $API/controllers/govee_01/segments/restore -d '{"boot_preset": true}'
                                                                 # put them back (+ save as WLED boot preset)
```

Scenes may not mix `inside` and `outside` targets unless saved with `"zone": "both"`. A channel's `zone` (in
controllers.json) is a zone id; each zone has an `area` (`inside` or `outside`), and the area is what this check
uses, so custom zones keep the rule. Boards whose segments no longer match their snapshot show `"warnings": ["segments reset"]` in
`GET /controllers`; snapshots live in `SEGMENTS_DIR` (`/config/segments/<controller>.json`).

### Zones

controllers.json can carry a zone list next to the controllers, in display order (the Lights page groups strips by
it; edit it on `/config`):

```json
{"controllers": {"wled_01": {"ip": "...", "channels": [{"name": "West", "zone": "kitchen"}]}},
 "zones": [{"id": "inside", "name": "Inside", "area": "inside"},
           {"id": "kitchen", "name": "Kitchen", "area": "inside"},
           {"id": "outside", "name": "Outside", "area": "outside"}]}
```

- `inside` and `outside` are built in: always present (added if missing), renamable, never deletable, area fixed.
- Zone ids: lowercase letters, digits, `_`, `-` (max 32); names up to 40 characters; at most 32 zones.
- A channel's `zone` must be a known zone id (a `PUT /config` with an unknown one is a 400); no zone = `inside`.
- `GET /config` returns `zones`; `PUT /config {"controllers": ..., "zones": [...]}` replaces both (leave `zones` out
  to keep the stored list). `GET /controllers` returns `zones` too, and each channel gains `zone_name` and `area`.
- Scene `zone` values stay `inside` / `outside` / `both`.

Errors come back as a non-2xx status with `{"status": "error", "message": "...", "line": n}`. `line` is only
there for Lua errors.

## Posting Lua directly

You don't have to save a pattern to play it. `POST /runs` takes `source` (Lua code) in place of `pattern`, and the
code runs on the targets straight away. Check it first with `/patterns/check`, which compiles it and returns its
params schema, or the error with its line number. Keeping the Lua in a file and letting `jq` build the JSON
avoids quoting trouble:

```sh
cat > /tmp/sunset.lua <<'LUA'
params = { speed = { type = "number", default = 0.05 } }
function pixel(n, t, p)
  local k = n / COUNT
  return hsv(0.08 - 0.1 * k + 0.02 * math.sin(t * p.speed * 6.283), 0.9, 1 - 0.6 * k)
end
LUA

jq -Rs '{source: .}' /tmp/sunset.lua | curl -X POST $API/patterns/check -d @-          # compile only
jq -Rs '{targets: ["wled_01/1", "govee_01/1"], source: ., params: {speed: 0.1}}' /tmp/sunset.lua \
  | curl -X POST $API/runs -d @-                                                        # play it now
jq -Rs '{source: .}' /tmp/sunset.lua | curl -X PUT $API/patterns/sunset -d @-          # save it as "sunset"
```

- An ad-hoc run shows as "editor code" in the UI. It survives a lightd restart, but it can't be put in a scene until
  it's saved to the library.
- To change the code, post it again to the same targets; the new run replaces the old one. `PATCH /runs/<id>` only
  changes params.
- If a frame fails (a Lua error, or the instruction budget runs out), the channel keeps its last good frame and the
  error shows in `GET /runs` and `GET /status`.

## Writing a pattern

```lua
params = {
  color = { type = "color", default = "#00c8ff" },
  speed = { type = "number", default = 1, min = 0, max = 5 },   -- min/max are slider hints only
}

function pixel(n, t, p)
  local k = (math.sin(n / COUNT * 6.283 - t * p.speed) + 1) / 2
  return p.color.r * k, p.color.g * k, p.color.b * k
end
```

- Helpers: `hsv(h, s, v)`, `mix(a, b, k)`, `clamp(x, lo, hi)`, `smoothstep(x)`, `noise(x, y)`, `hash(n, seed)`,
  `color("#rrggbb")`, plus `math`.
- Patterns are pure: there's no state between frames. Use `t`, plus `hash` or `noise` for randomness.
- No `io`, `os`, `require` or `load`. Each frame has an instruction budget, so avoid heavy loops.
- `WHITE` is true when the channel has white LEDs. Return `w` yourself only to take control of white.
- `p.strip` is the channel's 0-based ordinal in its run (in the run's target order) and `p.strips` the number of
  channels in the run; lightd sets them per channel every frame (the editor preview sees 0 and 1). Use them to
  de-sync strips, e.g. `local t = t + hash(p.strip, 7) * 30`. The numbering isn't stable: it follows the order of the
  run's targets, which changes when the run's targets do.

## Live values (api params)

A param declared with `type = "api"` isn't set by run params or the editor's Params panel (it doesn't show there).
lightd fills it every frame from a key/value store you write over REST, so an outside program (an audio analyser, a
sensor, a MIDI bridge) can drive patterns live without restarting runs:

```lua
params = {
  level = { type = "api", default = 0 },                -- reads key "level" (the param's name)
  bands = { type = "api", key = "audio.bands" },        -- reads key "audio.bands"
  color = { type = "color", default = "#ff2060" },      -- ordinary param, still in the Params panel
}

function pixel(n, t, p)
  local band = p.bands and p.bands[1 + math.floor(n / COUNT * #p.bands)] or 0
  local k = math.max(p.level, band)
  return p.color.r * k, p.color.g * k, p.color.b * k
end
```

- `key` defaults to the param's name. Several patterns (and runs) can read the same key.
- A value can be any JSON: number, string, boolean, array, object. Arrays arrive as 1-based Lua tables, objects
  as tables with string keys. lightd passes it through as-is (no type coercion or range check), so guard for the
  shape you expect.
- A key that isn't set gives the param's `default` (or `nil` if it has none), so always handle that case.
- New values reach the LEDs on the next frame (30 fps by default). The editor's preview polls them about 10 times a
  second.
- Values live in memory only: a lightd restart clears them. A key keeps its last value until it's changed or
  deleted, so a sender that stops should clear its keys (or send zeros) if the lights shouldn't freeze.
- Keys are 1-64 characters from letters, digits, `_`, `.`, `:` and `-` (use dots to group, e.g. `audio.bass`). At
  most 1000 keys.

```sh
curl $API/values                     # {"keys": [...], "values": {k: v}, "updated": {k: unix time}, "listening": [...]}
                                     # listening = keys the playing runs read, i.e. what's worth sending
curl $API/values/audio.level         # {"key": "audio.level", "value": 0.8, "updated": 1760000000.1}; 404 if unset

curl -X PUT    $API/values/audio.level -d '{"value": 0.8}'               # set one key
curl -X PATCH  $API/values -d '{"values": {"audio.level": 0.8, "audio.bands": [0.9, 0.4, 0.1]}}'
                                                                          # set several at once; null deletes a key
curl -X PUT    $API/values -d '{"values": {"audio.level": 0}}'           # replace everything with exactly this
curl -X DELETE $API/values/audio.level                                    # remove one key (404 if unset)
curl -X DELETE $API/values                                                # remove every key
```

Writes answer `{"status": "ok", ...}` with the new value(s). For a high-rate feed (audio at 30-60 updates a second)
send everything in one `PATCH` per update, and reuse the HTTP connection (keep-alive) rather than opening one per
request. Bodies are limited to 256 KB.

## Wand mode (`/wand`)

The web UI's `/wand` page turns a phone into a magic wand: pump it left or right and a shockwave runs along the
selected strips. It needs no endpoint of its own; it plays the built-in pattern `wand` and drives it through live
values:

| Key | Value | Written |
|-----|-------|---------|
| `wand.waves` | Up to 8 waves, newest last: `{"t0": unix seconds (lightd's clock), "dir": 1 or -1, "speed": strip lengths per second, "hue": 0..1, "chaos": 0..1, "seed": int}` | On every pump |
| `wand.flips` | Booleans in the wand run's target order; `true` mirrors that strip (its "left" is index COUNT-1) | When the run (re)starts or a flip toggles |
| `wand.ping` | Scratch value for clock sync: the page reads `updated` from the PUT's reply to estimate lightd's clock | On arm, then every 30 s |

`dir = 1` starts at the strip's left end (index 0, or the far end when flipped) and travels right; `-1` the
reverse. Waves end 6 s after `t0` or once they've left the strip. Pitching the phone up (relative to the home pose)
speeds waves up from 0.4 to 4 strip lengths per second; the pad sets hue (x) and chaos (y). Done puts back what
played before (re-activating the scene when the strips were all in one active scene) and deletes the three keys.
Any program can launch a wave the same way:

```sh
curl -X POST $API/runs -d '{"targets": ["wled_01/1"], "pattern": "wand"}'
curl -X PUT $API/values/wand.waves -d "{\"value\": [{\"t0\": $(date +%s.%N), \"dir\": 1, \"speed\": 1, \"hue\": 0.8, \"chaos\": 0, \"seed\": 1}]}"
```

## Play mode (`/play`)

The web UI's `/play` page is a touch pad for the planes, with a looper. `/play?kiosk` (any value) is the same page as
a full-screen web app for a kiosk iPad: no page pills or links, no scrolling, zoom or text selection, and a screen
wake lock where the browser has one. Adding /play to the home screen installs it as its own app (`play.webmanifest`:
start URL `/play?kiosk`, fullscreen), and the page also switches to kiosk whenever it runs as an installed app
(`display-mode: standalone|fullscreen` or iOS `navigator.standalone`). The left column has the plane picker on top
("N planes selected", tap for a checklist), the looper card (Record, Use 8-beat grid, Show all trails, the layers with
a playhead each, mute/rename/delete, Clear all, then Save and Load pattern), the modes and the mode settings; the pad
takes the right two thirds. It needs no endpoint of its own: the page sends gestures, and lightd draws them with the built-in plane
pattern `play`, one plane run per selected plane with the plane id in the run param `slot`.

| Key | Value | Written |
|-----|-------|---------|
| `play.live` | Strokes in progress plus recently finished ones (up to 24; oldest released stroke evicted first): `{"mode": "sweeps"\|"ripples"\|"draw"\|"slice"\|"zoom"\|"grid"\|"lines", "brush": "rainbow"\|"glitter"\|"twinkle"\|"flame", "colour": "#rrggbb", "size": cm, "planes": [plane ids], "origin": [x, y], "pts": [samples], "end": t}`. `t` is lightd time (Unix seconds); `end` is omitted until release. Up to 64 samples per stroke at ~20 Hz | On touch, ~20 times a second while touching, and when expired strokes are pruned |
| `play.layers` | `{"anchor": lightd time the first loop started, "base": its length in s, "colourCount": loops recorded since Clear all, "layers": [{"id", "name", "mode", "brush", "colour", "tint", "planes", "len", "muted", "events": [strokes]}]}`, up to 16 layers. Event times (`pts[i][0]`, `end`) are seconds after the anchor, wrapped into `[0, len)` without reordering samples across the seam | When a recording ends and on mute/rename/delete/clear |
| `play.ping` | Scratch value for clock sync, as `wand.ping` | On load, then every 30 s |

- **Live retention.** The values API does not expire `play.live`; a `play.ping` write neither replaces nor refreshes
  it. Lua ages effects from the original sample and release timestamps. The page normally prunes finished strokes
  after 8 s; for Sweeps and Slice it keeps them longer when needed, using the targeted planes' dimensions at load.
  A sweep can glide for at most 30 s; a slice held open on a large plane can take longer than 8 s to fade out.
- **Samples.** A one-finger stroke uses `[t, x, y]`, with coordinates in 0..1 over the plane. Zoom and Grid are
  touch-only; each two-finger gesture sends one stroke with `[t, cx, cy, scale, rot]` samples. `cx`/`cy` are the
  centroid in the same coordinates, `scale` is the ratio to the initial finger separation (starts at 1), and
  `rot` is the accumulated rotation in radians from the initial angle (starts at 0). Replay preserves both extras.
- **Modes.** Distances on a plane are in cm. The pad shows instructions for the selected mode.
  - **Sweeps:** A coloured bar crosses the finger's path. Flick to keep it gliding at release speed until the tail
    leaves the plane; holding still before release makes it fade in about 0.45 s instead. Glides are capped at 30 s
    and can be cut short when the loop repeats.
  - **Ripples:** A tap launches a white ring (360 cm/s, gone after 2 s); a swipe launches a ring from its start,
    coloured `hsv(angle / 2π)` (right = red, down = yellow-green).
  - **Draw:** Paints a smooth, connected brush stroke tapered at the start and, after release, at the end. Brushes:
    rainbow (3 s), glitter (4 s), twinkle (8 s), and flame (3 s).
  - **Slice:** A swipe slashes the whole plane in white. The slash unzips into a widening Y with white edges and
    the picked colour inside, then holds for about 2 s and fades out.
  - **Zoom:** Spread or pinch two fingers to send white stars outward or inward around their centroid; twist to
    spiral. Motion continues after release as the stars fade over about 3 s.
  - **Grid:** Spread or pinch two fingers to change the white grid spacing, twist to rotate, and move both fingers
    to pan. After release the grid keeps moving and fades over about 3 s.
  - **Lines:** A swipe sends a train of parallel white lines perpendicular to the swipe, travelling in its direction.
    Swipes overlap additively; each train lasts about 4 s and fades in its last second.
- **Looper.** The first recording starts on press and its length L (at least 0.25 s) sets the grid. With loops
  already present, Record arms a countdown to the next `anchor + k·L` boundary. Press again while waiting to
  cancel; once recording starts, press again to stop. Samples from a gesture already held down count from the
  boundary onward. The duration snaps to the nearest L·2^k for k = -2..3 (L/4 to 8L). Every layer is stored
  relative to the same anchor and replays at
  `(t - anchor) mod len`, so the layers stay lined up and keep playing if the iPad sleeps or the page reloads (the
  page re-reads `play.layers`). A layer keeps the planes it was recorded on; the plane chips set the planes for live
  input and the next recording.
- **Loop appearance.** The layer's `tint` is a CSS hex colour from the fixed 16-colour `LOOP_COLOURS` palette,
  repeated in recording order; Clear all resets the sequence. It colours the waveform, row highlight, and ghost
  trails, not the lights (which use the stroke's own colour). The waveform sums recorded movement into 64 time
  buckets, including pinch and rotation, and scales the bars to the peak. Buckets with no movement stay blank.
  Tap a row to toggle its page-local selection;
  long-press its name to rename it. The selected loop shows its replay trail; Show all trails (on by default) also
  shows other unmuted loops. Clear all asks for confirmation.
- **Taking over.** The first touch on a plane remembers its plane run (`GET /planes/<id>` `.run`, also kept in the
  page's localStorage) and starts `{"plane": id, "pattern": "play", "params": {"slot": id}}`. While Play holds a plane,
  its unpainted LEDs are black.
- **Giving back.** When `play.layers` is empty and nothing has been touched for 20 s (`RELEASE_AFTER_MS` in
  `js/play-loop.js`), the page deletes its `play` plane runs and re-posts each plane's remembered run; planes that had
  none drop out, so the strip runs under them show again. If a live sweep or slice is still running at 20 s, the page
  gives the planes back when it finishes, without another 20 s delay. Done (outside kiosk mode) gives them back right away, after
  clearing the loops. Runs from unsaved editor code can't be re-posted: those planes are left empty and the page says
  so. A run someone started on the plane in the meantime is left alone.
- A lightd restart clears the values, so leftover `play` runs draw nothing until the page loads and gives the planes
  back.
- **8-beat grid.** The "Use 8-beat grid" switch reads BeatSync's `audio.bpm` and `audio.next_beat` (polled twice a
  second; no update for 10 s, or a bpm outside 40-240, counts as no beat and shows "-- BPM"). The page keeps its own
  beat count, re-anchored on every poll without renumbering, so the bar's "1" stays put while the BPM wobbles
  (`js/play-beat.js`). While it's on, a strip above the pad shows one 8-beat bar (current beat lit, heavier line on
  the "1", playhead, detected BPM at the inner left), the arrows at its ends move the "1" one beat earlier or later
  (saved per device), and the pad's edge glows on every beat, stronger on the "1". With no loops yet, Record counts
  down in beats to the next "1" and the first loop's length snaps to 2, 4, 8, 16, 32 or 64 beats (the usual L/4-8L
  snap with L = one 8-beat bar); later loops follow the first loop's grid as before. Loading a pattern with the grid
  on starts it on the current bar's "1".
- **Saved patterns.** Save (enabled when there are loops) asks for your name (remembered on the device) and a pattern
  name and stores the whole `play.layers` document in lightd. Load pattern lists them newest first as
  "Name · by Author"; picking one replaces the loops (asking first when there are any), starts them from now and takes
  over their planes. Loops whose planes no longer exist are skipped.
- **Usage log.** The page batches events to `POST /api/play/events` every 10 s and when hidden or closed: `open`,
  `activity` (one per period of touching, ended after 30 s idle: start, end, duration, strokes, modes, planes),
  `mode`, `brush`, `planes`, `grid`, `grid.nudge`, `record.start` / `record.stop` / `record.cancel` / `record.empty`,
  `layer.mute`, `layer.delete`, `clear`, `save`, `load`, `done`, `release` (idle give-back). Every event carries
  `at` (lightd time), a per-page-load `session` and `kiosk`; lightd adds `received`. Single touches are not logged.

| Endpoint | |
|----------|---|
| `GET /api/play/patterns` | Saved patterns, newest first: `{id, name, author, created, layers, planes}` |
| `POST /api/play/patterns {name, author, loops}` | Save one (`loops` = a `play.layers` document with at least one layer; names up to 64 characters; 200 patterns max) |
| `GET /api/play/patterns/<id>` | One pattern with its `loops` |
| `DELETE /api/play/patterns/<id>` | Delete one (API only, no button) |
| `POST /api/play/events {events: [{type, ...}]}` | Append up to 200 events (`type`: lowercase letters, digits, `.`, `_`, `-`) |
| `GET /api/play/events?limit=500&type=<type>` | Newest events (oldest first), `total`, and `counts` by type over the whole log |

Saved patterns live in `<PLAY_DIR>/patterns.json` and events in `<PLAY_DIR>/events.jsonl` (rotated to `events.jsonl.1`
at 5 MB). `PLAY_DIR` / `--play` defaults to `config/play` (`/config/play` in the container).

```sh
curl -X POST $API/runs -d '{"plane": "laser-wall", "pattern": "play", "params": {"slot": "laser-wall"}}'
curl -X PUT $API/values/play.live -d "{\"value\": [{\"mode\": \"ripples\", \"planes\": [\"laser-wall\"], \"pts\": [[$(date +%s.%N), 0.5, 0.5]], \"end\": $(date +%s.%N)}]}"
```

## Planes (`/planes`): 2D LED maps

A **plane** is a flat surface (a wall, the garage door) with a size in cm. Its items place LEDs on it, so a pattern
can light them by position. The editor is the web UI's `/planes` page (linked from `/config`). Everything it does is
an API call, so an agent can build and fix planes as well.

- Coordinates are in **cm**, with the origin at the top left and **y down**. `index` is the LED number a pattern sees
  as `n` (after the channel's `reversed` flag).
- Item `led`: `{kind: "led", target, index, x, y}`.
- Item `run`: `{kind: "run", target, start, count, points: [[x, y], ...], layout, spacing, offset, reverse}`. That's
  `count` LEDs from index `start` along a polyline (2+ points; corners are fine).
  - `layout: "spacing"` (the editor's **Path** mode: the curve decides) puts LED k at `offset + k * spacing` cm along
    the path. The default spacing is 1.667 cm (60/m). `offset` may be negative. LEDs that don't fit carry on straight
    past the end of the path (or before its start), with an `overflow` warning.
  - `layout: "pixel"` (the editor's **Pixel** mode: the LEDs decide) takes `pins`, one entry per point: the LED
    (0-based position along the run, before `reverse`) that sits on that point, or null for a plain shape point. The
    first point is always LED 0 and the last LED `count - 1`; inner pins must increase (pins past a shortened run
    become null). Between two pinned points the LEDs spread evenly along the curve.
  - `layout: "fit"` spreads `count` LEDs evenly from the first point to the last (a pixel run with only its ends
    pinned).
  - `reverse: true` puts index `start` at the path's end.
  - `handles` (optional, one per point): null or `{in: [dx, dy], out: [dx, dy], mode?}` in cm relative to the point;
    segments with a handle are cubic beziers. `mode` (`smooth`, `symmetric`, `corner`) is how the editor drags them.
  - `indicators` (optional, editor only): `{every, custom: [{index, color: "#rrggbb", label?}]}`. In indicator mode
    the editor lights LED 0, N, 2N... red, green, blue in turn plus the custom ones, on the canvas and (as a highlight)
    on the strip. Patterns never see them.
- Optional item fields: `label`, `hidden`, `locked`, `source`, `confidence`. The last two are there so camera-mapped
  LEDs can say where they came from.
- Every change bumps the plane's `rev`. Send `rev` with a write to get a 409 if someone changed the plane meanwhile.
  The last 50 revisions are kept and can be restored.
- The data lives in `planes.json` (`PLANES_FILE`). Guide photos and history go in the `planes/` folder next to it.

| Call | Does |
|------|------|
| `GET /planes` | List: size, rev, item and LED counts, warnings, coverage per channel, whether a test is running, what's `playing` |
| `POST /planes {name, width, height, id?, items?, shader?}` | Create (id from the name when not given) |
| `GET /planes/<id>[?map=1]` | The plane: items, guide, shader, `test`, `run`. `?map=1` adds the resolved map |
| `PATCH /planes/<id> {name?, width?, height?, items?, guide?, shader?, rev?}` | Change any of these. `items` replaces the whole list; ids you send are kept |
| `DELETE /planes/<id>` | Delete the plane and its guide photo (its history stays on disk) |
| `PUT /planes/<id>/guide` (raw JPEG/PNG/WebP body, < 25 MB) | Set the guide photo. It's placed at 0,0 at plane width; the pixel size is recorded |
| `GET` / `DELETE /planes/<id>/guide` | The photo itself / remove it. Move it with `PATCH {guide: {x, y, width, rotation, opacity, locked, visible}}` (rotation in degrees about its centre). Perspective: `PATCH {guide: {corners: [[x, y] TL, TR, BR, BL]}}` (plane cm) pins the photo's four corners there and replaces x/y/width/rotation for drawing; `corners: null` goes back to the plain rectangle |
| `POST /planes/<id>/items {...item}` or `{items: [...], rev?}` | Add items. Returns `added` (the new ids) |
| `PUT /planes/<id>/items {items, rev}` | Replace all items |
| `PATCH` / `DELETE /planes/<id>/items/<item>` | Change one item (any fields but `kind`) / remove it |
| `GET /planes/<id>/map[?format=csv]` | Every mapped LED `{target, index, x, y, item}` plus `warnings` and `coverage` |
| `POST /planes/<id>/highlight {items? \| leds?: [[target, index] \| [target, index, "#rrggbb"], ...], color?: "#ffffff", seconds?: 3}` | Light just those LEDs (all mapped LEDs when neither is given), each in its own color when given, the rest of their channels dark, then give the strips back. A new highlight replaces the plane's last one |
| `DELETE /planes/<id>/highlight` | End it early |
| `POST /planes/<id>/test {source \| pattern, params?, show_unmapped?}` | Play a pattern on the plane (see below) |
| `GET` / `PATCH {params?, show_unmapped?}` / `DELETE /planes/<id>/test` | Read / change live / stop and give the strips back |
| `POST /planes/<id>/test/heartbeat` | Keep a test alive. With no heartbeat for 10 minutes it ends by itself |
| `GET /planes/<id>/history`, `POST /planes/<id>/history/<rev>/restore` | Revisions / roll back (as a new rev) |

Warnings in the map:
- `overlap`: the same LED is mapped twice. The later item wins.
- `out_of_range`: the index is past the channel's length.
- `unknown_target`: lightd has no such channel.
- `overflow`: a spacing run's strip is longer than its path (or starts before it): the extra LEDs carry on straight off the end.

**Plane tests borrow channels; they don't stop runs.** A test (and a highlight) renders on top of the channels its
plane touches. The runs and scenes underneath keep their ids and params and are simply visible again when the test
ends. Unmapped LEDs on borrowed channels are dark, or dim red with `show_unmapped`. Starting a run or a scene on a
channel, `/stop`, or `/blackout` takes the channel back from a test. Two planes can't test on the same channel (409).
Tests are never saved and don't survive a restart. `GET /runs` lists them under `overlays`, and `GET /status` counts
them. Editing a plane while its test runs updates the test.

### Plane runs: playing for real (`POST /runs {"plane": ...}`)

A **plane run** is the durable version of a test: it plays on the plane's mapped LEDs and survives a restart, like a
strip run. Send `plane` (the plane's id) instead of `targets`, plus `pattern` or `source` and optional `params` and
`brightness`. The code must define `plane()`; a plain `pixel()` pattern can play on a test but not in a plane run.

```sh
curl -X POST $API/runs -H 'Content-Type: application/json' \
  -d '{"plane": "laser-wall", "pattern": "rings", "params": {"speed": 40}}'
curl -X PATCH  $API/runs/<plane-run-id> -d '{"params": {"speed": 10}, "brightness": 0.6}'   # by its run id
curl -X DELETE $API/runs/<plane-run-id>
```

- Plane runs **composite per LED**: on each channel they take only the LEDs the plane maps, and the channel's strip
  run (if any) keeps the rest. That's what makes them different from tests and highlights, which are overlays that
  cover everything. Tests and highlights still render over plane runs.
- `GET /runs` lists them under `plane_runs`, and `superseded` reports `{channel: n}` where a plane run takes n LEDs
  away from a strip run playing there. `GET /status` counts them in `plane_runs` and includes their errors. A plane
  run can also be read, patched and stopped at `/runs/<id>` by its own id.
- Starting a plane run replaces what that plane played before. Two planes that map the same LED may run at once;
  the newer plane run wins on the shared LEDs.
- `/stop` with one of the plane run's channels takes that channel out of the plane run; it stays out even when the
  plane is edited. Editing the plane (or the boards' channels changing) moves the run's LEDs along live; deleting
  the plane stops its run. `GET /planes` shows what's `playing` per plane, and `GET /planes/<id>` includes the
  plane's `run`.
- Scenes can mix both kinds of entry: `{"plane": "laser-wall", "pattern": "rings", "params": {...}, "brightness":
  0.6}` next to normal `targets` entries. A plane entry must use a saved library pattern with `plane()`; a plane
  can appear in only one entry. For the inside/outside zone check a plane entry counts as every channel its plane
  maps. `PUT /scenes` returns `warnings` when plane entries share channels with strip entries (allowed — the plane
  wins on its mapped LEDs); `GET /scenes` marks a scene active when its plane runs play.
- Plane shaders from before this feature are copied into the pattern library once at startup (named after the
  shader's first comment line), so plane patterns are managed like any other library pattern. `GET /patterns`
  items and `PUT /patterns/<name>` report each pattern's `kind`: `strip` (only `pixel()`), `plane` (only
  `plane()`) or `both`.

The Lua for a plane defines `plane(x, y, t, p, n)` (x and y in 0..1, `n` = the LED's index on its strip). A
`pixel(n, t, p)` pattern plays too, on the mapped LEDs. `p.width` and `p.height` are the plane's size in cm, so they
are reserved names, like `p.strip`.

```lua
params = { speed = { default = 40, min = 0, max = 200 } }   -- cm per second
function plane(x, y, t, p, n)                                 -- rings growing from the centre, round in real cm
  local dx, dy = (x - 0.5) * p.width, (y - 0.5) * p.height
  local k = 0.5 + 0.5 * math.cos((math.sqrt(dx * dx + dy * dy) - t * p.speed) / 60 * 6.2832)
  return hsv(0.75, 0.6, k * k)
end
```

Mapping a plane with a camera (planned): light LEDs with `highlight` (or a future coded-blink `probe` call), find
them in photos, map the photo onto the plane with a homography from its 4 corners, then bulk-`POST` the results as
`led` items with `source: "camera"`.

More detail: `REFACTOR.md` (design and full endpoint list).
