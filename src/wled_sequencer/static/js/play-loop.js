// Pure Play timing and sampling helpers. Stroke times are seconds; idle timers are milliseconds.
export const RELEASE_AFTER_MS = 20000;
export const MIN_LOOP_SECONDS = 0.25;
export const POINT_INTERVAL = 1 / 20;
export const MAX_POINTS = 64;
export const MAX_STROKES = 24;
export const MAX_LAYERS = 16;
const LIVE_TTL = 8; // longest ordinary effect (twinkle)
const SWEEP_LIFE = 30; // patterns/play.lua
const VELOCITY_WINDOW = 0.1;
const EPS = 0.000001;
export const LOOP_COLOURS = Object.freeze([
  "#ff595e", "#ff924c", "#ffca3a", "#b5d94c",
  "#8ac926", "#52b788", "#00bfa6", "#22d3ee",
  "#1982c4", "#5271ff", "#6a4c93", "#a66cff",
  "#f065c3", "#e64980", "#d97742", "#9b845e",
]);

const ENVELOPE_BUCKETS = 64;

export function loopLength(duration, base = 0) {
  if (!(base > 0)) return Math.max(MIN_LOOP_SECONDS, duration);
  // Nearest in seconds, not log distance. At a tie choose the shorter loop.
  let nearest = base / 4;
  for (let power = -1; power <= 3; power++) {
    const candidate = base * 2 ** power;
    if (Math.abs(duration - candidate) < Math.abs(duration - nearest)) nearest = candidate;
  }
  return nearest;
}

export function phaseAt(time, anchor, length) {
  const phase = (time - anchor) % length;
  if (phase === 0) return 0;
  return phase < 0 ? phase + length : phase;
}

/** Return the first leader boundary strictly after now (or now with no leader). */
export function nextBoundary(now, anchor, base) {
  if (!(base > 0)) return now;
  const step = Math.floor((now - anchor) / base) + 1;
  const boundary = anchor + step * base;
  // At Unix-scale times, rounding can put the computed boundary back on now.
  return boundary > now ? boundary : anchor + (step + 1) * base;
}

/** Append a sample or final endpoint. Extra sample fields may be in the tuple or passed after final. */
export function addPoint(points, point, final = false, ...extra) {
  if (extra.length) point = [...point, ...extra];
  const last = points.at(-1);
  if (last) {
    const elapsed = point[0] - last[0];
    if (elapsed < 0 || (!final && elapsed + 1e-9 < POINT_INTERVAL)) return false;
    if (elapsed === 0 || (final && points.length > 1 && elapsed < POINT_INTERVAL)) {
      points[points.length - 1] = point;
      return true;
    }
    // Holding still is not a new paint dab. The release endpoint is kept for swipe direction.
    if (!final && point.length === last.length && point.slice(1).every((v, i) => v === last[i + 1])) return false;
  }
  points.push(point);
  if (points.length > MAX_POINTS) points.shift();
  return true;
}

/** Convert one finished absolute-time stroke into a loop stroke. Preserve capture order across the seam. */
export function alignStroke(stroke, anchor, length) {
  const end = stroke.end;
  const recent = stroke.pts.filter(([t]) => t > end - length && t <= end).slice(-MAX_POINTS);
  // A long stroke can carry a separate origin for ripple direction, even after its oldest samples age out.
  const points = recent.length ? recent : stroke.pts.slice(-1);
  return {
    ...stroke,
    end: phaseAt(end, anchor, length),
    pts: points.map(([t, ...sample]) => [phaseAt(t, anchor, length), ...sample]),
  };
}

/** Sum motion in capture order at each destination sample's phase, then normalize to the peak. */
export function motionEnvelope(strokes, len) {
  const buckets = Array(ENVELOPE_BUCKETS).fill(0);
  if (!(len > 0)) return buckets;
  for (const { pts } of strokes) {
    for (let i = 1; i < pts.length; i++) {
      const [t, x, y, scale = 1, rot = 0] = pts[i];
      const [, px, py, prevScale = 1, prevRot = 0] = pts[i - 1];
      const motion = Math.hypot(x - px, y - py) + Math.abs(scale - prevScale) +
        Math.abs(rot - prevRot) / (2 * Math.PI);
      const bucket = Math.min(ENVELOPE_BUCKETS - 1, Math.floor(phaseAt(t, 0, len) / len * ENVELOPE_BUCKETS));
      buckets[bucket] += motion;
    }
  }
  const peak = Math.max(...buckets);
  return peak > 0 ? buckets.map((motion) => motion / peak) : buckets;
}

// Screen coordinates, same orientation as the pad and plane geometry: right=red, down=quarter turn.
export function angleToHue(dx, dy) {
  return phaseAt(Math.atan2(dy, dx) / (2 * Math.PI), 0, 1);
}

// Match the release velocity in play.lua, including the stationary hold guard and
// interpolation at the edge of the 100 ms window. Return normalized pad units/s.
function sweepVelocity({ end, pts }) {
  const [time, x, y] = pts.at(-1);
  let span = end - time;
  if (span >= VELOCITY_WINDOW - EPS) return [0, 0];
  let px = x, py = y;
  for (let i = pts.length - 2; i >= 0; i--) {
    const [stamp, ax, ay] = pts[i];
    const age = end - stamp;
    if (age <= span + EPS) continue;
    if (age >= VELOCITY_WINDOW - EPS) {
      const fraction = (VELOCITY_WINDOW - span) / (age - span);
      px += (ax - px) * fraction;
      py += (ay - py) * fraction;
      span = VELOCITY_WINDOW;
      break;
    }
    px = ax;
    py = ay;
    span = age;
  }
  return span >= EPS ? [(x - px) / span, (y - py) / span] : [0, 0];
}

/** Absolute lightd time before which the browser must not prune a released stroke. */
export function liveStrokeDeadline(stroke, planesById) {
  if (stroke.end === undefined) return Infinity;
  let life = LIVE_TTL;
  if (stroke.mode === "sweeps" && stroke.pts.length > 1) {
    const [vx, vy] = sweepVelocity(stroke);
    const [, x, y] = stroke.pts.at(-1);
    const tail = 3 * Math.min(160, Math.max(8, stroke.size ?? 45));
    for (const id of stroke.planes) {
      const { width, height } = planesById.get(id) ?? {};
      const dx = vx * width, dy = vy * height;
      const speed = Math.hypot(dx, dy);
      if (!Number.isFinite(speed)) {
        if (vx || vy) life = SWEEP_LIFE;
      } else if (speed >= 2) {
        const farX = (dx > 0 ? 1 - x : x) * width;
        const farY = (dy > 0 ? 1 - y : y) * height;
        const distance = farX * Math.abs(dx) / speed + farY * Math.abs(dy) / speed + tail;
        life = Math.max(life, Math.min(SWEEP_LIFE, distance / Math.min(1500, Math.max(60, speed))));
      }
    }
  } else if (stroke.mode === "slice") {
    const [, x, y] = stroke.pts.at(-1);
    const [ox, oy] = stroke.origin ?? stroke.pts[0].slice(1);
    const size = Math.min(160, Math.max(8, stroke.size ?? 40));
    const gap = Math.min(100, Math.max(15, size * 1.25));
    for (const id of stroke.planes) {
      const { width = 100000, height = 100000 } = planesById.get(id) ?? {};
      const dx = (x - ox) * width, dy = (y - oy) * height;
      const length = Math.hypot(dx, dy);
      if (length < 3) continue;
      const farX = dx > 0 ? (1 - ox) * width : ox * width;
      const farY = dy > 0 ? (1 - oy) * height : oy * height;
      const far = Math.min(Math.abs(dx) > length * EPS ? farX * length / Math.abs(dx) : Infinity,
        Math.abs(dy) > length * EPS ? farY * length / Math.abs(dy) : Infinity);
      life = Math.max(life, 0.1 + (far + 2 * gap) / 400 + 3);
    }
  }
  return stroke.end + life;
}

export function shouldRelease(nowMs, lastActivityMs, heldCount, layerCount, liveCount = 0) {
  return heldCount === 0 && layerCount === 0 && liveCount === 0 && nowMs - lastActivityMs >= RELEASE_AFTER_MS;
}
