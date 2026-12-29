import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addPoint, alignStroke, angleToHue, liveStrokeDeadline, loopLength, motionEnvelope, nextBoundary, phaseAt, shouldRelease,
  LOOP_COLOURS, MAX_POINTS, POINT_INTERVAL, RELEASE_AFTER_MS,
} from "../../src/wled_sequencer/static/js/play-loop.js";

test("first take sets the base with a 250 ms floor", () => {
  assert.equal(loopLength(0.07), 0.25);
  assert.equal(loopLength(1.7), 1.7);
});

test("later takes snap to the nearest base power of two (within L/4–8L)", () => {
  for (const [raw, expected] of [[0.01, 0.5], [0.75, 0.5], [1.4, 1], [1.6, 2], [2.9, 2], [3.1, 4], [5.9, 4], [6.1, 8], [10.9, 8], [12.1, 16], [50, 16]]) {
    assert.equal(loopLength(raw, 2), expected, `recorded ${raw}s`);
  }
});

test("layer phases share an anchor, even across zero and on longer layers", () => {
  assert.equal(phaseAt(12.25, 10, 2), 0.25);
  assert.equal(phaseAt(12.25, 10, 4), 2.25);
  assert.equal(phaseAt(9.75, 10, 2), 1.75);
  assert.equal(phaseAt(8, 10, 2), 0);
});

test("the next leader boundary is strictly in the future, even on a boundary", () => {
  assert.equal(nextBoundary(12.25, 10, 2), 14);
  assert.equal(nextBoundary(12, 10, 2), 14);
  assert.equal(nextBoundary(8, 10, 2), 10);
  assert.equal(nextBoundary(9.75, 10, 2), 10);
  assert.equal(nextBoundary(12.25, 10, 0), 12.25);
  const anchor = 1_800_000_000;
  assert.equal(nextBoundary(anchor + 0.3, anchor, 0.3), anchor + 0.6);
});

test("aligning a stroke wraps both points and release without reordering its path", () => {
  const stroke = { mode: "sweeps", origin: [0, 0], pts: [[11.75, 0, 0], [12, 0.4, 0], [12.25, 0.2, 0]], end: 12.5 };
  assert.deepEqual(alignStroke(stroke, 10, 2), {
    ...stroke, pts: [[1.75, 0, 0], [0, 0.4, 0], [0.25, 0.2, 0]], end: 0.5,
  });
  assert.equal(stroke.pts[0][0], 11.75);
  assert.equal(stroke.end, 12.5);
});

test("a stroke longer than the snapped loop retains the latest lap and the origin", () => {
  const stroke = { origin: [0.2, 0.5], pts: [[1, 0.2, 0.5], [2, 0.4, 0.5], [2.5, 0.8, 0.5]], end: 3 };
  assert.deepEqual(alignStroke(stroke, 0, 1), { ...stroke, pts: [[0.5, 0.8, 0.5]], end: 0 });
  const heldTap = { pts: [[5.25, 0, 0]], origin: [0, 0], end: 12 };
  assert.deepEqual(alignStroke(heldTap, 5, 1).pts, [[0.25, 0, 0]]);
});

test("decimation keeps the origin sample and fast release endpoint, not stationary duplicates", () => {
  const pts = [];
  assert.ok(addPoint(pts, [0, 0.1, 0]));
  assert.ok(!addPoint(pts, [0.02, 0.3, 0]));
  assert.ok(!addPoint(pts, [0.06, 0.1, 0]));
  assert.ok(addPoint(pts, [0.04, 0.25, 0], true));
  assert.deepEqual(pts, [[0, 0.1, 0], [0.04, 0.25, 0]]);
  assert.ok(!addPoint(pts, [0.01, 0, 0], true));
});

test("only the latest 64 samples survive and the final point replaces a near duplicate", () => {
  const pts = [];
  for (let i = 0; i < MAX_POINTS + 6; i++) assert.ok(addPoint(pts, [i * POINT_INTERVAL, i, 0]));
  const last = pts.at(-1)[0];
  assert.ok(addPoint(pts, [last + 0.005, 1, 1], true));
  assert.equal(pts.length, MAX_POINTS);
  assert.deepEqual(pts[0], [6 * POINT_INTERVAL, 6, 0]);
  assert.deepEqual(pts.at(-1), [last + 0.005, 1, 1]);
});

test("decimation retains pinch and twist without centroid motion and alignment preserves those fields", () => {
  const pts = [];
  const point = [11.75, 0.5, 0.5];
  assert.ok(addPoint(pts, point, false, 1, 0));
  assert.deepEqual(point, [11.75, 0.5, 0.5]);
  assert.ok(!addPoint(pts, [11.76, 0.5, 0.5, 1.5, 0]));
  assert.ok(addPoint(pts, [12, 0.5, 0.5, 1.5, 0]));
  assert.ok(addPoint(pts, [12.125, 0.5, 0.5], false, 1.5, 0.25));
  assert.ok(!addPoint(pts, [12.1875, 0.5, 0.5], false, 1.5, 0.25));
  assert.ok(addPoint(pts, [12.15625, 0.5, 0.5], true, 1.5, 0.5));
  assert.deepEqual(alignStroke({ pts, end: 12.15625 }, 10, 2), {
    pts: [[1.75, 0.5, 0.5, 1, 0], [0, 0.5, 0.5, 1.5, 0], [0.15625, 0.5, 0.5, 1.5, 0.5]],
    end: 0.15625,
  });
});

test("motion envelope sums travel in phase buckets, including across the seam", () => {
  const strokes = [
    { pts: [[3.875, 0, 0], [0, 0.25, 0], [1, 0.75, 0], [2, 0.75, 0]] },
    { pts: [[0.5, 1, 1], [1, 1, 0.75]] },
    { pts: [[3, 1, 1]] },
  ];
  const expected = Array(64).fill(0);
  expected[0] = 1 / 3;
  expected[16] = 1;
  assert.deepEqual(motionEnvelope(strokes, 4), expected);
  assert.deepEqual(motionEnvelope([], 4), Array(64).fill(0));
  assert.deepEqual(motionEnvelope(strokes, 0), Array(64).fill(0));
});

test("motion envelope includes scale and rotation changes for stationary centroids", () => {
  const envelope = motionEnvelope([{ pts: [
    [0, 0.5, 0.5, 1, 0], [1, 0.5, 0.5, 1.5, 0], [2, 0.5, 0.5, 1.5, Math.PI / 2],
  ] }], 4);
  assert.equal(envelope[16], 1);
  assert.equal(envelope[32], 0.5);
  assert.equal(envelope.filter(Boolean).length, 2);
});

test("loop palette has sixteen distinct CSS hex colours and excludes black and white", () => {
  assert.equal(LOOP_COLOURS.length, 16);
  assert.equal(new Set(LOOP_COLOURS).size, 16);
  for (const colour of LOOP_COLOURS) {
    assert.match(colour, /^#[0-9a-f]{6}$/i);
    assert.doesNotMatch(colour, /^#(000000|ffffff)$/i);
  }
});

test("swipe hues use screen coordinates and wrap counterclockwise angles", () => {
  assert.equal(angleToHue(1, 0), 0);
  assert.equal(angleToHue(0, 1), 0.25);
  assert.equal(angleToHue(-1, 0), 0.5);
  assert.equal(angleToHue(0, -1), 0.75);
});

test("release waits twenty seconds since last activity and never interrupts held input or layers", () => {
  const deadline = 1000 + RELEASE_AFTER_MS;
  assert.equal(RELEASE_AFTER_MS, 20000);
  assert.equal(shouldRelease(deadline - 1, 1000, 0, 0), false);
  assert.equal(shouldRelease(deadline, 1000, 1, 0), false);
  assert.equal(shouldRelease(deadline, 1000, 0, 1), false);
  assert.equal(shouldRelease(deadline, 1000, 0, 0), true);
  assert.equal(shouldRelease(deadline, deadline, 0, 0), false);
});

test("ordinary effects and quick or stationary sweeps keep normal idle release", () => {
  const wall = new Map([["wall", { width: 1800, height: 100 }]]);
  const sweep = { mode: "sweeps", pts: [[99.8, 0.05, 0.5], [99.9, 0.1, 0.5]], planes: ["wall"], size: 40 };
  assert.equal(liveStrokeDeadline(sweep, wall), Infinity);
  assert.equal(liveStrokeDeadline({ ...sweep, end: 100.1 }, wall), 108.1); // held still before release
  assert.equal(liveStrokeDeadline({ ...sweep, end: 99.9 }, wall), 107.9); // quick flick crosses in <8s
  assert.equal(liveStrokeDeadline({ mode: "draw", brush: "twinkle", end: 100 }, wall), 108);
  assert.equal(shouldRelease(20_000, 0, 0, 0, 0), true);
});

test("slow sweeps keep ownership past 20s until the furthest target clears or the cap hits", () => {
  const walls = new Map([["small", { width: 400, height: 100 }], ["big", { width: 1600, height: 100 }],
    ["huge", { width: 1800, height: 100 }]]);
  const stroke = { mode: "sweeps", pts: [[99.9, 0.05, 0.5], [100, 0.052, 0.5]], end: 100, size: 40 };
  const deadline = liveStrokeDeadline({ ...stroke, planes: ["small", "big"] }, walls);
  const finish = 100 + (1600 * (1 - 0.052) + 120) / 60;
  assert.ok(Math.abs(deadline - finish) < 1e-9);
  assert.ok(deadline > 120);
  assert.equal(shouldRelease(20_000, 0, 0, 0, Number(120 < deadline)), false);
  assert.equal(shouldRelease(28_000, 0, 0, 0, Number(128 < deadline)), true);
  assert.equal(liveStrokeDeadline({ ...stroke, planes: ["huge"] }, walls), 130);
});

test("Slice survives eight seconds on a wide plane, in either direction", () => {
  const wall = new Map([["wall", { width: 3000, height: 100 }]]);
  for (const [x, tip] of [[0.05, 0.15], [0.95, 0.85]]) {
    const stroke = { mode: "slice", origin: [x, 0.5], pts: [[100, tip, 0.5]], end: 100, size: 40, planes: ["wall"] };
    // .1 startup + 2,850 cm to the edge and 100 cm to open fully + 2s hold + 1s fade.
    assert.ok(Math.abs(liveStrokeDeadline(stroke, wall) - 110.475) < 1e-9);
  }
});