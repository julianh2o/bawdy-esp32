// Plane geometry for the /planes editor: pure functions, no DOM (tested with node --test tests/js/).
// Mirrors lightd's planes.py: cm, origin top-left, y down. A run's LEDs follow its path: the polyline through its
// points, with optional cubic bezier handles per point (flattened to a polyline the same way planes.py does it).

export const DEFAULT_SPACING = 100 / 60; // cm between LEDs on a 60/m strip
export const FLATTEN_TOLERANCE = 0.5; // cm: how far a flattened curve may stray from the real one
const MAX_CURVE_STEPS = 64;

export const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

export function pathLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += dist(points[i - 1], points[i]);
  return total;
}

/** The point `d` cm along a polyline, clamped to its ends. */
export function pointAt(points, d) {
  if (d <= 0) return [points[0][0], points[0][1]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const seg = dist(a, b);
    if (d <= seg && seg > 0) {
      const k = d / seg;
      return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    }
    d -= seg;
  }
  const last = points[points.length - 1];
  return [last[0], last[1]];
}

// ---------- bezier ----------

const handleOf = (handles, i, side) => {
  const h = handles?.[i];
  const v = h ? h[side] : null;
  return v && (v[0] || v[1]) ? v : null;
};

/** Whether segment i (points[i] -> points[i+1]) is a curve. */
export const isCurve = (item, i) => !!(handleOf(item.handles, i, "out") || handleOf(item.handles, i + 1, "in"));

/** The four control points of segment i. */
export function segmentControls(points, handles, i) {
  const a = points[i], b = points[i + 1];
  const ho = handleOf(handles, i, "out") || [0, 0], hi = handleOf(handles, i + 1, "in") || [0, 0];
  return [a, [a[0] + ho[0], a[1] + ho[1]], [b[0] + hi[0], b[1] + hi[1]], b];
}

export function cubicAt([a, c1, c2, b], t) {
  const mt = 1 - t;
  const k0 = mt * mt * mt, k1 = 3 * mt * mt * t, k2 = 3 * mt * t * t, k3 = t * t * t;
  return [k0 * a[0] + k1 * c1[0] + k2 * c2[0] + k3 * b[0], k0 * a[1] + k1 * c1[1] + k2 * c2[1] + k3 * b[1]];
}

/** How many straight steps a cubic needs to stay within the tolerance (Wang's formula). Same as planes.py. */
export function curveSteps([a, c1, c2, b], tol = FLATTEN_TOLERANCE) {
  const x1 = a[0] - 2 * c1[0] + c2[0], y1 = a[1] - 2 * c1[1] + c2[1];
  const x2 = c1[0] - 2 * c2[0] + b[0], y2 = c1[1] - 2 * c2[1] + b[1];
  const m = Math.max(Math.sqrt(x1 * x1 + y1 * y1), Math.sqrt(x2 * x2 + y2 * y2));
  return Math.max(1, Math.min(MAX_CURVE_STEPS, Math.ceil(Math.sqrt((0.75 * m) / tol))));
}

/** Segment i as a polyline (both ends included). */
export function segmentPath(points, handles, i) {
  const a = points[i], b = points[i + 1];
  if (!handleOf(handles, i, "out") && !handleOf(handles, i + 1, "in")) return [[a[0], a[1]], [b[0], b[1]]];
  const c = segmentControls(points, handles, i);
  const n = curveSteps(c);
  const out = [[a[0], a[1]]];
  for (let k = 1; k <= n; k++) out.push(k === n ? [b[0], b[1]] : cubicAt(c, k / n));
  return out;
}

/** The polyline a run's LEDs follow: its points, with bezier segments flattened. */
export function flatten(points, handles) {
  if (!handles || !handles.some(Boolean)) return points.map((p) => [p[0], p[1]]);
  const out = [[points[0][0], points[0][1]]];
  for (let i = 0; i + 1 < points.length; i++) out.push(...segmentPath(points, handles, i).slice(1));
  return out;
}

/** An item's path: a run's flattened polyline, an LED's single point. */
export function itemPath(item) {
  return item.kind === "led" ? [[item.x, item.y]] : flatten(item.points, item.handles);
}

/** Curve length of each segment of a run. */
export function segmentLengths(item) {
  const out = [];
  for (let i = 0; i + 1 < item.points.length; i++) out.push(pathLength(segmentPath(item.points, item.handles, i)));
  return out;
}

export const runLength = (item) => pathLength(itemPath(item));

/** An item's LEDs as [{index, x, y}] plus whether a spacing run is longer than its path. */
export function expandItem(item) {
  if (item.kind === "led") return { leds: [{ index: item.index, x: item.x, y: item.y }], overflow: false };
  const { count } = item;
  const points = itemPath(item);
  const length = pathLength(points);
  const leds = [];
  let overflow = false;
  for (let k = 0; k < count; k++) {
    let d;
    if (item.layout === "fit") d = count > 1 ? (length * k) / (count - 1) : 0;
    else {
      d = (item.offset || 0) + k * item.spacing;
      if (d > length + 1e-6) overflow = true;
    }
    const [x, y] = pointAt(points, d);
    leds.push({ index: item.start + (item.reverse ? count - 1 - k : k), x, y });
  }
  return { leds, overflow };
}

/** How many LEDs at `spacing` fit on a path of `length` cm from `offset`. */
export function fitCount(length, spacing, offset = 0) {
  return Math.max(1, Math.floor((length - offset) / spacing + 1e-6) + 1);
}

/** Every visible item's LEDs keyed "target#index"; later items win. Returns {leds: Map, overlaps: Set<key>}. */
export function resolveItems(items) {
  const leds = new Map();
  const overlaps = new Set();
  for (const item of items) {
    if (item.hidden) continue;
    for (const led of expandItem(item).leds) {
      const key = `${item.target}#${led.index}`;
      if (leds.has(key)) overlaps.add(key);
      leds.set(key, { ...led, target: item.target, item: item.id });
    }
  }
  return { leds, overlaps };
}

/** The next free index on a strip: one past the highest mapped. */
export function nextIndex(items, target) {
  let max = -1;
  for (const item of items) {
    if (item.target !== target) continue;
    max = Math.max(max, item.kind === "led" ? item.index : item.start + item.count - 1);
  }
  return max + 1;
}

/** All the points an item is made of ([x, y] arrays, LEDs as one point). */
export function itemPoints(item) {
  return item.kind === "led" ? [[item.x, item.y]] : item.points;
}

/** Bounding box of what the items look like (curves included). */
export function bounds(items) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const item of items) {
    for (const [x, y] of itemPath(item)) {
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 } : null;
}

const r3 = (v) => Math.round(v * 1000) / 1000 + 0; // + 0 turns -0 into 0
const r3p = (p) => [r3(p[0]), r3(p[1])];

/** A copy of `item` with every point mapped through f([x, y]) -> [x, y]; bezier handles follow (they're mapped as
 *  the vector from their point, so rotate turns them and scale stretches them). */
export function mapPoints(item, f) {
  if (item.kind === "led") {
    const [x, y] = f([item.x, item.y]);
    return { ...item, x: r3(x), y: r3(y) };
  }
  const points = item.points.map((p) => r3p(f(p)));
  const out = { ...item, points };
  if (item.handles) {
    const vec = (p, q, v) => { if (!v) return v; const m = f([p[0] + v[0], p[1] + v[1]]); return r3p([m[0] - q[0], m[1] - q[1]]); };
    out.handles = item.handles.map((h, i) => {
      if (!h) return null;
      const p = item.points[i], q = f(p);
      return { in: vec(p, q, h.in) || null, out: vec(p, q, h.out) || null };
    });
  }
  return out;
}

export const translate = (item, dx, dy) => mapPoints(item, ([x, y]) => [x + dx, y + dy]);

export function rotate(item, cx, cy, radians) {
  const c = Math.cos(radians), s = Math.sin(radians);
  return mapPoints(item, ([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
}

/** Scale positions about (cx, cy). A spacing run keeps its spacing (the strip didn't stretch), so it just gets
 *  a longer or shorter path. */
export const scale = (item, cx, cy, k) => mapPoints(item, ([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]);

/** Stretch about the anchor [ax, ay] by kx along x and ky along y (an edge drag). LEDs and fit runs scale; a
 *  fixed-spacing run keeps its shape and spacing and just moves: its bounding-box centre follows the stretch. */
export function stretchXY(item, [ax, ay], kx, ky) {
  const f = ([x, y]) => [ax + (x - ax) * kx, ay + (y - ay) * ky];
  if (item.kind === "run" && item.layout === "spacing") {
    const b = bounds([item]);
    const [nx, ny] = f([b.cx, b.cy]);
    return translate(item, nx - b.cx, ny - b.cy);
  }
  return mapPoints(item, f);
}

/** One-axis stretch: `axis` "x" or "y", `anchor` the coordinate that stays put, `k` the factor. */
export const stretch = (item, axis, anchor, k) =>
  axis === "x" ? stretchXY(item, [anchor, 0], k, 1) : stretchXY(item, [0, anchor], 1, k);

/** A run split into single LEDs at their current positions. */
export function explode(item, newId) {
  if (item.kind !== "run") return [item];
  return expandItem(item).leds.map((led) => ({
    id: newId(), kind: "led", target: item.target, index: led.index, x: r3(led.x), y: r3(led.y),
  }));
}

/** Distance from point p to segment ab. */
export function distToSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let k = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
  k = Math.max(0, Math.min(1, k));
  return Math.hypot(p[0] - (a[0] + dx * k), p[1] - (a[1] + dy * k));
}

/** Index of the segment of `points` closest to p, and the distance. */
export function nearestSegment(points, p) {
  let best = { index: -1, d: Infinity };
  for (let i = 1; i < points.length; i++) {
    const d = distToSegment(p, points[i - 1], points[i]);
    if (d < best.d) best = { index: i - 1, d };
  }
  return best;
}

/** The run segment (between control points i and i+1, curves followed) closest to p. */
export function nearestRunSegment(item, p) {
  let best = { index: -1, d: Infinity };
  for (let i = 0; i + 1 < item.points.length; i++) {
    const d = nearestSegment(segmentPath(item.points, item.handles, i), p).d;
    if (d < best.d) best = { index: i, d };
  }
  return best;
}

export const snapTo = (v, grid) => (grid > 0 ? Math.round(v / grid) * grid : v);

// ---------- editing runs ----------

const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** Insert a point on segment `seg` near p. A straight segment gets the point `at` (default: p projected onto it);
 *  a curve is split where it passes closest to p, keeping its shape. */
export function insertPoint(item, seg, p, at = null) {
  const points = item.points.map((q) => [q[0], q[1]]);
  const handles = item.handles ? item.handles.map((h) => (h ? { in: h.in, out: h.out } : null)) : null;
  if (!isCurve(item, seg)) {
    const a = points[seg], b = points[seg + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy;
    const k = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0.5;
    points.splice(seg + 1, 0, r3p(at || lerp(a, b, k)));
    if (handles) handles.splice(seg + 1, 0, null);
    return { ...item, points, ...(handles ? { handles } : {}) };
  }
  const c = segmentControls(item.points, item.handles, seg);
  let bestT = 0.5, bestD = Infinity;
  for (let i = 1; i < 100; i++) {
    const t = i / 100, d = dist(cubicAt(c, t), p);
    if (d < bestD) { bestD = d; bestT = t; }
  }
  // de Casteljau split at bestT
  const [a, c1, c2, b] = c, t = bestT;
  const p01 = lerp(a, c1, t), p12 = lerp(c1, c2, t), p23 = lerp(c2, b, t);
  const p012 = lerp(p01, p12, t), p123 = lerp(p12, p23, t), m = lerp(p012, p123, t);
  const hs = handles || item.points.map(() => null);
  const rel = (q, o) => r3p([q[0] - o[0], q[1] - o[1]]);
  hs[seg] = { in: hs[seg]?.in || null, out: rel(p01, a) };
  hs[seg + 1] = { in: rel(p23, b), out: hs[seg + 1]?.out || null };
  points.splice(seg + 1, 0, r3p(m));
  hs.splice(seg + 1, 0, { in: rel(p012, m), out: rel(p123, m) });
  return { ...item, points, handles: hs };
}

/** Drop the handles of point i (both neighbouring segments go straight on that side). */
export function clearHandles(item, i) {
  if (!item.handles) return item;
  const handles = item.handles.map((h, j) => (j === i ? null : h));
  return { ...item, handles: handles.some(Boolean) ? handles : undefined };
}

/** Smooth handles for point i, along the line between its neighbours, a third of the shorter side long. */
export function smoothHandles(item, i) {
  const pts = item.points;
  const prev = pts[i - 1] || pts[i], next = pts[i + 1] || pts[i];
  let dx = next[0] - prev[0], dy = next[1] - prev[1];
  const len = Math.hypot(dx, dy) || 1;
  dx /= len; dy /= len;
  const lin = i > 0 ? dist(pts[i - 1], pts[i]) / 3 : 0, lout = i + 1 < pts.length ? dist(pts[i], pts[i + 1]) / 3 : 0;
  const handles = (item.handles || pts.map(() => null)).slice();
  handles[i] = { in: i > 0 ? r3p([-dx * lin, -dy * lin]) : null, out: i + 1 < pts.length ? r3p([dx * lout, dy * lout]) : null };
  return { ...item, handles };
}

/** Move one handle of point i to the absolute position `to`. Smooth (default): the opposite handle turns to stay in
 *  line, keeping its own length (or mirroring when it had none). corner: only this handle moves. */
export function setHandle(item, i, side, to, { corner = false } = {}) {
  const p = item.points[i];
  const v = r3p([to[0] - p[0], to[1] - p[1]]);
  const handles = (item.handles || item.points.map(() => null)).slice();
  const h = { in: handles[i]?.in || null, out: handles[i]?.out || null };
  h[side] = v;
  const other = side === "in" ? "out" : "in";
  const hasOther = side === "in" ? i + 1 < item.points.length : i > 0;
  if (!corner && hasOther) {
    const len = h[other] ? Math.hypot(...h[other]) : Math.hypot(...v);
    const vl = Math.hypot(...v) || 1;
    h[other] = r3p([(-v[0] / vl) * len, (-v[1] / vl) * len]);
  }
  handles[i] = h;
  return { ...item, handles };
}

/** Length one segment from `a` towards unit direction `dir` needs for its curve to be `target` cm long: the chord
 *  length s (the far point is a + dir * s). `hOut` / `hIn` are the segment's handle vectors (or null). */
export function chordForLength(a, dir, hOut, hIn, target) {
  if (!hOut && !hIn) return Math.max(0, target);
  const len = (s) => {
    const b = [a[0] + dir[0] * s, a[1] + dir[1] * s];
    return pathLength(segmentPath([a, b], [{ out: hOut }, { in: hIn }], 0));
  };
  if (len(0) >= target) return 0;
  let lo = 0, hi = Math.max(target, 1e-6);
  while (len(hi) < target && hi < 1e6) hi *= 2;
  for (let n = 0; n < 40; n++) {
    const mid = (lo + hi) / 2;
    if (len(mid) < target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

const unit = (from, to, fallback) => {
  const dx = to[0] - from[0], dy = to[1] - from[1], l = Math.hypot(dx, dy);
  return l > 1e-9 ? [dx / l, dy / l] : fallback || [1, 0];
};

/** The path length a fixed-spacing run needs: from its offset to its last LED. */
export const fixedLength = (item) => (item.offset || 0) + Math.max(0, item.count - 1) * item.spacing;

/** Drag point i of a run to `to` like a rope: every segment keeps its (curve) length, neighbours are pulled along
 *  in both directions (follow the leader), so an end point drags the whole chain behind it. */
export function ropeDrag(item, i, to) {
  const lengths = segmentLengths(item);
  const old = item.points;
  const pts = old.map((q) => [q[0], q[1]]);
  const H = item.handles;
  pts[i] = [to[0], to[1]];
  for (let j = i + 1; j < pts.length; j++) {
    const dir = unit(pts[j - 1], pts[j], unit(old[j - 1], old[j]));
    const s = chordForLength(pts[j - 1], dir, handleOf(H, j - 1, "out"), handleOf(H, j, "in"), lengths[j - 1]);
    pts[j] = [pts[j - 1][0] + dir[0] * s, pts[j - 1][1] + dir[1] * s];
  }
  for (let j = i - 1; j >= 0; j--) {
    // segment j -> j+1 with j+1 placed: walk back from it. Measured from j+1 the handles swap roles.
    const dir = unit(pts[j + 1], pts[j], unit(old[j + 1], old[j]));
    const hOut = handleOf(H, j, "out"), hIn = handleOf(H, j + 1, "in");
    const s = chordForLength(pts[j + 1], dir, hIn, hOut, lengths[j]);
    pts[j] = [pts[j + 1][0] + dir[0] * s, pts[j + 1][1] + dir[1] * s];
  }
  return { ...item, points: pts.map(r3p) };
}

/** Grow or trim a run's path at its tail so it's `target` cm long (curves measured along the curve). */
export function setPathLength(item, target) {
  target = Math.max(0.01, target);
  const lengths = segmentLengths(item);
  const pts = item.points.map((q) => [q[0], q[1]]);
  let handles = item.handles ? item.handles.slice() : null;
  let before = 0, k = 0;
  while (k < lengths.length - 1 && before + lengths[k] < target) before += lengths[k++];
  // segment k ends the path
  pts.length = k + 2;
  if (handles) handles.length = k + 2;
  const need = target - before;
  if (isCurve({ handles }, k) && need < lengths[k]) {
    // Trim inside a curve: cut it where its (flattened) length reaches `need`, keeping the shape of what's left.
    const c = segmentControls(pts, handles, k);
    const [a, c1, c2, b] = c;
    const firstPart = (t) => {
      const p01 = lerp(a, c1, t), p12 = lerp(c1, c2, t), p23 = lerp(c2, b, t);
      const p012 = lerp(p01, p12, t);
      return [a, p01, p012, lerp(p012, lerp(p12, p23, t), t)];
    };
    const lenOf = (cc) => { const n = curveSteps(cc); let l = 0, prev = cc[0]; for (let i = 1; i <= n; i++) { const q = cubicAt(cc, i / n); l += dist(prev, q); prev = q; } return l; };
    let lo = 0, hi = 1;
    for (let n = 0; n < 40; n++) { const mid = (lo + hi) / 2; if (lenOf(firstPart(mid)) < need) lo = mid; else hi = mid; }
    const [, p01, p012, m] = firstPart((lo + hi) / 2);
    pts[k + 1] = m;
    handles[k] = { in: handles[k]?.in || null, out: r3p([p01[0] - a[0], p01[1] - a[1]]) };
    handles[k + 1] = { in: r3p([p012[0] - m[0], p012[1] - m[1]]), out: null };
  } else {
    const dir = unit(pts[k], pts[k + 1], k > 0 ? unit(pts[k - 1], pts[k]) : [1, 0]);
    const s = chordForLength(pts[k], dir, handleOf(handles, k, "out"), handleOf(handles, k + 1, "in"), need);
    pts[k + 1] = [pts[k][0] + dir[0] * s, pts[k][1] + dir[1] * s];
    if (handles && handles[k + 1]) handles[k + 1] = { in: handles[k + 1].in, out: null };
  }
  const out = { ...item, points: pts.map(r3p) };
  if (handles) out.handles = handles.some(Boolean) ? handles : undefined;
  if (!out.handles) delete out.handles;
  return out;
}

/** Switch a fit run to fixed spacing, keeping how it looks now (the current spacing becomes the spacing). */
export function toFixedSpacing(item) {
  const len = runLength(item);
  const spacing = item.count > 1 ? len / (item.count - 1) : item.spacing || DEFAULT_SPACING;
  return { ...item, layout: "spacing", offset: 0, spacing: Math.round(Math.max(0.01, spacing) * 10000) / 10000 };
}

/** While drawing a fixed-length run: the cursor point, held back so the draft is no longer than `limit` cm.
 *  `handles` (optional) are the draft's handles so far: a curve leaving the last point counts by its length. */
export function clampDraft(points, cursor, limit, handles = null) {
  const last = points[points.length - 1];
  const hs = handles ? [...handles, null] : null;
  const total = (c) => pathLength(flatten([...points, c], hs));
  if (total(cursor) <= limit) return cursor;
  if (total(last) >= limit) return [last[0], last[1]];
  const dir = unit(last, cursor);
  let lo = 0, hi = dist(last, cursor);
  for (let n = 0; n < 40; n++) {
    const mid = (lo + hi) / 2;
    if (total([last[0] + dir[0] * mid, last[1] + dir[1] * mid]) <= limit) lo = mid; else hi = mid;
  }
  return [last[0] + dir[0] * lo, last[1] + dir[1] * lo];
}
