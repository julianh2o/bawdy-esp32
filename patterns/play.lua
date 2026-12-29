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
local MAX_WAVES, MAX_DABS, MAX_CELL_DABS = 24, 512, 10
local CELL = 100
local RIPPLE_SPEED, RIPPLE_AGE = 360, 2
local SWEEP_SPEED, SWEEP_AGE = 360, 0.45
local BRUSH_AGE = { rainbow = 3, glitter = 4, twinkle = 8, flame = 3 }
local abs, min, max, floor, ceil = math.abs, math.min, math.max, math.floor, math.ceil
local sqrt, angle = math.sqrt, math.atan2 or math.atan
local TAU = 2 * math.pi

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
  out[#out + 1] = { x = x * frame.width, y = y * frame.height, radius = radius, band = band,
    near = max(0, radius - band) ^ 2, far = (radius + band) ^ 2,
    r = r, g = g, b = b, fade = (1 - a / RIPPLE_AGE) ^ 1.5 }
end

local function add_sweep(frame, stroke, pts, first, now, len)
  local out = frame.sweeps
  if #out >= MAX_WAVES then return end
  -- Capture order crosses the loop seam. Pick the newest *by age*, then take the direction
  -- from the preceding non-stationary sample in capture order, not from the overall gesture.
  local head, a, x, y
  local ended = num(stroke["end"])
  local release = age(now, ended, len)
  local terminal = len and ended and age(ended, type(pts[#pts]) == "table" and num(pts[#pts][1]), len)
  local last = #pts
  if ended and release >= SWEEP_AGE and release < math.huge then
    local start = age(now, type(pts[first]) == "table" and num(pts[first][1]), len)
    if not len or start >= release then return end
  end
  -- A completed loop stroke whose release has just passed uses the final sample. During a
  -- stroke, ignore the previous cycle's tail and select the sample at the current phase.
  for i = last, first, -1 do
    local pt = pts[i]
    local px, py = xy(pt, 2)
    if px then
      local pa = age(now, num(pt[1]), len)
      if pa < (a or math.huge) then head, a, x, y = i, pa, px, py end
    end
  end
  if not head then return end
  local playing_release = release <= a + 0.000001
  if playing_release and release >= SWEEP_AGE then return end
  if len and not ended and a >= SWEEP_AGE then return end
  -- A sample from the preceding cycle can still be the latest just before a new gesture.
  -- Once release is past, only the real final sample can furnish the travelling tail.
  if playing_release and terminal and a > release + terminal + 0.000001 then return end
  local px, py, dx, dy, d2
  for i = head - 1, first, -1 do
    px, py = xy(pts[i], 2)
    if px then
      dx, dy = (x - px) * frame.width, (y - py) * frame.height
      d2 = dx * dx + dy * dy
      if d2 > 0.04 then break end
    end
  end
  if not d2 or d2 <= 0.04 then return end -- no movement yet (e.g. a tap)
  local norm = sqrt(d2)
  dx, dy = dx / norm, dy / norm
  local front = x * frame.width * dx + y * frame.height * dy
  local fade = 1
  if playing_release then
    front = front + release * SWEEP_SPEED
    fade = 1 - release / SWEEP_AGE
  end
  local c = color(type(stroke.colour) == "string" and stroke.colour or "#ff8040")
  local size = clamp(num(stroke.size) or 45, 8, 160)
  out[#out + 1] = { dx = dx, dy = dy, front = front, size = size, tail = size * 3,
    extent = CELL * 0.5 * (abs(dx) + abs(dy)), fade = fade, r = c.r, g = c.g, b = c.b }
end

local function add_dab(grid, dab)
  local x, y, size = dab.x, dab.y, dab.size
  for j = floor((y - size) / CELL), floor((y + size) / CELL) do
    local row = grid[j]
    if not row then row = {}; grid[j] = row end
    for i = floor((x - size) / CELL), floor((x + size) / CELL) do
      local cell = row[i]
      if not cell then cell = {}; row[i] = cell end
      if #cell < MAX_CELL_DABS then cell[#cell + 1] = dab end
    end
  end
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
    local life = BRUSH_AGE[stroke.brush]
    if not life then return end
    local last = pts[#pts]
    -- Live paths are chronological, so if their tip is expired the whole path is expired.
    if not len and type(last) == "table" and now - (num(last[1]) or now) >= life then return end
    local c = color(type(stroke.colour) == "string" and stroke.colour or "#ffdaff")
    local queue = frame.draw
    queue[#queue + 1] = { pts = pts, first = first, now = now, len = len, life = life,
      size = clamp(num(stroke.size) or 40, 5, 160), brush = stroke.brush, colour = c }
    frame.samples = frame.samples + #pts - first + 1
  end
end

local function prepare(t, p)
  local frame = { width = p.width, height = p.height, slot = p.slot,
    ripples = {}, sweeps = {}, draw = {}, grid = {}, wave_tiles = {}, samples = 0 }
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

  -- Visit each stroke's newest sample first. Thin paths proportionally only when the total
  -- sampling load is high; short strokes still get a sample. The cell limit bounds pixel work
  -- even if all samples on the plane land under one finger.
  local stride = max(1, ceil(frame.samples / MAX_DABS))
  for offset = 0, MAX_POINTS - 1, stride do
    for k = 1, #frame.draw do
      local s = frame.draw[k]
      local i = #s.pts - offset
      if i >= s.first then
        local pt = s.pts[i]
        local x, y = xy(pt, 2)
        if x then
          local a = age(s.now, num(pt[1]), s.len)
          if a < s.life then
            add_dab(frame.grid, { x = x * frame.width, y = y * frame.height, age = a,
              size = s.size, r2 = s.size ^ 2, fade = 1 - a / s.life, brush = s.brush,
              colour = s.colour, hue = i * 0.071, seed = i * 307 + floor(x * 993 + y * 1999) })
          end
        end
      end
    end
  end
  frame.draw = nil
  frame.empty = not next(frame.grid) and #frame.ripples == 0 and #frame.sweeps == 0
  return frame
end

-- Cache wave candidates only for tiles that actually contain LEDs. The ring's inner and
-- outer edges and the sweep's full projected width must both be checked at tile scale.
local function wave_tile(frame, col, row)
  local tiles = frame.wave_tiles[row]
  if not tiles then tiles = {}; frame.wave_tiles[row] = tiles end
  local tile = tiles[col]
  if tile ~= nil then return tile end
  local cx, cy = (col + 0.5) * CELL, (row + 0.5) * CELL
  local half = CELL * 0.5
  local ripples, sweeps = {}, {}
  for i = 1, #frame.ripples do
    local w = frame.ripples[i]
    local dx, dy = abs(w.x - cx), abs(w.y - cy)
    if max(dx - half, 0) ^ 2 + max(dy - half, 0) ^ 2 < w.far
        and (dx + half) ^ 2 + (dy + half) ^ 2 >= w.near then
      ripples[#ripples + 1] = w
    end
  end
  for i = 1, #frame.sweeps do
    local w = frame.sweeps[i]
    local d = w.front - cx * w.dx - cy * w.dy
    if d + w.extent > -w.size and d - w.extent < w.tail then sweeps[#sweeps + 1] = w end
  end
  tile = (#ripples > 0 or #sweeps > 0) and { ripples = ripples, sweeps = sweeps } or false
  tiles[col] = tile
  return tile
end

local cache, cache_t, cache_live, cache_layers
local function brush_rgb(dab, strength, x, y, n)
  local a, seed = dab.age, dab.seed
  if dab.brush == "rainbow" then
    return hsv(dab.hue + a * 0.36, 0.95, strength)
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
    local r, g, b = hsv(dab.hue + x * 0.006 + y * 0.01 + a * 0.06, 0.88, strength * 0.43)
    return r + spark, g + spark, b + spark
  else -- rising hot core, crackling orange tongues and occasional golden sparks
    local up = (dab.y - y) / dab.size
    local flicker = noise(x * 0.075 + seed, up * 3 - a * 8)
    local spark = hash(n + seed, floor(a * 15)) > 0.95 and 0.24 or 0
    local heat = clamp(0.63 - 0.37 * up + 0.44 * flicker + spark)
    local k = strength * (0.48 + 0.52 * flicker)
    return k, k * heat ^ 2 * 0.85, k * heat ^ 6 * 0.38
  end
end

function plane(x, y, t, p, n)
  if not cache or t ~= cache_t or p.live ~= cache_live or p.layers ~= cache_layers
      or p.slot ~= cache.slot or p.width ~= cache.width or p.height ~= cache.height then
    cache = prepare(t, p)
    cache_t, cache_live, cache_layers = t, p.live, p.layers
  end
  if cache.empty then return 0, 0, 0 end
  x, y = x * p.width, y * p.height
  local r, g, b = 0, 0, 0
  local col, row = floor(x / CELL), floor(y / CELL)
  local cells = cache.grid[row]
  local cell = cells and cells[col]
  if cell then
    local best, strength = nil, 0
    for i = 1, #cell do
      local dab = cell[i]
      local dx, dy = x - dab.x, y - dab.y
      local d2 = dx * dx + dy * dy
      if d2 < dab.r2 then
        local k = 1 - d2 / dab.r2
        k = k * k * dab.fade
        if k > strength then best, strength = dab, k end
      end
    end
    if best then r, g, b = brush_rgb(best, strength, x, y, n) end
  end
  if #cache.ripples == 0 and #cache.sweeps == 0 then return min(r, 1), min(g, 1), min(b, 1) end
  local tile = wave_tile(cache, col, row)
  if not tile then return min(r, 1), min(g, 1), min(b, 1) end
  local ripples = tile.ripples
  for i = 1, #ripples do
    local w = ripples[i]
    local dx, dy = x - w.x, y - w.y
    local d2 = dx * dx + dy * dy
    if d2 >= w.near and d2 < w.far then
      local k = (1 - abs(sqrt(d2) - w.radius) / w.band) ^ 2 * w.fade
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
  return min(r, 1), min(g, 1), min(b, 1)
end
