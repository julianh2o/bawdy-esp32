-- Play touch pad and looper. Points/origins are normalized; distances and speeds are in cm.
-- Live timestamps are lightd seconds. Recorded timestamps are phases relative to the shared anchor.
params = {
  slot = { type = "string", default = "", label = "Plane ID" },
  live = { type = "api", key = "play.live" },
  layers = { type = "api", key = "play.layers" },
}

local MAX_STROKES, MAX_LAYERS, MAX_POINTS = 24, 16, 64
-- Additional render-side limits for unusually dense overlapping input. Space and time culling
-- keep the per-LED loop independent of the size of the recorded paths.
local MAX_WAVES, MAX_DABS, MAX_CELL_DABS = 24, 512, 16
local MAX_FIELDS, MAX_DRAW_STROKES, MAX_TILE_WAVES = 2, 48, 8
local RIPPLE_SPEED, RIPPLE_AGE = 360, 2
local SWEEP_FADE, SWEEP_LIFE, VELOCITY_WINDOW = 0.45, 30, 0.1
local BRUSH_AGE = { rainbow = 3, glitter = 4, twinkle = 8, flame = 3 }
local abs, min, max, floor, ceil = math.abs, math.min, math.max, math.floor, math.ceil
local sqrt, angle = math.sqrt, math.atan2 or math.atan
local sin, cos, log, exp = math.sin, math.cos, math.log, math.exp
local TAU = 2 * math.pi
local EPS = 0.000001

local function num(v)
  if type(v) == "number" and v == v and abs(v) < math.huge then return v end
end

local function xy(point, offset)
  if type(point) ~= "table" then return end
  local x, y = num(point[offset]), num(point[offset + 1])
  if x and y then return clamp(x), clamp(y) end
end

local function age(now, stamp, len)
  if not stamp then return math.huge end
  local elapsed = now - stamp
  if len then return elapsed % len end
  return elapsed >= 0 and elapsed or math.huge
end

local function selected(planes, slot)
  if type(planes) ~= "table" then return false end
  for i = 1, min(#planes, 64) do
    if planes[i] == slot then return true end
  end
  return false
end

local function add_ripple(frame, stroke, pts, first, now, len)
  local out = frame.ripples
  if #out >= MAX_WAVES then return end
  local x, y = xy(stroke.origin, 1)
  if not x then x, y = xy(pts[first], 2) end
  if not x then return end
  local ex, ey = xy(pts[#pts], 2)
  local dx, dy = (ex or x) - x, (ey or y) - y
  local swipe = dx * dx + dy * dy > 0.018 ^ 2
  local ended = num(stroke["end"])
  local stamp = swipe and ended or (not swipe and num(pts[first][1]))
  local a = age(now, stamp, len)
  if a >= RIPPLE_AGE then return end
  local r, g, b = 1, 1, 1
  if swipe then r, g, b = hsv(angle(dy, dx) / TAU, 1, 1) end
  local radius = a * RIPPLE_SPEED
  local band = clamp(num(stroke.size) or 24, 10, 70)
  local far = (radius + band) ^ 2
  local near = max(0, radius - band) ^ 2
  x, y = x * frame.width, y * frame.height
  if near > max(x, frame.width - x) ^ 2 + max(y, frame.height - y) ^ 2 then return end
  out[#out + 1] = { x = x, y = y, radius = radius, inv_band = 1 / band, near = near, far = far,
    r = r, g = g, b = b, fade = (1 - a / RIPPLE_AGE) ^ 1.5 }
end

local function stamp(pt)
  return type(pt) == "table" and num(pt[1]) or nil
end

-- Captured order can cross the loop seam. Time order in the current cycle is by age.
local function head_at(pts, first, now, len)
  local head, a, x, y
  local origin = len and stamp(pts[first])
  for i = #pts, first, -1 do
    local pt = pts[i]
    local px, py = xy(pt, 2)
    if px then
      local pa = age(now, stamp(pt), len)
      if pa < (a or math.huge) then
        head, a, x, y = i, pa, px, py
        -- The final point wins unless the playhead is inside the captured path.
        if not len or pa < EPS or (origin and i == #pts and pa <= age(now, origin, len)) then break end
      end
    end
  end
  return head, a, x, y
end

local function scale_rot(pt)
  local s, r = num(pt[4]), num(pt[5])
  if s and s >= 0 and r then return log(clamp(s, 0.05, 20)), clamp(r, -100 * TAU, 100 * TAU) end
end

-- Estimate velocity from the last 100 ms, interpolating at the window edge so an
-- earlier, faster motion doesn't leak through a hold before lift. Scale uses log
-- units: spreading and pinching at reciprocal rates feel symmetric.
local function velocity(pts, first, head, at, len, x, y, scale, rot)
  local pt = pts[head]
  local near = age(at, stamp(pt), len)
  if near >= VELOCITY_WINDOW - EPS then return 0, 0, 0, 0 end
  local px, py, ps, pr = x, y, scale, rot
  for i = head - 1, first, -1 do
    pt = pts[i]
    local ax, ay = xy(pt, 2)
    local far = age(at, stamp(pt), len)
    if ax and far > near + EPS and far < math.huge then
      local as, ar
      if scale then as, ar = scale_rot(pt) end
      if not scale or as then
        if far >= VELOCITY_WINDOW - EPS then
          local k = (VELOCITY_WINDOW - near) / (far - near)
          px, py = mix(px, ax, k), mix(py, ay, k)
          if scale then ps, pr = mix(ps, as, k), mix(pr, ar, k) end
          near = VELOCITY_WINDOW
          break
        end
        px, py, ps, pr, near = ax, ay, as, ar, far
      end
    end
  end
  if near < EPS then return 0, 0, 0, 0 end
  return (x - px) / near, (y - py) / near,
    scale and (scale - ps) / near or 0, rot and (rot - pr) / near or 0
end

local function add_sweep(frame, stroke, pts, first, now, len)
  local out = frame.sweeps
  if #out >= MAX_WAVES then return end
  local ended = num(stroke["end"])
  local release = age(now, ended, len)
  if not len and release >= SWEEP_LIFE and release < math.huge then return end
  local head, a, x, y = head_at(pts, first, now, len)
  if not head then return end
  local released = release <= a + EPS and head == #pts
  if released and (release >= SWEEP_LIFE or (len and release > now % len + EPS)) then return end
  if not released and len and a >= SWEEP_FADE then return end

  local dx, dy, speed = 0, 0, 0
  if released then
    dx, dy = velocity(pts, first, head, ended, len, x, y)
    dx, dy = dx * frame.width, dy * frame.height
    speed = sqrt(dx * dx + dy * dy)
    if speed < 2 then speed = 0 end  -- discard minor touch jitter during a hold
  end
  if speed == 0 then
    if released and release >= SWEEP_FADE then return end
    for i = head - 1, first, -1 do
      local px, py = xy(pts[i], 2)
      if px then
        dx, dy = (x - px) * frame.width, (y - py) * frame.height
        if dx * dx + dy * dy > 0.04 then break end
      end
    end
  end
  local norm = sqrt(dx * dx + dy * dy)
  if norm <= 0.2 then return end -- no movement yet (e.g. a tap)
  dx, dy = dx / norm, dy / norm
  local front = x * frame.width * dx + y * frame.height * dy
  local size = clamp(num(stroke.size) or 45, 8, 160)
  local tail = size * 3
  local fade = 1
  if released then
    if speed > 0 then
      front = front + release * clamp(speed, 60, 1500)
      local far = max(0, dx * frame.width) + max(0, dy * frame.height)
      if front - tail >= far then return end
    else
      fade = 1 - release / SWEEP_FADE
    end
  end
  local c = color(type(stroke.colour) == "string" and stroke.colour or "#ff8040")
  out[#out + 1] = { dx = dx, dy = dy, front = front, size = size, tail = tail,
    extent = frame.cell * 0.5 * (abs(dx) + abs(dy)), fade = fade, r = c.r, g = c.g, b = c.b }
end

local function swipe(stroke, pts, first, frame)
  local x, y = xy(stroke.origin, 1)
  if not x then x, y = xy(pts[first], 2) end
  local ex, ey = xy(pts[#pts], 2)
  if not x or not ex then return end
  x, y = x * frame.width, y * frame.height
  local dx, dy = ex * frame.width - x, ey * frame.height - y
  local distance = sqrt(dx * dx + dy * dy)
  if distance < 3 then return end
  return x, y, dx / distance, dy / distance, distance
end

local function add_slice(frame, stroke, pts, first, now, len)
  local out = frame.slices
  if #out >= MAX_WAVES then return end
  local a = age(now, num(stroke["end"]), len)
  if a >= 0.1 + (frame.width + frame.height + 200) / 400 + 3 then return end
  if a < age(now, stamp(pts[#pts]), len) - EPS then return end
  local x, y, dx, dy = swipe(stroke, pts, first, frame)
  if not x then return end
  -- Follow the swipe from touch-down, intersecting the slash with the far edge.
  local far = math.huge
  if dx > EPS then far = (frame.width - x) / dx elseif dx < -EPS then far = -x / dx end
  if dy > EPS then far = min(far, (frame.height - y) / dy)
  elseif dy < -EPS then far = min(far, -y / dy) end
  local size = clamp(num(stroke.size) or 40, 8, 160)
  local gap = clamp(size * 1.25, 15, 100)
  local edge = clamp(size * 0.18, 3, 12)
  -- Start with a single white line; run the tip past the far edge just far enough to open it fully.
  local travel = max(0, a - 0.1) * 400
  local fade = 1 - max(0, a - 0.1 - (far + 2 * gap) / 400 - 2)
  if fade <= 0 then return end
  local c = color(type(stroke.colour) == "string" and stroke.colour or "#ff8040")
  out[#out + 1] = { x = x, y = y, dx = dx, dy = dy, tip = travel, gap = min(gap, travel * 0.5), edge = edge,
    extent = frame.cell * 0.5 * (abs(dx) + abs(dy)), fade = fade, r = c.r, g = c.g, b = c.b }
end

local function add_lines(frame, stroke, pts, first, now, len)
  local out = frame.lines
  if #out >= MAX_WAVES then return end
  local ended = num(stroke["end"])
  local a = age(now, ended, len)
  if a >= 4 or a < age(now, stamp(pts[#pts]), len) - EPS then return end
  local x, y, dx, dy, distance = swipe(stroke, pts, first, frame)
  if not x then return end
  local speed = clamp(distance / max(0.05, age(ended, stamp(pts[first]), len)), 20, 1500)
  local size = clamp(num(stroke.size) or 40, 8, 160)
  local spacing = clamp(size * 0.9, 12, 125)
  local count = clamp(floor(size / 20) + 1, 3, 9)
  local span = (count - 1) * spacing
  local edge = clamp(spacing * 0.2, 3, 12)
  local front = x * dx + y * dy + distance + speed * a
  if front - span - edge >= max(0, dx * frame.width) + max(0, dy * frame.height) then return end
  out[#out + 1] = { dx = dx, dy = dy, front = front,
    spacing = spacing, inv_spacing = 1 / spacing, span = span, edge = edge, inv_edge = 1 / edge,
    fade = min(1, 4 - a),
    extent = frame.cell * 0.5 * (abs(dx) + abs(dy)) }
end

local function add_field(frame, stroke, pts, first, now, len)
  local zoom = stroke.mode == "zoom"
  local out = zoom and frame.stars or frame.grids
  -- Unlike a stroke or ring, a field can hit every pixel on the wall.
  if #out >= MAX_FIELDS then return end
  local ended = num(stroke["end"])
  local release = age(now, ended, len)
  if not len and release >= 3 and release < math.huge then return end
  local head, a, x, y = head_at(pts, first, now, len)
  if not head then return end
  local s, rot = scale_rot(pts[head])
  if not s then return end -- single-finger triples never create a two-finger effect
  local released = release <= a + EPS and head == #pts
  if released and release >= 3 then return end
  if len and not ended and a >= 3 then return end
  local vx, vy, vs, vr = velocity(pts, first, head, released and ended or pts[head][1], len, x, y, s, rot)
  local fade = 1
  if released then
    s = s + clamp(vs, -4, 4) * release
    rot = rot + clamp(vr, -12, 12) * release
    if not zoom then
      x, y = x + clamp(vx, -2, 2) * release, y + clamp(vy, -2, 2) * release
    end
    fade = 1 - release / 3
  end
  x, y = x * frame.width, y * frame.height
  if zoom then
    -- 7 logarithmic radial bands × 11 sectors; each cell owns a single hashed star.
    -- Modulo the radial phase to recycle stars through the centre/edges, not through a star list.
    local radial = max(12, sqrt(frame.width ^ 2 + frame.height ^ 2))
    out[#out + 1] = { x = x, y = y, fade = fade, rot = rot * 11 / TAU, radial = 7 / log(radial / 5),
      phase = (s * 4) % 7, spiral = clamp(vr * 0.22, -1.4, 1.4), cells = {} }
  else
    local spacing = 65 * exp(clamp(s, log(15 / 65), log(300 / 65)))
    out[#out + 1] = { x = x, y = y, fade = fade, c = cos(rot), s = sin(rot),
      spacing = spacing, half = spacing * 0.5, edge = clamp(spacing * 0.07, 2.5, 8) }
  end
end

local function add_segment(frame, seg)
  local x, y, size = seg.x, seg.y, seg.size
  local cell_size = frame.cell
  seg.left, seg.right = min(x, x + seg.dx) - size, max(x, x + seg.dx) + size
  seg.top, seg.bottom = min(y, y + seg.dy) - size, max(y, y + seg.dy) + size
  for j = max(0, floor((min(y, y + seg.dy) - size) / cell_size)),
          min(frame.rows, floor((max(y, y + seg.dy) + size) / cell_size)) do
    local row = frame.grid[j]
    if not row then row = {}; frame.grid[j] = row end
    -- Clip the segment to the expanded row first, avoiding a diagonal's mostly empty bbox.
    local xa, xb = x, x + seg.dx
    if abs(seg.dy) > EPS then
      local ta = clamp((j * cell_size - size - y) / seg.dy)
      local tb = clamp(((j + 1) * cell_size + size - y) / seg.dy)
      xa, xb = x + ta * seg.dx, x + tb * seg.dx
    end
    for i = max(0, floor((min(xa, xb) - size) / cell_size)),
            min(frame.cols, floor((max(xa, xb) + size) / cell_size)) do
      local cell = row[i]
      if not cell then cell = {}; row[i] = cell end
      if #cell < frame.cell_dabs then cell[#cell + 1] = seg end
    end
  end
end

local function add_draw(frame, stroke, pts, first, now, len)
  local life = BRUSH_AGE[stroke.brush]
  local queue = frame.draw
  if not life or #queue >= MAX_DRAW_STROKES then return end
  local head, a = head_at(pts, first, now, len)
  if not head or a >= life then return end
  local release = age(now, num(stroke["end"]), len)
  local c = color(type(stroke.colour) == "string" and stroke.colour or "#ffdaff")
  queue[#queue + 1] = { pts = pts, first = first, head = head, now = now, len = len, life = life,
    released = release <= a + EPS and head == #pts, size = clamp(num(stroke.size) or 40, 5, 160),
    brush = stroke.brush, colour = c }
  frame.samples = frame.samples + max(1, (head - first) * 2)
end

local function middle(a, b, c, d)
  -- Uniform Catmull-Rom at u=0.5 (the original sample is the other subdivision).
  return (9 * (b + c) - a - d) / 16
end

local function draw_path(frame, s, stride, budget)
  local raw = {}
  local previous = -1
  local i = s.head
  while i >= s.first do
    local pt = s.pts[i]
    local x, y = xy(pt, 2)
    if x then
      local a = age(s.now, stamp(pt), s.len)
      if a < previous - EPS or a >= s.life then break end
      local px, py = x * frame.width, y * frame.height
      local last = raw[#raw]
      if not last or px ~= last.x or py ~= last.y then raw[#raw + 1] = { x = px, y = py, age = a } end
      previous = a
    end
    if i == s.first then break end
    i = max(s.first, i - stride)
  end
  local path, total = {}, 0
  local function append(x, y, a)
    local n = #path
    local prior = path[n]
    if prior then
      local dx, dy = x - prior.x, y - prior.y
      local d2 = dx * dx + dy * dy
      if d2 <= 0.0001 then return end
      -- Straight runs do not need two capsules per sample. Coalesce collinear
      -- spans only when age is also linear, so brush fading still follows the ink.
      local older = path[n - 1]
      if older and older.dx * dx + older.dy * dy > 0
          and abs(older.dx * dy - older.dy * dx) < 0.001 then
        local length = sqrt(d2)
        local whole = total - older.arc + length
        local expected = mix(older.age, a, (total - older.arc) / whole)
        if abs(expected - prior.age) < 0.002 then
          dx, dy = x - older.x, y - older.y
          d2 = dx * dx + dy * dy
          n, prior, total = n - 1, older, older.arc
        end
      end
      total = total + sqrt(d2)
      prior.dx, prior.dy, prior.inv = dx, dy, 1 / d2
    end
    path[n + 1] = { x = x, y = y, age = a, arc = total }
  end
  for j = 1, #raw do
    local here, there = raw[j], raw[j + 1]
    append(here.x, here.y, here.age)
    if there and stride == 1 then
      local before, after = raw[j - 1] or here, raw[j + 2] or there
      append(clamp(middle(before.x, here.x, there.x, after.x), 0, frame.width),
             clamp(middle(before.y, here.y, there.y, after.y), 0, frame.height),
             (here.age + there.age) * 0.5)
    end
  end
  if #path == 0 then return budget end
  local tail = max(total * 0.15, EPS)
  -- Points are newest first. Arc position for colour and the start taper is measured
  -- from the *oldest* point, so hue still travels forward as a stroke is painted.
  for j = 1, min(max(1, #path - 1), budget) do
    local here = path[j]
    local there = path[j + 1] or here
    local run = there.arc - here.arc
    local a0, a1 = total - here.arc, total - there.arc
    local taper = run > 0 and (a1 < tail or (s.released and here.arc < tail))
    add_segment(frame, { x = here.x, y = here.y, dx = here.dx or 0, dy = here.dy or 0,
      inv = here.inv or 0, size = s.size, inv_r2 = 1 / (s.size * s.size), taper = taper, taper_in = a0 / tail,
      taper_out = s.released and here.arc / tail or nil, taper_delta = run / tail,
      age = here.age, da = there.age - here.age, inv_life = 1 / s.life, brush = s.brush,
      colour = s.colour, hue = a0 * 0.0035, dh = (a1 - a0) * 0.0035,
      seed = floor(here.x * 3 + here.y * 11) })
    budget = budget - 1
  end
  return budget
end

local function add_stroke(frame, stroke, now, len)
  if type(stroke) ~= "table" or not selected(stroke.planes, frame.slot) then return end
  local pts = stroke.pts
  if type(pts) ~= "table" or #pts == 0 then return end
  local first = max(1, #pts - MAX_POINTS + 1)
  if stroke.mode == "ripples" then
    if type(pts[first]) == "table" then add_ripple(frame, stroke, pts, first, now, len) end
  elseif stroke.mode == "sweeps" then
    add_sweep(frame, stroke, pts, first, now, len)
  elseif stroke.mode == "draw" then
    add_draw(frame, stroke, pts, first, now, len)
  elseif stroke.mode == "slice" then
    add_slice(frame, stroke, pts, first, now, len)
  elseif stroke.mode == "lines" then
    add_lines(frame, stroke, pts, first, now, len)
  elseif stroke.mode == "grid" or stroke.mode == "zoom" then
    add_field(frame, stroke, pts, first, now, len)
  end
end

local function prepare(t, p)
  local cell = max(50, p.width / 32, p.height / 32)
  local frame = { width = p.width, height = p.height, slot = p.slot, cell = cell,
    rows = floor(p.height / cell), cols = floor(p.width / cell),
    ripples = {}, sweeps = {}, slices = {}, lines = {}, stars = {}, grids = {},
    draw = {}, grid = {}, wave_tiles = {}, samples = 0 }
  if frame.slot == "" then frame.empty = true; return frame end
  if type(p.live) == "table" then
    local last = #p.live
    for i = last, max(1, last - MAX_STROKES + 1), -1 do add_stroke(frame, p.live[i], t) end
  end
  local state = p.layers
  if type(state) == "table" and type(state.layers) == "table" then
    local anchor = num(state.anchor)
    if anchor and t >= anchor then
      local elapsed = t - anchor
      local playing = {}
      local last = #state.layers
      for i = last, max(1, last - MAX_LAYERS + 1), -1 do
        local layer = state.layers[i]
        if type(layer) == "table" and not layer.muted and type(layer.events) == "table" then
          local len = num(layer.len)
          if len and len > 0 then playing[#playing + 1] = { events = layer.events, len = len } end
        end
      end
      -- Round robin keeps one densely recorded layer from hiding every other layer under load.
      for offset = 0, MAX_STROKES - 1 do
        for i = 1, #playing do
          local layer = playing[i]
          local idx = #layer.events - offset
          if idx >= 1 then add_stroke(frame, layer.events[idx], elapsed, layer.len) end
        end
      end
    end
  end

  local wave_count = #frame.ripples + #frame.sweeps + #frame.slices + #frame.lines
  local kinds = (#frame.ripples > 0 and 1 or 0) + (#frame.sweeps > 0 and 1 or 0)
    + (#frame.slices > 0 and 1 or 0) + (#frame.lines > 0 and 1 or 0)
  -- Under heavy mixed load, retain the newest field of each kind and reserve
  -- tile slots for different kinds of wave so none starves the others.
  local crowded = wave_count > MAX_TILE_WAVES and #frame.draw > 3
  if crowded then
    frame.stars[2], frame.grids[2] = nil, nil
  end
  local fields = #frame.stars + #frame.grids
  local wave_budget = crowded and 5 or MAX_TILE_WAVES
  frame.tile_kind = kinds > 0 and max(1, floor((wave_budget - fields) / kinds)) or 0
  -- Under load, join across skipped points instead of opening holes in a stroke.
  local stride = max(1, ceil(frame.samples / (crowded and MAX_DABS * 0.5 or MAX_DABS)))
  frame.cell_dabs = #frame.draw == 1 and max(5, MAX_CELL_DABS - 2 * fields - min(4, wave_count))
    or max(3, (stride > 1 and 6 or 9) - fields - min(2, wave_count))
  local budget = MAX_DABS
  for k = 1, #frame.draw do
    budget = draw_path(frame, frame.draw[k], stride, budget)
    if budget <= 0 then break end
  end
  frame.draw = nil
  frame.waves = wave_count > 0
  frame.empty = not next(frame.grid) and not frame.waves and #frame.stars == 0 and #frame.grids == 0
  return frame
end

-- Cache wave candidates only for tiles that actually contain LEDs. The ring's inner and
-- outer edges and the sweep's full projected width must both be checked at tile scale.
local function wave_tile(frame, col, row)
  local tiles = frame.wave_tiles[row]
  if not tiles then tiles = {}; frame.wave_tiles[row] = tiles end
  local tile = tiles[col]
  if tile ~= nil then return tile end
  local cell = frame.cell
  local cx, cy = (col + 0.5) * cell, (row + 0.5) * cell
  local half = cell * 0.5
  local ripples, sweeps, slices, lines = {}, {}, {}, {}
  local cap = frame.tile_kind
  for i = 1, #frame.ripples do
    local w = frame.ripples[i]
    local dx, dy = abs(w.x - cx), abs(w.y - cy)
    if max(dx - half, 0) ^ 2 + max(dy - half, 0) ^ 2 < w.far
        and (dx + half) ^ 2 + (dy + half) ^ 2 >= w.near then
      ripples[#ripples + 1] = w
      if #ripples == cap then break end
    end
  end
  for i = 1, #frame.sweeps do
    local w = frame.sweeps[i]
    local d = w.front - cx * w.dx - cy * w.dy
    if d + w.extent > -w.size and d - w.extent < w.tail then
      sweeps[#sweeps + 1] = w
      if #sweeps == cap then break end
    end
  end
  for i = 1, #frame.slices do
    local w = frame.slices[i]
    local x, y = cx - w.x, cy - w.y
    local along = x * w.dx + y * w.dy
    local gap = max(0, min(w.gap, (w.tip - along + w.extent) * 0.5))
    if abs(x * w.dy - y * w.dx) < gap + w.edge + w.extent then
      slices[#slices + 1] = w
      if #slices == cap then break end
    end
  end
  local line_cap = max(2, cap)
  for i = 1, #frame.lines do
    local w = frame.lines[i]
    local d = w.front - cx * w.dx - cy * w.dy
    if d + w.extent > -w.edge and d - w.extent < w.span + w.edge then
      lines[#lines + 1] = w
      if #lines == line_cap then break end
    end
  end
  tile = (#ripples + #sweeps + #slices + #lines > 0)
    and { ripples = ripples, sweeps = sweeps, slices = slices, lines = lines } or false
  tiles[col] = tile
  return tile
end

local cache, cache_t, cache_live, cache_layers
local function brush_rgb(dab, strength, u, x, y, n)
  local a, seed = dab.age + dab.da * u, dab.seed
  local hue = dab.hue + dab.dh * u
  if dab.brush == "rainbow" then
    return hsv(hue + a * 0.36, 0.95, strength)
  elseif dab.brush == "glitter" then
    local flicker = hash(n + seed, floor(a * 19))
    local c = dab.colour
    if flicker < 0.16 then return strength, strength * 0.93, strength end
    local k = strength * (0.04 + 0.27 * flicker ^ 5)
    return c.r * k, c.g * k, c.b * k
  elseif dab.brush == "twinkle" then
    local phase = a * 0.95 + hash(n, seed)
    local f = phase - floor(phase)
    local spark = strength * max(0, 1 - 7 * abs(f - 0.25)) ^ 2
    local r, g, b = hsv(hue + x * 0.006 + y * 0.01 + a * 0.06, 0.88, strength * 0.43)
    return r + spark, g + spark, b + spark
  else -- rising hot core, crackling orange tongues and occasional golden sparks
    local up = (dab.y + u * dab.dy - y) / dab.size
    local flicker = noise(x * 0.075 + seed, up * 3 - a * 8)
    local spark = hash(n + seed, floor(a * 15)) > 0.95 and 0.24 or 0
    local heat = clamp(0.63 - 0.37 * up + 0.44 * flicker + spark)
    local k = strength * (0.48 + 0.52 * flicker)
    return k, k * heat ^ 2 * 0.85, k * heat ^ 6 * 0.38
  end
end

local function star_brightness(w, x, y)
  x, y = x - w.x, y - w.y
  local d2 = x * x + y * y
  if d2 < 25 then return 0 end
  local radial = log(d2 * 0.04) * (w.radial * 0.5)
  if radial >= 7 then return 0 end
  local u = radial - w.phase
  local v = angle(y, x) * (11 / TAU) - w.rot - radial * w.spiral
  local i, j = floor(u), floor(v)
  local key = (i % 7) * 11 + j % 11
  local star = w.cells[key]
  if not star then
    star = { 0.36 + 0.28 * hash(key, 13), 0.36 + 0.28 * hash(key, 47), 0.26 + 0.10 * hash(key, 23) }
    w.cells[key] = star
  end
  local dx, dy = abs(u - i - star[1]), abs(v - j - star[2])
  local d = dx + dy
  if d >= star[3] then return 0 end
  return min(1, (1 - d / star[3]) * 2.6) * w.fade
end

local function draw_rgb(cell, x, y, n)
  local best, strength, best_u = nil, 0, 0
  for i = 1, #cell do
    local seg = cell[i]
    if x > seg.left and x < seg.right and y > seg.top and y < seg.bottom then
      local dx, dy = x - seg.x, y - seg.y
      local u = (dx * seg.dx + dy * seg.dy) * seg.inv
      if u < 0 then u = 0 elseif u > 1 then u = 1 end
      dx, dy = dx - u * seg.dx, dy - u * seg.dy
      local d2 = dx * dx + dy * dy
      if seg.taper then
        local progress = seg.taper_delta * u
        local k = min(1, seg.taper_in - progress)
        if seg.taper_out then k = min(k, seg.taper_out + progress) end
        local taper = 0.10 + 0.90 * max(0, k)
        d2 = d2 / (taper * taper)
      end
      local k = 1 - d2 * seg.inv_r2
      if k > 0 then
        k = k * k * (1 - (seg.age + seg.da * u) * seg.inv_life)
        if k > strength then best, strength, best_u = seg, k, u end
      end
    end
  end
  if best then return brush_rgb(best, strength, best_u, x, y, n) end
  return 0, 0, 0
end

local function wave_rgb(tile, x, y)
  local r, g, b, white = 0, 0, 0, 0
  local ripples = tile.ripples
  for i = 1, #ripples do
    local w = ripples[i]
    local dx, dy = x - w.x, y - w.y
    local d2 = dx * dx + dy * dy
    if d2 >= w.near and d2 < w.far then
      local k = 1 - abs(sqrt(d2) - w.radius) * w.inv_band
      k = k * k * w.fade
      r, g, b = r + w.r * k, g + w.g * k, b + w.b * k
    end
  end
  local sweeps = tile.sweeps
  for i = 1, #sweeps do
    local w = sweeps[i]
    local d = w.front - x * w.dx - y * w.dy
    if d > -w.size and d < w.tail then
      local k = 1 - (d < 0 and -d / w.size or d / w.tail)
      k = k * k * w.fade
      r, g, b = r + w.r * k, g + w.g * k, b + w.b * k
    end
  end
  for i = 1, #tile.slices do
    local w = tile.slices[i]
    local dx, dy = x - w.x, y - w.y
    local gap = max(0, min(w.gap, (w.tip - dx * w.dx - dy * w.dy) * 0.5))
    local d = abs(dx * w.dy - dy * w.dx)
    if d < gap then
      local k = min(1, (gap - d) / w.edge) * w.fade
      r, g, b = r + w.r * k, g + w.g * k, b + w.b * k
    end
    local edge = abs(d - gap)
    if edge < w.edge then white = white + (1 - edge / w.edge) * w.fade end
  end
  for i = 1, #tile.lines do
    local w = tile.lines[i]
    local d = w.front - x * w.dx - y * w.dy
    if d > -w.edge and d < w.span + w.edge then
      local wave = abs(d - floor(d * w.inv_spacing + 0.5) * w.spacing)
      if wave < w.edge then white = white + (1 - wave * w.inv_edge) * w.fade end
    end
  end
  return r, g, b, white
end

function plane(x, y, t, p, n)
  if not cache or t ~= cache_t or p.live ~= cache_live or p.layers ~= cache_layers
      or p.slot ~= cache.slot or p.width ~= cache.width or p.height ~= cache.height then
    cache = prepare(t, p)
    cache_t, cache_live, cache_layers = t, p.live, p.layers
  end
  if cache.empty then return 0, 0, 0 end
  x, y = x * p.width, y * p.height
  local col, row = floor(x / cache.cell), floor(y / cache.cell)
  local r, g, b, white = 0, 0, 0, 0
  local tile = cache.waves and wave_tile(cache, col, row)
  if tile then r, g, b, white = wave_rgb(tile, x, y) end
  if white >= 1 then return 1, 1, 1 end
  for i = 1, #cache.grids do
    local w = cache.grids[i]
    local dx, dy = x - w.x, y - w.y
    local gx, gy = dx * w.c + dy * w.s, dy * w.c - dx * w.s
    local d = min(abs((gx + w.half) % w.spacing - w.half), abs((gy + w.half) % w.spacing - w.half))
    if d < w.edge then
      white = white + (1 - d / w.edge) * w.fade
      if white >= 1 then return 1, 1, 1 end
    end
  end
  for i = 1, #cache.stars do
    white = white + star_brightness(cache.stars[i], x, y)
    if white >= 1 then return 1, 1, 1 end
  end
  local cells = cache.grid[row]
  local cell = cells and cells[col]
  if cell then
    local cr, cg, cb = draw_rgb(cell, x, y, n)
    r, g, b = r + cr, g + cg, b + cb
  end
  return min(r + white, 1), min(g + white, 1), min(b + white, 1)
end
