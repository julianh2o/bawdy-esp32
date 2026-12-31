// Pure beat-grid helpers for Play's "Use 8-beat grid". Times are lightd seconds (same clock as play.live).
// BeatSync pushes audio.bpm and audio.next_beat (a predicted beat instant) into lightd; the page polls them and keeps
// a beat model { period, ref, refIndex }: beat number refIndex falls at time ref, the others every period seconds.
// Re-anchoring keeps the beat numbers, so the "1" of the 8-beat bar stays put while the detected BPM wobbles.
export const GRID_BEATS = 8;
export const BEAT_STALE_S = 10;
const MIN_BPM = 40;
const MAX_BPM = 240;

const mod = (n, m) => ((n % m) + m) % m;

/** A beat sample from the values API, or null when there's no usable beat (silence fallback, stale, missing). */
export function beatSample(bpm, nextBeat, updated, now) {
  if (!Number.isFinite(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) return null;
  if (!Number.isFinite(nextBeat) || !Number.isFinite(updated) || now - updated > BEAT_STALE_S) return null;
  return { bpm, period: 60 / bpm, time: nextBeat };
}

/** Fold a new sample into the model. A null sample drops the model, so the count restarts when the beat comes back. */
export function trackBeat(model, sample) {
  if (!sample) return null;
  if (!model) return { period: sample.period, ref: sample.time, refIndex: 0, bpm: sample.bpm };
  const refIndex = model.refIndex + Math.round((sample.time - model.ref) / model.period);
  return { period: sample.period, ref: sample.time, refIndex, bpm: sample.bpm };
}

/** Fractional beat number at time t. */
export function beatAt(model, t) {
  return model.refIndex + (t - model.ref) / model.period;
}

/** Where t sits in the 8-beat bar: beat 0..7 (0 is the "1"), fraction through that beat, and position 0..8. */
export function barPosition(model, t, offset = 0) {
  const position = mod(beatAt(model, t) - offset, GRID_BEATS);
  const beat = Math.floor(position);
  return { beat, frac: position - beat, position };
}

/** Time of beat number n. */
export function beatTime(model, n) {
  return model.ref + (n - model.refIndex) * model.period;
}

/** First "1" of the bar strictly after t + lead (lead keeps a press right before the downbeat from missing it). */
export function nextDownbeat(model, t, offset = 0, lead = 0.05) {
  const from = beatAt(model, t + lead);
  let n = Math.ceil(from);
  n += mod(offset - n, GRID_BEATS);
  return beatTime(model, n);
}

/** Beats left until `time`, rounded up (for the record countdown). */
export function beatsUntil(model, now, time) {
  return Math.max(0, Math.ceil((time - now) / model.period - 1e-6));
}

/** Beat flashes for the halo: 1 right on a beat, fading over `fade` of a beat; downbeats report `strong`. */
export function beatFlash(model, t, offset = 0, fade = 0.35) {
  const { beat, frac } = barPosition(model, t, offset);
  const amount = frac < fade ? 1 - frac / fade : 0;
  return { amount, strong: beat === 0 };
}
