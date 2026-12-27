"""Planes: flat 2D maps of LEDs, for trying 2D patterns on exactly the LEDs of a wall, a door or a cabinet run.

A plane has a size in cm and a list of items, each mapping LEDs of one channel to positions on the plane:

- ``led``: one LED, ``{target, index, x, y}``
- ``run``: ``count`` LEDs from ``start`` laid along a polyline ``points`` (2+ ``[x, y]``). Three layouts:

  - ``spacing`` ("Path" in the editor): the curve decides. LEDs sit ``spacing`` cm apart from ``offset`` cm along the
    path (offset may be negative). LEDs that don't fit continue straight on past the end of the path (and before its
    start for a negative offset), flagged as ``overflow``.
  - ``pixel`` ("Pixel" in the editor): the LEDs decide. ``pins`` has one entry per point, the LED (0-based position
    along the run, before ``reverse``) that sits on that point, or null for a plain shape point. The first point is
    always LED 0 and the last LED ``count - 1``; between two pinned points the LEDs spread evenly along the curve.
  - ``fit``: spread evenly from the first point to the last (the same as ``pixel`` with only the ends pinned).

  ``reverse`` puts LED ``start`` at the end of the path. Optional ``handles`` (one per point: null or
  ``{in: [dx, dy], out: [dx, dy], mode?}``, cm relative to the point; mode ``smooth|symmetric|corner`` is how the
  editor drags them) turn segments into cubic beziers; the path is the flattened curve (see ``flatten``), so every
  layout works the same on curves. Optional ``indicators`` (``{every, custom: [{index, color, label?}]}``) are
  editor-only calibration markers; patterns never see them.

Coordinates are cm with the origin at the top left and y down. ``index`` is the LED index a pattern sees as ``n``.
Everything lives in one JSON file; each change bumps the plane's ``rev`` and saves a copy in the history directory.
A plane may also have a guide image (a photo to trace over), stored next to the JSON file.
"""

from __future__ import annotations
import copy
import json
import logging
import math
import re
import secrets
import struct
import threading
import time
from pathlib import Path
from typing import Any, Callable

from lightd.config import write_json_atomic
from lightd.targets import Target, TargetError

log = logging.getLogger(__name__)

PLANE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")
HISTORY_KEEP = 50
MAX_GUIDE_BYTES = 25 * 1024 * 1024
MAX_ITEMS = 5000
MAX_POINTS = 500
MAX_RUN_COUNT = 10000
DEFAULT_SPACING = 100 / 60  # cm between LEDs on a 60/m strip
HANDLE_MODES = ("smooth", "symmetric", "corner")
LAYOUTS = ("spacing", "pixel", "fit")
MAX_INDICATORS = 200
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
GUIDE_TYPES = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}


class PlaneError(Exception):
    def __init__(self, message: str, status: int = 400, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


# ---------- validation ----------

def _num(value: Any, name: str, lo: float | None = None, hi: float | None = None) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise PlaneError(f"'{name}' must be a number")
    if (lo is not None and value < lo) or (hi is not None and value > hi):
        raise PlaneError(f"'{name}' must be between {lo} and {hi}")
    return float(value)


def _int(value: Any, name: str, lo: int = 0, hi: int | None = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int) and not (isinstance(value, float) and value.is_integer()):
        raise PlaneError(f"'{name}' must be a whole number")
    value = int(value)
    if value < lo or (hi is not None and value > hi):
        raise PlaneError(f"'{name}' must be {lo} or more" + (f" and at most {hi}" if hi is not None else ""))
    return value


def _target(value: Any) -> str:
    try:
        return str(Target.parse(value))
    except TargetError as e:
        raise PlaneError(str(e))


def _point(value: Any, name: str) -> list[float]:
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise PlaneError(f"'{name}' must be [x, y]")
    return [round(_num(value[0], name), 3), round(_num(value[1], name), 3)]


def _handles(raw: Any, count: int) -> list[dict[str, Any] | None] | None:
    """A run's bezier handles: one entry per point, ``null`` or ``{in: [dx, dy], out: [dx, dy]}`` (cm, relative to the
    point; either side may be null). None when there are none at all."""
    if raw is None:
        return None
    if not isinstance(raw, list) or len(raw) != count:
        raise PlaneError("'handles' must be a list with one entry (null or {in, out}) per point")
    out: list[dict[str, Any] | None] = []
    for h in raw:
        if h is None:
            out.append(None)
            continue
        if not isinstance(h, dict):
            raise PlaneError("Each handle must be null or {in: [dx, dy], out: [dx, dy]}")
        clean: dict[str, Any] = {side: (None if h.get(side) is None else _point(h.get(side), f"handles.{side}"))
                                 for side in ("in", "out")}
        if not any(v is not None and (v[0] or v[1]) for v in clean.values()):
            out.append(None)
            continue
        mode = h.get("mode")
        if mode is not None:
            if mode not in HANDLE_MODES:
                raise PlaneError("'handles.mode' must be 'smooth', 'symmetric' or 'corner'")
            clean["mode"] = mode
        out.append(clean)
    return out if any(out) else None


def _pins(raw: Any, points: int, count: int) -> list[int | None]:
    """A pixel run's pins: one per point, the LED (0-based along the run) on that point or null. The ends are always
    LED 0 and LED count - 1; pins outside the run are dropped (the run got shorter), the rest must increase."""
    if raw is None:
        raw = [None] * points
    if not isinstance(raw, list) or len(raw) != points:
        raise PlaneError("'pins' must be a list with one entry (null or an LED number) per point")
    pins: list[int | None] = []
    last = 0
    for i, v in enumerate(raw):
        if i == 0:
            pins.append(0)
            continue
        if i == points - 1:
            pins.append(count - 1)
            continue
        if v is None:
            pins.append(None)
            continue
        k = _int(v, "pins", 0, 100000)
        if k <= 0 or k >= count - 1:
            pins.append(None)  # off the run (it got shorter): a plain shape point now
            continue
        if k <= last:
            raise PlaneError("'pins' must increase along the run")
        pins.append(k)
        last = k
    return pins


def _indicators(raw: Any) -> dict[str, Any] | None:
    """Editor-only calibration markers on a run: ``every`` N LEDs (0 = off) and ``custom`` LEDs with a color."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise PlaneError("'indicators' must be {every, custom}")
    out: dict[str, Any] = {}
    if raw.get("every") is not None:  # 0 = no every-Nth markers (kept, so "off" stays off)
        out["every"] = _int(raw["every"], "indicators.every", 0, 10000)
    custom = raw.get("custom") or []
    if not isinstance(custom, list) or len(custom) > MAX_INDICATORS:
        raise PlaneError(f"'indicators.custom' must be a list of up to {MAX_INDICATORS} markers")
    clean = []
    for c in custom:
        if not isinstance(c, dict):
            raise PlaneError("Each custom indicator must be {index, color, label?}")
        entry: dict[str, Any] = {"index": _int(c.get("index"), "indicators.index", 0, 100000)}
        color = c.get("color", "#ffffff")
        if not isinstance(color, str) or not HEX_COLOR_RE.match(color):
            raise PlaneError("'indicators.color' must look like '#ff8000'")
        entry["color"] = color.lower()
        if c.get("label"):
            if not isinstance(c["label"], str):
                raise PlaneError("'indicators.label' must be text")
            entry["label"] = c["label"][:60]
        clean.append(entry)
    if clean:
        out["custom"] = clean
    return out or None


def validate_item(raw: Any) -> dict[str, Any]:
    """A clean item (known keys only) from client JSON, without its id. Raises PlaneError."""
    if not isinstance(raw, dict):
        raise PlaneError("An item must be an object")
    kind = raw.get("kind")
    out: dict[str, Any] = {"kind": kind, "target": _target(raw.get("target"))}
    if kind == "led":
        out["index"] = _int(raw.get("index"), "index", 0, 100000)
        out["x"], out["y"] = _point([raw.get("x"), raw.get("y")], "x, y")
    elif kind == "run":
        out["start"] = _int(raw.get("start", 0), "start", 0, 100000)
        out["count"] = _int(raw.get("count"), "count", 1, MAX_RUN_COUNT)
        points = raw.get("points")
        if not isinstance(points, list) or not 2 <= len(points) <= MAX_POINTS:
            raise PlaneError(f"'points' must be a list of 2 to {MAX_POINTS} [x, y] points")
        out["points"] = [_point(p, "points") for p in points]
        handles = _handles(raw.get("handles"), len(points))
        if handles is not None:
            out["handles"] = handles
        layout = raw.get("layout", "spacing")
        if layout not in LAYOUTS:
            raise PlaneError("'layout' must be 'spacing', 'pixel' or 'fit'")
        out["layout"] = layout
        out["spacing"] = round(_num(raw.get("spacing", DEFAULT_SPACING), "spacing", 0.01, 1000), 4)
        out["offset"] = round(_num(raw.get("offset", 0), "offset", -100000, 100000), 3)
        if layout == "pixel":
            out["pins"] = _pins(raw.get("pins"), len(points), out["count"])
        indicators = _indicators(raw.get("indicators"))
        if indicators:
            out["indicators"] = indicators
        reverse = raw.get("reverse", False)
        if not isinstance(reverse, bool):
            raise PlaneError("'reverse' must be true or false")
        out["reverse"] = reverse
    else:
        raise PlaneError("'kind' must be 'led' or 'run'")
    # Optional extras, kept as given: a label, and where the position came from (phase 2: camera mapping).
    for key, ty in (("label", str), ("source", str), ("confidence", (int, float))):
        if raw.get(key) is not None:
            if not isinstance(raw[key], ty) or isinstance(raw[key], bool):
                raise PlaneError(f"'{key}' has the wrong type")
            out[key] = raw[key][:200] if isinstance(raw[key], str) else float(raw[key])
    for key in ("hidden", "locked"):
        if raw.get(key) is not None:
            if not isinstance(raw[key], bool):
                raise PlaneError(f"'{key}' must be true or false")
            if raw[key]:
                out[key] = True
    return out


def validate_guide(raw: Any, current: dict[str, Any] | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise PlaneError("'guide' must be an object")
    g = dict(current or {})
    for key in ("x", "y"):
        if key in raw:
            g[key] = round(_num(raw[key], f"guide.{key}"), 3)
    if "width" in raw:
        g["width"] = round(_num(raw["width"], "guide.width", 0.1, 100000), 3)
    if "rotation" in raw:
        g["rotation"] = round(_num(raw["rotation"], "guide.rotation", -3600, 3600), 3)
    if "opacity" in raw:
        g["opacity"] = round(_num(raw["opacity"], "guide.opacity", 0, 1), 3)
    for key in ("locked", "visible"):
        if key in raw:
            if not isinstance(raw[key], bool):
                raise PlaneError(f"'guide.{key}' must be true or false")
            g[key] = raw[key]
    if "corners" in raw:  # perspective: where the photo's TL, TR, BR, BL corners land (plane cm); null clears it
        if raw["corners"] is None:
            g.pop("corners", None)
        else:
            c = raw["corners"]
            if not isinstance(c, list) or len(c) != 4 or not all(isinstance(p, list) and len(p) == 2 for p in c):
                raise PlaneError("'guide.corners' must be four [x, y] points (TL, TR, BR, BL) or null")
            g["corners"] = [[round(_num(v, "guide.corners", -1e6, 1e6), 3) for v in p] for p in c]
    return g


def validate_shader(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise PlaneError("'shader' must be an object")
    out: dict[str, Any] = {}
    source = raw.get("source", "")
    if not isinstance(source, str) or len(source) > 200_000:
        raise PlaneError("'shader.source' must be Lua code")
    out["source"] = source
    params = raw.get("params", {})
    if not isinstance(params, dict):
        raise PlaneError("'shader.params' must be an object")
    out["params"] = params
    return out


def slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40].strip("-")
    return slug or "plane"


# ---------- geometry ----------

def path_length(points: list[list[float]]) -> float:
    return sum(math.dist(a, b) for a, b in zip(points, points[1:]))


def point_at_ext(points: list[list[float]], dist: float) -> tuple[float, float]:
    """The point ``dist`` cm along a polyline; past either end it carries on straight along the end segment."""
    if len(points) >= 2:
        if dist < 0:
            a, b = points[0], points[1]
            seg = math.dist(a, b)
            if seg > 0:
                return a[0] + (b[0] - a[0]) * dist / seg, a[1] + (b[1] - a[1]) * dist / seg
        else:
            total = path_length(points)
            if dist > total:
                a, b = points[-2], points[-1]
                seg = math.dist(a, b)
                if seg > 0:
                    extra = dist - total
                    return b[0] + (b[0] - a[0]) * extra / seg, b[1] + (b[1] - a[1]) * extra / seg
    return point_at(points, dist)


def point_at(points: list[list[float]], dist: float) -> tuple[float, float]:
    """The point ``dist`` cm along a polyline (clamped to its ends)."""
    if dist <= 0:
        return points[0][0], points[0][1]
    for a, b in zip(points, points[1:]):
        seg = math.dist(a, b)
        if dist <= seg and seg > 0:
            k = dist / seg
            return a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k
        dist -= seg
    return points[-1][0], points[-1][1]


FLATTEN_TOLERANCE = 0.5  # cm: how far a flattened bezier may stray from the real curve
MAX_CURVE_STEPS = 64


def _handle(handles: list[Any] | None, i: int, side: str) -> list[float] | None:
    h = handles[i] if handles else None
    v = h.get(side) if h else None
    return v if v and (v[0] or v[1]) else None


def _cubic_at(c: tuple[Any, Any, Any, Any], t: float) -> list[float]:
    a, c1, c2, b = c
    mt = 1 - t
    k0, k1, k2, k3 = mt * mt * mt, 3 * mt * mt * t, 3 * mt * t * t, t * t * t
    return [k0 * a[0] + k1 * c1[0] + k2 * c2[0] + k3 * b[0], k0 * a[1] + k1 * c1[1] + k2 * c2[1] + k3 * b[1]]


def _segment_path(points: list[list[float]], handles: list[Any] | None, i: int) -> list[list[float]]:
    """Segment i (points[i] -> points[i+1]) as a polyline, both ends included."""
    a, b = points[i], points[i + 1]
    ho, hi = _handle(handles, i, "out"), _handle(handles, i + 1, "in")
    if ho is None and hi is None:
        return [[a[0], a[1]], [b[0], b[1]]]
    ho, hi = ho or [0, 0], hi or [0, 0]
    c = (a, [a[0] + ho[0], a[1] + ho[1]], [b[0] + hi[0], b[1] + hi[1]], b)
    x1, y1 = a[0] - 2 * c[1][0] + c[2][0], a[1] - 2 * c[1][1] + c[2][1]
    x2, y2 = c[1][0] - 2 * c[2][0] + b[0], c[1][1] - 2 * c[2][1] + b[1]
    m = max(math.sqrt(x1 * x1 + y1 * y1), math.sqrt(x2 * x2 + y2 * y2))
    n = max(1, min(MAX_CURVE_STEPS, math.ceil(math.sqrt(0.75 * m / FLATTEN_TOLERANCE))))
    return [[a[0], a[1]]] + [[b[0], b[1]] if k == n else _cubic_at(c, k / n) for k in range(1, n + 1)]


def flatten(points: list[list[float]], handles: list[Any] | None = None) -> list[list[float]]:
    """The polyline a run's LEDs follow: segment i -> i+1 is a cubic from point i's ``out`` handle to point i+1's
    ``in`` handle (straight when both are missing), cut into enough straight steps (Wang's formula) to stay within
    FLATTEN_TOLERANCE of the curve. Mirrored exactly by plane-geom.js ``flatten``."""
    if not handles or not any(handles):
        return [[p[0], p[1]] for p in points]
    out = [[points[0][0], points[0][1]]]
    for i in range(len(points) - 1):
        out.extend(_segment_path(points, handles, i)[1:])
    return out


def knot_distances(points: list[list[float]], handles: list[Any] | None = None) -> list[float]:
    """How far along the (flattened) path each point sits, in cm."""
    out = [0.0]
    for i in range(len(points) - 1):
        out.append(out[-1] + path_length(_segment_path(points, handles, i)))
    return out


def _pixel_distance(pinned: list[tuple[int, float]], k: int) -> float:
    """Where LED k sits along the path of a pixel run, from its pinned (LED, distance) pairs (sorted, ends included)."""
    for (ka, da), (kb, db) in zip(pinned, pinned[1:]):
        if k <= kb:
            return da if kb == ka else da + (db - da) * (k - ka) / (kb - ka)
    return pinned[-1][1]


def expand_item(item: dict[str, Any]) -> tuple[list[tuple[int, float, float]], bool]:
    """An item's LEDs as ``[(index, x, y)]`` (cm), plus whether a spacing run is longer than its path."""
    if item["kind"] == "led":
        return [(item["index"], item["x"], item["y"])], False
    points, count = flatten(item["points"], item.get("handles")), item["count"]
    length = path_length(points)
    out = []
    overflow = False
    pinned: list[tuple[int, float]] = []
    if item["layout"] == "pixel":
        knots = knot_distances(item["points"], item.get("handles"))
        pins = item.get("pins") or [None] * len(knots)
        inner = [(k, knots[j]) for j, k in enumerate(pins)
                 if k is not None and 0 < k < count - 1 and 0 < j < len(knots) - 1]
        pinned = [(0, 0.0), *inner, (max(0, count - 1), length)]
    for k in range(count):
        if item["layout"] == "fit":
            dist = length * k / (count - 1) if count > 1 else 0.0
        elif item["layout"] == "pixel":
            dist = _pixel_distance(pinned, k)
        else:
            dist = item["offset"] + k * item["spacing"]
            if dist > length + 1e-6 or dist < -1e-6:
                overflow = True
            x, y = point_at_ext(points, dist)
            index = item["start"] + (count - 1 - k if item["reverse"] else k)
            out.append((index, round(x, 3), round(y, 3)))
            continue
        x, y = point_at(points, dist)
        index = item["start"] + (count - 1 - k if item["reverse"] else k)
        out.append((index, round(x, 3), round(y, 3)))
    return out, overflow


def resolve(plane: dict[str, Any], channels: dict[str, int | None] | None = None) -> dict[str, Any]:
    """Every mapped LED with its position, plus warnings and per-channel coverage.

    ``channels``: live channel lengths by target (None = the board's channels aren't known yet, e.g. offline);
    targets missing from it are reported as unknown. Without ``channels`` nothing is checked against the boards.
    Hidden items are left out. When two items map the same LED, the later one wins and both are flagged.
    """
    leds: dict[tuple[str, int], dict[str, Any]] = {}
    owners: dict[tuple[str, int], list[str]] = {}
    warnings: list[dict[str, Any]] = []
    for item in plane.get("items", []):
        if item.get("hidden"):
            continue
        expanded, overflow = expand_item(item)
        if overflow:
            warnings.append({"type": "overflow", "item": item["id"],
                             "message": f"{item['count']} LEDs at {item['spacing']} cm don't fit on the path: "
                                        "the extra ones carry on straight past its end"})
        target = item["target"]
        length = channels.get(target, -1) if channels is not None else None
        if channels is not None and length == -1:
            warnings.append({"type": "unknown_target", "item": item["id"], "target": target,
                             "message": f"{target} isn't a channel lightd knows"})
        out_of_range = []
        for index, x, y in expanded:
            key = (target, index)
            owners.setdefault(key, []).append(item["id"])
            leds[key] = {"target": target, "index": index, "x": x, "y": y, "item": item["id"]}
            if isinstance(length, int) and length >= 0 and index >= length:
                out_of_range.append(index)
        if out_of_range:
            warnings.append({"type": "out_of_range", "item": item["id"], "target": target, "indices": out_of_range[:50],
                             "message": f"{len(out_of_range)} LED(s) past the end of {target} ({length} LEDs)"})
    for (target, index), ids in owners.items():
        if len(ids) > 1:
            warnings.append({"type": "overlap", "items": sorted(set(ids)), "target": target, "index": index,
                             "message": f"{target} LED {index} is mapped {len(ids)} times"})
    coverage: dict[str, dict[str, Any]] = {}
    for target, index in leds:
        c = coverage.setdefault(target, {"mapped": 0, "total": None})
        c["mapped"] += 1
    for target, c in coverage.items():
        length = channels.get(target) if channels else None
        c["total"] = length if isinstance(length, int) and length >= 0 else None
    return {
        "plane": plane["id"],
        "width": plane["width"],
        "height": plane["height"],
        "rev": plane.get("rev", 0),
        "leds": sorted(leds.values(), key=lambda d: (d["target"], d["index"])),
        "warnings": warnings,
        "coverage": coverage,
    }


def channel_coords(plane: dict[str, Any], lengths: dict[str, int]) -> dict[str, tuple[list[float | None], list[float | None]]]:
    """Per target: normalized ``xs``, ``ys`` (0..1) indexed by LED, None where unmapped. Out-of-range LEDs are dropped."""
    out: dict[str, tuple[list[float | None], list[float | None]]] = {}
    w, h = plane["width"], plane["height"]
    for led in resolve(plane)["leds"]:
        length = lengths.get(led["target"])
        if length is None or led["index"] >= length:
            continue
        xs, ys = out.setdefault(led["target"], ([None] * length, [None] * length))
        xs[led["index"]] = led["x"] / w
        ys[led["index"]] = led["y"] / h
    return out


# ---------- guide images ----------

def sniff_image(data: bytes) -> tuple[str, int | None, int | None]:
    """(extension, width, height) of a JPEG/PNG/WebP image; size None when the header doesn't say. Raises PlaneError."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", data[16:24]) if len(data) >= 24 else (None, None)
        return "png", w, h
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        try:
            if chunk == b"VP8 ":
                w, h = struct.unpack("<HH", data[26:30])
                return "webp", w & 0x3FFF, h & 0x3FFF
            if chunk == b"VP8L":
                b = data[21:25]
                w = 1 + (((b[1] & 0x3F) << 8) | b[0])
                h = 1 + (((b[3] & 0x0F) << 10) | (b[2] << 2) | ((b[1] & 0xC0) >> 6))
                return "webp", w, h
            if chunk == b"VP8X":
                w = 1 + int.from_bytes(data[24:27], "little")
                h = 1 + int.from_bytes(data[27:30], "little")
                return "webp", w, h
        except (struct.error, IndexError):
            pass
        return "webp", None, None
    if data[:3] == b"\xff\xd8\xff":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            seg = int.from_bytes(data[i + 2:i + 4], "big")
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return "jpg", w, h
            i += 2 + seg
        return "jpg", None, None
    raise PlaneError("The guide must be a JPEG, PNG or WebP image", 415)


# ---------- store ----------

class PlaneStore:
    """All planes in one JSON file (``path``); guide images in ``<dir>/guides``, history in ``<dir>/.history``.

    ``dir`` defaults to a folder named after the file (``config/planes.json`` -> ``config/planes/``). With no
    ``path`` everything stays in memory (tests). ``on_change(plane_id)`` runs after every change.
    """

    def __init__(self, path: Path | str | None = None, on_change: Callable[[str], None] | None = None) -> None:
        self.path = Path(path) if path else None
        self.dir = self.path.with_suffix("") if self.path else None
        self.on_change = on_change
        self._lock = threading.RLock()
        self._planes: dict[str, dict[str, Any]] = {}
        self._guides: dict[str, bytes] = {}  # in-memory guides when there's no path
        self.load()

    # ----- persistence -----

    def load(self) -> None:
        with self._lock:
            self._planes = {}
            if self.path is None or not self.path.is_file():
                return
            try:
                doc = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as e:
                log.error("Could not read %s: %s", self.path, e)
                return
            for pid, plane in (doc.get("planes") or {}).items():
                if isinstance(plane, dict) and PLANE_ID_RE.match(pid):
                    plane["id"] = pid
                    plane.setdefault("items", [])
                    plane.setdefault("rev", 0)
                    self._planes[pid] = plane

    def _save(self, plane_id: str | None) -> None:
        if self.path is not None:
            doc = {"planes": {pid: {k: v for k, v in p.items() if k != "id"} for pid, p in sorted(self._planes.items())}}
            write_json_atomic(self.path, doc)
            if plane_id and plane_id in self._planes:
                self._write_history(self._planes[plane_id])
        if plane_id and self.on_change:
            try:
                self.on_change(plane_id)
            except Exception:  # a listener must never break a save
                log.exception("Plane change listener failed for %s", plane_id)

    def _history_dir(self, plane_id: str) -> Path | None:
        return self.dir / ".history" / plane_id if self.dir else None

    def _write_history(self, plane: dict[str, Any]) -> None:
        d = self._history_dir(plane["id"])
        if d is None:
            return
        try:
            d.mkdir(parents=True, exist_ok=True)
            write_json_atomic(d / f"{plane['rev']:06d}.json", plane)
            old = sorted(d.glob("*.json"))[:-HISTORY_KEEP]
            for f in old:
                f.unlink(missing_ok=True)
        except OSError as e:
            log.warning("Could not save history for plane %s: %s", plane["id"], e)

    # ----- reading -----

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return [copy.deepcopy(p) for _, p in sorted(self._planes.items())]

    def get(self, plane_id: str) -> dict[str, Any]:
        with self._lock:
            plane = self._planes.get(plane_id)
            if plane is None:
                raise PlaneError(f"No plane '{plane_id}'", 404)
            return copy.deepcopy(plane)

    def _plane(self, plane_id: str, rev: Any = None) -> dict[str, Any]:
        plane = self._planes.get(plane_id)
        if plane is None:
            raise PlaneError(f"No plane '{plane_id}'", 404)
        if rev is not None and rev != plane["rev"]:
            raise PlaneError(f"Plane '{plane_id}' changed elsewhere (rev {plane['rev']}, you sent {rev}): reload it",
                             409, rev=plane["rev"])
        return plane

    def _touch(self, plane: dict[str, Any]) -> None:
        plane["rev"] = int(plane.get("rev", 0)) + 1
        plane["updated"] = round(time.time(), 3)

    # ----- planes -----

    def create(self, body: dict[str, Any]) -> dict[str, Any]:
        name = body.get("name")
        if not isinstance(name, str) or not name.strip():
            raise PlaneError("Expected 'name'")
        width = _num(body.get("width", 100), "width", 1, 100000)
        height = _num(body.get("height", 100), "height", 1, 100000)
        with self._lock:
            pid = body.get("id") or slugify(name)
            if not isinstance(pid, str) or not PLANE_ID_RE.match(pid):
                raise PlaneError("'id' must be lowercase letters, digits, '-' or '_' (up to 40)")
            if body.get("id") is None:
                base, n = pid, 2
                while pid in self._planes:
                    pid = f"{base[:36]}-{n}"
                    n += 1
            elif pid in self._planes:
                raise PlaneError(f"Plane '{pid}' already exists", 409)
            plane = {"id": pid, "name": name.strip()[:100], "width": round(width, 3), "height": round(height, 3),
                     "rev": 0, "items": [], "guide": None, "shader": {"source": "", "params": {}}}
            if "shader" in body:
                plane["shader"] = validate_shader(body["shader"])
            if body.get("items") is not None:
                plane["items"] = self._clean_items(body["items"], [])
            self._touch(plane)
            self._planes[pid] = plane
            self._save(pid)
            log.info("Plane %s created (%s x %s cm)", pid, plane["width"], plane["height"])
            return copy.deepcopy(plane)

    def patch(self, plane_id: str, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            plane = self._plane(plane_id, body.get("rev"))
            new = copy.deepcopy(plane)
            if "name" in body:
                if not isinstance(body["name"], str) or not body["name"].strip():
                    raise PlaneError("'name' must be text")
                new["name"] = body["name"].strip()[:100]
            for key in ("width", "height"):
                if key in body:
                    new[key] = round(_num(body[key], key, 1, 100000), 3)
            if "guide" in body:
                if body["guide"] is None:
                    raise PlaneError("Remove the guide with DELETE /planes/<id>/guide")
                if not plane.get("guide"):
                    raise PlaneError("This plane has no guide image yet: PUT one to /planes/<id>/guide first", 409)
                new["guide"] = validate_guide(body["guide"], plane["guide"])
            if "shader" in body:
                new["shader"] = validate_shader(body["shader"])
            if "items" in body:
                new["items"] = self._clean_items(body["items"], plane["items"])
            self._touch(new)
            self._planes[plane_id] = new
            self._save(plane_id)
            return copy.deepcopy(new)

    def delete(self, plane_id: str) -> None:
        with self._lock:
            plane = self._plane(plane_id)
            self._remove_guide_file(plane)
            del self._planes[plane_id]
            self._save(None)
            if self.on_change:
                self.on_change(plane_id)
            log.info("Plane %s deleted", plane_id)

    # ----- items -----

    def _new_id(self, used: set[str]) -> str:
        while True:
            iid = "i" + secrets.token_hex(3)
            if iid not in used:
                return iid

    def _clean_items(self, raw: Any, current: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Validate a full item list. Items keep an ``id`` they send if it's unique (so the UI's selection survives);
        others get a new one."""
        if not isinstance(raw, list):
            raise PlaneError("'items' must be a list")
        if len(raw) > MAX_ITEMS:
            raise PlaneError(f"At most {MAX_ITEMS} items per plane")
        out, used = [], set()
        for n, item in enumerate(raw):
            try:
                clean = validate_item(item)
            except PlaneError as e:
                raise PlaneError(f"items[{n}]: {e}")
            iid = item.get("id")
            if not (isinstance(iid, str) and re.match(r"^[A-Za-z0-9_-]{1,24}$", iid)) or iid in used:
                iid = self._new_id(used | {i["id"] for i in current})
            used.add(iid)
            out.append({"id": iid, **clean})
        return out

    def add_items(self, plane_id: str, raw: Any, rev: Any = None) -> tuple[dict[str, Any], list[str]]:
        items = raw if isinstance(raw, list) else [raw]
        with self._lock:
            plane = self._plane(plane_id, rev)
            if len(plane["items"]) + len(items) > MAX_ITEMS:
                raise PlaneError(f"At most {MAX_ITEMS} items per plane")
            used = {i["id"] for i in plane["items"]}
            added = []
            for n, item in enumerate(items):
                try:
                    clean = validate_item(item)
                except PlaneError as e:
                    raise PlaneError(f"items[{n}]: {e}" if len(items) > 1 else str(e))
                iid = self._new_id(used)
                used.add(iid)
                added.append({"id": iid, **clean})
            plane["items"].extend(added)
            self._touch(plane)
            self._save(plane_id)
            return copy.deepcopy(plane), [i["id"] for i in added]

    def patch_item(self, plane_id: str, item_id: str, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            plane = self._plane(plane_id, body.get("rev"))
            for n, item in enumerate(plane["items"]):
                if item["id"] == item_id:
                    merged = {**item, **{k: v for k, v in body.items() if k not in ("id", "rev")}}
                    if merged["kind"] != item["kind"]:
                        raise PlaneError("An item's 'kind' can't change: delete it and add a new one")
                    plane["items"][n] = {"id": item_id, **validate_item(merged)}
                    self._touch(plane)
                    self._save(plane_id)
                    return copy.deepcopy(plane)
            raise PlaneError(f"No item '{item_id}' on plane '{plane_id}'", 404)

    def delete_item(self, plane_id: str, item_id: str, rev: Any = None) -> dict[str, Any]:
        with self._lock:
            plane = self._plane(plane_id, rev)
            keep = [i for i in plane["items"] if i["id"] != item_id]
            if len(keep) == len(plane["items"]):
                raise PlaneError(f"No item '{item_id}' on plane '{plane_id}'", 404)
            plane["items"] = keep
            self._touch(plane)
            self._save(plane_id)
            return copy.deepcopy(plane)

    # ----- guide image -----

    def _guide_path(self, plane: dict[str, Any]) -> Path | None:
        g = plane.get("guide")
        if not g or not self.dir:
            return None
        return self.dir / "guides" / g["file"]

    def _remove_guide_file(self, plane: dict[str, Any]) -> None:
        path = self._guide_path(plane)
        if path is not None:
            path.unlink(missing_ok=True)
        self._guides.pop(plane["id"], None)

    def put_guide(self, plane_id: str, data: bytes) -> dict[str, Any]:
        if not data:
            raise PlaneError("Send the image as the request body")
        if len(data) > MAX_GUIDE_BYTES:
            raise PlaneError(f"The guide image must be under {MAX_GUIDE_BYTES // (1024 * 1024)} MB", 413)
        ext, w, h = sniff_image(data)
        with self._lock:
            plane = self._plane(plane_id)
            self._remove_guide_file(plane)
            name = f"{plane_id}.{ext}"
            if self.dir:
                gdir = self.dir / "guides"
                gdir.mkdir(parents=True, exist_ok=True)
                tmp = gdir / f".{name}.tmp"
                tmp.write_bytes(data)
                tmp.replace(gdir / name)
            else:
                self._guides[plane_id] = data
            aspect = (h / w) if w and h else plane["height"] / plane["width"]
            plane["guide"] = {"file": name, "type": GUIDE_TYPES[ext], "pixel_width": w, "pixel_height": h,
                              "x": 0.0, "y": 0.0, "width": plane["width"], "aspect": round(aspect, 6),
                              "rotation": 0.0, "opacity": 0.6, "locked": False, "visible": True,
                              "version": int(time.time() * 1000)}
            self._touch(plane)
            self._save(plane_id)
            log.info("Plane %s: guide image %s (%s x %s px, %d bytes)", plane_id, name, w, h, len(data))
            return copy.deepcopy(plane)

    def get_guide(self, plane_id: str) -> tuple[bytes, str]:
        with self._lock:
            plane = self._plane(plane_id)
            g = plane.get("guide")
            if not g:
                raise PlaneError(f"Plane '{plane_id}' has no guide image", 404)
            path = self._guide_path(plane)
            data = self._guides.get(plane_id) if path is None else (path.read_bytes() if path.is_file() else None)
            if data is None:
                raise PlaneError(f"Plane '{plane_id}': guide image file is missing", 404)
            return data, g["type"]

    def delete_guide(self, plane_id: str) -> dict[str, Any]:
        with self._lock:
            plane = self._plane(plane_id)
            if not plane.get("guide"):
                raise PlaneError(f"Plane '{plane_id}' has no guide image", 404)
            self._remove_guide_file(plane)
            plane["guide"] = None
            self._touch(plane)
            self._save(plane_id)
            return copy.deepcopy(plane)

    # ----- history -----

    def history(self, plane_id: str) -> list[dict[str, Any]]:
        with self._lock:
            self._plane(plane_id)
            d = self._history_dir(plane_id)
            if d is None or not d.is_dir():
                return []
            out = []
            for f in sorted(d.glob("*.json"), reverse=True):
                try:
                    snap = json.loads(f.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                out.append({"rev": snap.get("rev"), "updated": snap.get("updated"), "items": len(snap.get("items", [])),
                            "name": snap.get("name"), "width": snap.get("width"), "height": snap.get("height")})
            return out

    def restore(self, plane_id: str, rev: int) -> dict[str, Any]:
        with self._lock:
            plane = self._plane(plane_id)
            d = self._history_dir(plane_id)
            f = d / f"{int(rev):06d}.json" if d else None
            if f is None or not f.is_file():
                raise PlaneError(f"Plane '{plane_id}' has no saved revision {rev}", 404)
            snap = json.loads(f.read_text(encoding="utf-8"))
            new = copy.deepcopy(plane)
            for key in ("name", "width", "height", "items", "shader"):
                if key in snap:
                    new[key] = snap[key]
            # The guide image file isn't versioned: keep the current image, take the old placement if it had one.
            if snap.get("guide") and new.get("guide") and snap["guide"].get("file") == new["guide"].get("file"):
                new["guide"] = {**new["guide"], **{k: snap["guide"][k] for k in
                                                   ("x", "y", "width", "rotation", "opacity", "locked", "visible",
                                                    "corners")
                                                   if k in snap["guide"]}}
                if "corners" not in snap["guide"]:
                    new["guide"].pop("corners", None)
            self._touch(new)
            self._planes[plane_id] = new
            self._save(plane_id)
            log.info("Plane %s restored to revision %s (now rev %s)", plane_id, rev, new["rev"])
            return copy.deepcopy(new)
