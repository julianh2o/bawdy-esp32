// Pure Play timing and sampling helpers. Stroke times are seconds; idle timers are milliseconds.
export const RELEASE_AFTER_MS = 20000;
export const MIN_LOOP_SECONDS = 0.25;
export const POINT_INTERVAL = 1 / 20;
export const MAX_POINTS = 64;
export const MAX_STROKES = 24;
export const MAX_LAYERS = 16;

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

/** Append a sample (or the final endpoint), retaining the most recent bounded path. */
export function addPoint(points, point, final = false) {
  const last = points.at(-1);
  if (last) {
    const elapsed = point[0] - last[0];
    if (elapsed < 0 || (!final && elapsed + 1e-9 < POINT_INTERVAL)) return false;
    if (elapsed === 0 || (final && points.length > 1 && elapsed < POINT_INTERVAL)) {
      points[points.length - 1] = point;
      return true;
    }
    // Holding still is not a new paint dab. The release endpoint is kept for swipe direction.
    if (!final && point[1] === last[1] && point[2] === last[2]) return false;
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
    pts: points.map(([t, x, y]) => [phaseAt(t, anchor, length), x, y]),
  };
}

// Screen coordinates, same orientation as the pad and plane geometry: right=red, down=quarter turn.
export function angleToHue(dx, dy) {
  return phaseAt(Math.atan2(dy, dx) / (2 * Math.PI), 0, 1);
}

export function shouldRelease(nowMs, lastActivityMs, heldCount, layerCount) {
  return heldCount === 0 && layerCount === 0 && nowMs - lastActivityMs >= RELEASE_AFTER_MS;
}
