"""Runs: a Lua pattern with params, playing on one or more targets; plus per-channel brightness.

Both are persisted across restarts.
"""

from __future__ import annotations
import json
import logging
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from lightd.config import write_json_atomic
from lightd.lua import DEFAULT_BUDGET, Pattern, PatternError
from lightd.patterns import PatternLibrary
from lightd.targets import Target, parse_targets
from lightd.values import ValueStore

log = logging.getLogger(__name__)


class Run:
    def __init__(
        self, targets: list[Target], pattern: Pattern, name: str | None, params: dict[str, Any] | None,
        scene: str | None = None,
    ) -> None:
        self.id = uuid.uuid4().hex[:8]
        self.targets = list(targets)
        self.pattern = pattern
        self.name = name  # library pattern name, or None for ad-hoc source
        self.scene = scene  # the scene that started this run, if any
        self.values: dict[str, Any] = dict(params or {})
        self.pending: dict[str, Any] | None = None
        pattern.set_params(self.values)
        self.started = time.monotonic()
        self.created = time.time()
        self.last_frames: dict[Target, bytes] = {}
        self.error: dict[str, Any] | None = None
        self.error_count = 0
        self._logged_error: str | None = None

    @property
    def source(self) -> str:
        return self.pattern.source

    def elapsed(self, now: float | None = None) -> float:
        return (time.monotonic() if now is None else now) - self.started

    def apply_pending(self) -> None:
        """Apply param changes; called from the render thread (Lua states aren't thread-safe)."""
        pending, self.pending = self.pending, None
        if pending is not None:
            self.pattern.set_params(pending)

    def record_error(self, e: PatternError) -> None:
        self.error = {**e.to_dict(), "at": time.time()}
        self.error_count += 1
        if str(e) != self._logged_error:  # once per distinct error, not every frame
            self._logged_error = str(e)
            log.warning("Run %s (%s): pattern error: %s", self.id, self.name or "ad-hoc pattern", e)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "targets": [str(t) for t in self.targets],
            "pattern": self.name,
            "scene": self.scene,
            "params": self.values,
            "schema": self.pattern.schema,
            "elapsed": round(self.elapsed(), 3),
            "error": self.error,
            "error_count": self.error_count,
        }

    def to_state(self) -> dict[str, Any]:
        return {"targets": [str(t) for t in self.targets], "pattern": self.name, "source": self.source, "params": self.values,
                "scene": self.scene}


TEST_IDLE_SECONDS = 600.0  # a plane test with no heartbeat for this long gives its channels back


class OverlayConflict(Exception):
    """Another plane's test holds some of the channels (HTTP 409)."""

    status = 409


class Overlay:
    """Something that borrows channels on top of the runs, without stopping them (plane tests, highlights).

    While an overlay holds a channel it renders there instead of the channel's run; when it ends, the run is simply
    visible again, unchanged. Starting a run on (or stopping) a channel takes it back from any overlay.
    """

    kind = "overlay"

    def __init__(self, plane: str, targets: list[Target]) -> None:
        self.id = uuid.uuid4().hex[:8]
        self.plane = plane
        self.targets = list(targets)
        self.created = time.time()
        self.started = time.monotonic()

    def expired(self, now: float) -> bool:
        return False

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "kind": self.kind, "plane": self.plane, "targets": [str(t) for t in self.targets],
                "elapsed": round(time.monotonic() - self.started, 3)}


class PlaneTest(Overlay):
    """A pattern playing on a plane's LEDs: mapped LEDs get plane(x, y, ...), the rest of its channels stay dark."""

    kind = "plane-test"

    def __init__(
        self, plane: str, coords: dict[Target, tuple[list[Any], list[Any]]], pattern: Pattern, name: str | None,
        params: dict[str, Any] | None, width: float, height: float, show_unmapped: bool = False,
    ) -> None:
        super().__init__(plane, list(coords))
        self.pattern = pattern
        self.name = name
        self.values: dict[str, Any] = dict(params or {})
        pattern.set_params(self.values)
        self.pending: dict[str, Any] | None = None
        self.width, self.height = width, height
        self.show_unmapped = show_unmapped
        self.pending_coords: dict[Target, tuple[list[Any], list[Any]]] | None = coords
        self.last_beat = time.monotonic()
        self.last_frames: dict[Target, bytes] = {}
        self.error: dict[str, Any] | None = None
        self.error_count = 0
        self._logged_error: str | None = None

    @property
    def source(self) -> str:
        return self.pattern.source

    def expired(self, now: float) -> bool:
        return now - self.last_beat > TEST_IDLE_SECONDS

    def apply_pending(self) -> None:
        """Param and position changes; called from the render thread (Lua states aren't thread-safe)."""
        pending, self.pending = self.pending, None
        if pending is not None:
            self.pattern.set_params(pending)
        coords, self.pending_coords = self.pending_coords, None
        if coords is not None:
            self.pattern.clear_plane_coords()
            for target, (xs, ys) in coords.items():
                self.pattern.set_plane_coords(target, xs, ys)

    def render(self, target: Target, count: int, now: float, reversed: bool, rgbw: bool, strip: int, strips: int) -> bytes:
        return self.pattern.render_plane(target, count, now, reversed, rgbw, strip=strip, strips=strips,
                                         width=self.width, height=self.height,
                                         unmapped=0.12 if self.show_unmapped else None)

    def record_error(self, e: PatternError) -> None:
        self.error = {**e.to_dict(), "at": time.time()}
        self.error_count += 1
        if str(e) != self._logged_error:
            self._logged_error = str(e)
            log.warning("Plane test %s (%s): pattern error: %s", self.id, self.plane, e)

    def to_dict(self) -> dict[str, Any]:
        return {**super().to_dict(), "pattern": self.name, "params": self.values, "schema": self.pattern.schema,
                "show_unmapped": self.show_unmapped, "error": self.error, "error_count": self.error_count,
                "idle_seconds": round(time.monotonic() - self.last_beat, 1), "idle_limit": TEST_IDLE_SECONDS}


class Highlight(Overlay):
    """A few LEDs lit in one color for a few seconds (finding items on the real strips); the rest of the channel dark."""

    kind = "highlight"

    def __init__(self, plane: str, leds: dict[Target, set[int]], color: tuple[int, int, int], seconds: float) -> None:
        super().__init__(plane, list(leds))
        self.leds = leds
        self.color = color
        self.seconds = seconds
        self.until = time.monotonic() + seconds

    def expired(self, now: float) -> bool:
        return now >= self.until

    def render(self, target: Target, count: int, now: float, reversed: bool, rgbw: bool, strip: int, strips: int) -> bytes:
        r, g, b = self.color
        if rgbw:
            w = min(r, g, b)
            px, size = bytes((r - w, g - w, b - w, w)), 4
        else:
            px, size = bytes((r, g, b)), 3
        out = bytearray(size * count)
        for n in self.leds.get(target, ()):
            if 0 <= n < count:
                i = count - 1 - n if reversed else n
                out[i * size:(i + 1) * size] = px
        return bytes(out)

    def to_dict(self) -> dict[str, Any]:
        return {**super().to_dict(), "leds": sum(len(v) for v in self.leds.values()),
                "color": "#%02x%02x%02x" % self.color, "seconds": self.seconds,
                "remaining": round(max(0.0, self.until - time.monotonic()), 2)}


def parse_brightness(value: Any) -> float:
    """A brightness level: a number from 0 (dark) to 1 (full)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 1:
        raise ValueError("'brightness' must be a number from 0 to 1")
    return float(value)


class RunManager:
    """Active runs and channel brightness. A channel plays at most one run: starting a run cuts others off its targets.

    Brightness belongs to the channel, not the run, so it survives starting other patterns. Unset channels are at 1.
    ``output`` off means lightd sends nothing at all, so the boards fall back to their own WLED effects.
    """

    def __init__(self, library: PatternLibrary, state_path: Path | str | None = None, budget: int = DEFAULT_BUDGET) -> None:
        self.library = library
        self.state_path = Path(state_path) if state_path else None
        self.budget = budget
        self._runs: dict[str, Run] = {}
        self._brightness: dict[Target, float] = {}
        self.api_values = ValueStore()  # what type = "api" params read; in memory only
        self.output = True
        self._overlays: dict[str, Overlay] = {}  # in memory only: never saved or restored
        self._lock = threading.Lock()

    def start(
        self,
        targets: Any,
        pattern: str | None = None,
        source: str | None = None,
        params: dict[str, Any] | None = None,
        scene: str | None = None,
        save: bool = True,
    ) -> Run:
        """Start a run from a library pattern name or ad-hoc source. Raises TargetError/LibraryError/PatternError."""
        parsed = parse_targets(targets)
        if source is None:
            if not pattern:
                raise ValueError("Expected 'pattern' (a library name) or 'source' (Lua code)")
            source = self.library.source(pattern)
        if params is not None and not isinstance(params, dict):
            raise ValueError("'params' must be an object")
        run = Run(parsed, Pattern(source, budget=self.budget), pattern if pattern else None, params, scene)
        with self._lock:
            for other in list(self._runs.values()):
                other.targets = [t for t in other.targets if t not in parsed]
                if not other.targets:
                    del self._runs[other.id]
            self._runs[run.id] = run
            self._release_overlays(parsed)
        if save:  # restored runs are logged once, by the caller
            log.info("Run %s: %s on %s%s", run.id, run.name or "ad-hoc pattern", ", ".join(map(str, parsed)),
                     f" (scene {scene})" if scene else "")
        if save:
            self.save()
        return run

    def update(self, run_id: str, params: dict[str, Any]) -> Run:
        if not isinstance(params, dict):
            raise ValueError("'params' must be an object")
        run = self.get(run_id)
        run.values = {**run.values, **params}
        run.pending = dict(run.values)
        self.save()
        return run

    def get(self, run_id: str) -> Run:
        with self._lock:
            run = self._runs.get(run_id)
        if run is None:
            raise KeyError(run_id)
        return run

    def stop(self, run_id: str) -> None:
        with self._lock:
            if self._runs.pop(run_id, None) is None:
                raise KeyError(run_id)
        log.info("Run %s stopped", run_id)
        self.save()

    def stop_targets(self, targets: Any) -> list[str]:
        """Take channels out of whatever runs play on them (a run left with no channels ends); they go black.

        Returns the targets that were playing. Other channels of the same runs keep going.
        """
        parsed = parse_targets(targets)
        stopped: list[str] = []
        with self._lock:
            for run in list(self._runs.values()):
                keep = [t for t in run.targets if t not in parsed]
                stopped += [str(t) for t in run.targets if t in parsed]
                if not keep:
                    del self._runs[run.id]
                elif len(keep) != len(run.targets):
                    run.targets = keep
            self._release_overlays(parsed)
        if stopped:
            log.info("Stopped %s", ", ".join(stopped))
            self.save()
        return stopped

    def stop_all(self) -> None:
        with self._lock:
            self._runs.clear()
            self._overlays.clear()
        self.save()

    def runs(self) -> list[Run]:
        with self._lock:
            return sorted(self._runs.values(), key=lambda r: r.created)

    def assignments(self) -> dict[Target, Run]:
        with self._lock:
            return {t: run for run in self._runs.values() for t in run.targets}

    # ---------- overlays (plane tests, highlights) ----------

    def _release_overlays(self, targets: list[Target]) -> None:
        """Take channels back from overlays (lock held): a run started or stopped there wins."""
        for ov in list(self._overlays.values()):
            keep = [t for t in ov.targets if t not in targets]
            if len(keep) != len(ov.targets):
                ov.targets = keep
                if not keep:
                    del self._overlays[ov.id]
                    log.info("%s %s (%s) ended: its channels were taken by a run", ov.kind, ov.id, ov.plane)

    def start_plane_test(
        self, plane: str, coords: dict[Target, tuple[list[Any], list[Any]]], width: float, height: float,
        pattern: str | None = None, source: str | None = None, params: dict[str, Any] | None = None,
        show_unmapped: bool = False,
    ) -> PlaneTest:
        """Start (or replace) the test on ``plane``. Raises OverlayConflict if another plane's test holds a channel."""
        if not coords:
            raise ValueError(f"Plane '{plane}' has no LEDs mapped on channels lightd knows")
        if source is None:
            if not pattern:
                raise ValueError("Expected 'pattern' (a library name) or 'source' (Lua code)")
            source = self.library.source(pattern)
        if params is not None and not isinstance(params, dict):
            raise ValueError("'params' must be an object")
        test = PlaneTest(plane, coords, Pattern(source, budget=self.budget), pattern if pattern else None, params,
                         width, height, show_unmapped)
        with self._lock:
            for ov in self._overlays.values():
                if isinstance(ov, PlaneTest) and ov.plane != plane and set(ov.targets) & set(test.targets):
                    shared = sorted(str(t) for t in set(ov.targets) & set(test.targets))
                    raise OverlayConflict(f"Plane '{ov.plane}' is testing on {', '.join(shared)}: stop that test first")
            for ov in list(self._overlays.values()):
                if isinstance(ov, PlaneTest) and ov.plane == plane:
                    del self._overlays[ov.id]
            self._overlays[test.id] = test
        log.info("Plane test %s on %s: %s on %s", test.id, plane, test.name or "editor code",
                 ", ".join(map(str, test.targets)))
        return test

    def plane_test(self, plane: str) -> PlaneTest | None:
        with self._lock:
            for ov in self._overlays.values():
                if isinstance(ov, PlaneTest) and ov.plane == plane:
                    return ov
        return None

    def update_plane_test(self, plane: str, params: dict[str, Any] | None = None,
                          coords: dict[Target, tuple[list[Any], list[Any]]] | None = None,
                          width: float | None = None, height: float | None = None,
                          show_unmapped: bool | None = None) -> PlaneTest:
        test = self.plane_test(plane)
        if test is None:
            raise KeyError(plane)
        if params is not None:
            if not isinstance(params, dict):
                raise ValueError("'params' must be an object")
            test.values = {**test.values, **params}
            test.pending = dict(test.values)
        if coords is not None:
            with self._lock:
                held = {t for ov in self._overlays.values() if isinstance(ov, PlaneTest) and ov is not test
                        for t in ov.targets}
                coords = {t: c for t, c in coords.items() if t not in held}
                test.targets = list(coords)
                test.pending_coords = coords
                if not coords:
                    del self._overlays[test.id]
        if width is not None:
            test.width = width
        if height is not None:
            test.height = height
        if show_unmapped is not None:
            test.show_unmapped = bool(show_unmapped)
        test.last_beat = time.monotonic()
        return test

    def heartbeat(self, plane: str) -> PlaneTest:
        test = self.plane_test(plane)
        if test is None:
            raise KeyError(plane)
        test.last_beat = time.monotonic()
        return test

    def stop_plane_test(self, plane: str) -> PlaneTest:
        with self._lock:
            for ov in list(self._overlays.values()):
                if isinstance(ov, PlaneTest) and ov.plane == plane:
                    del self._overlays[ov.id]
                    log.info("Plane test %s on %s stopped: channels back to their runs", ov.id, plane)
                    return ov
        raise KeyError(plane)

    def highlight(self, plane: str, leds: dict[Target, set[int]], color: tuple[int, int, int], seconds: float) -> Highlight:
        """Light just these LEDs for a few seconds; replaces the plane's previous highlight."""
        if not leds:
            raise ValueError("Nothing to highlight")
        hl = Highlight(plane, leds, color, seconds)
        with self._lock:
            for ov in list(self._overlays.values()):
                if isinstance(ov, Highlight) and ov.plane == plane:
                    del self._overlays[ov.id]
            self._overlays[hl.id] = hl
        return hl

    def stop_highlight(self, plane: str) -> bool:
        with self._lock:
            for ov in list(self._overlays.values()):
                if isinstance(ov, Highlight) and ov.plane == plane:
                    del self._overlays[ov.id]
                    return True
        return False

    def overlays(self) -> list[Overlay]:
        self.overlay_assignments()  # drops expired ones
        with self._lock:
            return sorted(self._overlays.values(), key=lambda o: o.created)

    def overlay_assignments(self, now: float | None = None) -> dict[Target, Overlay]:
        """Which overlay renders each borrowed channel; the newest wins (a highlight shows over a plane test)."""
        now = time.monotonic() if now is None else now
        with self._lock:
            for ov in list(self._overlays.values()):
                if ov.expired(now):
                    del self._overlays[ov.id]
                    if isinstance(ov, PlaneTest):
                        log.info("Plane test %s on %s ended: no heartbeat for %ds", ov.id, ov.plane, TEST_IDLE_SECONDS)
            out: dict[Target, Overlay] = {}
            for ov in sorted(self._overlays.values(), key=lambda o: o.created):
                for t in ov.targets:
                    out[t] = ov
            return out

    # ---------- brightness ----------

    def brightness(self, target: Target) -> float:
        return self._brightness.get(target, 1.0)

    def brightness_levels(self) -> dict[str, float]:
        """Channels whose brightness was set, as ``{"wled_01/2": 0.5}``."""
        with self._lock:
            return {str(t): v for t, v in sorted(self._brightness.items())}

    def set_brightness(self, targets: Any, value: Any, save: bool = True) -> None:
        parsed, level = parse_targets(targets), parse_brightness(value)
        with self._lock:
            for t in parsed:
                if level == 1.0:
                    self._brightness.pop(t, None)
                else:
                    self._brightness[t] = level
        if save:
            self.save()

    def set_output(self, enabled: Any) -> None:
        if not isinstance(enabled, bool):
            raise ValueError("'enabled' must be true or false")
        if enabled != self.output:
            log.info("Output %s", "on: lightd drives the boards" if enabled else "off: boards show their own effects")
        self.output = enabled
        self.save()

    # ---------- persistence ----------

    def save(self) -> None:
        if self.state_path is None:
            return
        try:
            write_json_atomic(self.state_path, {"runs": [r.to_state() for r in self.runs()],
                                                "brightness": self.brightness_levels(), "output": self.output})
        except OSError as e:
            log.warning("Could not save run state to %s: %s", self.state_path, e)

    def restore(self) -> list[str]:
        """Restore brightness and start the runs saved in the state file. Returns errors for what couldn't be restored."""
        if self.state_path is None or not self.state_path.is_file():
            return []
        try:
            doc = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            return [f"{self.state_path}: {e}"]
        errors = []
        self.output = doc.get("output") is not False
        for target, value in (doc.get("brightness") or {}).items():
            try:
                self.set_brightness([target], value, save=False)
            except ValueError as e:
                errors.append(f"brightness of {target}: {e}")
        for item in doc.get("runs") or []:
            try:
                self.start(item.get("targets"), pattern=item.get("pattern"), source=item.get("source"),
                           params=item.get("params"), scene=item.get("scene"), save=False)
            except (ValueError, PatternError) as e:
                errors.append(f"{item.get('pattern') or 'ad-hoc pattern'} on {item.get('targets')}: {e}")
        return errors
