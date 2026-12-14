// Tests for the magic wand's pose math and pump detector: node --test tests/js/
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  addWave, clockOffset, detectPump, initialPumpState, linearAccel, makeHome, pitchRelative, quatFromEuler,
  REFRACTORY_MS, rotate, speedForPitch, toHome, SLOW, FAST,
} from "../../src/wled_sequencer/static/js/wand-detect.js";

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const nearVec = (a, b, eps = 1e-6) => a.forEach((v, i) => near(v, b[i], eps));

const DT = 1000 / 60; // a 60 Hz sensor

/** Run a trace of [durationMs, ax] segments through the detector; returns the pumps with their times. */
function run(segments, pitch = 0, state = initialPumpState(), t0 = 0) {
  const pumps = [];
  let t = t0;
  for (const [ms, ax] of segments) {
    const end = t + ms;
    for (; t < end; t += DT) {
      const out = detectPump({ t, ax: typeof ax === "function" ? ax(t) : ax, pitch }, state);
      state = out.state;
      if (out.pump) pumps.push({ ...out.pump, t });
    }
  }
  return { pumps, state, t };
}

// A flick: hard push one way, then the hand stops it (push the other way), then rest.
const flick = (dir) => [[300, 0], [100, 15 * dir], [120, -11 * dir], [400, 0]];

test("left pump fires once, direction -1", () => {
  const { pumps } = run(flick(-1), 25);
  assert.equal(pumps.length, 1);
  assert.equal(pumps[0].dir, -1);
  assert.ok(pumps[0].strength >= 12);
  assert.equal(pumps[0].pitch, 25);
});

test("right pump fires once, direction 1", () => {
  const { pumps } = run(flick(1));
  assert.equal(pumps.length, 1);
  assert.equal(pumps[0].dir, 1);
});

test("slow drift and small wiggles never fire", () => {
  const drift = (t) => -3 + (6 * t) / 2000;
  assert.equal(run([[2000, drift]]).pumps.length, 0);
  const wiggle = (t) => 8 * Math.sin(t / 40);
  assert.equal(run([[2000, wiggle]]).pumps.length, 0);
});

test("a push that never flips back doesn't fire, and re-arms after it ends", () => {
  const { pumps } = run([[100, 0], [400, -15], [200, 0], ...flick(1)]);
  assert.deepEqual(pumps.map((p) => p.dir), [1]);
});

test("refractory: the hard stop right after a pump doesn't fire a pump back", () => {
  // stop is even harder than the push and lasts long enough to cross the threshold on its own
  const { pumps } = run([[100, 0], [100, 15], [200, -20], [400, 0]]);
  assert.deepEqual(pumps.map((p) => p.dir), [1]);
});

test("two pumps further apart than the refractory period both fire", () => {
  const { pumps } = run([...flick(-1), ...flick(1)]);
  assert.deepEqual(pumps.map((p) => p.dir), [-1, 1]);
  assert.ok(pumps[1].t - pumps[0].t > REFRACTORY_MS);
});

test("speed follows pitch: level is slow, 60 degrees up is fast, clamped", () => {
  near(speedForPitch(0), SLOW);
  near(speedForPitch(60), FAST);
  near(speedForPitch(30), (SLOW + FAST) / 2);
  near(speedForPitch(-20), SLOW);
  near(speedForPitch(90), FAST);
  near(speedForPitch(undefined), SLOW);
});

test("orientation quaternion follows the W3C axes", () => {
  nearVec(rotate(quatFromEuler(0, 0, 0), [0, 1, 0]), [0, 1, 0]); // flat: top edge points north
  nearVec(rotate(quatFromEuler(0, 90, 0), [0, 1, 0]), [0, 0, 1]); // upright: top edge points up
  nearVec(rotate(quatFromEuler(90, 0, 0), [0, 1, 0]), [-1, 0, 0]); // alpha 90: top edge points west
});

test("home frame: forward is where the phone points, flat or upright", () => {
  for (const q of [quatFromEuler(0, 0, 0), quatFromEuler(0, 90, 0), quatFromEuler(0, 45, 0)]) {
    const home = makeHome(q);
    nearVec(home.forward, [0, 1, 0]);
    nearVec(home.right, [1, 0, 0]);
  }
  const west = makeHome(quatFromEuler(90, 0, 0));
  nearVec(west.forward, [-1, 0, 0]);
  nearVec(west.right, [0, 1, 0]); // facing west, your right is north
});

test("acceleration in the home frame: left/right doesn't depend on which way you face", () => {
  for (const alpha of [0, 90, 200]) {
    const q = quatFromEuler(alpha, 10, 0);
    const home = makeHome(q);
    const [x, , ] = toHome(home, q, [-15, 0, 0]); // pushing toward the screen's left edge
    assert.ok(x < -14, `alpha ${alpha}: ${x}`);
  }
  const q = quatFromEuler(0, 90, 0); // upright, screen facing you
  const home = makeHome(q);
  nearVec(toHome(home, q, [0, 0, -5]), [0, 0, 5]); // pushing out of the back = forward
});

test("pitch relative to home", () => {
  const home = makeHome(quatFromEuler(0, 10, 0));
  near(pitchRelative(home, quatFromEuler(0, 10, 0)), 0);
  near(pitchRelative(home, quatFromEuler(0, 40, 0)), 30);
  near(pitchRelative(home, quatFromEuler(0, -5, 0)), -15);
  near(pitchRelative(home, quatFromEuler(120, 40, 0)), 30); // turning around doesn't change pitch
  const upright = makeHome(quatFromEuler(0, 80, 0)); // held up, screen facing you
  near(pitchRelative(upright, quatFromEuler(0, 100, 0)), 20, 1e-3); // tipped back past vertical keeps counting
});

test("linear acceleration falls back to gravity-filtered readings", () => {
  assert.deepEqual(linearAccel({ x: 1, y: 2, z: 3 }, null).accel, [1, 2, 3]);
  let state = {};
  let out;
  for (let i = 0; i < 200; i++) {
    out = linearAccel({ x: null, y: null, z: null }, { x: 0, y: 0, z: 9.8 }, state);
    state = out.state;
  }
  nearVec(out.accel, [0, 0, 0], 1e-3); // steady: only gravity, filtered out
  out = linearAccel(null, { x: -12, y: 0, z: 9.8 }, state);
  assert.ok(out.accel[0] < -10);
  assert.equal(linearAccel(null, null).accel, null);
});

test("waves: newest last, at most 8, older than 6 s dropped", () => {
  let waves = [];
  for (let i = 0; i < 10; i++) waves = addWave(waves, { t0: 100 + i * 0.1, seed: i }, 101);
  assert.equal(waves.length, 8);
  assert.equal(waves.at(-1).seed, 9);
  assert.deepEqual(addWave(waves, { t0: 110, seed: 99 }, 110).map((w) => w.seed), [99]);
});

test("clock offset from one round trip", () => {
  near(clockOffset(1000_000, 1000_200, 1500.1), 500);
});
