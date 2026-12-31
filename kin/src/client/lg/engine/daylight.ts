/* Where the sun and the moon stand, and what that does to a place.
   One tuned hour per place, relit for every other hour. The ratios come from a small table keyed by how high the sun stands.
   Positions are computed for the caller's own latitude, longitude and time zone; nothing here knows a home town. */
import { hex255, rgb255 } from './colour.js'
import type { ArcSample, DayTuple, LookState, SeasonName, SkySample, UiKey, UiPalette, Vec2, Vec3 } from './types.js'

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

export const mix3 = (a: Vec3, b: Vec3, t: number): Vec3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]

/** Smoothstep. Works in both directions: smooth(-4, -10, x) rises while x falls. */
export const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/* The curve */

export interface DaylightStop {
  /** the sun's altitude in degrees */
  alt: number
  zen: Vec3
  hor: Vec3
  sun: Vec3
  amb: Vec3
  glow: Vec3
  expo: number
}

const stop = (alt: number, zen: Vec3, hor: Vec3, sun: Vec3, amb: Vec3, glow: Vec3, expo: number): DaylightStop => ({
  alt,
  zen,
  hor,
  sun,
  amb,
  glow,
  expo,
})

export const DAYLIGHT_STOPS: readonly DaylightStop[] = [
  // altitude, zenith, horizon, sun, ambient, glow, exposure
  stop(-14, [0.0014, 0.0029, 0.0105], [0.011, 0.0185, 0.043], [0.03, 0.036, 0.055], [0.026, 0.041, 0.082], [0.1, 0.12, 0.14], 2.2),
  stop(-7, [0.008, 0.018, 0.06], [0.06, 0.062, 0.118], [0.12, 0.1, 0.14], [0.045, 0.062, 0.122], [0.2, 0.6, 1], 1.85),
  stop(-2, [0.03, 0.053, 0.148], [0.35, 0.175, 0.165], [1, 0.4, 0.23], [0.092, 0.098, 0.162], [0.7, 1.25, 1.75], 1.36),
  stop(2, [0.06, 0.095, 0.225], [0.67, 0.3, 0.19], [2.4, 0.96, 0.4], [0.122, 0.126, 0.19], [1.15, 1.2, 1.35], 1.1),
  stop(10, [0.095, 0.175, 0.4], [0.68, 0.47, 0.37], [3.3, 2.05, 1.2], [0.15, 0.185, 0.275], [1, 1, 1], 1),
  stop(28, [0.12, 0.26, 0.56], [0.6, 0.62, 0.64], [3.6, 3, 2.3], [0.23, 0.29, 0.38], [0.9, 0.7, 0.6], 0.86),
  stop(62, [0.11, 0.27, 0.62], [0.56, 0.65, 0.74], [3.8, 3.4, 2.9], [0.27, 0.33, 0.41], [0.9, 0.6, 0.5], 0.8),
]

/** The curve at any altitude, held at both ends. */
export function daylightAt(alt: number): DaylightStop {
  let below = DAYLIGHT_STOPS[0]!
  if (alt <= below.alt) return below
  for (const above of DAYLIGHT_STOPS) {
    if (alt < above.alt) {
      const t = smooth(below.alt, above.alt, alt)
      return {
        alt: lerp(below.alt, above.alt, t),
        zen: mix3(below.zen, above.zen, t),
        hor: mix3(below.hor, above.hor, t),
        sun: mix3(below.sun, above.sun, t),
        amb: mix3(below.amb, above.amb, t),
        glow: mix3(below.glow, above.glow, t),
        expo: lerp(below.expo, above.expo, t),
      }
    }
    below = above
  }
  return below
}

/** One palette on its way to another. Colours the second does not have stay as they are. */
export function mixPalette(a: UiPalette, b: Partial<UiPalette>, t: number): UiPalette {
  const out = { ...a }
  for (const k of Object.keys(a) as UiKey[]) {
    const to = b[k]
    if (to) out[k] = hex255(mix3(rgb255(a[k]), rgb255(to), t))
  }
  return out
}

/** One look on its way to another. Numbers and equally long lists travel, everything else changes over half way. */
function blend(A: LookState, B: Partial<LookState>, t: number): LookState {
  const from = A as unknown as Record<string, unknown>
  const out: Record<string, unknown> = { ...from }
  for (const [k, y] of Object.entries(B)) {
    const x = from[k]
    if (k === 'ui') out[k] = mixPalette((x ?? y) as UiPalette, y as UiPalette, t)
    else if (typeof y === 'number' && typeof x === 'number') out[k] = lerp(x, y, t)
    else if (Array.isArray(y) && Array.isArray(x) && x.length === y.length && k !== 'sun')
      out[k] = (x as number[]).map((v, i) => lerp(v, (y as number[])[i]!, t))
    else out[k] = t > 0.5 ? y : x
  }
  return out as unknown as LookState
}

/** The same place at another hour. */
export function applyDaylight(look: LookState, sky: SkySample): LookState {
  const a = sky.alt
  const k = daylightAt(a)
  const k0 = daylightAt(look.alt0 ?? 10)
  const night = smooth(-4, -10, a)
  const by = (c: Vec3, to: Vec3, at: Vec3): Vec3 => [(c[0] * to[0]) / at[0], (c[1] * to[1]) / at[1], (c[2] * to[2]) / at[2]]
  const L: LookState = { ...look }
  L.uZen = by(look.uZen, k.zen, k0.zen)
  L.uHor = by(look.uHor, k.hor, k0.hor)
  L.uSunC = by(look.uSunC, k.sun, k0.sun)
  L.uAmb = by(look.uAmb, k.amb, k0.amb)
  L.uGlow = by(look.uGlow, k.glow, k0.glow)
  L.expo = (look.expo * k.expo) / k0.expo
  L.uNight = night
  L.sun = sky.sunPos
  L.stars = 0.85 * night
  L.lamp = 0.2 + 0.8 * smooth(6, -6, a)
  L.fly = (look.fly || 0) * smooth(-3, -9, a)
  L.nightTint = look.after ? 0 : (look.nightTint ?? 0.72)

  // after dark the moon takes over from the sun
  const m = sky.moonUp ? Math.min(1, 0.25 + sky.lit) * smooth(-2, 12, sky.moonAlt) : 0
  if (a < -6) {
    L.sun = sky.moonUp ? sky.moonPos : [0.5, 1.2]
    const g = lerp(0.12, 1.05, m) * night
    L.uSunC = mix3(L.uSunC, [0.62 * g, 0.74 * g, 1.02 * g], night)
    L.uGlow = mix3(L.uGlow, [0.1, 0.055 + 0.02 * m, 0.012], night)
    L.expo *= lerp(1, 0.92, m * night)
  }
  if (look.rays) {
    const [r0, r1, r2, r3] = look.rays
    L.rays = [r0, r1, r2, r3 * lerp(1, 0.55 * m, night)]
  }

  // the interface warms at sunset and cools after dark
  const dusk = Math.exp(-Math.pow((a - 1) / 5, 2))
  const ui = { ...look.ui }
  const to = (q: UiKey, c: Vec3, t: number): void => {
    ui[q] = hex255(mix3(rgb255(ui[q]), c, t))
  }
  const lean = (set: Partial<UiPalette>, t: number): void => {
    for (const [q, c] of Object.entries(set) as [UiKey, string][]) to(q, rgb255(c), t)
  }
  // and around noon it leans towards the second colour of the place: pollen, water, pale gold, snow light
  if (look.noon) {
    const f = (sky.when - sky.sun.rose) / (sky.sun.sets - sky.sun.rose)
    lean(look.noon, 0.62 * (f > 0 && f < 1 ? smooth(0.8, 1, Math.sin(Math.PI * f)) : 0))
  }
  to('lum', [255, 178, 138], 0.5 * dusk)
  to('accent', [255, 196, 164], 0.45 * dusk)
  to('depth', [150, 96, 122], 0.4 * dusk)
  to('lum', [172, 200, 240], 0.42 * night)
  to('accent', [190, 214, 248], 0.4 * night)
  to('depth', [74, 104, 158], 0.45 * night)
  // brown panes and a blue night would cancel each other to grey
  if (look.after_dark) lean(look.after_dark, 0.9 * night)
  L.ui = ui

  const s = look.smoke
  L.smoke = mix3(s, [s[0] * 0.42, s[1] * 0.55, s[2] * 0.95], night)
  L.shade = lerp(look.shade || 0, (look.shade || 0) * 0.5, night)

  // a place may bring its own tuned night
  if (look.after) return blend(L, { ...look.after(), sun: L.sun, uNight: L.uNight }, smooth(-5, -11, a))
  return L
}

/* Civil time in the caller's zone */

export interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const formats = new Map<string, Intl.DateTimeFormat>()

/** A formatter for an IANA zone. A name the platform does not know falls back to UTC. */
function zoneFormat(tz: string): Intl.DateTimeFormat {
  const known = formats.get(tz)
  if (known) return known
  const build = (timeZone: string): Intl.DateTimeFormat =>
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
  let made: Intl.DateTimeFormat
  try {
    made = build(tz)
  } catch {
    made = build('UTC')
  }
  formats.set(tz, made)
  return made
}

/** What the clock on the wall says there. */
export function zonedParts(ms: number, tz = 'UTC'): ZonedParts {
  const out: ZonedParts = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 }
  for (const { type, value } of zoneFormat(tz).formatToParts(new Date(ms))) {
    if (Object.hasOwn(out, type)) out[type as keyof ZonedParts] = Number(value)
  }
  out.hour %= 24
  return out
}

/** The time of day in hours, there. */
export function hourAt(ms: number, tz = 'UTC'): number {
  const { hour, minute } = zonedParts(ms, tz)
  return hour + minute / 60
}

function zoneOffset(ms: number, tz: string): number {
  const p = zonedParts(ms, tz)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}

/** The moment at which the clock on the wall there says this hour of this day, to the minute. */
export function zonedToUtc(date: DayTuple, hour: number, tz = 'UTC'): number {
  const wall = Date.UTC(date[0], date[1] - 1, date[2], 0, Math.round(hour * 60))
  // the offset at the first guess may be the one from the other side of a clock change
  return wall - zoneOffset(wall - zoneOffset(wall, tz), tz)
}

/* Sun and moon
   Low-precision series (sun about .01 degrees, moon about 1 degree), which is far finer than anything drawn here. */

const RAD = Math.PI / 180
const DAY_MS = 86400000
const HALF_DAY = DAY_MS / 2
const TILT = RAD * 23.4397
/** the sun's upper edge touches the horizon, refraction included */
const SUN_HORIZON = -0.833
/** the same for the moon, parallax included */
const MOON_HORIZON = 0.13

interface Equatorial {
  ra: number
  dec: number
}

const sinceJ2000 = (ms: number): number => ms / DAY_MS - 10957.5

const equatorial = (l: number, b: number): Equatorial => ({
  ra: Math.atan2(Math.sin(l) * Math.cos(TILT) - Math.tan(b) * Math.sin(TILT), Math.cos(l)),
  dec: Math.asin(Math.sin(b) * Math.cos(TILT) + Math.cos(b) * Math.sin(TILT) * Math.sin(l)),
})

function sunCoords(d: number): Equatorial {
  const M = RAD * (357.5291 + 0.98560028 * d)
  const centre = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M))
  return equatorial(M + centre + RAD * 102.9372 + Math.PI, 0)
}

function moonCoords(d: number): Equatorial & { km: number } {
  const L = RAD * (218.316 + 13.176396 * d)
  const M = RAD * (134.963 + 13.064993 * d)
  const F = RAD * (93.272 + 13.22935 * d)
  return { ...equatorial(L + RAD * 6.289 * Math.sin(M), RAD * 5.128 * Math.sin(F)), km: 385001 - 20905 * Math.cos(M) }
}

const hourAngle = (d: number, lon: number, ra: number): number => RAD * (280.16 + 360.9856235 * d + lon) - ra

const altitude = (H: number, lat: number, dec: number): number =>
  Math.asin(Math.sin(lat * RAD) * Math.sin(dec) + Math.cos(lat * RAD) * Math.cos(dec) * Math.cos(H)) / RAD

/** Geometric altitude of the sun in degrees. */
export function sunAltitude(ms: number, lat = 0, lon = 0): number {
  const d = sinceJ2000(ms)
  const c = sunCoords(d)
  return altitude(hourAngle(d, lon, c.ra), lat, c.dec)
}

/** Geometric altitude of the moon in degrees. */
export function moonAltitude(ms: number, lat = 0, lon = 0): number {
  const d = sinceJ2000(ms)
  const c = moonCoords(d)
  return altitude(hourAngle(d, lon, c.ra), lat, c.dec)
}

export const moonIsUp = (ms: number, lat = 0, lon = 0): boolean => moonAltitude(ms, lat, lon) > MOON_HORIZON

/** How much of the moon is lit, and where in its month it stands. */
export function moonPhase(ms: number): { lit: number; phase: number; limb: number } {
  const d = sinceJ2000(ms)
  const s = sunCoords(d)
  const m = moonCoords(d)
  const km = 149598000
  const dra = s.ra - m.ra
  const cos = Math.sin(s.dec) * Math.sin(m.dec) + Math.cos(s.dec) * Math.cos(m.dec) * Math.cos(dra)
  const apart = Math.acos(Math.max(-1, Math.min(1, cos)))
  const inc = Math.atan2(km * Math.sin(apart), m.km - km * Math.cos(apart))
  const limb = Math.atan2(
    Math.cos(s.dec) * Math.sin(dra),
    Math.sin(s.dec) * Math.cos(m.dec) - Math.cos(s.dec) * Math.sin(m.dec) * Math.cos(dra),
  )
  return { lit: (1 + Math.cos(inc)) / 2, phase: 0.5 + (0.5 * inc * (limb < 0 ? -1 : 1)) / Math.PI, limb }
}

/** How far the bright limb of the moon leans from the zenith, in radians, counter-clockwise. */
export function moonLean(ms: number, lat = 0, lon = 0): number {
  const d = sinceJ2000(ms)
  const c = moonCoords(d)
  const H = hourAngle(d, lon, c.ra)
  const parallactic = Math.atan2(Math.sin(H), Math.tan(lat * RAD) * Math.cos(c.dec) - Math.sin(c.dec) * Math.cos(H))
  return moonPhase(ms).limb - parallactic
}

/** When a curve crosses a level between two moments, one of which lies above it and one below. */
function crossing(curve: (ms: number) => number, from: number, to: number, level: number): number {
  const rising = curve(to) > level
  let lo = from
  let hi = to
  for (let i = 0; i < 26; i++) {
    const mid = (lo + hi) / 2
    if (curve(mid) > level === rising) hi = mid
    else lo = mid
  }
  return Math.round(hi)
}

const arc = (at: number, rose: number, sets: number, up: boolean, always?: 'up' | 'down'): ArcSample => ({
  up,
  f: (at - rose) / (sets - rose),
  rose,
  sets,
  ...(always ? { always } : {}),
})

/** The sun's way over the horizon on the day whose noon lies nearest to this moment. */
export function sunArc(ms: number, lat = 0, lon = 0): ArcSample {
  let noon = ms
  for (let i = 0; i < 2; i++) {
    const d = sinceJ2000(noon)
    const H = hourAngle(d, lon, sunCoords(d).ra)
    noon -= (Math.atan2(Math.sin(H), Math.cos(H)) / (2 * Math.PI)) * DAY_MS
  }
  noon = Math.round(noon)
  const curve = (t: number): number => sunAltitude(t, lat, lon)
  const up = curve(ms) > SUN_HORIZON
  // polar night: a short arc around noon, so that everything measured along it stays finite
  if (curve(noon) <= SUN_HORIZON) return arc(ms, noon - 18e5, noon + 18e5, up, 'down')
  const before = curve(noon - HALF_DAY) > SUN_HORIZON
  const after = curve(noon + HALF_DAY) > SUN_HORIZON
  const rose = before ? noon - HALF_DAY : crossing(curve, noon - HALF_DAY, noon, SUN_HORIZON)
  const sets = after ? noon + HALF_DAY : crossing(curve, noon, noon + HALF_DAY, SUN_HORIZON)
  return arc(ms, rose, sets, up, before && after ? 'up' : undefined)
}

/** The moon's way over the horizon, if it is up at this moment. */
export function moonArc(ms: number, lat = 0, lon = 0): ArcSample {
  const curve = (t: number): number => moonAltitude(t, lat, lon)
  if (curve(ms) <= MOON_HORIZON) return { up: false, f: 0, rose: ms, sets: ms }
  const step = 6e5
  const most = 156 // 26 hours; beyond that it neither rises nor sets
  const edge = (way: 1 | -1): { at: number; found: boolean } => {
    for (let i = 1; i <= most; i++) {
      const t = ms + way * i * step
      if (curve(t) <= MOON_HORIZON) return { at: crossing(curve, t - way * step, t, MOON_HORIZON), found: true }
    }
    return { at: ms + way * most * step, found: false }
  }
  const rose = edge(-1)
  const sets = edge(1)
  return arc(ms, rose.at, sets.at, true, rose.found || sets.found ? undefined : 'up')
}

/** Where a body is drawn along its arc: it rises on the left, passes over the bead and sets on the right. */
export const pathAt = (f: number): Vec2 => [0.5 - 0.225 * Math.cos(Math.PI * f), 0.5 - 0.5 * Math.sin(Math.PI * f)]

/** The whole sky at one moment, seen from one spot. */
export function skyAt(ms: number, lat = 0, lon = 0): SkySample {
  const sun = sunArc(ms, lat, lon)
  const moon = moonArc(ms, lat, lon)
  const { lit, phase } = moonPhase(ms)
  return {
    when: ms,
    alt: sunAltitude(ms, lat, lon),
    sunPos: pathAt(Math.max(-0.16, Math.min(1.16, sun.f))),
    moonUp: moon.up,
    moonPos: moon.up ? pathAt(moon.f) : [0.5, 2],
    lit,
    phase,
    moonAlt: moon.up ? moonAltitude(ms, lat, lon) : -10,
    lean: moonLean(ms, lat, lon),
    sun,
    moon,
  }
}

/** A good day of every season, north of the equator. South of it the year is turned by half. */
const GOOD_DAY: Readonly<Record<SeasonName, readonly [month: number, day: number]>> = {
  spring: [5, 29],
  summer: [7, 10],
  autumn: [11, 1],
  winter: [1, 10],
}
/** Nearer to the poles a good day may have no sunrise or no sunset, so a place borrows its day from here. */
const LAST_LATITUDE = 60

/** The sky over a place that has a season of its own. It is light there exactly as long as it is light outside, and the moon is the real one,
    but between sunrise and sunset the sun climbs as high as on a good day of that season, and at night it sinks as deep. */
export function seasonSky(season: SeasonName, ms: number, lat = 0, lon = 0): SkySample {
  const sky = skyAt(ms, lat, lon)
  const day = sky.sun
  if (day.always === 'down') return sky

  const [month, date] = GOOD_DAY[season]
  const noon = Date.UTC(new Date(ms).getUTCFullYear(), month - 1 + (lat < 0 ? 6 : 0), date, 12) - (lon / 360) * DAY_MS
  const from = Math.max(-LAST_LATITUDE, Math.min(LAST_LATITUDE, lat))
  const good = sunArc(noon, from, lon)
  const light = good.sets - good.rose
  const f = day.always ? Math.max(0, Math.min(1, day.f)) : day.f
  if (f >= 0 && f <= 1) {
    const own = good.rose + f * light
    return { ...sky, alt: sunAltitude(own, from, lon), own }
  }
  // a night of an hour does not reach the depth of one of fourteen
  const faster = (DAY_MS - light) / (DAY_MS - (day.sets - day.rose))
  const own = f < 0 ? good.rose - (day.rose - ms) * faster : good.sets + (ms - day.sets) * faster
  const depth = sunAltitude(own, from, lon) - SUN_HORIZON
  return { ...sky, alt: SUN_HORIZON + depth * Math.min(1, 2 / faster), own }
}

/** A moonless morning on which the sun stands exactly this high, for work that starts from an altitude instead of a place and a time.
    The day is one whose noon reaches the top of the curve, so the top stop is also the full noon. */
export function skyForAltitude(alt: number): SkySample {
  const top = DAYLIGHT_STOPS[DAYLIGHT_STOPS.length - 1]!.alt
  const f = Math.asin(Math.max(-1, Math.min(1, alt / top))) / Math.PI
  const rose = 6 * 36e5
  const sets = 18 * 36e5
  const when = rose + f * (sets - rose)
  const sun: ArcSample = { up: alt > SUN_HORIZON, f, rose, sets }
  return {
    when,
    alt,
    sunPos: pathAt(Math.max(-0.16, Math.min(1.16, f))),
    moonUp: false,
    moonPos: [0.5, 2],
    lit: 0,
    phase: 0,
    moonAlt: -10,
    lean: 0,
    sun,
    moon: { up: false, f: 0, rose: when, sets: when },
  }
}
