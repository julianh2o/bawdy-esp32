// Plane geometry for the /planes editor: pure functions, no DOM (tested with node --test tests/js/).
// Mirrors lightd's planes.py: cm, origin top-left, y down. A run's LEDs follow its polyline.

export const DEFAULT_SPACING = 100 / 60; // cm between LEDs on a 60/m strip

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

/** An item's LEDs as [{index, x, y}] plus whether a spacing run is longer than its path. */
export function expandItem(item) {
  if (item.kind === "led") return { leds: [{ index: item.index, x: item.x, y: item.y }], overflow: false };
  const { points, count } = item;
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

export function bounds(items) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const item of items) {
    for (const [x, y] of itemPoints(item)) {
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 } : null;
}

const r3 = (v) => Math.round(v * 1000) / 1000;

/** A copy of `item` with every point mapped through f([x, y]) -> [x, y]. */
export function mapPoints(item, f) {
  if (item.kind === "led") {
    const [x, y] = f([item.x, item.y]);
    return { ...item, x: r3(x), y: r3(y) };
  }
  return { ...item, points: item.points.map((p) => f(p).map(r3)) };
}

export const translate = (item, dx, dy) => mapPoints(item, ([x, y]) => [x + dx, y + dy]);

export function rotate(item, cx, cy, radians) {
  const c = Math.cos(radians), s = Math.sin(radians);
  return mapPoints(item, ([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
}

/** Scale positions about (cx, cy). A spacing run keeps its spacing (the strip didn't stretch), so it just gets
 *  a longer or shorter path. */
export const scale = (item, cx, cy, k) => mapPoints(item, ([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]);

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

export const snapTo = (v, grid) => (grid > 0 ? Math.round(v / grid) * grid : v);
