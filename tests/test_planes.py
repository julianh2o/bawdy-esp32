"""Tests for planes: geometry, the plane store, plane tests / highlights in the render loop, and the planes API."""

import json
import math
import struct
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from lightd import ApiServer, Lightd
from lightd.lua import Pattern, PatternError
from lightd.planes import (PlaneError, PlaneStore, channel_coords, expand_item, flatten, resolve, sniff_image,
                           validate_item)
from lightd.runs import OverlayConflict, RunManager, TEST_IDLE_SECONDS
from lightd.targets import Target
from test_lightd import RED, RunsTest
from test_wled import payloads

XY = "function plane(x, y, t, p, n) return x, y, 0 end"
PNG_1x1 = (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(">II", 640, 480) + b"\x08\x02\x00\x00\x00"
           + b"\x00" * 16)


def run_item(**kw):
    base = {"kind": "run", "target": "a/1", "start": 0, "count": 3, "points": [[0, 0], [10, 0]], "layout": "fit"}
    return validate_item({**base, **kw})


class TestGeometry(unittest.TestCase):
    def test_fit_spreads_evenly_end_to_end(self):
        leds, overflow = expand_item(run_item())
        self.assertEqual(leds, [(0, 0.0, 0.0), (1, 5.0, 0.0), (2, 10.0, 0.0)])
        self.assertFalse(overflow)
        self.assertEqual(expand_item(run_item(count=1))[0], [(0, 0.0, 0.0)])

    def test_spacing_follows_corners(self):
        item = run_item(layout="spacing", spacing=4, count=5, points=[[0, 0], [10, 0], [10, 10]])
        leds, overflow = expand_item(item)
        self.assertEqual([(x, y) for _, x, y in leds], [(0, 0), (4, 0), (8, 0), (10, 2), (10, 6)])
        self.assertFalse(overflow)

    def test_spacing_overflow_carries_on_past_the_end(self):
        leds, overflow = expand_item(run_item(layout="spacing", spacing=4, count=4, offset=1))
        self.assertTrue(overflow)
        self.assertEqual([x for _, x, _ in leds], [1, 5, 9, 13])
        # a negative offset puts the first LEDs before the start, straight back along the first segment
        leds, overflow = expand_item(run_item(layout="spacing", spacing=4, count=3, offset=-4, points=[[0, 0], [0, 10]]))
        self.assertTrue(overflow)
        self.assertEqual([(x, y) for _, x, y in leds], [(0, -4), (0, 0), (0, 4)])

    def test_pixel_pins_place_leds_and_spread_between(self):
        # LED 1 pinned on the corner: LED 0..1 share the first 10 cm, LEDs 1..5 spread over the next 20
        item = run_item(layout="pixel", count=6, points=[[0, 0], [10, 0], [10, 20]], pins=[None, 1, None])
        self.assertEqual(item["pins"], [0, 1, 5])
        leds, overflow = expand_item(item)
        self.assertFalse(overflow)
        self.assertEqual([(x, y) for _, x, y in leds], [(0, 0), (10, 0), (10, 5), (10, 10), (10, 15), (10, 20)])
        # an unpinned shape point: the LEDs ignore it and spread by length, like fit
        fit = expand_item(run_item(layout="fit", count=6, points=[[0, 0], [10, 0], [10, 20]]))[0]
        free = expand_item(run_item(layout="pixel", count=6, points=[[0, 0], [10, 0], [10, 20]]))[0]
        self.assertEqual(fit, free)

    def test_pins_validation(self):
        self.assertEqual(run_item(layout="pixel", count=4, points=[[0, 0], [1, 0], [2, 0], [3, 0]])["pins"],
                         [0, None, None, 3])
        # pins off the end of a shorter run become shape points; ends always follow count
        self.assertEqual(run_item(layout="pixel", count=4, points=[[0, 0], [1, 0], [2, 0]], pins=[5, 9, 1])["pins"],
                         [0, None, 3])
        self.assertNotIn("pins", run_item(layout="fit", pins=[0, 2]))
        for bad in ([0], "x", [0, 3, 2, 9], [0, 2, 2, 9], [0, "a", None, 9]):
            with self.assertRaises(PlaneError, msg=str(bad)):
                run_item(layout="pixel", count=10, points=[[0, 0], [1, 0], [2, 0], [3, 0]], pins=bad)

    def test_indicators_and_handle_modes_are_kept(self):
        item = run_item(indicators={"every": 10, "custom": [{"index": 4, "color": "#FF0000", "label": "hook"}]},
                        handles=[{"in": None, "out": [1, 1], "mode": "symmetric"}, None])
        self.assertEqual(item["indicators"], {"every": 10, "custom": [{"index": 4, "color": "#ff0000", "label": "hook"}]})
        self.assertEqual(item["handles"][0]["mode"], "symmetric")
        self.assertEqual(run_item(indicators={"every": 0, "custom": []})["indicators"], {"every": 0})  # off stays off
        self.assertNotIn("indicators", run_item(indicators={"custom": []}))
        for bad in ({"every": -1}, {"custom": [{"index": 1, "color": "red"}]}, {"custom": "x"}, "x"):
            with self.assertRaises(PlaneError, msg=str(bad)):
                run_item(indicators=bad)
        with self.assertRaises(PlaneError):
            run_item(handles=[{"in": None, "out": [1, 1], "mode": "wobbly"}, None])

    def test_reverse_and_start(self):
        leds, _ = expand_item(run_item(start=10, reverse=True))
        self.assertEqual(leds, [(12, 0.0, 0.0), (11, 5.0, 0.0), (10, 10.0, 0.0)])

    def test_bezier_vectors_shared_with_the_editor(self):
        # plane-geom.test.mjs checks the same file, so planes.py and plane-geom.js flatten curves the same way.
        doc = json.loads((Path(__file__).parent / "fixtures" / "plane_bezier_vectors.json").read_text())
        self.assertGreaterEqual(len(doc["cases"]), 3)
        for case in doc["cases"]:
            item = validate_item(case["item"])
            leds, overflow = expand_item(item)
            self.assertEqual(overflow, case["expected"]["overflow"], case["name"])
            self.assertEqual(len(flatten(item["points"], item.get("handles"))), case["expected"]["path_points"], case["name"])
            for (i, x, y), (ei, ex, ey) in zip(leds, case["expected"]["leds"], strict=True):
                self.assertEqual(i, ei, case["name"])
                self.assertAlmostEqual(x, ex, delta=2e-3, msg=case["name"])
                self.assertAlmostEqual(y, ey, delta=2e-3, msg=case["name"])

    def test_bezier_stays_close_to_the_curve(self):
        # A quarter circle (handles 0.5523 r): every flattened point within the tolerance of radius 100.
        k = 55.23
        item = run_item(points=[[100, 0], [0, 100]], handles=[{"out": [0, k]}, {"in": [k, 0]}], count=50)
        path = flatten(item["points"], item["handles"])
        self.assertGreater(len(path), 5)
        for x, y in path:
            self.assertLess(abs(math.hypot(x, y) - 100), 0.5)
        leds, _ = expand_item(item)
        self.assertEqual((leds[0][1], leds[0][2]), (100, 0))
        self.assertEqual((round(leds[-1][1], 3), round(leds[-1][2], 3)), (0, 100))
        # LEDs spread evenly along the arc: neighbours about (pi * 100 / 2) / 49 apart
        gaps = [math.dist(a[1:], b[1:]) for a, b in zip(leds, leds[1:])]
        self.assertLess(max(gaps) - min(gaps), 0.2)

    def test_handles_validation(self):
        item = run_item(points=[[0, 0], [10, 0], [20, 0]], handles=[None, {"in": [-2, 1], "out": None}, None])
        self.assertEqual(item["handles"], [None, {"in": [-2.0, 1.0], "out": None}, None])
        self.assertNotIn("handles", run_item(handles=[None, {"in": [0, 0], "out": None}]))  # nothing left: dropped
        self.assertNotIn("handles", run_item())
        for bad in ([None], "x", [None, 5], [None, {"in": [1]}], [None, {"out": [math.nan, 0]}]):
            with self.assertRaises(PlaneError, msg=str(bad)):
                run_item(handles=bad)

    def test_validation(self):
        for bad in (
            {"kind": "blob", "target": "a/1"},
            {"kind": "led", "target": "a", "index": 0, "x": 0, "y": 0},
            {"kind": "led", "target": "a/1", "index": -1, "x": 0, "y": 0},
            {"kind": "led", "target": "a/1", "index": 0, "x": "1", "y": 0},
            {"kind": "led", "target": "a/1", "index": 0, "x": math.inf, "y": 0},
            {"kind": "run", "target": "a/1", "count": 3, "points": [[0, 0]]},
            {"kind": "run", "target": "a/1", "count": 0, "points": [[0, 0], [1, 1]]},
            {"kind": "run", "target": "a/1", "count": 3, "points": [[0, 0], [1, 1]], "layout": "arc"},
            {"kind": "run", "target": "a/1", "count": 3, "points": [[0, 0], [1, 1]], "reverse": "yes"},
        ):
            with self.assertRaises(PlaneError, msg=bad):
                validate_item(bad)
        clean = validate_item({"kind": "led", "target": "a/1", "index": 3, "x": 1, "y": 2, "junk": 1,
                               "source": "camera", "confidence": 0.8})
        self.assertEqual(clean, {"kind": "led", "target": "a/1", "index": 3, "x": 1.0, "y": 2.0,
                                 "source": "camera", "confidence": 0.8})

    def test_resolve_warnings_and_coverage(self):
        plane = {"id": "p", "width": 100, "height": 50, "items": [
            {"id": "r", **run_item(count=3)},
            {"id": "l", **validate_item({"kind": "led", "target": "a/1", "index": 2, "x": 50, "y": 25})},  # overlaps r
            {"id": "far", **validate_item({"kind": "led", "target": "a/1", "index": 300, "x": 1, "y": 1})},
            {"id": "ghost", **validate_item({"kind": "led", "target": "zz/1", "index": 0, "x": 1, "y": 1})},
            {"id": "off", **validate_item({"kind": "led", "target": "b/1", "index": 0, "x": 1, "y": 1})},
            {"id": "h", "hidden": True, **validate_item({"kind": "led", "target": "a/2", "index": 0, "x": 1, "y": 1})},
        ]}
        res = resolve(plane, {"a/1": 270, "a/2": 270, "b/1": None})
        kinds = sorted(w["type"] for w in res["warnings"])
        self.assertEqual(kinds, ["out_of_range", "overlap", "unknown_target"])
        overlap = next(w for w in res["warnings"] if w["type"] == "overlap")
        self.assertEqual((overlap["items"], overlap["index"]), (["l", "r"], 2))
        led2 = next(d for d in res["leds"] if d["target"] == "a/1" and d["index"] == 2)
        self.assertEqual((led2["x"], led2["item"]), (50, "l"))  # the later item wins
        self.assertEqual(res["coverage"]["a/1"], {"mapped": 4, "total": 270})
        self.assertNotIn("a/2", res["coverage"])  # hidden items don't count
        self.assertEqual(res["coverage"]["b/1"]["total"], None)

    def test_channel_coords_normalized(self):
        plane = {"id": "p", "width": 10, "height": 20, "items": [{"id": "r", **run_item(count=2)}]}
        xs, ys = channel_coords(plane, {"a/1": 4})["a/1"]
        self.assertEqual(xs, [0.0, 1.0, None, None])
        self.assertEqual(ys, [0.0, 0.0, None, None])

    def test_sniff_image(self):
        self.assertEqual(sniff_image(PNG_1x1), ("png", 640, 480))
        jpeg = b"\xff\xd8\xff\xe0\x00\x04ab" + b"\xff\xc0\x00\x11\x08" + struct.pack(">HH", 300, 400) + b"\x00" * 10
        self.assertEqual(sniff_image(jpeg), ("jpg", 400, 300))
        webp = b"RIFF\x00\x00\x00\x00WEBPVP8X" + b"\x00" * 8 + (799).to_bytes(3, "little") + (599).to_bytes(3, "little")
        self.assertEqual(sniff_image(webp), ("webp", 800, 600))
        with self.assertRaises(PlaneError):
            sniff_image(b"GIF89a....")


class TestStore(unittest.TestCase):
    def setUp(self):
        import tempfile
        from pathlib import Path
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "planes.json"
        self.changes = []
        self.store = PlaneStore(self.path, on_change=self.changes.append)

    def tearDown(self):
        self.tmp.cleanup()

    def test_create_patch_persist_and_rev_conflicts(self):
        p = self.store.create({"name": "Garage Door", "width": 488, "height": 213})
        self.assertEqual((p["id"], p["rev"]), ("garage-door", 1))
        self.assertEqual(self.store.create({"name": "Garage door!"})["id"], "garage-door-2")
        with self.assertRaises(PlaneError) as cm:
            self.store.create({"id": "garage-door", "name": "x"})
        self.assertEqual(cm.exception.status, 409)
        p = self.store.patch("garage-door", {"name": "Door", "rev": 1})
        self.assertEqual(p["rev"], 2)
        with self.assertRaises(PlaneError) as cm:
            self.store.patch("garage-door", {"name": "stale", "rev": 1})
        self.assertEqual((cm.exception.status, cm.exception.extra["rev"]), (409, 2))
        self.assertEqual(PlaneStore(self.path).get("garage-door")["name"], "Door")
        self.assertIn("garage-door", self.changes)

    def test_items_ids_and_history_restore(self):
        self.store.create({"id": "w", "name": "Wall"})
        plane, added = self.store.add_items("w", [
            {"kind": "led", "target": "a/1", "index": 0, "x": 1, "y": 1},
            {"kind": "led", "target": "a/1", "index": 1, "x": 2, "y": 1, "id": "ignored-on-add"},
        ])
        self.assertEqual(len(set(added)), 2)
        self.assertTrue(all(i.startswith("i") for i in added))
        rev_two = plane["rev"]
        plane = self.store.patch_item("w", added[0], {"x": 50})
        self.assertEqual(plane["items"][0]["x"], 50)
        with self.assertRaises(PlaneError):
            self.store.patch_item("w", added[0], {"kind": "run"})
        # Full replace keeps the ids it's given (the UI's selection survives), dedupes the rest
        plane = self.store.patch("w", {"items": [{**plane["items"][1]}, {**plane["items"][1]}]})
        self.assertEqual(plane["items"][0]["id"], added[1])
        self.assertNotEqual(plane["items"][1]["id"], added[1])
        plane = self.store.delete_item("w", added[1])
        self.assertEqual(len(plane["items"]), 1)
        hist = self.store.history("w")
        self.assertEqual(hist[0]["rev"], plane["rev"])
        restored = self.store.restore("w", rev_two)
        self.assertEqual([i["id"] for i in restored["items"]], added)
        self.assertEqual(restored["rev"], plane["rev"] + 1)
        with self.assertRaises(PlaneError):
            self.store.restore("w", 999)

    def test_guide_upload_replace_delete(self):
        self.store.create({"id": "w", "name": "Wall", "width": 200, "height": 100})
        with self.assertRaises(PlaneError):
            self.store.patch("w", {"guide": {"opacity": 0.3}})  # no image yet
        plane = self.store.put_guide("w", PNG_1x1)
        g = plane["guide"]
        self.assertEqual((g["file"], g["pixel_width"], g["width"], g["aspect"]), ("w.png", 640, 200, 0.75))
        self.assertEqual(self.store.get_guide("w"), (PNG_1x1, "image/png"))
        plane = self.store.patch("w", {"guide": {"x": 5, "rotation": 2, "opacity": 0.3, "locked": True}})
        self.assertEqual((plane["guide"]["x"], plane["guide"]["locked"], plane["guide"]["file"]), (5, True, "w.png"))
        with self.assertRaises(PlaneError):
            self.store.patch("w", {"guide": {"opacity": 2}})
        self.store.delete_guide("w")
        self.assertFalse((self.path.with_suffix("") / "guides" / "w.png").exists())
        with self.assertRaises(PlaneError) as cm:
            self.store.get_guide("w")
        self.assertEqual(cm.exception.status, 404)

    def test_guide_corners_round_trip_clear_and_restore(self):
        self.store.create({"id": "w", "name": "Wall", "width": 200, "height": 100})
        self.store.put_guide("w", PNG_1x1)
        corners = [[0, 0], [210.5, -4], [195, 160], [3.25, 150.0004]]
        plane = self.store.patch("w", {"guide": {"corners": corners, "opacity": 0.5}})
        self.assertEqual(plane["guide"]["corners"], [[0, 0], [210.5, -4], [195, 160], [3.25, 150.0]])
        self.assertEqual((plane["guide"]["width"], plane["guide"]["opacity"]), (200, 0.5))  # other fields kept
        warped_rev = plane["rev"]
        self.assertEqual(self.store.get("w")["guide"]["corners"][1], [210.5, -4])  # persisted
        for bad in ([[0, 0], [1, 1], [2, 2]], [[0, 0], [1, 1], [2, 2], [3, "x"]], [[0, 0], [1, 1], [2, 2], [3]],
                    [[0, 0], [1, 1], [2, 2], [float("inf"), 0]], "corners", [[0, 0], [1, 1], [2, 2], [True, 0]]):
            with self.assertRaises(PlaneError, msg=repr(bad)):
                self.store.patch("w", {"guide": {"corners": bad}})
        plane = self.store.patch("w", {"guide": {"corners": None}})  # Reset perspective
        self.assertNotIn("corners", plane["guide"])
        self.assertEqual(plane["guide"]["file"], "w.png")
        # Restoring the warped revision brings the corners back; restoring a plain one drops them again.
        self.assertEqual(self.store.restore("w", warped_rev)["guide"]["corners"][2], [195, 160])
        self.assertNotIn("corners", self.store.restore("w", warped_rev + 1)["guide"])


class TestPlanePattern(unittest.TestCase):
    def test_plane_only_pattern_compiles_but_not_on_a_channel(self):
        pat = Pattern(XY)
        self.assertTrue(pat.has_plane)
        with self.assertRaises(PatternError):
            pat.render(3, 0.0)
        with self.assertRaises(PatternError):
            Pattern("x = 1")  # neither pixel nor plane

    def test_render_plane(self):
        pat = Pattern("function plane(x, y, t, p, n) return x, y, p.width / 1000 end")
        pat.set_plane_coords("k", [0.5, None, 1.0], [0.25, None, 0.0])
        self.assertEqual(pat.render_plane("k", 3, 0.0, width=255).hex(), "804041" "000000" "ff0041")
        # reversed: physical LED 0 shows n = 2; unmapped LEDs dim red when asked
        self.assertEqual(pat.render_plane("k", 3, 0.0, reversed=True, width=255, unmapped=0.2).hex(),
                         "ff0041" "330000" "804041")
        self.assertEqual(pat.render_plane("missing", 2, 0.0), bytes(6))

    def test_pixel_pattern_plays_on_mapped_leds(self):
        pat = Pattern(RED)
        pat.set_plane_coords("k", [0.1, None], [0.1, None])
        self.assertEqual(pat.render_plane("k", 2, 0.0, rgbw=True).hex(), "ff000000" "00000000")


class TestOverlays(RunsTest):
    """Board 'a' has 3 RGB channels of 270 LEDs; a/2 is reversed."""

    def coords(self, target="a/1", mapped=((0, 0.0, 1.0), (5, 1.0, 0.0))):
        xs, ys = [None] * 270, [None] * 270
        for n, x, y in mapped:
            xs[n], ys[n] = x, y
        return {Target.parse(target): (xs, ys)}

    def test_test_borrows_channel_and_gives_it_back_untouched(self):
        run = self.runs.start(["a/1", "a/3"], source=RED, scene="party")
        test = self.runs.start_plane_test("door", self.coords(), 100, 50, source=XY)
        self.loop.step()
        frame = payloads(self.tx.sent)
        self.assertEqual(frame[:3], bytes([0, 255, 0]))  # LED 0 at x 0, y 1
        self.assertEqual(frame[15:18], bytes([255, 0, 0]))  # LED 5 at x 1, y 0
        self.assertEqual(frame[3:6], bytes(3))  # unmapped: dark
        self.assertEqual(frame[540 * 3:540 * 3 + 3], bytes([255, 0, 0]))  # a/3 still plays its run
        self.assertEqual(self.runs.runs(), [run])  # the run was never stopped
        self.runs.stop_plane_test("door")
        self.tx.clear()
        self.loop.step()
        self.assertEqual(payloads(self.tx.sent)[:6], bytes([255, 0, 0, 255, 0, 0]))
        self.assertEqual((run.id, run.scene, [str(t) for t in run.targets]), (run.id, "party", ["a/1", "a/3"]))
        state = json.loads((self.dir / "state.json").read_text())
        self.assertEqual(len(state["runs"]), 1)  # tests are never saved as runs
        self.assertIsNotNone(test.id)

    def test_reversed_channel_and_brightness(self):
        self.runs.set_brightness(["a/2"], 0.5)
        self.runs.start_plane_test("p", self.coords("a/2", ((0, 1.0, 0.0),)), 1, 1, source=XY)
        self.loop.step()
        ch2 = payloads(self.tx.sent)[270 * 3:540 * 3]
        self.assertEqual(ch2[-3:], bytes([128, 0, 0]))  # n = 0 sits at the physical end, at half brightness

    def test_new_run_or_stop_takes_channels_back(self):
        coords = {**self.coords("a/1"), **self.coords("a/2")}
        self.runs.start_plane_test("p", coords, 1, 1, source=XY)
        self.runs.start(["a/1"], source=RED)
        test = self.runs.plane_test("p")
        self.assertEqual([str(t) for t in test.targets], ["a/2"])
        self.runs.stop_targets(["a/2"])
        self.assertIsNone(self.runs.plane_test("p"))
        self.runs.start_plane_test("p", coords, 1, 1, source=XY)
        self.runs.stop_all()
        self.assertEqual(self.runs.overlays(), [])

    def test_conflicts_and_replace(self):
        self.runs.start_plane_test("p", self.coords("a/1"), 1, 1, source=XY)
        with self.assertRaises(OverlayConflict):
            self.runs.start_plane_test("q", self.coords("a/1"), 1, 1, source=XY)
        self.runs.start_plane_test("q", self.coords("a/3"), 1, 1, source=XY)
        again = self.runs.start_plane_test("p", self.coords("a/1"), 1, 1, source=RED)  # same plane: replaces
        self.assertEqual([o.id for o in self.runs.overlays() if o.plane == "p"], [again.id])
        with self.assertRaises(ValueError):
            self.runs.start_plane_test("r", {}, 1, 1, source=XY)

    def test_heartbeat_expiry(self):
        test = self.runs.start_plane_test("p", self.coords(), 1, 1, source=XY)
        self.assertIn(Target("a", 0), self.runs.overlay_assignments())
        test.last_beat -= TEST_IDLE_SECONDS + 1
        self.assertEqual(self.runs.overlay_assignments(), {})
        self.assertIsNone(self.runs.plane_test("p"))

    def test_highlight_shows_over_test_then_expires(self):
        self.runs.start_plane_test("p", self.coords(), 1, 1, source=XY)
        hl = self.runs.highlight("p", {Target("a", 0): {3}, Target("a", 1): {0}}, (255, 255, 255), 5)
        self.loop.step()
        frame = payloads(self.tx.sent)
        self.assertEqual(frame[:3], bytes(3))  # the test's LED 0 is hidden while the highlight shows
        self.assertEqual(frame[9:12], bytes([255, 255, 255]))
        self.assertEqual(frame[540 * 3 - 3:540 * 3], bytes([255, 255, 255]))  # a/2 reversed: n 0 at the end
        hl.until = time.monotonic() - 1
        self.tx.clear()
        self.loop.step()
        self.assertEqual(payloads(self.tx.sent)[:3], bytes([0, 255, 0]))  # back to the test

    def test_highlight_with_a_color_per_led(self):
        self.runs.highlight("p", {Target("a", 0): {0: (255, 0, 0), 2: (0, 0, 255)}}, (255, 255, 255), 5)
        self.loop.step()
        frame = payloads(self.tx.sent)
        self.assertEqual(frame[:9], bytes([255, 0, 0, 0, 0, 0, 0, 0, 255]))

    def test_overlay_skips_channel_without_length(self):
        import dataclasses
        board = self.registry.get("a").controller
        board.channels = [dataclasses.replace(board.channels[0], length=0), *board.channels[1:]]
        self.runs.highlight("p", {Target("a", 0): {1}, Target("a", 2): {0}}, (255, 0, 0), 5)
        self.loop.step()  # must not raise
        self.assertEqual(payloads(self.tx.sent)[540 * 3:540 * 3 + 3], bytes([255, 0, 0]))

    def test_pattern_error_keeps_last_frame(self):
        src = "function plane(x, y, t, p) if t > 100 then error('boom') end return 1, 0, 0 end"
        test = self.runs.start_plane_test("p", self.coords(), 1, 1, source=src)
        self.loop.step(now=50)
        self.tx.clear()
        self.loop.step(now=200)
        self.assertEqual(payloads(self.tx.sent)[:3], bytes([255, 0, 0]))
        self.assertIn("boom", test.error["message"])


class PlanesApiTest(RunsTest):
    def setUp(self):
        super().setUp()
        self.app = Lightd(self.registry.store, self.registry, self.lib, self.runs, self.loop,
                          planes=PlaneStore(self.dir / "planes.json"))
        self.server = ApiServer(self.app, "127.0.0.1", 0)
        self.server.start()

    def tearDown(self):
        self.server.stop()
        super().tearDown()

    def call(self, method, path, body=None, raw=None, ctype="application/json"):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(f"http://127.0.0.1:{self.server.port}{path}", method=method, data=data,
                                     headers={"Content-Type": ctype})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                payload = resp.read()
                ct = resp.headers.get("Content-Type")
                return resp.status, json.loads(payload) if ct == "application/json" else (payload if ct.startswith("image") else payload.decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def make(self):
        status, plane = self.call("POST", "/api/planes", {"name": "Door", "width": 100, "height": 50})
        self.assertEqual(status, 200, plane)
        status, plane = self.call("POST", "/api/planes/door/items", {"items": [
            {"kind": "run", "target": "a/1", "count": 2, "points": [[0, 0], [100, 50]], "layout": "fit"},
            {"kind": "led", "target": "a/3", "index": 4, "x": 50, "y": 25},
        ]})
        self.assertEqual(status, 200, plane)
        return plane



class TestPlanesApi(PlanesApiTest):
    def test_crud_map_and_conflict(self):
        plane = self.make()
        self.assertEqual(len(plane["added"]), 2)
        status, res = self.call("GET", "/api/planes")
        self.assertEqual(res["planes"][0]["leds"], 3)
        self.assertEqual(res["planes"][0]["coverage"]["a/1"], {"mapped": 2, "total": 270})
        status, res = self.call("GET", "/api/planes/door/map")
        self.assertEqual([(d["target"], d["index"], d["x"]) for d in res["leds"]],
                         [("a/1", 0, 0.0), ("a/1", 1, 100.0), ("a/3", 4, 50.0)])
        status, csv = self.call("GET", "/api/planes/door/map?format=csv")
        self.assertTrue(csv.startswith("target,index,x,y,item\na/1,0,0.0,0.0,"))
        status, res = self.call("PATCH", "/api/planes/door", {"name": "Garage", "rev": 0})
        self.assertEqual((status, res["rev"]), (409, plane["rev"]))
        status, res = self.call("PUT", "/api/planes/door/items", {"items": plane["items"][:1], "rev": plane["rev"]})
        self.assertEqual((status, len(res["items"])), (200, 1))
        item = res["items"][0]["id"]
        status, res = self.call("PATCH", f"/api/planes/door/items/{item}", {"count": 3})
        self.assertEqual(res["items"][0]["count"], 3)
        status, res = self.call("POST", "/api/planes/door/items", {"kind": "led", "target": "nope/1", "index": 0, "x": 1, "y": 1})
        status, res = self.call("GET", "/api/planes/door?map=1")
        self.assertEqual([w["type"] for w in res["map"]["warnings"]], ["unknown_target"])
        status, res = self.call("GET", "/api/planes/door/history")
        self.assertGreaterEqual(len(res["history"]), 4)
        status, res = self.call("POST", f"/api/planes/door/history/{plane['rev']}/restore")
        self.assertEqual(len(res["items"]), 2)
        self.assertEqual(self.call("GET", "/api/planes/nope")[0], 404)
        self.assertEqual(self.call("DELETE", "/api/planes/door")[0], 200)
        self.assertEqual(self.call("GET", "/api/planes")[1]["planes"], [])

    def test_guide_round_trip(self):
        self.make()
        status, res = self.call("PUT", "/api/planes/door/guide", raw=PNG_1x1, ctype="image/png")
        self.assertEqual((status, res["guide"]["pixel_width"]), (200, 640))
        status, data = self.call("GET", "/api/planes/door/guide")
        self.assertEqual((status, data), (200, PNG_1x1))
        status, res = self.call("PUT", "/api/planes/door/guide", raw=b"not an image", ctype="image/png")
        self.assertEqual(status, 415)
        status, res = self.call("PATCH", "/api/planes/door", {"guide": {"opacity": 0.25}})
        self.assertEqual(res["guide"]["opacity"], 0.25)
        self.assertEqual(self.call("DELETE", "/api/planes/door/guide")[0], 200)

    def test_test_lifecycle_through_api(self):
        self.make()
        run = self.runs.start(["a/1"], source=RED, scene="party")
        status, res = self.call("POST", "/api/planes/door/test", {"source": XY})
        self.assertEqual((status, res["kind"], res["targets"]), (200, "plane-test", ["a/1", "a/3"]))
        status, res = self.call("GET", "/api/runs")
        self.assertEqual(([r["id"] for r in res["runs"]], [o["plane"] for o in res["overlays"]]), ([run.id], ["door"]))
        self.assertEqual(self.call("GET", "/api/status")[1]["overlays"], 1)
        self.assertEqual(self.call("PATCH", "/api/planes/door/test", {"params": {"k": 1}})[1]["params"], {"k": 1})
        self.assertEqual(self.call("POST", "/api/planes/door/test/heartbeat")[0], 200)
        # Editing the plane re-maps the running test
        plane = self.call("GET", "/api/planes/door")[1]
        self.assertEqual(plane["test"]["plane"], "door")
        self.call("PUT", "/api/planes/door/items", {"items": plane["items"][:1]})
        self.assertEqual(self.call("GET", "/api/planes/door/test")[1]["test"]["targets"], ["a/1"])
        # A second plane on the same channel is refused
        self.call("POST", "/api/planes", {"id": "other", "name": "Other"})
        self.call("POST", "/api/planes/other/items", {"kind": "led", "target": "a/1", "index": 9, "x": 1, "y": 1})
        status, res = self.call("POST", "/api/planes/other/test", {"source": XY})
        self.assertEqual(status, 409, res)
        self.assertIn("door", res["message"])
        status, res = self.call("DELETE", "/api/planes/door/test")
        self.assertEqual((status, res["running"]), (200, False))
        self.assertEqual(self.call("DELETE", "/api/planes/door/test")[0], 404)
        self.assertEqual([r.id for r in self.runs.runs()], [run.id])
        status, res = self.call("POST", "/api/planes/door/test", {"source": "x = = 1"})
        self.assertEqual(status, 400)
        self.assertIn("line", res)

    def test_highlight(self):
        plane = self.make()
        status, res = self.call("POST", "/api/planes/door/highlight", {"items": [plane["added"][1]], "color": "#00ff00"})
        self.assertEqual((status, res["leds"], res["color"]), (200, 1, "#00ff00"))
        status, res = self.call("POST", "/api/planes/door/highlight", {"leds": [["a/2", 0], ["a/2", 1]], "seconds": 1})
        self.assertEqual(res["leds"], 2)
        status, res = self.call("POST", "/api/planes/door/highlight",
                                {"leds": [["a/2", 0, "#ff0000"], ["a/2", 1, "#0000ff"], ["a/2", 2]], "seconds": 1})
        self.assertEqual((status, res["leds"]), (200, 3))
        hl = next(o for o in self.runs.overlays() if o.kind == "highlight")
        self.assertEqual(hl.leds[Target("a", 1)], {0: (255, 0, 0), 1: (0, 0, 255), 2: (255, 255, 255)})
        for bad in ([["a/2", 0, "red"]], [["a/2"]], [["nope", 0]], ["a/2"]):
            self.assertEqual(self.call("POST", "/api/planes/door/highlight", {"leds": bad})[0], 400, bad)
        self.assertEqual(self.call("POST", "/api/planes/door/highlight", {"color": "red"})[0], 400)
        self.assertEqual(self.call("POST", "/api/planes/door/highlight", {"seconds": 99})[0], 400)
        self.assertEqual(self.call("DELETE", "/api/planes/door/highlight")[1]["stopped"], True)

    def test_deleting_plane_ends_its_test(self):
        self.make()
        self.call("POST", "/api/planes/door/test", {"source": XY})
        self.call("DELETE", "/api/planes/door")
        self.assertEqual(self.runs.overlays(), [])


PLANE_ONLY = "params = { level = 1 }\nfunction plane(x, y, t, p, n) return 0, 0, p.level end"  # blue on mapped LEDs


class TestPlaneRuns(RunsTest):
    """Plane runs: per-LED compositing over strip runs, persistence, stop, superseded."""

    coords = TestOverlays.coords

    def test_plane_takes_only_its_mapped_leds(self):
        self.runs.start(["a/1"], source=RED)
        self.runs.start_plane_run("door", self.coords(), 100, 50, source=PLANE_ONLY)
        self.loop.step()
        frame = payloads(self.tx.sent)
        self.assertEqual(frame[:3], bytes([0, 0, 255]))  # LED 0: the plane
        self.assertEqual(frame[3:6], bytes([255, 0, 0]))  # LED 1: still the strip run
        self.assertEqual(frame[15:18], bytes([0, 0, 255]))  # LED 5: the plane
        self.assertEqual(self.runs.superseded(), {"a/1": 2})
        # a channel with no strip run: unmapped LEDs are dark
        self.runs.start_plane_run("door", self.coords("a/3"), 100, 50, source=PLANE_ONLY)
        self.tx.clear()
        self.loop.step()
        frame = payloads(self.tx.sent)
        self.assertEqual(frame[540 * 3:540 * 3 + 6], bytes([0, 0, 255, 0, 0, 0]))
        self.assertEqual(frame[:6], bytes([255, 0, 0, 255, 0, 0]))  # replaced on a/1: the strip run has it all back
        self.assertEqual(self.runs.superseded(), {})

    def test_reversed_channel_brightness_and_overlays_on_top(self):
        self.runs.start(["a/2"], source=RED)
        self.runs.set_brightness(["a/2"], 0.5)
        pr = self.runs.start_plane_run("p", self.coords("a/2", ((0, 0.5, 0.5),)), 1, 1, source=PLANE_ONLY, brightness=0.2)
        self.loop.step()
        ch2 = payloads(self.tx.sent)[270 * 3:540 * 3]
        self.assertEqual(ch2[-3:], bytes([0, 0, 51]))  # n 0 at the physical end, plane brightness 0.2
        self.assertEqual(ch2[:3], bytes([128, 0, 0]))  # the strip run at the channel's 0.5
        self.runs.start_plane_test("p", self.coords("a/2", ((0, 1.0, 0.0),)), 1, 1, source=XY)
        self.tx.clear()
        self.loop.step()
        self.assertEqual(payloads(self.tx.sent)[540 * 3 - 3:540 * 3], bytes([128, 0, 0]))  # the test shows over it
        self.runs.stop_plane_test("p")
        self.assertIs(self.runs.plane_run("p"), pr)  # tests don't touch plane runs

    def test_needs_plane_function(self):
        with self.assertRaisesRegex(ValueError, "no plane"):
            self.runs.start_plane_run("p", self.coords(), 1, 1, source=RED)

    def test_strip_runs_dont_stop_it_but_stop_and_blackout_do(self):
        coords = {**self.coords("a/1"), **self.coords("a/3")}
        pr = self.runs.start_plane_run("p", coords, 1, 1, source=PLANE_ONLY)
        self.runs.start(["a/1"], source=RED)
        self.assertEqual([str(t) for t in pr.targets], ["a/1", "a/3"])
        self.assertEqual(self.runs.stop_targets(["a/3"]), ["a/3"])
        self.assertEqual([str(t) for t in pr.targets], ["a/1"])
        self.runs.update_plane_coords("p", coords, 1, 1)  # the plane changed: a/3 stays out
        self.assertEqual([str(t) for t in pr.targets], ["a/1"])
        self.runs.stop_all()
        self.assertEqual(self.runs.plane_runs(), [])

    def test_persisted_and_restored_without_positions_until_synced(self):
        pr = self.runs.start_plane_run("door", self.coords(), 100, 50, source=PLANE_ONLY, params={"level": 0.5},
                                       brightness=0.8)
        self.runs.update(pr.id, {"level": 0.25})
        state = json.loads((self.dir / "state.json").read_text())
        self.assertEqual(state["plane_runs"][0]["plane"], "door")
        restored = RunManager(self.lib, self.dir / "state.json")
        self.assertEqual(restored.restore(), [])
        (r,) = restored.plane_runs()
        self.assertEqual((r.plane, r.values, r.brightness, r.targets), ("door", {"level": 0.25}, 0.8, []))
        restored.update_plane_coords("door", self.coords(), 100, 50)
        self.assertEqual([str(t) for t in r.targets], ["a/1"])


class TestPlaneRunsApi(PlanesApiTest):
    def test_plane_run_lifecycle(self):
        self.make()
        strip = self.runs.start(["a/1"], source=RED)
        status, res = self.call("POST", "/api/runs", {"plane": "door", "source": PLANE_ONLY, "brightness": 0.5})
        self.assertEqual((status, res["kind"], res["targets"], res["brightness"]), (200, "plane-run", ["a/1", "a/3"], 0.5))
        self.assertEqual(res["superseded"], {"a/1": 2})
        rid = res["id"]
        status, res = self.call("GET", "/api/runs")
        self.assertEqual(([r["id"] for r in res["runs"]], [r["id"] for r in res["plane_runs"]]), ([strip.id], [rid]))
        self.assertEqual(res["superseded"], {"a/1": 2})
        self.assertEqual(self.call("GET", "/api/status")[1]["plane_runs"], 1)
        self.assertEqual(self.call("PATCH", f"/api/runs/{rid}", {"params": {"level": 0.3}})[1]["params"], {"level": 0.3})
        self.assertEqual(self.call("GET", "/api/planes/door")[1]["run"]["id"], rid)
        self.assertEqual(self.call("GET", "/api/planes")[1]["planes"][0]["playing"], "editor code")
        # editing the plane moves the run's LEDs along
        plane = self.call("GET", "/api/planes/door")[1]
        self.call("PUT", "/api/planes/door/items", {"items": plane["items"][:1]})
        self.assertEqual(self.call("GET", f"/api/runs/{rid}")[1]["targets"], ["a/1"])
        # errors
        self.assertEqual(self.call("POST", "/api/runs", {"plane": "door", "source": RED})[0], 400)  # no plane()
        self.assertEqual(self.call("POST", "/api/runs", {"plane": "nope", "source": PLANE_ONLY})[0], 404)
        self.assertEqual(self.call("POST", "/api/runs", {"plane": "door", "targets": ["a/1"], "source": PLANE_ONLY})[0], 400)
        self.assertEqual(self.call("DELETE", f"/api/runs/{rid}")[0], 200)
        self.assertEqual(self.runs.plane_runs(), [])
        # deleting the plane stops its run; blackout does too
        self.call("POST", "/api/runs", {"plane": "door", "source": PLANE_ONLY})
        self.call("DELETE", "/api/planes/door")
        self.assertEqual(self.runs.plane_runs(), [])

    def test_restored_plane_run_gets_positions_on_the_first_frame(self):
        self.make()
        self.call("POST", "/api/runs", {"plane": "door", "source": PLANE_ONLY})
        runs = RunManager(self.lib, self.dir / "state.json")
        runs.restore()
        from lightd.loop import RenderLoop
        loop = RenderLoop(self.registry, runs)
        Lightd(self.registry.store, self.registry, self.lib, runs, loop, planes=self.app.planes)
        self.assertEqual(runs.plane_runs()[0].targets, [])
        self.tx.clear()
        loop.step()
        self.assertEqual([str(t) for t in runs.plane_runs()[0].targets], ["a/1", "a/3"])
        self.assertEqual(payloads(self.tx.sent)[:3], bytes([0, 0, 255]))

    def test_library_kind_and_shader_import(self):
        self.lib.save("strip-only", RED)
        self.lib.save("plane-only", PLANE_ONLY)
        self.lib.save("both-ways", PLANE_ONLY + "\nfunction pixel(n, t, p) return 1, 1, 1 end")
        kinds = {p["name"]: p["kind"] for p in self.call("GET", "/api/patterns")[1]["patterns"]}
        self.assertEqual((kinds["strip-only"], kinds["plane-only"], kinds["both-ways"], kinds["solid"]),
                         ("strip", "plane", "both", "strip"))
        self.assertEqual(self.call("GET", "/api/patterns/plane-only")[1]["kind"], "plane")
        # one-time move of plane shaders into the library, under a free name from the first comment line
        shader = "-- Diagonal rainbow bands\nfunction plane(x, y, t, p, n) return x, y, 0 end"
        self.call("POST", "/api/planes", {"name": "Door", "shader": {"source": shader, "params": {}}})
        self.call("POST", "/api/planes", {"name": "Wall", "shader": {"source": RED, "params": {}}})  # no plane(): skipped
        self.lib.save("diagonal-rainbow", RED)  # taken: suffix
        self.assertEqual(self.app.import_plane_shaders(), ["diagonal-rainbow-2"])
        self.assertEqual(self.lib.source("diagonal-rainbow-2"), shader)
        self.assertEqual(self.app.import_plane_shaders(), [])  # idempotent
        self.assertEqual(self.app.planes.get("door")["shader"]["source"], shader)  # the scratch copy stays


class TestPlaneScenes(PlanesApiTest):
    def setUp(self):
        super().setUp()
        self.make()
        self.lib.save("blue-plane", PLANE_ONLY)

    def test_plane_entries_validate_warn_and_activate(self):
        entries = [{"plane": "door", "pattern": "blue-plane", "params": {"level": 0.5}, "brightness": 0.5},
                   {"targets": ["a/1"], "pattern": "solid"}]
        status, res = self.call("PUT", "/api/scenes/wall", {"entries": entries})
        self.assertEqual(status, 200, res)
        self.assertEqual(res["entries"][0], {"plane": "door", "pattern": "blue-plane", "params": {"level": 0.5},
                                             "brightness": 0.5})
        self.assertEqual(len(res["warnings"]), 1)
        self.assertIn("a/1", res["warnings"][0])
        for bad, msg in (
            ([{"plane": "nope", "pattern": "blue-plane"}], "no plane"),
            ([{"plane": "door", "pattern": "solid"}], "no plane\\(\\) function"),
            ([{"plane": "door", "pattern": "blue-plane"}, {"plane": "door", "pattern": "blue-plane"}], "entries 1 and 2"),
            ([{"plane": "door", "targets": ["a/1"], "pattern": "blue-plane"}], "not both"),
        ):
            status, res = self.call("PUT", "/api/scenes/bad", {"entries": bad})
            self.assertEqual(status, 400)
            self.assertRegex(res["message"], msg)
        status, res = self.call("POST", "/api/scenes/wall/activate")
        self.assertEqual((status, res["errors"]), (200, []))
        (pr,) = self.runs.plane_runs()
        self.assertEqual((pr.plane, pr.scene, pr.values, pr.brightness), ("door", "wall", {"level": 0.5}, 0.5))
        scene = self.call("GET", "/api/scenes/wall")[1]
        self.assertTrue(scene["active"])
        self.runs.stop_plane_run("door")
        self.assertFalse(self.call("GET", "/api/scenes/wall")[1]["active"])

    def test_activate_stops_plane_runs_on_its_channels(self):
        self.call("PUT", "/api/scenes/strips", {"entries": [{"targets": ["a/3"], "pattern": "solid"}]})
        self.call("PUT", "/api/scenes/elsewhere", {"entries": [{"targets": ["a/2"], "pattern": "solid"}]})
        self.call("POST", "/api/runs", {"plane": "door", "pattern": "blue-plane"})
        self.call("POST", "/api/scenes/elsewhere/activate")
        self.assertEqual(len(self.runs.plane_runs()), 1)  # a/2 isn't one of door's channels: left alone
        self.call("POST", "/api/scenes/strips/activate")
        self.assertEqual(self.runs.plane_runs(), [])  # a/3 is: the scene looks as saved

    def test_deleted_plane_is_skipped_on_activate(self):
        self.call("PUT", "/api/scenes/wall", {"entries": [{"plane": "door", "pattern": "blue-plane"},
                                                          {"targets": ["a/2"], "pattern": "solid"}]})
        self.call("DELETE", "/api/planes/door")
        status, res = self.call("POST", "/api/scenes/wall/activate")
        self.assertEqual(status, 200)
        self.assertEqual(len(res["errors"]), 1)
        self.assertIn("door", res["errors"][0])


if __name__ == "__main__":
    unittest.main()


class EditorExamplesTest(unittest.TestCase):
    """Every shader in the planes editor's example menu compiles and renders in the real engine."""

    def test_examples_render(self):
        import pathlib
        import re
        js = (pathlib.Path(__file__).resolve().parents[1] / "src/wled_sequencer/static/js/planes.js").read_text()
        block = js[js.index("const EXAMPLES = {"):]
        block = block[: block.index("\n};\n")]
        examples = dict(re.findall(r'^  "([^"]+)": `(.*?)`,?$', block, re.S | re.M))
        self.assertIn("diagonal rainbow", examples)
        self.assertGreaterEqual(len(examples), 7)
        xs = [i / 9 for i in range(10)]
        for name, source in examples.items():
            with self.subTest(example=name):
                pat = Pattern(source.replace("\\`", "`"))
                pat.set_plane_coords("k", xs, xs[::-1])
                frames = {pat.render_plane("k", 10, t, width=600.0, height=300.0) for t in (0.0, 1.3)}
                self.assertTrue(all(len(f) == 30 for f in frames))
