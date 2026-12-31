"""lightd REST API (JSON over HTTP). Trusted-LAN use: no auth."""

from __future__ import annotations
import json
import logging
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from wled import WledController, WledError

from lightd import logs
from lightd.config import ConfigError, ControllerStore, validate_zones, write_json_atomic
from lightd.lua import RUNTIME_PATH, PatternError, Pattern
from lightd.patterns import LibraryError, PatternLibrary
from lightd.play import PlayError, PlayStore
from lightd.planes import MAX_GUIDE_BYTES, PlaneError, PlaneStore, channel_coords, resolve
from lightd.registry import Registry
from lightd.runs import OverlayConflict, RunManager
from lightd.scenes import SceneError, SceneStore, is_active, overlap_warnings
from lightd.segments import SegmentError, clean_segments, entry_status
from lightd.targets import Target, TargetError

log = logging.getLogger(__name__)

MAX_BODY = 256 * 1024
MAX_PLANE_BODY = 4 * 1024 * 1024  # a plane's full item list can be big
MAX_PLAY_BODY = 2 * 1024 * 1024  # a saved Play looper pattern


class Raw:
    """A non-JSON response body (guide images)."""

    def __init__(self, data: bytes, content_type: str) -> None:
        self.data = data
        self.content_type = content_type


class ApiError(Exception):
    def __init__(self, status: int, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


class Lightd:
    """Everything the API needs, wired together."""

    def __init__(
        self, store: ControllerStore, registry: Registry, library: PatternLibrary, runs: RunManager, loop: Any,
        scenes: SceneStore | None = None, log_buffer: logs.LogBuffer | None = None, planes: PlaneStore | None = None,
        play: PlayStore | None = None,
    ) -> None:
        self.store = store
        self.registry = registry
        self.library = library
        self.runs = runs
        self.loop = loop
        self.scenes = scenes if scenes is not None else SceneStore(None, library, registry)
        self.logs = log_buffer if log_buffer is not None else logs.buffer
        self.planes = planes if planes is not None else PlaneStore(None)
        self.play = play if play is not None else PlayStore(None)
        self.planes.on_change = self._plane_changed
        self.scenes.planes = self  # scenes with plane entries look planes up through plane_info / plane_coords
        self._channels_sig: Any = None
        if hasattr(loop, "before_frame"):
            loop.before_frame = self.sync_plane_runs

    def plane_info(self, plane_id: str) -> dict[str, Any] | None:
        """For scenes: a plane's size and the channels its items map (None if there's no such plane)."""
        try:
            plane = self.planes.get(plane_id)
        except PlaneError:
            return None
        targets = sorted({i["target"] for i in plane["items"] if not i.get("hidden")})
        return {"id": plane_id, "name": plane["name"], "width": plane["width"], "height": plane["height"],
                "targets": targets}

    def start_plane_run(self, plane_id: str, pattern: str | None = None, source: str | None = None,
                        params: dict[str, Any] | None = None, brightness: Any = None, scene: str | None = None,
                        save: bool = True) -> Any:
        plane = self.planes.get(plane_id)
        return self.runs.start_plane_run(plane_id, self.plane_coords(plane), plane["width"], plane["height"],
                                         pattern=pattern, source=source, params=params, brightness=brightness,
                                         scene=scene, save=save)

    def sync_plane_runs(self, force: bool = False) -> None:
        """Re-place every plane run's LEDs when the boards' channels change (and once at start, after a restore).
        Plane runs whose plane is gone end. Runs on the render thread, before plane runs render."""
        if not self.runs.plane_runs():
            self._channels_sig = None
            return
        lengths, pending = self.channel_lengths()
        sig = (tuple(sorted(lengths.items())), tuple(sorted(pending)))
        if sig == self._channels_sig and not force:
            return
        self._channels_sig = sig
        for pr in self.runs.plane_runs():
            try:
                plane = self.planes.get(pr.plane)
            except PlaneError:
                log.info("Plane %s is gone: its plane run stops", pr.plane)
                self.runs.stop_plane_run(pr.plane)
                continue
            self.runs.update_plane_coords(pr.plane, self.plane_coords(plane), plane["width"], plane["height"])

    def channel_lengths(self) -> tuple[dict[str, int], set[str]]:
        """Live channel lengths by target, and the ids of controllers whose channels aren't known yet (offline)."""
        lengths: dict[str, int] = {}
        pending: set[str] = set()
        for e in self.registry.entries():
            if e.controller.channels is None:
                pending.add(e.id)
                continue
            for ch in e.controller.channels:
                if ch.length:  # a channel the board reports without a length can't be drawn on
                    lengths[str(Target(e.id, ch.index))] = ch.length
        return lengths, pending

    def resolve_plane(self, plane: dict[str, Any]) -> dict[str, Any]:
        lengths, pending = self.channel_lengths()
        channels: dict[str, int | None] = dict(lengths)
        for item in plane.get("items", []):
            if item["target"].split("/")[0] in pending:
                channels[item["target"]] = None  # board offline: can't check, don't call it unknown
        return resolve(plane, channels)

    def plane_coords(self, plane: dict[str, Any]) -> dict[Target, tuple[list[Any], list[Any]]]:
        lengths, _ = self.channel_lengths()
        return {Target.parse(t): c for t, c in channel_coords(plane, lengths).items()}

    def _plane_changed(self, plane_id: str) -> None:
        """Keep a running test and plane run in step with edits to its plane (or end them when it's deleted)."""
        try:
            plane = self.planes.get(plane_id)
        except PlaneError:
            if self.runs.plane_test(plane_id) is not None:
                self.runs.stop_plane_test(plane_id)
            self.runs.stop_plane_run(plane_id)
            return
        if self.runs.plane_test(plane_id) is None and self.runs.plane_run(plane_id) is None:
            return
        coords = self.plane_coords(plane)
        if self.runs.plane_test(plane_id) is not None:
            self.runs.update_plane_test(plane_id, coords=coords, width=plane["width"], height=plane["height"])
        self.runs.update_plane_coords(plane_id, coords, plane["width"], plane["height"])

    def import_plane_shaders(self) -> list[str]:
        """One-time move of planes' shaders into the library (plane patterns live there now). Each plane's shader that
        defines plane() is saved under a free name (from its first comment line, e.g. ``diagonal-rainbow``), unless
        the library already has that exact code. The plane keeps its scratch copy. Remembered per plane in
        ``<user patterns>/.plane-shaders-imported.json``, so it runs once. Returns the names saved."""
        user_dir = self.library.user_dir
        if user_dir is None:
            return []
        marker = Path(user_dir) / ".plane-shaders-imported.json"
        try:
            done = set(json.loads(marker.read_text(encoding="utf-8")).get("planes", [])) if marker.is_file() else set()
        except (OSError, ValueError):
            done = set()
        saved: list[str] = []
        todo = [p for p in self.planes.list() if p["id"] not in done]
        if not todo:
            return []
        known = set()
        for name in self.library.names():
            try:
                known.add(self.library.source(name).strip())
            except LibraryError:
                pass
        for plane in todo:
            source = ((plane.get("shader") or {}).get("source") or "")
            try:
                ok = bool(source.strip()) and Pattern(source).has_plane
            except PatternError:
                ok = False
            if ok and source.strip() not in known:
                first = next((ln.strip().lstrip("-").strip() for ln in source.splitlines() if ln.strip().startswith("--")), "")
                words = re.findall(r"[a-z0-9]+", first.lower())[:2]
                name = self.library.free_name("-".join(words) if words else f"{plane['id']}-shader")
                try:
                    self.library.save(name, source)
                    known.add(source.strip())
                    saved.append(name)
                    log.info("Plane %s: its shader is now library pattern %s", plane["id"], name)
                except (LibraryError, PatternError) as e:
                    log.warning("Plane %s: couldn't save its shader to the library: %s", plane["id"], e)
                    continue
            done.add(plane["id"])
        try:
            write_json_atomic(marker, {"planes": sorted(done)})
        except OSError as e:
            log.warning("Could not write %s: %s", marker, e)
        return saved

    @property
    def browser(self) -> Any:
        return self.registry.browser


def _route(app: Lightd, method: str, path: str, body: dict[str, Any], query: dict[str, str] | None = None) -> tuple[int, Any]:
    query = query or {}
    parts = [unquote(p) for p in path.strip("/").split("/")]
    if parts[:1] != ["api"]:
        raise ApiError(404, f"Not found: {path}")
    parts = parts[1:]
    head = parts[0] if parts else ""

    if head == "status" and method == "GET":
        entries = app.registry.entries()
        runs = app.runs.runs()
        return 200, {
            "status": "ok",
            "fps": app.loop.fps,
            "actual_fps": round(app.loop.actual_fps, 1),
            "last_frame_ms": round(app.loop.last_frame_ms, 2),
            "controllers": {"total": len(entries), "online": sum(1 for e in entries if e.online)},
            "runs": len(runs),
            "plane_runs": len(app.runs.plane_runs()),
            "overlays": len(app.runs.overlays()),
            "output": app.runs.output,
            "errors": [{"run": r.id, **r.error} for r in [*runs, *app.runs.plane_runs()] if r.error],
        }

    if head == "logs" and len(parts) == 1 and method == "GET":
        return 200, _logs(app, query)

    if head == "runtime.lua" and method == "GET":
        return 200, RUNTIME_PATH.read_text(encoding="utf-8")

    if head == "controllers" and len(parts) == 1 and method == "GET":
        return 200, {"controllers": _controllers(app), "zones": app.registry.zones()}

    if head == "controllers" and parts[1:] == ["refresh"] and method == "POST":
        # Re-read every board's info, outputs and segments now instead of waiting for the next periodic refresh.
        app.registry.refresh_all()
        return 200, {"status": "ok", "controllers": _controllers(app)}

    if head == "controllers" and len(parts) in (3, 4) and parts[2] == "segments":
        return _segments(app, method, parts[1], parts[3] if len(parts) == 4 else None, body)

    if head == "output" and len(parts) == 1:
        # Master switch: off = send nothing, so the boards show their own WLED effects.
        if method in ("PUT", "POST"):
            app.runs.set_output(body.get("enabled"))
        if method in ("GET", "PUT", "POST"):
            return 200, {"enabled": app.runs.output}

    if head == "brightness" and len(parts) == 1:
        # Per-channel output level, 0..1. Channels not listed are at 1.
        if method == "GET":
            return 200, {"brightness": app.runs.brightness_levels()}
        if method in ("PUT", "POST"):
            app.runs.set_brightness(body.get("targets"), body.get("brightness"))
            return 200, {"status": "ok", "brightness": app.runs.brightness_levels()}

    if head == "config":
        # controllers.json itself: read, replace (validated, saved, applied at once), or re-read from disk.
        if len(parts) == 1 and method == "GET":
            return 200, _config_state(app)
        if len(parts) == 1 and method == "PUT":
            if "controllers" not in body:
                raise ApiError(400, "Expected {'controllers': {...}[, 'zones': [...]]}")
            zones = validate_zones(body["zones"]) if body.get("zones") is not None else None
            data = app.store.save(body["controllers"], zones)
            app.registry.apply(data, app.store.load_zones())
            log.info("Configuration saved: %d controller(s)", len(data))
            return 200, {"status": "ok", **_config_state(app)}
        if parts[1:] == ["reload"] and method == "POST":
            app.registry.load()
            log.info("Configuration reloaded from %s", app.store.path)
            return 200, {"status": "ok", **_config_state(app)}

    if head == "discovered":
        browser = app.browser
        if len(parts) == 1 and method == "GET":
            if browser is None:
                return 200, {"enabled": False, "listening": False, "error": None, "boards": []}
            return 200, {"enabled": True, "listening": browser.listening, "error": browser.error, "boards": browser.boards()}
        if browser is None:
            raise ApiError(409, "Discovery is disabled")
        if parts[1:] == ["rescan"] and method == "POST":
            browser.rescan()
            return 200, {"status": "ok"}
        if parts[1:] == ["probe"] and method == "POST":
            try:
                return 200, browser.probe(str(body.get("ip") or "").strip())
            except ValueError as e:
                raise ApiError(400, str(e))

    if head == "identify" and method == "POST":
        return 200, _identify(app, body)

    if head == "examples" and method == "GET":
        # Example patterns for the editor (plain files, not in the library): list, or one by name.
        if len(parts) == 1:
            return 200, {"examples": app.library.examples()}
        if len(parts) == 2:
            return 200, app.library.example(parts[1])

    if head == "patterns":
        if len(parts) == 1 and method == "GET":
            return 200, {"patterns": app.library.list()}
        if parts[1:] == ["check"] and method == "POST":
            p = Pattern(_source(body))
            return 200, {"status": "ok", "params": p.schema}
        if len(parts) == 2:
            name = parts[1]
            if method == "GET":
                return 200, app.library.get(name)
            if method == "PUT":
                return 200, app.library.save(name, _source(body))
            if method == "DELETE":
                app.library.delete(name)
                return 200, {"status": "ok"}

    if head == "runs":
        if len(parts) == 1:
            if method == "GET":
                return 200, {"runs": [r.to_dict() for r in app.runs.runs()],
                             "plane_runs": [r.to_dict() for r in app.runs.plane_runs()],
                             "overlays": [o.to_dict() for o in app.runs.overlays()],
                             "superseded": app.runs.superseded()}
            if method == "POST":
                if body.get("plane") is not None:
                    if not isinstance(body["plane"], str):
                        raise ApiError(400, "'plane' must be a plane id")
                    if body.get("targets") is not None:
                        raise ApiError(400, "Send 'plane' or 'targets', not both")
                    source = body.get("source")
                    if source is not None and not isinstance(source, str):
                        raise ApiError(400, "'source' must be Lua code")
                    pr = app.start_plane_run(body["plane"], pattern=body.get("pattern"), source=source,
                                             params=body.get("params"), brightness=body.get("brightness"))
                    return 200, {**pr.to_dict(), "superseded": app.runs.superseded()}
                run = app.runs.start(body.get("targets"), pattern=body.get("pattern"), source=body.get("source"),
                                     params=body.get("params"))
                return 200, run.to_dict()
        if len(parts) == 2:
            try:
                if method == "GET":
                    pr = app.runs.plane_run_by_id(parts[1])
                    return 200, (pr or app.runs.get(parts[1])).to_dict()
                if method == "PATCH":
                    return 200, app.runs.update(parts[1], body.get("params", {}), body.get("brightness")).to_dict()
                if method == "DELETE":
                    app.runs.stop(parts[1])
                    return 200, {"status": "ok"}
            except KeyError:
                raise ApiError(404, f"No run '{parts[1]}'")

    if head == "scenes":
        if len(parts) == 1 and method == "GET":
            assignments = app.runs.assignments()
            return 200, {"scenes": [{**s, "active": is_active(s["name"], s["entries"], assignments, app.runs.plane_run)}
                                    for s in app.scenes.list()]}
        if len(parts) >= 2:
            name = parts[1]
            if len(parts) == 2:
                if method == "GET":
                    scene = app.scenes.get(name)
                    return 200, {**scene, "active": is_active(name, scene["entries"], app.runs.assignments(),
                                                              app.runs.plane_run)}
                if method == "PUT":
                    scene = app.scenes.save(name, body.get("entries"), zone=body.get("zone"))
                    return 200, {**scene, "warnings": overlap_warnings(scene["entries"], app)}
                if method == "DELETE":
                    app.scenes.delete(name)
                    return 200, {"status": "ok"}
            if parts[2:] == ["activate"] and method == "POST":
                started, errors = app.scenes.activate(name, app.runs)
                if errors and not started:
                    raise ApiError(400, "; ".join(errors), errors=errors)
                return 200, {"status": "error" if errors else "ok", "runs": [r.to_dict() for r in started],
                             "errors": errors}

    if head == "values":
        return _values(app, method, parts[1:], body)

    if head == "planes":
        return _planes(app, method, parts[1:], body, query)

    if head == "play":
        return _play(app, method, parts[1:], body, query)

    if head == "stop" and method == "POST":
        return 200, {"status": "ok", "stopped": app.runs.stop_targets(body.get("targets"))}

    if head == "blackout" and method == "POST":
        app.runs.stop_all()
        log.info("Blackout: all runs stopped")
        return 200, {"status": "ok"}

    raise ApiError(404, f"No endpoint {method} {path}")


def _rev(body: dict[str, Any], query: dict[str, str]) -> Any:
    rev = body.get("rev", query.get("rev"))
    if isinstance(rev, str):
        try:
            rev = int(rev)
        except ValueError:
            raise ApiError(400, "'rev' must be a number")
    return rev


def _plane_view(app: Lightd, plane: dict[str, Any], **extra: Any) -> dict[str, Any]:
    test = app.runs.plane_test(plane["id"])
    run = app.runs.plane_run(plane["id"])
    return {**plane, "test": test.to_dict() if test else None, "run": run.to_dict() if run else None, **extra}


def _color(value: Any) -> tuple[int, int, int]:
    if value is None:
        return 255, 255, 255
    if isinstance(value, str) and len(value) == 7 and value[0] == "#":
        try:
            return int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16)
        except ValueError:
            pass
    raise ApiError(400, "'color' must look like '#ff8000'")


def _planes(app: Lightd, method: str, parts: list[str], body: Any, query: dict[str, str]) -> tuple[int, Any]:
    """Planes: 2D LED maps (see planes.py) and their test/highlight overlays.

    GET/POST /planes, GET/PATCH/DELETE /planes/<id>, PUT/GET/DELETE /planes/<id>/guide,
    POST/PUT /planes/<id>/items, PATCH/DELETE /planes/<id>/items/<item>, GET /planes/<id>/map,
    POST/DELETE /planes/<id>/highlight, GET/POST/PATCH/DELETE /planes/<id>/test, POST /planes/<id>/test/heartbeat,
    GET /planes/<id>/history, POST /planes/<id>/history/<rev>/restore
    """
    store = app.planes
    if not isinstance(body, dict) and not (len(parts) == 2 and parts[1] == "guide"):
        raise ApiError(400, "Body must be a JSON object")
    if not parts:
        if method == "GET":
            out = []
            for plane in store.list():
                resolved = app.resolve_plane(plane)
                out.append({"id": plane["id"], "name": plane["name"], "width": plane["width"], "height": plane["height"],
                            "rev": plane["rev"], "updated": plane.get("updated"), "items": len(plane["items"]),
                            "leds": len(resolved["leds"]), "warnings": len(resolved["warnings"]),
                            "coverage": resolved["coverage"], "guide": bool(plane.get("guide")),
                            "testing": app.runs.plane_test(plane["id"]) is not None,
                            "playing": (pr.name or "editor code") if (pr := app.runs.plane_run(plane["id"])) else None})
            return 200, {"planes": out}
        if method == "POST":
            return 200, _plane_view(app, store.create(body))
    pid = parts[0]
    sub = parts[1] if len(parts) > 1 else None

    if sub is None:
        if method == "GET":
            plane = store.get(pid)
            return 200, _plane_view(app, plane, map=app.resolve_plane(plane) if query.get("map") else None)
        if method == "PATCH":
            return 200, _plane_view(app, store.patch(pid, body))
        if method == "DELETE":
            store.delete(pid)
            app.runs.stop_highlight(pid)
            return 200, {"status": "ok"}

    if sub == "guide" and len(parts) == 2:
        if method == "PUT":
            if not isinstance(body, (bytes, bytearray)):
                raise ApiError(400, "Send the image itself as the body (Content-Type: image/jpeg, image/png or image/webp)")
            return 200, _plane_view(app, store.put_guide(pid, bytes(body)))
        if method == "GET":
            data, ctype = store.get_guide(pid)
            return 200, Raw(data, ctype)
        if method == "DELETE":
            return 200, _plane_view(app, store.delete_guide(pid))

    if sub == "items":
        if len(parts) == 2:
            if method == "POST":
                raw = body["items"] if "items" in body else body
                plane, added = store.add_items(pid, raw, _rev(body if "items" in body else {}, query))
                return 200, _plane_view(app, plane, added=added)
            if method == "PUT":
                if "items" not in body:
                    raise ApiError(400, "Expected {'items': [...], 'rev': N}")
                return 200, _plane_view(app, store.patch(pid, {"items": body["items"], "rev": _rev(body, query)}))
        if len(parts) == 3:
            if method == "PATCH":
                return 200, _plane_view(app, store.patch_item(pid, parts[2], body))
            if method == "DELETE":
                return 200, _plane_view(app, store.delete_item(pid, parts[2], _rev(body, query)))

    if sub == "map" and len(parts) == 2 and method == "GET":
        resolved = app.resolve_plane(store.get(pid))
        if query.get("format") == "csv":
            lines = ["target,index,x,y,item"] + [f"{d['target']},{d['index']},{d['x']},{d['y']},{d['item']}"
                                                  for d in resolved["leds"]]
            return 200, "\n".join(lines) + "\n"
        return 200, resolved

    if sub == "highlight" and len(parts) == 2:
        if method == "DELETE":
            return 200, {"status": "ok", "stopped": app.runs.stop_highlight(pid)}
        if method == "POST":
            plane = store.get(pid)
            leds: dict[Target, Any] = {}
            default = _color(body.get("color"))
            if body.get("leds") is not None:
                # [target, index] (in 'color') or [target, index, '#rrggbb'] (its own color: the editor's indicators)
                try:
                    for entry in body["leds"]:
                        if not isinstance(entry, (list, tuple)) or len(entry) not in (2, 3):
                            raise ValueError
                        own = _color(entry[2]) if len(entry) == 3 else default
                        leds.setdefault(Target.parse(entry[0]), {})[int(entry[1])] = own
                except (TypeError, ValueError, TargetError):
                    raise ApiError(400, "Expected 'leds': [['wled_01/1', 12], ['wled_01/1', 13, '#ff0000'], ...]")
            else:
                wanted = body.get("items")
                if wanted is not None and not isinstance(wanted, list):
                    raise ApiError(400, "'items' must be a list of item ids")
                for d in resolve(plane)["leds"]:
                    if wanted is None or d["item"] in wanted:
                        leds.setdefault(Target.parse(d["target"]), {})[d["index"]] = default
            lengths, _ = app.channel_lengths()
            leds = {t: v for t, v in leds.items() if str(t) in lengths}
            seconds = body.get("seconds", 3)
            if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0.1 <= seconds <= 30:
                raise ApiError(400, "'seconds' must be between 0.1 and 30")
            hl = app.runs.highlight(pid, leds, default, float(seconds))
            return 200, hl.to_dict()

    if sub == "test":
        if len(parts) == 3 and parts[2] == "heartbeat" and method == "POST":
            try:
                return 200, app.runs.heartbeat(pid).to_dict()
            except KeyError:
                raise ApiError(404, f"No test running on plane '{pid}'")
        if len(parts) == 2:
            if method == "GET":
                store.get(pid)
                test = app.runs.plane_test(pid)
                return 200, {"running": test is not None, "test": test.to_dict() if test else None}
            if method == "POST":
                plane = store.get(pid)
                source = body.get("source")
                if source is not None and not isinstance(source, str):
                    raise ApiError(400, "'source' must be Lua code")
                show = body.get("show_unmapped", False)
                if not isinstance(show, bool):
                    raise ApiError(400, "'show_unmapped' must be true or false")
                try:
                    test = app.runs.start_plane_test(
                        pid, app.plane_coords(plane), plane["width"], plane["height"], pattern=body.get("pattern"),
                        source=source, params=body.get("params"), show_unmapped=show,
                    )
                except OverlayConflict as e:
                    raise ApiError(409, str(e))
                return 200, test.to_dict()
            try:
                if method == "PATCH":
                    show = body.get("show_unmapped")
                    if show is not None and not isinstance(show, bool):
                        raise ApiError(400, "'show_unmapped' must be true or false")
                    return 200, app.runs.update_plane_test(pid, params=body.get("params"), show_unmapped=show).to_dict()
                if method == "DELETE":
                    app.runs.stop_plane_test(pid)
                    return 200, {"status": "ok", "running": False}
            except KeyError:
                raise ApiError(404, f"No test running on plane '{pid}'")

    if sub == "history":
        if len(parts) == 2 and method == "GET":
            return 200, {"history": store.history(pid)}
        if len(parts) == 4 and parts[3] == "restore" and method == "POST":
            try:
                rev = int(parts[2])
            except ValueError:
                raise ApiError(400, "Expected a revision number")
            return 200, _plane_view(app, store.restore(pid, rev))

    raise ApiError(404, f"No endpoint {method} /api/planes/{'/'.join(parts)}")


def _play(app: Lightd, method: str, parts: list[str], body: dict[str, Any], query: dict[str, str]) -> tuple[int, Any]:
    """Play page storage: saved looper patterns and the usage event log (see lightd/play.py)."""
    store = app.play
    if parts == ["patterns"]:
        if method == "GET":
            return 200, {"patterns": store.list_patterns()}
        if method == "POST":
            return 200, store.save_pattern(body)
    if len(parts) == 2 and parts[0] == "patterns":
        if method == "GET":
            return 200, store.get_pattern(parts[1])
        if method == "DELETE":
            store.delete_pattern(parts[1])
            return 200, {"status": "ok"}
    if parts == ["events"]:
        if method == "POST":
            return 200, {"status": "ok", "added": store.add_events(body.get("events"))}
        if method == "GET":
            try:
                limit = max(1, min(5000, int(query.get("limit") or 500)))
            except ValueError:
                raise ApiError(400, "'limit' must be a number")
            return 200, store.events(limit, query.get("type") or None)
    raise ApiError(404, f"No endpoint {method} /api/play/{'/'.join(parts)}")


def _logs(app: Lightd, query: dict[str, str]) -> Any:
    """Recent log records: ?since=<seq> (only newer ones), ?level=warning, ?limit=N (newest N, default 500),
    ?format=text for plain text."""
    try:
        since = int(query.get("since") or 0)
        limit = max(1, min(logs.MAX_RECORDS, int(query.get("limit") or 500)))
        level = logs.parse_level(query.get("level"))
    except ValueError as e:
        raise ApiError(400, str(e))
    records = app.logs.records(since=since, level=level, limit=limit)
    if query.get("format") == "text":
        return "".join(logs.format_text(r) + "\n" for r in records)
    return {"logs": records, "last_seq": app.logs.last_seq}


def _values(app: Lightd, method: str, parts: list[str], body: dict[str, Any]) -> tuple[int, Any]:
    """The values API: key/value pairs that patterns read through ``type = "api"`` params."""
    store = app.runs.api_values
    if not parts:
        if method == "GET":
            values, updated = store.all()
            # listening: the keys the playing runs read, so a client can see what to send
            listening = sorted({k for r in app.runs.runs() for k in r.pattern.api_keys.values()})
            return 200, {"keys": list(values), "values": values, "updated": updated, "listening": listening}
        if method in ("PATCH", "PUT"):
            if "values" not in body:
                raise ApiError(400, "Expected {'values': {key: value, ...}}")
            store.update(body["values"], replace=method == "PUT")
            return 200, {"status": "ok", "values": store.all()[0]}
        if method == "DELETE":
            store.clear()
            return 200, {"status": "ok"}
    elif len(parts) == 1:
        key = parts[0]
        try:
            if method == "GET":
                return 200, store.get(key)
            if method == "PUT":
                if "value" not in body:
                    raise ApiError(400, "Expected {'value': ...}")
                store.set(key, body["value"])
                return 200, {"status": "ok", **store.get(key)}
            if method == "DELETE":
                store.delete(key)
                return 200, {"status": "ok"}
        except KeyError:
            raise ApiError(404, f"No value '{key}'")
    raise ApiError(404, f"No endpoint {method} /api/values/{'/'.join(parts)}")


def _segments(app: Lightd, method: str, cid: str, action: str | None, body: dict[str, Any]) -> tuple[int, Any]:
    """Known-good segments of one board.

    GET  /api/controllers/<id>/segments          saved snapshot, live segments, match / reset
    POST /api/controllers/<id>/segments/save     save the live segments as known-good
    POST /api/controllers/<id>/segments/restore  {"boot_preset": bool}: put the saved segments back on the board
    """
    store = app.registry.segments
    entry = app.registry.get(cid)
    if entry is None:
        raise ApiError(404, f"No controller '{cid}'")
    if store is None:
        raise ApiError(409, "Segment snapshots are disabled")
    live = clean_segments(entry.controller.raw_segments)
    if action is None and method == "GET":
        saved = store.load(cid)
        return 200, {"controller": cid, "snapshot": saved, "live": live, **entry_status(entry)}
    if action == "save" and method == "POST":
        if not entry.online:
            raise ApiError(409, f"{cid} is offline")
        doc = store.save(cid, live)
        store.check(entry)
        log.info("%s: segments saved as known-good by hand (%d segments)", cid, len(doc["seg"]))
        return 200, {"status": "ok", "snapshot": doc, **entry_status(entry)}
    if action == "restore" and method == "POST":
        if not getattr(app.loop, "release", True):
            raise ApiError(409, "lightd runs with --dry-run: it doesn't change board state over HTTP")
        if not entry.online:
            raise ApiError(409, f"{cid} is offline")
        boot = body.get("boot_preset", False)
        if not isinstance(boot, bool):
            raise ApiError(400, "'boot_preset' must be true or false")
        result = store.restore(entry, app.registry.refresh, boot_preset=boot)
        return (200 if result["linked"] else 502), result
    raise ApiError(404, f"No endpoint {method} /api/controllers/{cid}/segments{'/' + action if action else ''}")


def _controllers(app: Lightd) -> list[dict[str, Any]]:
    """Live state: board info, channels as the board reports them (plus brightness), online, current IP."""
    controllers = [e.to_dict() for e in app.registry.entries()]
    for c in controllers:
        for ch in c["channels"]:
            ch["brightness"] = app.runs.brightness(Target(c["id"], ch["index"]))
    return controllers


def _config_state(app: Lightd) -> dict[str, Any]:
    """controllers.json as stored, with where it lives and whether lightd can write it."""
    try:
        (controllers, zones), error = app.store.load_all(), None
    except ConfigError as e:
        controllers, zones, error = {}, app.registry.zones(), str(e)
    return {"path": str(app.store.path), "writable": app.store.writable, "error": error, "controllers": controllers,
            "zones": zones}


def _source(body: dict[str, Any]) -> str:
    source = body.get("source")
    if not isinstance(source, str):
        raise ApiError(400, "Expected 'source': Lua code")
    return source


def _identify(app: Lightd, body: dict[str, Any]) -> dict[str, Any]:
    """Blink ``{target}``, ``{controller_id[, channel]}`` or ``{ip[, port, led_start, led_count | ranges]}``.

    ``ranges`` is ``[[start, count], ...]``, for channels that span more than one LED range (linked segments).
    """
    seconds = float(body.get("seconds") or 6.0)
    channel: int | None = None
    if body.get("target"):
        t = Target.parse(body["target"])
        entry, channel = app.registry.get(t.controller_id), t.channel
        if entry is None:
            raise ApiError(404, f"No controller '{t.controller_id}'")
        controller = entry.controller
    elif body.get("controller_id"):
        entry = app.registry.get(str(body["controller_id"]))
        if entry is None:
            raise ApiError(404, f"No controller '{body['controller_id']}'")
        controller = entry.controller
        channel = int(body["channel"]) - 1 if body.get("channel") else None
    elif body.get("ip"):
        port = int(body.get("port") or 4048)
        entry = app.registry.find_by_ip(str(body["ip"]), port)
        controller = entry.controller if entry else WledController(str(body["ip"]), port=port, transport=app.registry.transport)
    else:
        raise ApiError(400, "Expected 'target', 'controller_id' or 'ip'")

    if body.get("stop"):
        controller.stop_identify()
        return {"status": "ok", "stopped": True}
    ranges = body.get("ranges")
    if ranges is not None:
        try:
            ranges = [(int(start), int(count)) for start, count in ranges]
        except (TypeError, ValueError):
            raise ApiError(400, "Expected 'ranges': [[start, count], ...]")
    controller.identify(
        channel=channel, seconds=seconds,
        led_start=body.get("led_start"), led_count=body.get("led_count"), ranges=ranges or None,
    )
    return {"status": "ok", "ip": controller.host, "port": controller.port, "via": "lightd"}


class _Handler(BaseHTTPRequestHandler):
    server_version = "lightd"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        log.debug("%s %s", self.address_string(), fmt % args)

    def _send(self, status: int, payload: Any) -> None:
        if isinstance(payload, Raw):
            data, ctype = payload.data, payload.content_type
        elif isinstance(payload, str):
            data, ctype = payload.encode("utf-8"), "text/plain; charset=utf-8"
        else:
            data, ctype = json.dumps(payload).encode("utf-8"), "application/json"
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _body(self, path: str = "") -> Any:
        length = int(self.headers.get("Content-Length") or 0)
        planes = path.startswith("/api/planes")
        raw = planes and path.rstrip("/").endswith("/guide")
        limit = MAX_GUIDE_BYTES if raw else MAX_PLANE_BODY if planes else MAX_PLAY_BODY if path.startswith("/api/play/") else MAX_BODY
        if length > limit:
            self.close_connection = True  # the unread body would otherwise be parsed as the next request
            raise ApiError(413, "Request body too large")
        if not length:
            return {}
        if raw:
            return self.rfile.read(length)
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except ValueError:
            raise ApiError(400, "Body must be JSON")
        if not isinstance(body, dict):
            raise ApiError(400, "Body must be a JSON object")
        return body

    def _handle(self, method: str) -> None:
        try:
            url = urlparse(self.path)
            body = self._body(url.path) if method in ("POST", "PUT", "PATCH") else {}
            query = {k: v[-1] for k, v in parse_qs(url.query).items()}
            status, payload = _route(self.server.app, method, url.path, body, query)
        except ApiError as e:
            status, payload = e.status, {"status": "error", "message": str(e), **e.extra}
        except PatternError as e:
            status, payload = 400, {"status": "error", **e.to_dict()}
        except (PlaneError, PlayError) as e:
            status, payload = e.status, {"status": "error", "message": str(e), **e.extra}
        except (LibraryError, SceneError, SegmentError) as e:
            status, payload = e.status, {"status": "error", "message": str(e)}
        except (ConfigError, TargetError, WledError, ValueError, TypeError) as e:
            status, payload = 400, {"status": "error", "message": str(e)}
        except OSError as e:
            log.error("%s %s failed: %s", method, self.path, e)
            status, payload = 500, {"status": "error", "message": f"I/O error: {e}"}
        except Exception as e:
            log.exception("%s %s crashed", method, self.path)
            status, payload = 500, {"status": "error", "message": f"Internal error: {e}"}
        self._send(status, payload)

    def do_GET(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_PUT(self) -> None:
        self._handle("PUT")

    def do_PATCH(self) -> None:
        self._handle("PATCH")

    def do_DELETE(self) -> None:
        self._handle("DELETE")

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()


class ApiServer:
    def __init__(self, app: Lightd, host: str = "0.0.0.0", port: int = 8765) -> None:
        self.httpd = ThreadingHTTPServer((host, port), _Handler)
        self.httpd.daemon_threads = True
        self.httpd.app = app  # type: ignore[attr-defined]
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        return self.httpd.server_address[1]

    def start(self) -> None:
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True, name="lightd-api")
        self._thread.start()

    def stop(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
