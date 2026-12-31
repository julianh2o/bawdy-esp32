import assert from "node:assert/strict";
import { test } from "node:test";

import {
  barPosition, beatAt, beatFlash, beatSample, beatsUntil, beatTime, nextDownbeat, trackBeat, BEAT_STALE_S, GRID_BEATS,
} from "../../src/wled_sequencer/static/js/play-beat.js";

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ""} ${a} vs ${b}`);

test("beat samples reject silence fallback, silly tempos and stale data", () => {
  assert.equal(beatSample(-1, 100, 99, 100), null);
  assert.equal(beatSample(0, 100, 99, 100), null);
  assert.equal(beatSample(400, 100, 99, 100), null);
  assert.equal(beatSample(120, undefined, 99, 100), null);
  assert.equal(beatSample(120, 101, 100 - BEAT_STALE_S - 1, 100), null);
  assert.deepEqual(beatSample(120, 101, 99, 100), { bpm: 120, period: 0.5, time: 101 });
});

test("re-anchoring keeps beat numbers stable while bpm wobbles", () => {
  let model = trackBeat(null, beatSample(120, 1000, 999.9, 1000));
  assert.equal(model.refIndex, 0);
  // 8 beats later at a slightly different tempo: still beat 8, not 7 or 9
  model = trackBeat(model, beatSample(123, 1004.03, 1004, 1004));
  assert.equal(model.refIndex, 8);
  model = trackBeat(model, beatSample(118, 1004.03 + 3 * 60 / 118, 1005, 1005));
  assert.equal(model.refIndex, 11);
  assert.equal(trackBeat(model, null), null);
});

test("bar position, offset nudges and downbeats", () => {
  const model = { period: 0.5, ref: 100, refIndex: 0 };
  assert.deepEqual(barPosition(model, 100), { beat: 0, frac: 0, position: 0 });
  assert.equal(barPosition(model, 101.25).beat, 2);
  close(barPosition(model, 101.25).frac, 0.5);
  // before the reference wraps into the previous bar
  assert.equal(barPosition(model, 99.5).beat, GRID_BEATS - 1);
  // nudging the grid one beat later makes beat 1 the "1"
  assert.equal(barPosition(model, 100.5, 1).beat, 0);
  assert.equal(barPosition(model, 100, 1).beat, GRID_BEATS - 1);
  assert.equal(barPosition(model, 100, -1).beat, 1);
  close(nextDownbeat(model, 100.1), 104);
  close(nextDownbeat(model, 100.1, 1), 100.5);
  close(nextDownbeat(model, 100.1, 9), 100.5, "offset wraps");
  close(nextDownbeat(model, 103.97), 108, "within the lead of a downbeat goes to the next one");
  close(beatTime(model, 3), 101.5);
  close(beatAt(model, 101.5), 3);
});

test("countdown in beats and the halo flash", () => {
  const model = { period: 0.5, ref: 100, refIndex: 0 };
  assert.equal(beatsUntil(model, 100, 102), 4);
  assert.equal(beatsUntil(model, 100.1, 102), 4);
  assert.equal(beatsUntil(model, 101.5, 102), 1);
  assert.equal(beatsUntil(model, 103, 102), 0);
  assert.deepEqual(beatFlash(model, 100), { amount: 1, strong: true });
  assert.equal(beatFlash(model, 100.5).strong, false);
  assert.equal(beatFlash(model, 100.4).amount, 0);
  assert.ok(beatFlash(model, 100.05).amount > 0.6);
});
