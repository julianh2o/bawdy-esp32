// Tests for the /planes editor's geometry (must match lightd's planes.py): node --test tests/js/
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  bounds, expandItem, explode, fitCount, nearestSegment, nextIndex, pathLength, pointAt, resolveItems, rotate, scale,
  translate,
} from "../../src/wled_sequencer/static/js/plane-geom.js";

const run = (o = {}) => ({ id: "r", kind: "run", target: "a/1", start: 0, count: 3, points: [[0, 0], [10, 0]],
                           layout: "fit", spacing: 1, offset: 0, reverse: false, ...o });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("fit spreads LEDs end to end", () => {
  assert.deepEqual(expandItem(run()).leds.map((l) => [l.index, l.x, l.y]), [[0, 0, 0], [1, 5, 0], [2, 10, 0]]);
});

test("spacing follows corners, like planes.py", () => {
  const { leds, overflow } = expandItem(run({ layout: "spacing", spacing: 4, count: 5, points: [[0, 0], [10, 0], [10, 10]] }));
  assert.deepEqual(leds.map((l) => [l.x, l.y]), [[0, 0], [4, 0], [8, 0], [10, 2], [10, 6]]);
  assert.equal(overflow, false);
});

test("spacing overflow clamps onto the last point", () => {
  const { leds, overflow } = expandItem(run({ layout: "spacing", spacing: 4, count: 4, offset: 1 }));
  assert.equal(overflow, true);
  assert.deepEqual(leds.map((l) => l.x), [1, 5, 9, 10]);
});

test("reverse puts the start index at the end of the path", () => {
  assert.deepEqual(expandItem(run({ start: 10, reverse: true })).leds.map((l) => [l.index, l.x]), [[12, 0], [11, 5], [10, 10]]);
});

test("path helpers", () => {
  assert.equal(pathLength([[0, 0], [3, 4], [3, 10]]), 11);
  assert.deepEqual(pointAt([[0, 0], [10, 0]], 25), [10, 0]);
  assert.equal(fitCount(10, 4), 3);
  assert.equal(fitCount(10, 4, 1), 3);
  assert.equal(fitCount(0.5, 4), 1);
  assert.deepEqual(nearestSegment([[0, 0], [10, 0], [10, 10]], [9, 6]), { index: 1, d: 1 });
});

test("resolve: later items win and overlaps are reported", () => {
  const items = [run(), { id: "l", kind: "led", target: "a/1", index: 2, x: 50, y: 5 }, { id: "h", kind: "led", target: "a/1", index: 0, x: 1, y: 1, hidden: true }];
  const { leds, overlaps } = resolveItems(items);
  assert.equal(leds.size, 3);
  assert.equal(leds.get("a/1#2").item, "l");
  assert.deepEqual([...overlaps], ["a/1#2"]);
});

test("nextIndex is one past the highest mapped on that strip", () => {
  const items = [run({ start: 5 }), { id: "l", kind: "led", target: "a/2", index: 40, x: 0, y: 0 }];
  assert.equal(nextIndex(items, "a/1"), 8);
  assert.equal(nextIndex(items, "a/2"), 41);
  assert.equal(nextIndex(items, "a/3"), 0);
});

test("transforms move points, not spacing", () => {
  const r = run({ layout: "spacing", spacing: 2 });
  assert.deepEqual(translate(r, 1, 2).points, [[1, 2], [11, 2]]);
  const rot = rotate(r, 0, 0, Math.PI / 2).points;
  near(rot[1][0], 0);
  near(rot[1][1], 10);
  const sc = scale(r, 5, 0, 2);
  assert.deepEqual(sc.points, [[-5, 0], [15, 0]]);
  assert.equal(sc.spacing, 2);
  const led = translate({ kind: "led", x: 1, y: 1 }, 0.5, -1);
  assert.deepEqual([led.x, led.y], [1.5, 0]);
  assert.deepEqual(bounds([r, led]), { x0: 0, y0: 0, x1: 10, y1: 0, cx: 5, cy: 0 });
});

test("explode turns a run into its LEDs", () => {
  let n = 0;
  const leds = explode(run({ start: 7 }), () => `n${n++}`);
  assert.deepEqual(leds.map((l) => [l.id, l.kind, l.index, l.x]), [["n0", "led", 7, 0], ["n1", "led", 8, 5], ["n2", "led", 9, 10]]);
});
