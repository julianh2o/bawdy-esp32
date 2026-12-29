"""Tests for the built-in ``play`` plane pattern (patterns/play.lua), driven through lightd's Lua runtime over a fake
plane map: a grid of LEDs on a 400 x 100 cm wall."""

import math
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from lightd.lua import Pattern
from lightd.values import ValueStore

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
         "pts": [[t0 + t, *sample] for t, *sample in pts]}
    s["origin"] = list(origin) if origin else s["pts"][0][1:3]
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
        early = self.frame(released, T0 + 0.35)
        self.assertGreater(centroid(early), centroid(px) + 40)
        self.assertGreater(centroid(self.frame(released, T0 + 1.0)), centroid(early) + 120)
        self.assertEqual(max(early[led(220, 50)]), 255)  # no friction or brightness loss
        exit_time = 0.1 + (W + 3 * 40 - 120) / 400  # 400 cm/s; tail clears the far edge
        self.assertEqual(self.lit(self.frame(released, T0 + exit_time + 0.01)), [])

    def test_sweep_flick_speed_and_stationary_release(self):
        def brightest_x(px):
            return max(range(COLS), key=lambda i: max(px[i])) * 5

        for start, expected in ((0.2, 200), (0.275, 140)):
            s = stroke("sweeps", pts=[(0, start, 0.5), (0.1, 0.3, 0.5)], end=0.1)
            self.assertEqual(brightest_x(self.frame(self.pattern([s]), T0 + 0.3)), expected)
        # The pad omits a duplicate terminal point after a stationary hold.
        s = stroke("sweeps", pts=[(0, 0.2, 0.5), (0.1, 0.3, 0.5)], end=0.5)
        p = self.pattern([s])
        early, late = self.frame(p, T0 + 0.55), self.frame(p, T0 + 0.8)
        self.assertEqual(brightest_x(early), brightest_x(late))
        self.assertEqual(brightest_x(late), 120)
        self.assertLess(max(late[led(120, 50)]), max(early[led(120, 50)]))
        self.assertEqual(self.lit(self.frame(p, T0 + 0.96)), [])

    def test_lingering_live_effects_render_from_unchanged_values_even_after_ping(self):
        cases = [
            (stroke("sweeps", pts=[(0, 0.05, 0.5), (0.1, 0.052, 0.5)], end=0.1), 1800, 25, 30.2),
            (stroke("slice", pts=[(0, 0.05, 0.5), (0.1, 0.15, 0.5)], end=0.1), 3000, 9.4, 10.7),
        ]
        for s, width, lingering, finished in cases:
            with self.subTest(mode=s["mode"]):
                store = ValueStore()
                p = self.pattern()
                with patch("lightd.values.time.time", return_value=s["end"]):
                    store.set("play.live", [s])
                p.set_api_values(*store.snapshot())
                with patch("lightd.values.time.time", return_value=T0 + lingering):
                    # Clock sync changes the store version, not the live value or timestamp.
                    store.set("play.ping", (T0 + lingering) * 1000)
                    self.assertEqual(store.get("play.live"), {"key": "play.live", "value": [s], "updated": s["end"]})
                p.set_api_values(*store.snapshot())
                self.assertGreater(max(p.render_plane("ch", COUNT, T0 + lingering, width=width, height=H)), 40)
                self.assertFalse(any(p.render_plane("ch", COUNT, T0 + finished, width=width, height=H)))

    def test_loop_sweep_glide_ends_at_the_seam(self):
        s = stroke("sweeps", pts=[(0.7, 0.2, 0.5), (0.8, 0.25, 0.5)], end=0.8, t0=0)
        p = self.pattern(layers={"anchor": T0, "layers": [{"len": 1, "events": [s]}]})
        self.assertTrue(self.lit(self.frame(p, T0 + 0.95)))
        self.assertFalse(self.lit(self.frame(p, T0 + 1.05)))
        self.assertEqual(self.frame(p, T0 + 0.95), self.frame(p, T0 + 1.95))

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

    def test_draw_joins_sparse_points_and_tapers_the_lifted_tip(self):
        points = [(0, 0.15, 0.5), (0.05, 0.5, 0.5), (0.1, 0.9, 0.5)]
        active = self.frame(self.pattern([stroke("draw", pts=points, size=20)]), T0 + 0.12)
        lifted = self.frame(self.pattern([stroke("draw", pts=points, size=20, end=0.1)]), T0 + 0.12)
        self.assertTrue(all(max(lifted[led(x, 50)]) > 200 for x in range(60, 361, 5)))
        self.assertGreater(max(lifted[led(210, 60)]), 90)
        self.assertEqual(lifted[led(60, 60)], (0, 0, 0))
        self.assertGreater(max(active[led(360, 60)]), 90)
        self.assertEqual(lifted[led(360, 60)], (0, 0, 0))

    def test_draw_catmull_rom_bends_the_path_between_samples(self):
        points = [(0, 0.1, 0.9), (0.05, 0.3, 0.3), (0.1, 0.7, 0.3), (0.15, 0.9, 0.9)]
        px = self.frame(self.pattern([stroke("draw", pts=points, size=5)]), T0 + 0.16)
        self.assertGreater(max(px[led(200, 25)]), 120)  # curve apex y=22.5 cm, not the y=30 chord
        self.assertEqual(px[led(200, 30)], (0, 0, 0))

    def test_dense_draw_keeps_a_continuous_path_under_cell_culling(self):
        points = [(i / 20, 0.1 + 0.8 * i / 63, 0.5) for i in range(64)]
        p = self.pattern([stroke("draw", pts=points, brush="twinkle", size=60, end=3.2)])
        px = self.frame(p, T0 + 3.2)
        self.assertTrue(all(max(px[led(x, 50)]) > 44 for x in range(40, 361, 5)))

    def test_slice_extends_to_the_edges_then_unzips_holds_and_fades(self):
        points = [(0, 0.25, 0.5), (0.2, 0.75, 0.5)]
        self.assertFalse(self.lit(self.frame(self.pattern([stroke("slice", pts=points)]), T0 + 0.2)))
        p = self.pattern([stroke("slice", pts=points, end=0.2, size=24)])
        slash = self.frame(p, T0 + 0.25)
        self.assertEqual(slash[led(0, 50)], (255, 255, 255))
        self.assertEqual(slash[led(400, 50)], (255, 255, 255))
        self.assertEqual(slash[led(50, 65)], (0, 0, 0))
        opening = self.frame(p, T0 + 0.65)  # tip near x=240 cm; at x=200 the gap is ±20 cm
        self.assertEqual(opening[led(200, 50)], (255, 0, 0))
        self.assertGreater(min(opening[led(200, 30)]), 240)
        self.assertGreater(min(opening[led(200, 70)]), 240)
        self.assertEqual(opening[led(260, 50)], (255, 255, 255))
        held = self.frame(p, T0 + 1.6)
        self.assertEqual(held, self.frame(p, T0 + 3.1))
        self.assertEqual(held[led(400, 50)], (255, 0, 0))
        faded = self.frame(p, T0 + 3.7)
        self.assertTrue(0 < faded[led(400, 50)][0] < 200)
        self.assertTrue(0 < min(faded[led(400, 80)]) < 200)
        self.assertFalse(self.lit(self.frame(p, T0 + 4.5)))

    def test_lines_march_perpendicular_to_the_swipe_and_add_at_crossings(self):
        horizontal = [(0, 0.4, 0.45), (0.5, 0.5, 0.45)]  # 80 cm/s, front x=200 at lift
        vertical = [(0, 0.5, 0.15), (0.5, 0.5, 0.45)]
        self.assertFalse(self.lit(self.frame(self.pattern([stroke("lines", pts=horizontal)]), T0 + 0.5)))
        h = stroke("lines", pts=horizontal, end=0.5, size=40)
        v = stroke("lines", pts=vertical, end=0.5, size=40)
        p = self.pattern([h])
        first, later = self.frame(p, T0 + 0.5), self.frame(p, T0 + 0.75)
        self.assertEqual(first[led(200, 0)], (255, 255, 255))
        self.assertEqual(first[led(200, 100)], (255, 255, 255))
        self.assertGreater(min(first[led(165, 100)]), 180)  # another line, 36 cm behind
        self.assertEqual(later[led(200, 50)], (0, 0, 0))
        self.assertEqual(later[led(220, 50)], (255, 255, 255))
        other = self.frame(self.pattern([v]), T0 + 0.5)
        both = self.frame(self.pattern([h, v]), T0 + 0.5)
        ix = led(195, 40)  # weak edge of each stroke, before channel clipping
        self.assertTrue(0 < first[ix][0] < both[ix][0] < 255)
        self.assertEqual(both[ix][0], first[ix][0] + other[ix][0])
        self.assertFalse(self.lit(self.frame(p, T0 + 4.51)))

    def test_delayed_lines_fade_in_the_last_second(self):
        # Slow enough that the leading line stays on this wall for the entire fade.
        s = stroke("lines", pts=[(0, 0.1, 0.5), (1, 0.15, 0.5)], end=1, size=40)
        p = self.pattern([s])
        self.assertEqual(self.frame(p, T0 + 4)[led(120, 50)], (255, 255, 255))
        self.assertIn(self.frame(p, T0 + 4.5)[led(130, 50)][0], (127, 128))

    def test_single_finger_and_invalid_multitouch_samples_are_dark(self):
        for mode in ("grid", "zoom"):
            for sample in ((0, 0.5, 0.5), (0, 0.5, 0.5, -1, 1), (0, 0.5, 0.5, 2, "x")):
                s = stroke(mode, pts=[sample], end=0.1)
                self.assertFalse(self.lit(self.frame(self.pattern([s]), T0 + 0.2)), (mode, sample))

    def test_grid_spreads_pinches_rotates_and_pans_in_plane_units(self):
        def grid(scale=1.0, twist=0.0, x=0.5):
            return self.frame(self.pattern([stroke("grid", pts=[(0, x, 0.5, scale, twist)])]), T0 + 0.1)

        base = grid()
        self.assertEqual(base[led(265, 70)], (255, 255, 255))
        spread, pinch = grid(2), grid(0.4)
        self.assertEqual(spread[led(265, 70)], (0, 0, 0))
        self.assertEqual(spread[led(330, 70)], (255, 255, 255))
        self.assertGreater(min(pinch[led(225, 85)]), 100)
        self.assertEqual(base[led(225, 85)], (0, 0, 0))
        self.assertEqual(grid(0)[led(215, 70)], (255, 255, 255))  # minimum 15 cm spacing
        self.assertEqual(grid(20, x=0.1)[led(340, 70)], (255, 255, 255))  # maximum 300 cm
        self.assertEqual(grid(twist=math.pi / 4)[led(220, 70)], (255, 255, 255))
        self.assertEqual(base[led(220, 70)], (0, 0, 0))
        self.assertEqual(grid(x=0.625)[led(250, 70)], (255, 255, 255))
        self.assertEqual(base[led(250, 70)], (0, 0, 0))

    def test_grid_continues_pan_spin_and_zoom_after_lift(self):
        s = stroke("grid", pts=[(0, 0.45, 0.5, 1, 0), (0.1, 0.5, 0.5, 1.25, 0.15)], end=0.1)
        p = self.pattern([s])
        after = self.frame(p, T0 + 0.2)
        # Another 0.1s at the same rates: x=.55, scale=1.25² (log units), twist=.30 rad.
        equivalent = stroke("grid", pts=[(0, 0.55, 0.5, 1.25 ** 2, 0.3)])
        expected = self.frame(self.pattern([equivalent]), T0 + 0.2)
        self.assertTrue(self.lit(after))
        self.assertLessEqual(max(abs(a[0] - round(e[0] * 29 / 30)) for a, e in zip(after, expected)), 2)
        self.assertFalse(self.lit(self.frame(p, T0 + 3.11)))

    def test_zoom_carries_stars_radially_out_and_in_and_fades(self):
        cx, cy = W * 0.5, H * 0.5
        p = self.pattern([stroke("zoom", pts=[(0, 0.5, 0.5, 1, 0)])])
        px = self.frame(p, T0 + 0.01)
        self.assertTrue(all(r == g == b for r, g, b in px))
        self.assertTrue(15 < len(self.lit(px)) < COUNT / 2)
        i = max((led(x, y) for x in range(220, 270, 5) for y in range(30, 71, 5)), key=lambda i: px[i][0])
        x, y = (i % COLS) * 5, (i // COLS) * 5
        self.assertGreater(px[i][0], 130)
        for scale in (1.1, 1 / 1.1):
            with self.subTest(scale=scale):
                s = stroke("zoom", pts=[(0, 0.5, 0.5, 1, 0), (0.1, 0.5, 0.5, scale, 0)], end=0.1)
                moved = self.pattern([s])
                # Pick where the same star should be at release and after another .1s of momentum.
                for t, multiplier in ((0.1, 1), (0.2, 2)):
                    factor = scale ** (4 * multiplier * math.log(math.hypot(W, H) / 5) / 7)
                    sx, sy = cx + (x - cx) * factor, cy + (y - cy) * factor
                    moved.set_plane_coords("sample", [sx / W], [sy / H])
                    level = moved.render_plane("sample", 1, T0 + t, width=W, height=H)[0]
                    self.assertAlmostEqual(level, round(px[i][0] * (1 - (t - 0.1) / 3)), delta=2)
                self.assertFalse(self.lit(self.frame(moved, T0 + 3.11)))

    def test_zoom_tracks_the_centroid_and_changes_with_a_twist(self):
        straight = stroke("zoom", pts=[(0, 0.4, 0.5, 1, 0), (0.1, 0.5, 0.5, 1, 0)])
        p = self.pattern([straight])
        early, late = self.frame(p, T0), self.frame(p, T0 + 0.1)
        for y in range(0, 101, 5):
            for x in range(0, 361, 5):
                self.assertEqual(early[led(x, y)], late[led(x + 40, y)])
        twisting = stroke("zoom", pts=[(0, 0.5, 0.5, 1, 0), (0.1, 0.5, 0.5, 1, 0.4)], end=0.1)
        q = self.pattern([twisting])
        self.assertNotEqual(self.frame(q, T0 + 0.1), late)
        self.assertNotEqual(self.lit(self.frame(q, T0 + 0.1)), self.lit(self.frame(q, T0 + 0.2)))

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
                 ("ripples", None), ("sweeps", None), ("slice", None), ("lines", None),
                 ("zoom", None), ("grid", None)]

        def dense_stroke(i, start):
            mode, brush = modes[i % len(modes)]
            pts = []
            for j in range(64):
                t = j * 0.02
                point = (t, 0.1 + 0.8 * ((i * 7 + j) % 64) / 64, 0.2 + 0.6 * math.sin(i + j / 9) ** 2)
                pts.append((*point, 1 + t * 0.18, t * 0.2) if mode in ("grid", "zoom") else point)
            return stroke(mode, pts=pts, end=1.28 if i % 3 or mode in ("slice", "lines") else None,
                          t0=start, brush=brush, size=100)

        live = [dense_stroke(i, T0) for i in range(24)]
        layers = [{"len": 2, "events": [dense_stroke(24 + 4 * k + e, 0) for e in range(4)]} for k in range(16)]
        p = self.pattern(live, {"anchor": T0, "base": 2, "layers": layers})
        self.assertTrue(self.lit(self.frame(p, T0 + 1.29)))  # warm up
        times = []
        for i in range(20):
            start = time.perf_counter()
            p.render_plane("ch", COUNT, T0 + 1.3 + i / 30, width=W, height=H)
            times.append((time.perf_counter() - start) * 1000)
        mean_ms = sum(times) / len(times)
        print(f"\nPlay mixed stress ({COUNT} LEDs): {mean_ms:.2f} ms mean, {max(times):.2f} ms peak")
        self.assertLess(mean_ms, 30)

        # Fill every layer to its stroke cap as well: even heavily layered input
        # must stay inside the runtime watchdog as effects move and tiles change.
        layers = [{"len": 2, "events": [dense_stroke(24 + 24 * k + e, 0) for e in range(24)]} for k in range(16)]
        p = self.pattern(live, {"anchor": T0, "base": 2, "layers": layers})
        for phase in (0.4, 1.3, 1.5, 1.7):
            with self.subTest(phase=phase):
                self.assertTrue(self.lit(self.frame(p, T0 + phase)))


if __name__ == "__main__":
    unittest.main()
