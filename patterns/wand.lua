-- Magic wand: shockwaves launched from the /wand page (phone accelerometer + touch pad).
-- The page appends waves to the live value "wand.waves": {t0, dir, speed, hue, chaos, seed}, newest last.
--   t0: lightd time (unix seconds) the wave was launched; dir: 1 = starts at the strip's left end and travels
--   right, -1 = the reverse; speed: strip lengths per second; hue, chaos: 0..1; seed: integer.
-- "wand.flips" is a list of booleans in run-target order: true mirrors that strip (its left end is the far one).
params = {
  waves = { type = "api", key = "wand.waves" },
  flips = { type = "api", key = "wand.flips" },
  width = { type = "number", default = 0.08, min = 0.01, max = 0.4, step = 0.01, label = "Head width (share of strip)" },
  tail = { type = "number", default = 0.25, min = 0, max = 1, step = 0.01, label = "Tail length (share of strip)" },
  level = { type = "number", default = 1, min = 0, max = 1, step = 0.01 },
}

local MAX_WAVES = 8
local MAX_AGE = 6 -- seconds; the page drops older waves too
local SPARKLE_REACH = 0.12 -- sparkles can sit this far behind the end of the tail
local abs, max, min, floor = math.abs, math.max, math.min, math.floor

local function num(v, default)
  if type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge then return v end
  return default
end

-- Cheap 1D value noise in [0, 1): two hashes and a smoothstep.
local function noise1(x, seed)
  local i = floor(x)
  local f = x - i
  f = f * f * (3 - 2 * f)
  local a = hash(i, seed)
  return a + (hash(i + 1, seed) - a) * f
end

-- Per-frame work (validating waves, where each front is) is done once per (t, waves) and shared by every pixel
-- and strip of the frame. This is a cache, not state: it's rebuilt from t and p alone.
local cache_t, cache_waves, cache_width, cache_tail, live = nil, nil, nil, nil, {}

local function frame(t, waves, width, tail)
  if t == cache_t and waves == cache_waves and width == cache_width and tail == cache_tail then return live end
  cache_t, cache_waves, cache_width, cache_tail = t, waves, width, tail
  live = {}
  local last = #waves
  for i = last, max(1, last - MAX_WAVES + 1), -1 do
    local w = waves[i]
    local t0 = type(w) == "table" and num(w.t0, nil)
    if t0 then
      local age = t - t0
      local speed = clamp(num(w.speed, 1), 0.01, 50)
      local front = age * speed
      if age >= 0 and age <= MAX_AGE and front - width - tail - SPARKLE_REACH < 1 then
        local chaos = clamp(num(w.chaos, 0))
        local seed = floor(num(w.seed, 0)) % 1000003
        if chaos > 0 then front = front + chaos * 0.05 * (noise1(t * 4, seed) * 2 - 1) end
        live[#live + 1] = {
          front = front, back = w.dir == -1, hue = num(w.hue, 0), chaos = chaos, seed = seed,
          tick = floor(t * 20), flick = t * 9,
        }
      end
    end
  end
  return live
end

function pixel(n, t, p)
  local waves = p.waves
  if type(waves) ~= "table" then return 0, 0, 0 end
  local width = max(num(p.width, 0.08), 0.001)
  local tail = max(num(p.tail, 0.25), 0)
  local active = frame(t, waves, width, tail)
  if #active == 0 then return 0, 0, 0 end

  local x = COUNT > 1 and n / (COUNT - 1) or 0
  local flips = p.flips
  if type(flips) == "table" then
    local f = flips[(p.strip or 0) + 1]
    if f == true or f == 1 then x = 1 - x end
  end

  local r, g, b = 0, 0, 0
  for i = 1, #active do
    local w = active[i]
    local d = w.front - (w.back and 1 - x or x) -- > 0: the front has passed this pixel
    if d > -width and d < width + tail + SPARKLE_REACH then
      local k, white, hue, chaos = 0, 0, w.hue, w.chaos
      if d < width and d > -width then k = smoothstep(1 - abs(d) / width) end -- the bright head
      local tk = 0
      if d > 0 and d < tail then -- tail: falls off roughly like exp(-4 d / tail), reaching 0 at its end
        local u = 1 - d / tail
        u = u * u
        tk = 0.75 * u * u
      end
      local nz = 0.5 -- noise that drives the tail flicker and the hue jitter
      if chaos > 0 and (k > 0 or tk > 0) then
        nz = noise1(n * 0.3 - w.flick, w.seed)
        tk = tk * (1 - chaos * 0.85 * nz)
      end
      if tk > k then k = tk end
      if chaos > 0 and d > 0 and hash(n + w.seed * 7919, w.tick) < chaos * 0.15 then
        k, white = max(k, 0.9), 0.6 -- a sparkle left behind the front
      end
      if k > 0 then
        local wr, wg, wb = hsv(hue + chaos * 0.15 * (nz * 2 - 1), 1 - white, k)
        r, g, b = r + wr, g + wg, b + wb
      end
    end
  end
  local level = clamp(num(p.level, 1))
  return min(r, 1) * level, min(g, 1) * level, min(b, 1) * level
end
