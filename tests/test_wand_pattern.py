"""Tests for the built-in ``wand`` pattern (patterns/wand.lua), driven through lightd's Lua runtime."""

import time
import unittest
from pathlib import Path

from lightd.lua import Pattern

REPO = Path(__file__).resolve().parent.parent
SOURCE = (REPO / "patterns" / "wand.lua").read_text(encoding="utf-8")
COUNT = 100
T0 = 1_760_000_000.0


def wave(**kw):
    w = {"t0": T0, "dir": 1, "speed": 1.0, "hue": 0.0, "chaos": 0.0, "seed": 7}
    w.update(kw)
    return w


def levels(data: bytes) -> list[int]:
    """Brightest channel of each pixel."""
    return [max(data[i:i + 3]) for i in range(0, len(data), 3)]


class TestWandPattern(unittest.TestCase):
    def pattern(self, waves=None, flips=None, version=1):
        p = Pattern(SOURCE)
        values = {}
        if waves is not None:
            values["wand.waves"] = waves
        if flips is not None:
            values["wand.flips"] = flips
        p.set_api_values(values, version)
        return p

    def head(self, data: bytes) -> int:
        lv = levels(data)
        return lv.index(max(lv))

    def test_schema(self):
        p = Pattern(SOURCE)
        self.assertEqual(p.api_keys, {"waves": "wand.waves", "flips": "wand.flips"})
        self.assertEqual(p.schema["width"]["default"], 0.08)

    def test_no_waves_is_black(self):
        self.assertEqual(self.pattern().render(COUNT, T0), bytes(COUNT * 3))
        self.assertEqual(self.pattern([]).render(COUNT, T0 + 1), bytes(COUNT * 3))

    def test_right_wave_lights_low_indices_first_and_moves_up(self):
        p = self.pattern([wave(dir=1, speed=1.0)])
        early = p.render(COUNT, T0 + 0.1)
        later = p.render(COUNT, T0 + 0.5)
        self.assertLess(self.head(early), 20)
        self.assertGreater(self.head(later), self.head(early))
        self.assertAlmostEqual(self.head(later), 0.5 * (COUNT - 1), delta=3)
        self.assertEqual(max(levels(early)[40:]), 0)  # nothing ahead of the front
        self.assertGreater(max(levels(later)[30:50]), 0)  # tail behind it

    def test_left_wave_is_the_reverse(self):
        p = self.pattern([wave(dir=-1, speed=1.0)])
        early = p.render(COUNT, T0 + 0.1)
        later = p.render(COUNT, T0 + 0.5)
        self.assertGreater(self.head(early), 80)
        self.assertLess(self.head(later), self.head(early))
        self.assertEqual(max(levels(early)[:60]), 0)
        right = self.pattern([wave(dir=1, speed=1.0)]).render(COUNT, T0 + 0.3)
        left = p.render(COUNT, T0 + 0.3)
        self.assertEqual(levels(left), levels(right)[::-1])

    def test_speed_is_in_strip_lengths(self):
        """Short and long strips put the head at the same share of their length."""
        p = self.pattern([wave(speed=2.0)])
        self.assertAlmostEqual(self.head(p.render(COUNT, T0 + 0.25)) / (COUNT - 1), 0.5, delta=0.03)
        self.assertAlmostEqual(self.head(p.render(30, T0 + 0.25)) / 29, 0.5, delta=0.04)

    def test_wave_ends_after_leaving_the_strip(self):
        p = self.pattern([wave(speed=4.0)])
        self.assertEqual(p.render(COUNT, T0 + 1.0), bytes(COUNT * 3))
        self.assertEqual(p.render(COUNT, T0 - 0.5), bytes(COUNT * 3))  # not launched yet
        self.assertEqual(self.pattern([wave(speed=0.01)]).render(COUNT, T0 + 7), bytes(COUNT * 3))  # too old

    def test_flip_mirrors_per_strip(self):
        p = self.pattern([wave(dir=1)], flips=[False, True])
        plain = p.render(COUNT, T0 + 0.3, strip=0, strips=2)
        flipped = p.render(COUNT, T0 + 0.3, strip=1, strips=2)
        self.assertEqual(levels(flipped), levels(plain)[::-1])
        self.assertEqual(p.render(COUNT, T0 + 0.3, strip=5, strips=6), plain)  # no flag: not flipped

    def test_hue(self):
        red = self.pattern([wave(hue=0.0)]).render(COUNT, T0 + 0.3)
        i = self.head(red) * 3
        self.assertGreater(red[i], 240)
        self.assertEqual(red[i + 1:i + 3], bytes([0, 0]))
        blue = self.pattern([wave(hue=2 / 3)]).render(COUNT, T0 + 0.3)
        self.assertEqual(blue[i:i + 2], bytes([0, 0]))
        self.assertGreater(blue[i + 2], 240)

    def test_chaos_zero_is_deterministic_and_smooth(self):
        a = self.pattern([wave(seed=1)]).render(COUNT, T0 + 0.6)
        b = self.pattern([wave(seed=999)]).render(COUNT, T0 + 0.6)
        self.assertEqual(a, b)  # the seed only matters with chaos
        lv = levels(a)
        head = self.head(a)
        tail = lv[head - 25:head + 1]  # brightness rises steadily toward the head
        self.assertEqual(tail, sorted(tail))

    def test_chaos_adds_flicker_and_sparkles(self):
        calm = self.pattern([wave()]).render(COUNT, T0 + 0.6)
        wild = self.pattern([wave(chaos=1.0)]).render(COUNT, T0 + 0.6)
        self.assertNotEqual(calm, wild)
        lv = levels(wild)
        head = self.head(calm)
        tail = lv[head - 25:head - 3]
        self.assertNotEqual(tail, sorted(tail))  # no longer a smooth ramp

    def test_waves_add_up(self):
        both = self.pattern([wave(dir=1), wave(dir=-1, hue=2 / 3)]).render(COUNT, T0 + 0.2)
        lv = levels(both)
        self.assertGreater(max(lv[:30]), 0)
        self.assertGreater(max(lv[70:]), 0)

    def test_garbage_values_do_not_raise(self):
        for waves in ("nope", 5, [1, "x", None], [{"t0": "soon"}], [{"t0": T0, "speed": "fast", "dir": "left"}],
                      [{"t0": T0, "hue": None, "chaos": "lots", "seed": 1.5e30}], {"a": 1}, [[1, 2, 3]]):
            p = self.pattern(waves, flips="sideways")
            self.assertEqual(len(p.render(COUNT, T0 + 0.3)), COUNT * 3, waves)
        self.assertEqual(self.pattern("nope").render(COUNT, T0), bytes(COUNT * 3))

    def test_render_cost_with_eight_chaotic_waves(self):
        waves = [wave(t0=T0 + i * 0.05, dir=1 if i % 2 else -1, chaos=1.0, seed=i) for i in range(8)]
        p = self.pattern(waves)
        start = time.perf_counter()
        for _ in range(10):
            p.render(300, T0 + 0.5)
        per_frame_ms = (time.perf_counter() - start) * 100
        self.assertLess(per_frame_ms, 30)  # one 300-pixel strip, well inside a 33 ms frame


if __name__ == "__main__":
    unittest.main()
