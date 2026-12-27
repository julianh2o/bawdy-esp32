# Writing Lua patterns for Lights (lightd)

This is the reference for writing LED patterns for the Lights system, written for AI agents and people alike.
Patterns are small Lua 5.4 programs that lightd runs on WLED boards, one strip (channel) at a time, about 30 frames
a second.

- Web UI and pattern editor: {{BASE}}/interface
- Engine REST API (JSON): `{{BASE}}/engine/api`
- This page: `{{BASE}}/docs` (plain markdown, always matches the running version)

The sections from "What a pattern is" through "Examples" are the same text the editor's built-in AI assistant gets
as its instructions, so they stay in sync with what the runtime accepts.

## Workflow: check, preview, save

Every call below is JSON over HTTP; there's no auth. Keep the Lua in a file and let `jq` build the JSON, which avoids
quoting trouble:

```sh
API={{BASE}}/engine/api

# 1. Compile only: returns the params schema, or {"status": "error", "message": ..., "line": n}
jq -Rs '{source: .}' my.lua | curl -s -X POST $API/patterns/check -H 'Content-Type: application/json' -d @-

# 2. Preview on real strips without saving (an ad-hoc "editor code" run). Post again to the same targets to
#    change the code; PATCH /runs/<id> {"params": {...}} only changes params.
curl -s $API/controllers          # targets are "controller/channel", e.g. "under_cabinets/1"
jq -Rs '{targets: ["under_cabinets/1"], source: ., params: {speed: 0.5}}' my.lua \
  | curl -s -X POST $API/runs -H 'Content-Type: application/json' -d @-
curl -s $API/runs                 # check "error" is null for your run
curl -s $API/status               # last_frame_ms should stay well under 33 ms at 30 fps

# 3. Save to the library (only saved patterns can go in scenes)
jq -Rs '{source: .}' my.lua | curl -s -X PUT $API/patterns/my_pattern -H 'Content-Type: application/json' -d @-
```

Reading existing code:

```sh
curl -s $API/patterns             # the library, with each pattern's params schema
curl -s $API/patterns/rainbow     # one pattern, including its Lua "source"
curl -s $API/examples             # example patterns (with source) that aren't in the library
curl -s {{BASE}}/clock            # lightd's clock: the Unix time patterns see as t
```

Pattern names: lowercase letters, digits, `-` and `_`. These are real lights in an occupied house: preview on the
strips you were asked about, avoid strobing/flashing tests, and stop your preview (`DELETE $API/runs/<id>`) or
restore what was playing when you're done.

If a frame fails at runtime (a Lua error, or the instruction budget runs out), the channel keeps its last good frame
and the error shows in `GET /runs` and `GET /status`, not in the HTTP status of the request that started the run.

{{PATTERN_GUIDE}}

## Live values in detail

`type = "api"` params are filled every frame from a key/value store that outside programs write over REST:

```sh
curl -s $API/values                                    # every value; "listening" = keys playing runs read
curl -s -X PUT   $API/values/audio.level -d '{"value": 0.8}'
curl -s -X PATCH $API/values -d '{"values": {"audio.level": 0.8, "audio.bands": [0.9, 0.4, 0.1]}}'   # null deletes
curl -s -X DELETE $API/values/audio.level
```

- A value can be any JSON. Arrays arrive as 1-based Lua tables, objects as tables with string keys, with no type
  coercion or range check, so guard for the shape you expect.
- An unset key gives the param's `default` (or `nil`). Values live in memory only and reset when lightd restarts.
- Keys are 1-64 characters from letters, digits, `_`, `.`, `:` and `-`.

## Planes: trying and playing plane patterns

The Lua side of plane patterns is in "Plane patterns (2D, by position)" above. Over the API:

- `GET /engine/api/planes` lists the planes (`/planes/<id>/map` has every mapped LED's position).
- Try one without saving: `POST /engine/api/planes/<id>/test {"source": "..."}`, stop it with `DELETE` on the same
  path; the strips go back to what they were playing.
- Play one for real: `POST /engine/api/runs {"plane": "<id>", "pattern": "<saved name>"}` (or `source`). A plane run
  only takes the LEDs the plane maps; the rest of each strip keeps its own run.
- Scenes can hold plane entries next to strip entries: `{"plane": "<id>", "pattern": "<saved name>", "params": {...}}`.
  The pattern must be saved in the library and define `plane()`.

## More

- Driving the lights (runs, scenes, brightness, output switch): `API.md` in the repo, github.com/julianh2o/bawdy-esp32.
- Full endpoint list and design notes: `REFACTOR.md` in the same repo.
