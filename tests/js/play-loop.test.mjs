import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addPoint, alignStroke, angleToHue, loopLength, phaseAt, shouldRelease,
  MAX_POINTS, POINT_INTERVAL, RELEASE_AFTER_MS,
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