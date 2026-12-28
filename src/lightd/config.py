"""controllers.json: load, validate and save atomically.

Format::

    {"wled_01": {"ip": "10.10.1.111", "port": 4048, "name": "WLED", "mac": "...", "host": "...",
                 "channels": [{"name": "Front truss"}, {"name": "Back wall", "reversed": true}]}}

or, with a zone list (display order; ``inside``/``outside`` are built in, renamable, not deletable)::

    {"controllers": {...}, "zones": [{"id": "inside", "name": "Inside", "area": "inside"},
                                     {"id": "kitchen", "name": "Kitchen", "area": "inside"}, ...]}

A channel's ``zone`` must be a known zone id (missing = ``inside``). A zone's ``area`` (inside|outside) is what scene
isolation checks. Extra keys are kept. Channel lengths are not stored; they come from the board.
"""

from __future__ import annotations
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_DDP_PORT = 4048
MAX_CHANNELS = 32
MAX_ZONES = 32
AREAS = ("inside", "outside")
# Built-in zones: always present, renamable, never deletable; their area is fixed.
BUILTIN_ZONES = ({"id": "inside", "name": "Inside", "area": "inside"},
                 {"id": "outside", "name": "Outside", "area": "outside"})
ZONES = {z["id"] for z in BUILTIN_ZONES}  # kept for callers that only know the built-ins

ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
ZONE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
_HOST_RE = re.compile(r"^[A-Za-z0-9.-]{1,253}$")


class ConfigError(ValueError):
    pass


def default_zones() -> list[dict[str, str]]:
    return [dict(z) for z in BUILTIN_ZONES]


def validate_zones(zones: Any) -> list[dict[str, str]]:
    """Validate the zone list ``[{id, name, area}, ...]`` (display order). Built-ins are added when missing and keep
    their area; ``None`` means just the built-ins."""
    if zones is None:
        return default_zones()
    if not isinstance(zones, list) or len(zones) > MAX_ZONES:
        raise ConfigError(f"'zones' must be a list of at most {MAX_ZONES}")
    builtin = {z["id"]: z for z in BUILTIN_ZONES}
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for i, z in enumerate(zones):
        if not isinstance(z, dict):
            raise ConfigError(f"Zone {i + 1} must be an object")
        zid = z.get("id")
        if not isinstance(zid, str) or not ZONE_ID_RE.match(zid):
            raise ConfigError(f"Zone {i + 1} needs an 'id' of lowercase letters, digits, '_' or '-' (max 32)")
        if zid in seen:
            raise ConfigError(f"Zone '{zid}' is listed twice")
        seen.add(zid)
        name = z.get("name")
        if name is None or (isinstance(name, str) and not name.strip()):
            name = builtin[zid]["name"] if zid in builtin else zid
        if not isinstance(name, str) or len(name.strip()) > 40:
            raise ConfigError(f"Zone '{zid}' name must be text of at most 40 characters")
        area = builtin[zid]["area"] if zid in builtin else z.get("area", "inside")
        if area not in AREAS:
            raise ConfigError(f"Zone '{zid}' area must be 'inside' or 'outside'")
        out.append({"id": zid, "name": name.strip(), "area": area})
    for b in BUILTIN_ZONES:
        if b["id"] not in seen:
            out.append(dict(b))
    return out


def split_config(doc: Any) -> tuple[Any, Any]:
    """``(controllers, zones)`` from a controllers.json document (flat ``{id: ...}`` or ``{"controllers", "zones"}``)."""
    if isinstance(doc, dict) and isinstance(doc.get("controllers"), dict):
        return doc["controllers"], doc.get("zones")
    if isinstance(doc, dict) and isinstance(doc.get("zones"), list):
        return {k: v for k, v in doc.items() if k != "zones"}, doc["zones"]
    return doc, None


def validate_controllers(controllers: Any, zones: Any = None) -> dict[str, dict[str, Any]]:
    """Validate and normalize ``{id: {ip, port, channels, ...}}``. Accepts a ``{"controllers": {...}}`` wrapper.
    Channel zones must be ids from ``zones`` (validated zone list; default: the built-ins)."""
    controllers, _ = split_config(controllers)
    zone_ids = {z["id"] for z in (zones if zones is not None else BUILTIN_ZONES)}
    if not isinstance(controllers, dict):
        raise ConfigError("controllers must be an object mapping controller id to {ip, port}")
    out: dict[str, dict[str, Any]] = {}
    seen: dict[tuple[str, int], str] = {}
    for cid, entry in controllers.items():
        if not isinstance(cid, str) or not ID_RE.match(cid):
            raise ConfigError(f"Invalid controller id '{cid}' (letters, digits, '_', '-', '.')")
        if isinstance(entry, str):
            entry = {"ip": entry}
        if not isinstance(entry, dict):
            raise ConfigError(f"Controller '{cid}' must be an object")
        ip = str(entry.get("ip", "")).strip()
        if not ip or not _HOST_RE.match(ip):
            raise ConfigError(f"Controller '{cid}' needs a valid 'ip'")
        try:
            port = int(entry.get("port", DEFAULT_DDP_PORT))
        except (TypeError, ValueError):
            raise ConfigError(f"Controller '{cid}' has a non-numeric port")
        if not 1 <= port <= 65535:
            raise ConfigError(f"Controller '{cid}' port must be 1-65535")
        if (ip, port) in seen:
            raise ConfigError(f"Controllers '{seen[(ip, port)]}' and '{cid}' both use {ip}:{port}")
        seen[(ip, port)] = cid
        out[cid] = {**entry, "ip": ip, "port": port}
        if "channels" in entry:
            out[cid]["channels"] = _validate_channels(cid, entry["channels"], zone_ids)
    return out


def _validate_channels(cid: str, channels: Any, zone_ids: set[str] = ZONES) -> list[dict[str, Any]]:
    if not isinstance(channels, list) or len(channels) > MAX_CHANNELS:
        raise ConfigError(f"Controller '{cid}' channels must be a list of at most {MAX_CHANNELS}")
    out = []
    for i, ch in enumerate(channels):
        if not isinstance(ch, dict):
            raise ConfigError(f"Controller '{cid}' channel {i + 1} must be an object")
        name = ch.get("name", "")
        if not isinstance(name, str) or len(name.strip()) > 64:
            raise ConfigError(f"Controller '{cid}' channel {i + 1} name must be text of at most 64 characters")
        if "reversed" in ch and not isinstance(ch["reversed"], bool):
            raise ConfigError(f"Controller '{cid}' channel {i + 1} 'reversed' must be true or false")
        if "zone" in ch and ch["zone"] not in zone_ids:
            raise ConfigError(
                f"Controller '{cid}' channel {i + 1} 'zone' must be a known zone ({', '.join(sorted(zone_ids))})")
        out.append({**ch, "name": name.strip()})
    return out


def write_json_atomic(path: Path, doc: Any) -> None:
    """Write JSON so readers never see a half-written file; keeps the file's mode (at least 0644)."""
    text = json.dumps(doc, indent=2) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.stem}.", suffix=".tmp")
        try:
            mode = (path.stat().st_mode & 0o777) if path.exists() else 0o644
            os.chmod(tmp, mode | 0o644)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
            os.replace(tmp, path)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
    except PermissionError:
        # Directory not writable (e.g. container uid): rewrite the file in place.
        if not path.is_file():
            raise
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)


def read_json_object(path: Path) -> dict[str, Any]:
    """The JSON object in ``path``; ``{}`` if the file doesn't exist."""
    if not path.is_file():
        return {}
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ConfigError(f"{path} must contain a JSON object")
    return data


def writable(path: Path) -> bool:
    if path.exists():
        return os.access(path, os.W_OK)
    return os.access(path.parent if path.parent.exists() else Path("."), os.W_OK)


class ControllerStore:
    """controllers.json on disk."""

    def __init__(self, path: Path | str) -> None:
        self.path = Path(path)

    def load(self) -> dict[str, dict[str, Any]]:
        return self.load_all()[0]

    def load_zones(self) -> list[dict[str, str]]:
        return self.load_all()[1]

    def load_all(self) -> tuple[dict[str, dict[str, Any]], list[dict[str, str]]]:
        """``(controllers, zones)`` from disk, validated."""
        try:
            controllers, zones = split_config(read_json_object(self.path))
        except json.JSONDecodeError as e:
            raise ConfigError(f"{self.path} is not valid JSON: {e}")
        zones = validate_zones(zones)
        return validate_controllers(controllers, zones), zones

    def save(self, controllers: Any, zones: Any = None) -> dict[str, dict[str, Any]]:
        """Validate and write. ``zones=None`` keeps the stored zone list."""
        try:
            existing = read_json_object(self.path)
        except (ConfigError, json.JSONDecodeError):
            existing = {}
        stored_zones = split_config(existing)[1]
        if zones is None:
            try:
                zones = validate_zones(stored_zones)
            except ConfigError:
                zones = default_zones()
        else:
            zones = validate_zones(zones)
        data = validate_controllers(controllers, zones)
        # Keep the file's shape: a {"controllers": {...}} wrapper if it uses one, or as soon as there are custom
        # zones (or a stored list) to keep next to the controllers; otherwise the flat {id: ...} form.
        if isinstance(existing.get("controllers"), dict) or stored_zones is not None or zones != default_zones():
            doc: Any = {**(existing if isinstance(existing.get("controllers"), dict) else {}),
                        "controllers": data, "zones": zones}
        else:
            doc = data
        write_json_atomic(self.path, doc)
        return data

    @property
    def writable(self) -> bool:
        return writable(self.path)
