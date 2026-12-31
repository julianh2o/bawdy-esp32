"""Play mode storage: saved looper patterns and the usage event log.

Both live in one folder (``/config/play`` in the container): ``patterns.json`` holds the saved patterns and
``events.jsonl`` one JSON event per line, rotated to ``events.jsonl.1`` once it passes ``MAX_EVENT_BYTES``.
With no folder (tests, ``build()`` without ``play``) everything stays in memory.
"""

from __future__ import annotations
import json
import logging
import re
import threading
import time
import uuid
from collections import Counter, deque
from pathlib import Path
from typing import Any

from lightd.config import write_json_atomic

log = logging.getLogger(__name__)

MAX_PATTERNS = 200
MAX_PATTERN_BYTES = 1_500_000  # one saved looper doc (16 layers x 24 strokes x 64 samples fits easily)
MAX_TEXT = 64
MAX_EVENTS_PER_POST = 200
MAX_EVENT_BYTES = 5_000_000
MAX_EVENT_FIELDS = 24
MEMORY_EVENTS = 5000
EVENT_TYPE = re.compile(r"^[a-z][a-z0-9_.-]{0,39}$")


class PlayError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.extra: dict[str, Any] = {}


def _text(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PlayError(400, f"'{field}' is required")
    text = " ".join(value.split())
    if len(text) > MAX_TEXT:
        raise PlayError(400, f"'{field}' must be at most {MAX_TEXT} characters")
    return text


def _loops(value: Any) -> dict[str, Any]:
    """The looper document as the page keeps it in ``play.layers`` (anchor/base/colourCount/layers)."""
    if not isinstance(value, dict) or not isinstance(value.get("layers"), list) or not value["layers"]:
        raise PlayError(400, "'loops' must hold at least one layer")
    base = value.get("base")
    if not isinstance(base, (int, float)) or isinstance(base, bool) or not base > 0:
        raise PlayError(400, "'loops.base' must be a positive number of seconds")
    for layer in value["layers"]:
        if not isinstance(layer, dict) or not isinstance(layer.get("events"), list):
            raise PlayError(400, "Each layer needs an 'events' list")
        length = layer.get("len")
        if not isinstance(length, (int, float)) or isinstance(length, bool) or not length > 0:
            raise PlayError(400, "Each layer needs a positive 'len'")
        if not isinstance(layer.get("planes"), list):
            raise PlayError(400, "Each layer needs a 'planes' list")
    if len(json.dumps(value)) > MAX_PATTERN_BYTES:
        raise PlayError(413, "Pattern is too large")
    return value


def _summary(entry: dict[str, Any]) -> dict[str, Any]:
    layers = entry["loops"]["layers"]
    planes = sorted({p for layer in layers for p in layer.get("planes", []) if isinstance(p, str)})
    return {"id": entry["id"], "name": entry["name"], "author": entry["author"], "created": entry["created"],
            "layers": len(layers), "planes": planes}


class PlayStore:
    def __init__(self, folder: Path | str | None) -> None:
        self.folder = Path(folder) if folder else None
        self._lock = threading.Lock()
        self._patterns: list[dict[str, Any]] = []
        self._events: deque[dict[str, Any]] = deque(maxlen=MEMORY_EVENTS)  # memory mode only
        if self.folder:
            path = self.folder / "patterns.json"
            try:
                doc = json.loads(path.read_text(encoding="utf-8"))
                self._patterns = [p for p in doc.get("patterns", []) if isinstance(p, dict) and p.get("id")]
            except FileNotFoundError:
                pass
            except (OSError, ValueError) as e:
                log.error("Can't read %s: %s (starting with no saved Play patterns)", path, e)

    # ----- saved patterns -----

    def _save_patterns(self) -> None:
        if self.folder:
            write_json_atomic(self.folder / "patterns.json", {"patterns": self._patterns})

    def list_patterns(self) -> list[dict[str, Any]]:
        with self._lock:
            return [_summary(p) for p in sorted(self._patterns, key=lambda p: p["created"], reverse=True)]

    def get_pattern(self, pattern_id: str) -> dict[str, Any]:
        with self._lock:
            for p in self._patterns:
                if p["id"] == pattern_id:
                    return {**_summary(p), "loops": p["loops"]}
        raise PlayError(404, f"No saved Play pattern '{pattern_id}'")

    def save_pattern(self, body: dict[str, Any]) -> dict[str, Any]:
        entry = {"id": uuid.uuid4().hex[:12], "name": _text(body.get("name"), "name"),
                 "author": _text(body.get("author"), "author"), "created": round(time.time(), 3),
                 "loops": _loops(body.get("loops"))}
        with self._lock:
            if len(self._patterns) >= MAX_PATTERNS:
                raise PlayError(409, f"There are already {MAX_PATTERNS} saved patterns; delete some first")
            self._patterns.append(entry)
            try:
                self._save_patterns()
            except OSError:
                self._patterns.pop()
                raise
        return _summary(entry)

    def delete_pattern(self, pattern_id: str) -> None:
        with self._lock:
            keep = [p for p in self._patterns if p["id"] != pattern_id]
            if len(keep) == len(self._patterns):
                raise PlayError(404, f"No saved Play pattern '{pattern_id}'")
            old, self._patterns = self._patterns, keep
            try:
                self._save_patterns()
            except OSError:
                self._patterns = old
                raise

    # ----- usage events -----

    def add_events(self, events: Any) -> int:
        if not isinstance(events, list) or not events:
            raise PlayError(400, "Expected {'events': [{'type': ...}, ...]}")
        if len(events) > MAX_EVENTS_PER_POST:
            raise PlayError(413, f"At most {MAX_EVENTS_PER_POST} events per request")
        received = round(time.time(), 3)
        clean = []
        for event in events:
            if not isinstance(event, dict) or not isinstance(event.get("type"), str) \
                    or not EVENT_TYPE.match(event["type"]):
                raise PlayError(400, "Each event needs a 'type' (lowercase letters, digits, . _ -)")
            if len(event) > MAX_EVENT_FIELDS or len(json.dumps(event)) > 4000:
                raise PlayError(413, "Event too large")
            clean.append({**event, "received": received})
        with self._lock:
            if not self.folder:
                self._events.extend(clean)
                return len(clean)
            path = self.folder / "events.jsonl"
            path.parent.mkdir(parents=True, exist_ok=True)
            try:
                if path.stat().st_size > MAX_EVENT_BYTES:
                    path.replace(path.with_name("events.jsonl.1"))
            except FileNotFoundError:
                pass
            with path.open("a", encoding="utf-8") as f:
                for event in clean:
                    f.write(json.dumps(event, separators=(",", ":")) + "\n")
        return len(clean)

    def events(self, limit: int = 500, event_type: str | None = None) -> dict[str, Any]:
        """Newest ``limit`` events (oldest first), optionally of one type, plus counts by type over the log."""
        with self._lock:
            if self.folder:
                rows: list[dict[str, Any]] = []
                for name in ("events.jsonl.1", "events.jsonl"):
                    try:
                        lines = (self.folder / name).read_text(encoding="utf-8").splitlines()
                    except FileNotFoundError:
                        continue
                    for line in lines:
                        try:
                            rows.append(json.loads(line))
                        except ValueError:
                            continue
            else:
                rows = list(self._events)
        counts = Counter(str(r.get("type")) for r in rows)
        if event_type:
            rows = [r for r in rows if r.get("type") == event_type]
        return {"events": rows[-limit:], "total": len(rows), "counts": dict(counts)}
