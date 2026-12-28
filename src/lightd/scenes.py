"""Scenes: named sets of library patterns (with params) on targets, started together with one call.

Format of ``scenes.json``::

    {"scenes": {"party": {"entries": [
        {"targets": ["wled_01/1", "wled_01/2"], "pattern": "rainbow", "params": {"speed": 0.5}},
        {"targets": ["wled_02/1"], "pattern": "strobe", "params": {}, "brightness": 0.6}
    ]}}}

An entry can also put a plane pattern on a plane: ``{"plane": "laser-wall", "pattern": "diagonal-rainbow",
"params": {...}, "brightness"?: 0.8}`` (one entry per plane; the pattern must define ``plane()``). It plays as a plane
run: the plane takes the LEDs it maps, strip entries on the same channels keep the rest (saving reports that as a
warning).

Activating a scene starts one run per entry (cutting whatever played on those targets) and sets the brightness of
entries that give one. It also stops plane runs that touch the scene's channels unless the scene has an entry for that
plane, so the scene looks as saved. Channels the scene doesn't mention are left alone. A scene is *active* while every
one of its targets is still playing a run that the scene started, and every plane entry's plane run too.
"""

from __future__ import annotations
import json
import threading
from pathlib import Path
from typing import Any

from lightd.config import write_json_atomic
from lightd.lua import Pattern, PatternError
from lightd.patterns import NAME_RE, LibraryError, PatternLibrary
from lightd.runs import Run, RunManager, parse_brightness
from lightd.targets import Target, TargetError, parse_targets

MAX_ENTRIES = 64
SCENE_ZONES = {"inside", "outside", "both"}


class SceneError(ValueError):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _target_zone(target: str, registry: Any) -> str | None:
    if registry is None:
        return None
    t = Target.parse(target)
    entry = registry.get(t.controller_id)
    if entry is None:
        return None
    # A channel's zone counts by its area (inside|outside), so custom zones keep the isolation rule.
    area = getattr(entry, "area", None)
    return str(area(t.channel)) if callable(area) else entry.zone(t.channel)


def entry_targets(entry: dict[str, Any], planes: Any = None) -> list[str]:
    """The channels an entry plays on: its targets, or the channels its plane maps."""
    if "plane" in entry:
        info = planes.plane_info(entry["plane"]) if planes is not None else None
        return list(info["targets"]) if info else []
    return list(entry.get("targets") or [])


def validate_scene_zones(entries: list[dict[str, Any]], registry: Any, zone: Any = None, planes: Any = None) -> str | None:
    """Validate that a scene doesn't mix inside and outside targets unless zone == 'both' (plane entries count with
    the channels their plane maps)."""
    if zone is not None and zone not in SCENE_ZONES:
        raise SceneError("Scene 'zone' must be 'inside', 'outside' or 'both'")
    by_zone: dict[str, list[str]] = {"inside": [], "outside": []}
    for entry in entries:
        for t in entry_targets(entry, planes):
            tz = _target_zone(t, registry)
            if tz in by_zone and t not in by_zone[tz]:
                by_zone[tz].append(t)
    if zone in ("inside", "outside"):
        other = "outside" if zone == "inside" else "inside"
        if by_zone[other]:
            raise SceneError(
                f"Scene is marked '{zone}' but includes {other} target(s): {', '.join(by_zone[other])}"
            )
    elif zone != "both" and by_zone["inside"] and by_zone["outside"]:
        raise SceneError(
            f"Scene mixes inside ({', '.join(by_zone['inside'])}) and outside ({', '.join(by_zone['outside'])}) "
            f"targets; pass 'zone': 'both' for a whole-property scene"
        )
    return str(zone) if zone is not None else None


def validate_entries(entries: Any, library: PatternLibrary, planes: Any = None) -> list[dict[str, Any]]:
    """Normalize a scene's entries. Each target may appear in only one entry, each plane in one plane entry; patterns
    must be in the library, and a plane entry's pattern must define plane()."""
    if not isinstance(entries, list) or not entries:
        raise SceneError("Expected 'entries': a non-empty list of {targets, pattern, params} or {plane, pattern, params}")
    if len(entries) > MAX_ENTRIES:
        raise SceneError(f"A scene can have at most {MAX_ENTRIES} entries")
    out: list[dict[str, Any]] = []
    owner: dict[str, int] = {}
    plane_owner: dict[str, int] = {}
    for i, entry in enumerate(entries, 1):
        if not isinstance(entry, dict):
            raise SceneError(f"Entry {i} must be an object")
        if entry.get("plane") is not None:
            out.append(_plane_entry(i, entry, library, planes, plane_owner))
            continue
        try:
            targets = [str(t) for t in parse_targets(entry.get("targets"))]
        except TargetError as e:
            raise SceneError(f"Entry {i}: {e}")
        for t in targets:
            if t in owner:
                raise SceneError(f"{t} is in entries {owner[t]} and {i}; a channel can only play one pattern")
            owner[t] = i
        pattern = entry.get("pattern")
        if not isinstance(pattern, str) or not pattern:
            raise SceneError(f"Entry {i} needs a 'pattern' from the library")
        try:
            library.get(pattern)
        except LibraryError:
            raise SceneError(f"Entry {i}: no pattern named '{pattern}'")
        params = entry.get("params") or {}
        if not isinstance(params, dict):
            raise SceneError(f"Entry {i}: 'params' must be an object")
        item: dict[str, Any] = {"targets": targets, "pattern": pattern, "params": params}
        if entry.get("brightness") is not None:
            try:
                item["brightness"] = parse_brightness(entry["brightness"])
            except ValueError as e:
                raise SceneError(f"Entry {i}: {e}")
        out.append(item)
    return out


def _plane_entry(i: int, entry: dict[str, Any], library: PatternLibrary, planes: Any,
                 owner: dict[str, int]) -> dict[str, Any]:
    plane = entry["plane"]
    if not isinstance(plane, str) or not plane:
        raise SceneError(f"Entry {i}: 'plane' must be a plane id")
    if entry.get("targets") is not None:
        raise SceneError(f"Entry {i}: give 'plane' or 'targets', not both")
    if plane in owner:
        raise SceneError(f"Plane {plane} is in entries {owner[plane]} and {i}; a plane can only play one pattern")
    owner[plane] = i
    if planes is not None and planes.plane_info(plane) is None:
        raise SceneError(f"Entry {i}: no plane '{plane}'")
    pattern = entry.get("pattern")
    if not isinstance(pattern, str) or not pattern:
        raise SceneError(f"Entry {i} needs a 'pattern' from the library")
    try:
        source = library.source(pattern)
    except LibraryError:
        raise SceneError(f"Entry {i}: no pattern named '{pattern}'")
    try:
        has_plane = Pattern(source).has_plane
    except PatternError as e:
        raise SceneError(f"Entry {i}: {pattern} doesn't compile: {e}")
    if not has_plane:
        raise SceneError(f"Entry {i}: {pattern} has no plane() function, so it can't play on plane {plane}")
    params = entry.get("params") or {}
    if not isinstance(params, dict):
        raise SceneError(f"Entry {i}: 'params' must be an object")
    item: dict[str, Any] = {"plane": plane, "pattern": pattern, "params": params}
    if entry.get("brightness") is not None:
        try:
            item["brightness"] = parse_brightness(entry["brightness"])
        except ValueError as e:
            raise SceneError(f"Entry {i}: {e}")
    return item


def overlap_warnings(entries: list[dict[str, Any]], planes: Any) -> list[str]:
    """Plane entries sharing channels with strip entries: allowed (the plane wins on its LEDs), but worth saying."""
    strip = {t: e["pattern"] for e in entries if "plane" not in e for t in e["targets"]}
    out = []
    for e in entries:
        if "plane" not in e:
            continue
        shared = [t for t in entry_targets(e, planes) if t in strip]
        if shared:
            out.append(f"Plane {e['plane']} ({e['pattern']}) covers {', '.join(shared)}, which also "
                       f"{'has a strip entry' if len(shared) == 1 else 'have strip entries'}: the plane pattern wins on "
                       "the LEDs it maps, the strip pattern plays on the rest")
    return out


def is_active(name: str, entries: list[dict[str, Any]], assignments: dict[Any, Run], plane_runs: Any = None) -> bool:
    for entry in entries:
        if "plane" in entry:
            pr = plane_runs(entry["plane"]) if plane_runs is not None else None
            if pr is None or pr.scene != name:
                return False
            continue
        for t in parse_targets(entry["targets"]):
            run = assignments.get(t)
            if run is None or run.scene != name:
                return False
    return True


class SceneStore:
    """Scenes saved in a JSON file (or only in memory when ``path`` is None)."""

    def __init__(self, path: Path | str | None, library: PatternLibrary, registry: Any = None) -> None:
        self.path = Path(path) if path else None
        self.library = library
        self.registry = registry
        self.planes: Any = None  # plane lookups for plane entries (Lightd: plane_info, start_plane_run)
        self._memory: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()

    def _load(self) -> dict[str, dict[str, Any]]:
        if self.path is None:
            return dict(self._memory)
        if not self.path.is_file():
            return {}
        try:
            doc = json.loads(self.path.read_text(encoding="utf-8"))
        except ValueError as e:
            raise SceneError(f"{self.path} is not valid JSON: {e}", 500)
        scenes = doc.get("scenes") if isinstance(doc, dict) else None
        return dict(scenes) if isinstance(scenes, dict) else {}

    def _write(self, scenes: dict[str, dict[str, Any]]) -> None:
        if self.path is None:
            self._memory = scenes
        else:
            write_json_atomic(self.path, {"scenes": scenes})

    @staticmethod
    def _format(name: str, scene: dict[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {"name": name, "entries": scene.get("entries") or []}
        if scene.get("zone") is not None:
            out["zone"] = scene["zone"]
        return out

    def get(self, name: str) -> dict[str, Any]:
        scene = self._load().get(name)
        if scene is None:
            raise SceneError(f"No scene named '{name}'", 404)
        return self._format(name, scene)

    def list(self) -> list[dict[str, Any]]:
        return [self._format(name, s) for name, s in sorted(self._load().items())]

    def save(self, name: str, entries: Any, zone: Any = None) -> dict[str, Any]:
        if not NAME_RE.match(name):
            raise SceneError("Scene names use lowercase letters, digits, '-' and '_' (max 64)")
        entries = validate_entries(entries, self.library, self.planes)
        clean_zone = validate_scene_zones(entries, self.registry, zone, self.planes)
        record: dict[str, Any] = {"entries": entries}
        if clean_zone is not None:
            record["zone"] = clean_zone
        with self._lock:
            scenes = self._load()
            scenes[name] = record
            self._write(scenes)
        return self._format(name, record)

    def delete(self, name: str) -> None:
        with self._lock:
            scenes = self._load()
            if scenes.pop(name, None) is None:
                raise SceneError(f"No scene named '{name}'", 404)
            self._write(scenes)

    def activate(self, name: str, runs: RunManager) -> tuple[list[Any], list[str]]:
        """Start every entry. Entries that fail (e.g. a pattern or plane deleted since) are skipped and reported.

        Plane runs touching the scene's channels stop unless the scene has an entry for their plane."""
        started: list[Any] = []
        errors: list[str] = []
        entries = self.get(name)["entries"]
        touched = {t for e in entries for t in entry_targets(e, self.planes)}
        own = {e["plane"] for e in entries if "plane" in e}
        for pr in runs.plane_runs():
            if pr.plane not in own and touched & {str(t) for t in pr.targets}:
                runs.stop_plane_run(pr.plane)
        for entry in entries:
            if "plane" in entry:
                try:
                    if self.planes is None or self.planes.plane_info(entry["plane"]) is None:
                        raise ValueError(f"no plane '{entry['plane']}'")
                    started.append(self.planes.start_plane_run(entry["plane"], pattern=entry.get("pattern"),
                                                                params=entry.get("params"),
                                                                brightness=entry.get("brightness"), scene=name, save=False))
                except (ValueError, PatternError) as e:
                    errors.append(f"{entry.get('pattern')} on plane {entry['plane']}: {e}")
                continue
            try:
                started.append(runs.start(entry.get("targets"), pattern=entry.get("pattern"), params=entry.get("params"),
                                          scene=name, save=False))
                if entry.get("brightness") is not None:
                    runs.set_brightness(entry["targets"], entry["brightness"], save=False)
            except (ValueError, PatternError) as e:
                errors.append(f"{entry.get('pattern')} on {', '.join(map(str, entry.get('targets') or []))}: {e}")
        runs.save()
        return started, errors
