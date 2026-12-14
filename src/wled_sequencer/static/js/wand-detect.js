/**
 * Magic wand: pose math and the pump detector. Pure functions, no DOM, so they run in Node tests and in the page.
 *
 * Frames:
 *  - Device frame (W3C): x = right edge of the screen, y = top edge, z = out of the screen.
 *  - Earth frame (deviceorientation): x = east, y = north, z = up.
 *  - Home frame (set by "Reset home"): X = the user's right, Y = up, Z = forward (away from the user), with
 *    "forward" = the way the phone pointed at home, flattened onto the horizontal.
 */

export const PUMP_THRESHOLD = 12; // m/s^2 of left/right acceleration that starts a pump
export const REVERSE_WINDOW_MS = 250; // the acceleration must flip sign (the "stop" of the flick) within this
export const REVERSE_MIN = 2; // m/s^2 the other way that counts as the flip (ignores noise around zero)
export const REFRACTORY_MS = 300; // after a pump, ignore everything (the deceleration would fire a pump back)
export const LOWPASS = 0.5; // light smoothing of the left/right acceleration (1 = none)
export const SLOW = 0.4; // strip lengths per second, wand pointing level (as at home)
export const FAST = 4; // strip lengths per second, wand pointing FAST_PITCH degrees above home
export const FAST_PITCH = 60;

const DEG = Math.PI / 180;

export const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const lerp = (a, b, k) => a + (b - a) * k;

/** Wave speed (strip lengths per second) for the wand's pitch relative to home, in degrees. */
export function speedForPitch(pitch) {
  return lerp(SLOW, FAST, clamp((Number(pitch) || 0) / FAST_PITCH));
}

// ---------- quaternions: [w, x, y, z] ----------

export function quatMul(a, b) {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  return [
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  ];
}

export const quatConj = ([w, x, y, z]) => [w, -x, -y, -z];

/** Rotate vector v by unit quaternion q. */
export function rotate(q, v) {
  const r = quatMul(quatMul(q, [0, v[0], v[1], v[2]]), quatConj(q));
  return [r[1], r[2], r[3]];
}

/**
 * deviceorientation angles (degrees) -> quaternion taking device-frame vectors to the earth frame.
 * W3C order: R = Rz(alpha) * Rx(beta) * Ry(gamma).
 */
export function quatFromEuler(alpha, beta, gamma) {
  const half = (deg) => ((Number(deg) || 0) * DEG) / 2;
  const a = half(alpha), b = half(beta), g = half(gamma);
  const qz = [Math.cos(a), 0, 0, Math.sin(a)];
  const qx = [Math.cos(b), Math.sin(b), 0, 0];
  const qy = [Math.cos(g), 0, Math.sin(g), 0];
  return quatMul(quatMul(qz, qx), qy);
}

// ---------- vectors ----------

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 1e-9 ? [v[0] / l, v[1] / l, v[2] / l] : null;
};

/** Which way the phone points, flattened onto the horizontal: its top edge plus its back, so it works whether the
 * phone is held flat like a remote or upright facing you. Null when it can't tell. */
function pointing(q) {
  const top = rotate(q, [0, 1, 0]);
  const back = rotate(q, [0, 0, -1]);
  return norm([top[0] + back[0], top[1] + back[1], 0]) || norm([top[0], top[1], 0]) || norm([back[0], back[1], 0]);
}

/** Angle of the phone's top edge above the horizontal, in degrees; past 90 when tipped back beyond upright. */
function elevation(q) {
  const top = rotate(q, [0, 1, 0]);
  const fwd = pointing(q) || [0, 1, 0];
  return Math.atan2(top[2], dot(top, fwd)) / DEG;
}

/** The home frame for orientation quaternion q: forward is the way the phone points (see pointing()). */
export function makeHome(q) {
  const up = [0, 0, 1];
  const forward = pointing(q) || [0, 1, 0];
  return { q, up, forward, right: cross(forward, up), pitch: elevation(q) };
}

/** Degrees the long axis is tilted up compared with home (positive = tip raised), wrapped to -180..180. */
export function pitchRelative(home, q) {
  let d = elevation(q) - home.pitch;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/** A device-frame vector (e.g. acceleration) as [right, up, forward] in the home frame. */
export function toHome(home, q, v) {
  const e = rotate(q, v);
  return [dot(e, home.right), dot(e, home.up), dot(e, home.forward)];
}

/**
 * Gravity-free acceleration from a devicemotion event's fields. Uses `acceleration` when the device gives it;
 * otherwise `accelerationIncludingGravity` minus a slow low-pass estimate of gravity (kept in `state.gravity`).
 */
export function linearAccel(acceleration, withGravity, state = {}) {
  const ok = (a) => a && [a.x, a.y, a.z].every((n) => typeof n === "number" && Number.isFinite(n));
  if (ok(acceleration)) return { accel: [acceleration.x, acceleration.y, acceleration.z], state };
  if (!ok(withGravity)) return { accel: null, state };
  const g = [withGravity.x, withGravity.y, withGravity.z];
  const prev = state.gravity || g;
  const gravity = prev.map((p, i) => p + (g[i] - p) * 0.1);
  return { accel: g.map((v, i) => v - gravity[i]), state: { ...state, gravity } };
}

// ---------- pump detector ----------

export const initialPumpState = () => ({ lp: 0, phase: "idle", sign: 0, start: 0, peak: 0, pitch: 0, last: -Infinity });

/**
 * Feed one sample: {t: ms, ax: home-frame left/right acceleration (m/s^2, + = right), pitch: degrees vs home}.
 * Returns {state, pump}, where pump is null or {dir: -1 | 1, strength: peak |ax|, pitch}.
 *
 * A pump starts when the smoothed |ax| crosses PUMP_THRESHOLD and fires when it then flips sign (the flick
 * stopping) within REVERSE_WINDOW_MS; its direction is the sign of the first peak. For REFRACTORY_MS after a pump
 * nothing can start, so the deceleration doesn't fire a pump the other way.
 */
export function detectPump(sample, prev = initialPumpState()) {
  const s = { ...prev };
  const ax = Number(sample.ax) || 0;
  const t = Number(sample.t) || 0;
  s.lp = s.lp + (ax - s.lp) * LOWPASS;
  const v = s.lp;

  if (t - s.last < REFRACTORY_MS) {
    s.phase = "idle";
    return { state: s, pump: null };
  }
  if (s.phase === "settle") {
    // a push that never flipped back: wait until it's over before arming again
    if (Math.abs(v) < PUMP_THRESHOLD / 2) s.phase = "idle";
    return { state: s, pump: null };
  }
  if (s.phase === "idle") {
    if (Math.abs(v) >= PUMP_THRESHOLD) {
      Object.assign(s, { phase: "peak", sign: Math.sign(v), start: t, peak: Math.abs(v), pitch: Number(sample.pitch) || 0 });
    }
    return { state: s, pump: null };
  }
  // phase "peak"
  if (t - s.start > REVERSE_WINDOW_MS) {
    s.phase = "settle";
    return { state: s, pump: null };
  }
  if (v * s.sign > s.peak) {
    s.peak = v * s.sign;
    s.pitch = Number(sample.pitch) || 0;
  }
  if (v * s.sign <= -REVERSE_MIN) {
    const pump = { dir: s.sign, strength: s.peak, pitch: s.pitch };
    s.phase = "idle";
    s.last = t;
    return { state: s, pump };
  }
  return { state: s, pump: null };
}

// ---------- waves ----------

export const MAX_WAVES = 8;
export const WAVE_TTL = 6; // seconds

/** Append a wave and drop the ones older than WAVE_TTL (by `now`, server seconds) or beyond MAX_WAVES. */
export function addWave(waves, wave, now) {
  return [...(waves || []), wave].filter((w) => now - w.t0 <= WAVE_TTL).slice(-MAX_WAVES);
}

/** Server clock offset (seconds) from one round trip: `updated` is the server's time when it handled the request. */
export function clockOffset(sentMs, receivedMs, updated) {
  return updated - (sentMs + receivedMs) / 2000;
}
