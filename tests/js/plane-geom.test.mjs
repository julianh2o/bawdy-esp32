// Tests for the /planes editor's geometry (must match lightd's planes.py): node --test tests/js/
import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";

import {
  bounds, chordForLength, clampDraft, clearHandles, expandItem, explode, fitCount, fixedLength, flatten, insertPoint,
  nearestRunSegment, nearestSegment, nextIndex, pathLength, pointAt, resolveItems, ropeDrag, rotate, runLength, scale,
  segmentLengths, setHandle, setPathLength, smoothHandles, stretch, stretchXY, toFixedSpacing, translate,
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

// ---------- bezier runs ----------

const VECTORS = JSON.parse(readFileSync(new URL("../fixtures/plane_bezier_vectors.json", import.meta.url)));
const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} != ${b}`);

test("bezier vectors match planes.py (shared fixture)", () => {
  assert.ok(VECTORS.cases.length >= 3);
  for (const c of VECTORS.cases) {
    const { leds, overflow } = expandItem(c.item);
    assert.equal(overflow, c.expected.overflow, c.name);
    assert.equal(flatten(c.item.points, c.item.handles).length, c.expected.path_points, c.name);
    assert.equal(leds.length, c.expected.leds.length, c.name);
    leds.forEach((l, k) => {
      const [i, x, y] = c.expected.leds[k];
      assert.equal(l.index, i, c.name);
      close(l.x, x, 2e-3, c.name);
      close(l.y, y, 2e-3, c.name);
    });
  }
});

const curve = (o = {}) => run({ count: 20, points: [[0, 0], [100, 0], [200, 0]],
  handles: [{ in: null, out: [30, 40] }, { in: [-30, 40], out: [30, -40] }, { in: [-30, -40], out: null }], ...o });

test("transforms carry handles along", () => {
  const c = curve();
  assert.deepEqual(translate(c, 5, 5).handles, c.handles);
  const r = rotate(c, 0, 0, Math.PI / 2);
  close(r.handles[0].out[0], -40, 1e-9, "rotated x");
  close(r.handles[0].out[1], 30, 1e-9, "rotated y");
  assert.deepEqual(scale(c, 0, 0, 2).handles[1], { in: [-60, 80], out: [60, -80] });
  close(runLength(scale(c, 0, 0, 2)), 2 * runLength(c), 1, "scaled curve length");
  const b = bounds([c]);
  assert.ok(b.y1 > 10 && b.y0 < -10, "bounds follow the curve, not just the points");
});

test("stretch: LEDs and fit runs scale on one axis, fixed-spacing runs keep their shape and move", () => {
  const fit = run({ points: [[10, 0], [20, 10]] });
  assert.deepEqual(stretch(fit, "x", 0, 2).points, [[20, 0], [40, 10]]);
  assert.deepEqual(stretch(fit, "y", 10, 3).points, [[10, -20], [20, 10]]);
  const led = stretch({ kind: "led", x: 4, y: 7 }, "x", 2, 1.5);
  assert.deepEqual([led.x, led.y], [5, 7]);
  const fixed = run({ layout: "spacing", spacing: 2, points: [[10, 0], [20, 0]] });
  const moved = stretch(fixed, "x", 0, 2); // centre 15 -> 30, shape unchanged
  assert.deepEqual(moved.points, [[25, 0], [35, 0]]);
  assert.equal(moved.spacing, 2);
  const uni = stretchXY(curve(), [0, 0], 2, 2);
  assert.deepEqual(uni.handles[0].out, [60, 80]);
});

test("insertPoint splits a curve without changing its shape", () => {
  const c = curve();
  const before = runLength(c);
  const seg = nearestRunSegment(c, [50, 30]);
  assert.equal(seg.index, 0);
  const split = insertPoint(c, seg.index, [50, 30]);
  assert.equal(split.points.length, 4);
  assert.equal(split.handles.length, 4);
  close(runLength(split), before, 0.6, "length after split");
  const straight = insertPoint(run({ points: [[0, 0], [10, 0]] }), 0, [4, 3]);
  assert.deepEqual(straight.points, [[0, 0], [4, 0], [10, 0]]);
});

test("handles: smooth mirrors, corner breaks, clear drops", () => {
  let r = run({ points: [[0, 0], [10, 0], [20, 0]] });
  r = smoothHandles(r, 1);
  assert.deepEqual(r.handles[1], { in: [-3.333, 0], out: [3.333, 0] });
  r = setHandle(r, 1, "out", [10, 5]);
  assert.deepEqual(r.handles[1].out, [0, 5]);
  close(r.handles[1].in[1], -3.333, 1e-3, "mirrored in keeps its length");
  const corner = setHandle(r, 1, "out", [15, 0], { corner: true });
  assert.deepEqual(corner.handles[1].in, r.handles[1].in);
  assert.equal(clearHandles(corner, 1).handles, undefined);
});

test("chordForLength finds the chord for a curve length", () => {
  close(chordForLength([0, 0], [1, 0], null, null, 7), 7, 1e-12, "straight");
  const s = chordForLength([0, 0], [1, 0], [10, 20], [-10, 20], 50);
  const len = runLength(run({ points: [[0, 0], [s, 0]], handles: [{ in: null, out: [10, 20] }, { in: [-10, 20], out: null }] }));
  close(len, 50, 1e-3, "curve length");
});

test("ropeDrag keeps every segment's length", () => {
  const r = run({ layout: "spacing", spacing: 2, count: 16, points: [[0, 0], [10, 0], [20, 0], [30, 0]] });
  const before = segmentLengths(r);
  const mid = ropeDrag(r, 1, [12, 8]);
  assert.deepEqual(mid.points[1], [12, 8]);
  segmentLengths(mid).forEach((l, i) => close(l, before[i], 2e-3, `segment ${i}`));
  const end = ropeDrag(r, 3, [60, 0]); // an end drags the whole chain behind it
  assert.deepEqual(end.points.at(-1), [60, 0]);
  assert.deepEqual(end.points[0], [30, 0]);
  const c = ropeDrag(curve({ layout: "spacing" }), 0, [-20, 15]);
  segmentLengths(c).forEach((l, i) => close(l, segmentLengths(curve())[i], 2e-2, `curve segment ${i}`));
});

test("setPathLength grows or trims the tail", () => {
  const r = run({ points: [[0, 0], [10, 0], [10, 10]] });
  assert.deepEqual(setPathLength(r, 25).points, [[0, 0], [10, 0], [10, 15]]);
  assert.deepEqual(setPathLength(r, 6).points, [[0, 0], [6, 0]]);
  const c = setPathLength(curve(), 150);
  close(runLength(c), 150, 0.01, "curve trimmed");
  close(runLength(setPathLength(curve(), 400)), 400, 0.01, "curve grown");
});

test("fit -> fixed keeps the look; fixedLength; draft clamp", () => {
  const r = run({ count: 6, points: [[0, 0], [10, 0]] });
  const f = toFixedSpacing(r);
  assert.equal(f.layout, "spacing");
  assert.equal(f.spacing, 2);
  assert.deepEqual(expandItem(f).leds.map((l) => l.x), expandItem(r).leds.map((l) => l.x));
  assert.equal(fixedLength(f), 10);
  const cl = clampDraft([[0, 0], [10, 0]], [10, 20], 15);
  close(cl[0], 10, 1e-6, "clamp x"); close(cl[1], 5, 1e-6, "clamp y");
  const curved = [[0, 0], [10, 0]], hs = [null, { in: null, out: [0, 10] }];
  const cc = clampDraft(curved, [30, 0], 25, hs);
  close(pathLength(flatten([...curved, cc], [...hs, null])), 25, 1e-3, "a curve leaving the last point counts");
  assert.deepEqual(clampDraft([[0, 0], [10, 0]], [12, 0], 15), [12, 0]);
  assert.deepEqual(clampDraft([[0, 0], [10, 0]], [12, 0], 9), [10, 0]);
});
