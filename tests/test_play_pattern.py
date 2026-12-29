"""Tests for the built-in ``play`` plane pattern (patterns/play.lua), driven through lightd's Lua runtime over a fake
plane map: a grid of LEDs on a 400 x 100 cm wall."""

import math
import time
import unittest
from pathlib import Path

from lightd.lua import Pattern

REPO = Path(__file__).resolve().parent.parent
SOURCE = (REPO / "patterns" / "play.lua").read_text(encoding="utf-8")
T0 = 1_760_000_000.0
W, H = 400.0, 100.0
COLS, ROWS = 81, 21  # one LED every 5 cm
COUNT = COLS * ROWS
SLOT = "tool-wall"


def coords():
    xs, ys = [], []
    for r in range(ROWS):
        for c in range(COLS):
            xs.append(c / (COLS - 1))
            ys.append(r / (ROWS - 1))
    return xs, ys


def led(x_cm: float, y_cm: float) -> int:
    """Index of the LED nearest a point in cm."""
    return round(y_cm / H * (ROWS - 1)) * COLS + round(x_cm / W * (COLS - 1))


def stroke(mode="ripples", pts=((0, 0.5, 0.5),), end=None, brush="rainbow", colour="#ff0000", size=40, planes=(SLOT,),
           t0=T0, origin=None):
    s = {"mode": mode, "brush": brush, "colour": colour, "size": size, "planes": list(planes),
         "pts": [[t0 + t, x, y] for t, x, y in pts]}
    s["origin"] = list(origin) if origin else s["pts"][0][1:]
    if end is not None:
        s["end"] = t0 + end
    return s


class TestPlayPattern(unittest.TestCase):
    def pattern(self, live=None, layers=None, slot=SLOT, version=1):
        p = Pattern(SOURCE)
        p.set_params({"slot": slot})
        p.set_plane_coords("ch", *coords())
        values = {}
        if live is not None:
            values["play.live"] = live
        if layers is not None:
            values["play.layers"] = layers
        p.set_api_values(values, version)
        return p

    def frame(self, p, t):
        data = p.render_plane("ch", COUNT, t, width=W, height=H)
        return [tuple(data[i:i + 3]) for i in range(0, len(data), 3)]

    def lit(self, px):
        return [i for i, c in enumerate(px) if max(c) > 10]

    def test_schema(self):
        p = Pattern(SOURCE)
        self.assertTrue(p.has_plane)
        self.assertEqual(p.api_keys, {"live": "play.live", "layers": "play.layers"})
        self.assertEqual(p.schema["slot"]["default"], "")
        self.assertNotIn("width", p.schema)  # reserved for the plane size
        self.assertNotIn("height", p.schema)

    def test_nothing_playing_is_black(self):
        for p in (self.pattern(), self.pattern([]), self.pattern([], {"anchor": T0, "base": 1, "layers": []})):
            self.assertEqual(self.lit(self.frame(p, T0 + 1)), [])

    def test_strokes_only_draw_on_their_own_plane(self):
        live = [stroke("ripples", end=0.05)]
        self.assertTrue(self.lit(self.frame(self.pattern(live), T0 + 0.2)))
        self.assertEqual(self.lit(self.frame(self.pattern(live, slot="garage"), T0 + 0.2)), [])
        self.assertEqual(self.lit(self.frame(self.pattern(live, slot=""), T0 + 0.2)), [])

    def test_tap_ripple_is_a_white_ring_that_grows_and_fades(self):
        p = self.pattern([stroke("ripples", pts=[(0, 0.5, 0.5)], end=0.05)])
        early, later = self.frame(p, T0 + 0.1), self.frame(p, T0 + 0.25)
        centre = (200, 50)

        def ring_radius(px):
            # brightest LED along the horizontal line through the centre, right of it
            row = [max(px[led(x, 50)]) for x in range(200, 400, 5)]
            return row.index(max(row)) * 5

        r1, r2 = ring_radius(early), ring_radius(later)
        self.assertGreater(r2, r1 + 30)  # moved outward in cm
        c = later[led(centre[0] + r2, 50)]
        self.assertGreater(min(c), 100)
        self.assertLess(max(c) - min(c), 10)  # white
        self.assertEqual(self.lit(self.frame(p, T0 + 3)), [])  # faded after ~2 s

    def test_swipe_ripple_is_coloured_by_angle_and_launches_on_release(self):
        right = [(0, 0.3, 0.5), (0.05, 0.35, 0.5), (0.1, 0.4, 0.5)]
        held = self.pattern([stroke("ripples", pts=right)])  # finger still down: nothing yet
        self.assertEqual(self.lit(self.frame(held, T0 + 0.1)), [])
        p = self.pattern([stroke("ripples", pts=right, end=0.1)])
        px = self.frame(p, T0 + 0.3)
        r, g, b = max(px, key=max)
        self.assertGreater(r, 150)  # rightward swipe = hue 0 = red
        self.assertLess(max(g, b), 40)
        down = [(0, 0.5, 0.2), (0.05, 0.5, 0.3), (0.1, 0.5, 0.4)]
        r, g, b = max(self.frame(self.pattern([stroke("ripples", pts=down, end=0.1)]), T0 + 0.3), key=max)
        self.assertGreater(g, 150)  # downward = hue 0.25 = yellow-green
        self.assertGreater(r, 60)
        self.assertLess(b, 40)

    def test_sweep_follows_the_finger_and_reverses_with_it(self):
        def centroid(px):
            pts = [(i % COLS) * 5 for i in self.lit(px)]
            return sum(pts) / len(pts)

        going = [(0, 0.2, 0.5), (0.05, 0.25, 0.5), (0.1, 0.3, 0.5)]
        p = self.pattern([stroke("sweeps", pts=going, colour="#00ff00")])
        px = self.frame(p, T0 + 0.12)
        self.assertTrue(self.lit(px))
        self.assertTrue(all(c[0] == 0 and c[2] == 0 for c in px))  # sweep colour from the picker
        self.assertAlmostEqual(centroid(px), 120, delta=60)  # the bar sits near the finger (x = 0.3 * 400)
        # a column-wide bar: perpendicular to a horizontal swipe
        col = [max(px[led(120, y)]) for y in range(0, 101, 5)]
        self.assertTrue(all(v > 0 for v in col))
        back = going + [(0.15, 0.25, 0.5), (0.2, 0.2, 0.5)]
        later = self.frame(self.pattern([stroke("sweeps", pts=back, colour="#00ff00")]), T0 + 0.22)
        # reversing: the bright front is now on the left side of the trail
        bright = max(range(COUNT), key=lambda i: later[i][1])
        self.assertLess((bright % COLS) * 5, 100)
        released = self.pattern([stroke("sweeps", pts=going, end=0.1, colour="#00ff00")])
        self.assertGreater(centroid(self.frame(released, T0 + 0.35)), centroid(px) + 40)  # keeps travelling
        self.assertEqual(self.lit(self.frame(released, T0 + 1.0)), [])  # and fades

    def test_a_tap_in_sweeps_mode_draws_nothing(self):
        p = self.pattern([stroke("sweeps", pts=[(0, 0.5, 0.5)], end=0.05)])
        self.assertEqual(self.lit(self.frame(p, T0 + 0.1)), [])

    def test_every_draw_brush_paints_at_the_finger_and_fades(self):
        for brush, life in (("rainbow", 3), ("glitter", 4), ("twinkle", 8), ("flame", 3)):
            p = self.pattern([stroke("draw", brush=brush, pts=[(0, 0.25, 0.5), (0.05, 0.3, 0.5)], end=0.05,
                                     size=40)])
            lit = set()
            for dt in (0.1, 0.2, 0.3, 0.4):  # glitter/twinkle flash, so look over a few frames
                lit |= set(self.lit(self.frame(p, T0 + dt)))
            self.assertTrue(lit, brush)
            xs = [(i % COLS) * 5 for i in lit]
            self.assertGreaterEqual(min(xs), 100 - 45, brush)
            self.assertLessEqual(max(xs), 120 + 45, brush)
            self.assertEqual(self.lit(self.frame(p, T0 + life + 0.5)), [], brush)

    def test_rainbow_brush_changes_hue_along_the_stroke(self):
        pts = [(i * 0.05, 0.1 + i * 0.05, 0.5) for i in range(12)]
        px = self.frame(self.pattern([stroke("draw", brush="rainbow", pts=pts, end=0.6, size=20)]), T0 + 0.6)
        a, b = px[led(40, 50)], px[led(240, 50)]
        self.assertTrue(max(a) and max(b))
        self.assertNotEqual(max(range(3), key=lambda k: a[k]), max(range(3), key=lambda k: b[k]))

    def test_loop_layer_replays_every_len_seconds_from_the_anchor(self):
        tap = {"mode": "ripples", "planes": [SLOT], "size": 40, "pts": [[0.2, 0.5, 0.5]], "origin": [0.5, 0.5],
               "end": 0.25}
        doc = {"anchor": T0, "base": 2, "layers": [{"id": "a", "name": "Ripples", "len": 2, "events": [tap]}]}
        p = self.pattern([], doc)
        first, second = self.frame(p, T0 + 0.5), self.frame(p, T0 + 2.5)
        self.assertTrue(self.lit(first))
        self.assertEqual(first, second)  # same phase, one loop later
        self.assertEqual(self.lit(self.frame(p, T0 - 1)), [])  # before the anchor
        doc["layers"][0]["muted"] = True
        self.assertEqual(self.lit(self.frame(self.pattern([], doc), T0 + 0.5)), [])

    def test_layers_respect_their_planes(self):
        tap = {"mode": "ripples", "planes": ["garage"], "pts": [[0.2, 0.5, 0.5]], "end": 0.25}
        doc = {"anchor": T0, "base": 2, "layers": [{"id": "a", "len": 2, "events": [tap]}]}
        self.assertEqual(self.lit(self.frame(self.pattern([], doc), T0 + 0.5)), [])

    def test_garbage_values_do_not_raise(self):
        junk = ["nope", 5, [1, "x", None], [{"mode": "draw", "pts": "x"}], [{"mode": "ripples", "pts": [["a"]]}],
                [{"mode": "sweeps", "planes": [SLOT], "pts": [[None, 1, 2], [T0, "x", 0]], "end": "soon"}],
                [{"mode": "draw", "brush": "laser", "planes": [SLOT], "pts": [[T0, 0.5, 0.5]]}], {"a": 1}]
        for live in junk:
            for layers in ("x", {"anchor": "now", "layers": 3}, {"anchor": T0, "layers": [{"len": -1, "events": [1]}]},
                           {"anchor": T0, "layers": [{"len": 1, "events": live}]}):
                p = self.pattern(live, layers)
                self.assertEqual(len(p.render_plane("ch", COUNT, T0 + 0.3, width=W, height=H)), COUNT * 3)

    def test_render_cost_with_full_caps(self):
        """24 live strokes and 16 four-stroke layers of 64 points, mixed modes, on a ~1700 LED plane."""
        modes = [("draw", "rainbow"), ("draw", "flame"), ("draw", "twinkle"), ("draw", "glitter"),
                 ("ripples", None), ("sweeps", None)]
        live = []
        for i in range(24):
            mode, brush = modes[i % len(modes)]
            pts = [(j * 0.02, 0.1 + 0.8 * ((i * 7 + j) % 64) / 64, 0.2 + 0.6 * math.sin(i + j / 9) ** 2)
                   for j in range(64)]
            live.append(stroke(mode, brush=brush or "rainbow", pts=pts, end=1.28 if i % 3 else None, size=100))
        layers = []
        for k in range(16):
            events = []
            for e in range(4):
                mode, brush = modes[(k + e) % len(modes)]
                events.append({"mode": mode, "brush": brush, "colour": "#ff00ff", "size": 100, "planes": [SLOT],
                               "pts": [[(j * 0.03) % 2, (j + k) % 64 / 64, (e + 1) / 5] for j in range(64)],
                               "end": 1.9})
            layers.append({"id": str(k), "len": 2, "events": events})
        p = self.pattern(live, {"anchor": T0, "base": 2, "layers": layers})
        self.frame(p, T0 + 1.3)  # warm up
        start = time.perf_counter()
        for i in range(10):
            self.frame(p, T0 + 1.3 + i / 30)
        per_frame_ms = (time.perf_counter() - start) * 100
        self.assertLess(per_frame_ms, 30)


if __name__ == "__main__":
    unittest.main()
