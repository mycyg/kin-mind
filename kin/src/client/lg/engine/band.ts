/* A day as light, and the moon as a small drawing. The almanac lays its hours on it; the settings let you hold one hour of it.
   The day is the caller's own: latitude, longitude, time zone and date all come from outside. */
import { hourAt, moonIsUp, moonPhase, seasonSky, zonedParts, zonedToUtc } from './daylight.js'
import { makeSurface } from './frost.js'
import type { DayTuple, LookState, SceneId, SkySample, Vec3, WeatherSlug } from './types.js'
import { weatherOf } from './weather.js'
import { composeLook, moonGainOf, sceneBaseLook, seasonOf } from './world.js'

export interface BandOptions {
  scene?: SceneId
  /** without it: today, there */
  date?: DayTuple
  lat?: number
  lon?: number
  /** IANA name */
  tz?: string
  weather?: WeatherSlug | '' | null
}

/** The sky over one half hour. */
export interface BandColumn {
  /** sRGB 0..255 */
  top: Vec3
  low: Vec3
  /** 0 day, 1 night */
  night: number
  /** the interface's own ground colour at that hour */
  plane: string
  stars: number
}

export interface BandDay {
  /** 49 columns from midnight to midnight */
  cols: BandColumn[]
  /** clock times as HH:MM and as hours; null on days without the event */
  sunrise: string | null
  sunset: string | null
  rise: number | null
  set: number | null
  length: string
  moonrise: string | null
  moonset: string | null
  moonRise: number | null
  moonSet: number | null
  /** lit part of the disc 0..1, and 0 new .5 full */
  lit: number
  phase: number
}

const two = (n: number): string => String(n).padStart(2, '0')

/** Linear light to what a screen shows, on a film curve. */
const film = (c: Vec3, e: number): Vec3 => {
  const one = (v: number): number => {
    const x = Math.max(0, v * e * 1.35)
    const y = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)
    return Math.round(255 * Math.min(1, y) ** (1 / 2.2))
  }
  return [one(c[0]), one(c[1]), one(c[2])]
}
const css = (c: Vec3): string => `rgb(${c[0]} ${c[1]} ${c[2]})`
const lum = (c: Vec3): number => 0.21 * c[0] + 0.72 * c[1] + 0.07 * c[2]
const mix = (a: Vec3, b: Vec3, t: number): Vec3 => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
]

/** days are kept, but not without end */
const KEEP = 32
const kept = new Map<string, BandDay>()

/** Sky colours for every half hour of one day, and when the sun and the moon come and go. */
export function computeBandDay(options: BandOptions = {}): BandDay {
  const { scene = 'winter-1', lat = 0, lon = 0, tz = 'UTC', weather = '' } = options
  const now = options.date ? null : zonedParts(Date.now(), tz)
  const date: DayTuple = options.date ?? [now!.year, now!.month, now!.day]
  const key = [scene, date, lat, lon, tz, weather].join('|')
  const known = kept.get(key)
  if (known) return known

  const clock = (t: number): string => {
    const p = zonedParts(t, tz)
    return two(p.hour) + ':' + two(p.minute)
  }
  const see = (hour: number): { look: LookState; sky: SkySample; top: Vec3; low: Vec3 } => {
    const at = Math.max(0, Math.min(23.98, hour))
    const sky = seasonSky(seasonOf(scene), zonedToUtc(date, at, tz), lat, lon)
    const { look } = composeLook(sceneBaseLook(scene, hourAt(sky.own ?? sky.when, tz), true, null, { moonGain: moonGainOf(sky) }), sky, weather)
    const g = (look.uGlow[1] || 0) * 0.035
    const { uHor: h, uSunC: s } = look
    return {
      look,
      sky,
      top: film(look.uZen, look.expo),
      low: film([h[0] + s[0] * g, h[1] + s[1] * g * 0.9, h[2] + s[2] * g * 0.8], look.expo),
    }
  }

  const cols: BandColumn[] = []
  for (let i = 0; i <= 96; i += 2) {
    const { look, top, low } = see(i / 4)
    cols.push({ top, low, night: look.uNight || 0, plane: look.ui.plane, stars: Math.min(1, (look.stars ?? 1) * 1.2) })
  }
  const noon = see(12).sky
  const { rose, sets, always } = noon.sun

  // under snow clouds a lit city keeps the night pale, but on the band the night must stay the darker end of the day:
  // it may be half as bright as the brightest dusk, not brighter
  const dusk = Math.max(24, lum(see(hourAt(rose, tz) - 0.6).low), lum(see(hourAt(sets, tz) + 0.6).low))
  const ends = ['top', 'low'] as const
  for (const c of cols) {
    if (c.night <= 0.7) continue
    for (const k of ends) {
      const over = lum(c[k]) / (dusk * (k === 'low' ? 0.62 : 0.46))
      if (over > 1) c[k] = [Math.round(c[k][0] / over), Math.round(c[k][1] / over), Math.round(c[k][2] / over)]
    }
  }
  // and it takes its colour from the place, not from the lamps of the town
  if (weatherOf(weather).cloud > 0.6) {
    for (const c of cols) {
      if (c.night <= 0.15) continue
      const p: Vec3 = [1, 3, 5].map((i) => parseInt(c.plane.slice(i, i + 2), 16)) as Vec3
      for (const k of ends) {
        const t = lum(c[k]) / Math.max(1, lum(p))
        c[k] = mix(c[k], [Math.min(255, p[0] * t), Math.min(255, p[1] * t), Math.min(255, p[2] * t)], 0.62 * c.night)
      }
    }
  }
  // in the wood the night is blue-green
  if (seasonOf(scene) === 'summer') {
    for (const c of cols) {
      if (c.night <= 0) continue
      c.top = mix(c.top, [22, 44, 68], 0.8 * c.night)
      c.low = mix(c.low, [36, 72, 98], 0.8 * c.night)
    }
  }

  let moonrise: number | null = null
  let moonset: number | null = null
  const midnight = zonedToUtc(date, 0, tz)
  const nextMidnight = zonedToUtc(date, 24, tz)
  let up = moonIsUp(midnight, lat, lon)
  // Local days can lose or gain an hour when the clocks change.
  for (let from = midnight; from < nextMidnight; from += 6 * 6e4) {
    const to = Math.min(nextMidnight, from + 6 * 6e4)
    const then = moonIsUp(to, lat, lon)
    if (then !== up) {
      let [before, after] = [from, to]
      while (after - before > 2e4) {
        const half = (before + after) / 2
        if (moonIsUp(half, lat, lon) === up) before = half
        else after = half
      }
      const t = (before + after) / 2
      if (then) moonrise = t
      else moonset = t
    }
    up = then
  }

  const minutes = always === 'up' ? 1440 : always === 'down' ? 0 : Math.round((sets - rose) / 6e4)
  const day: BandDay = {
    cols,
    sunrise: always ? null : clock(rose),
    sunset: always ? null : clock(sets),
    rise: always ? null : hourAt(rose, tz),
    set: always ? null : hourAt(sets, tz),
    length: `${Math.floor(minutes / 60)} h ${two(minutes % 60)} min`,
    moonrise: moonrise === null ? null : clock(moonrise),
    moonset: moonset === null ? null : clock(moonset),
    moonRise: moonrise === null ? null : hourAt(moonrise, tz),
    moonSet: moonset === null ? null : hourAt(moonset, tz),
    lit: noon.lit,
    phase: noon.phase,
  }
  if (kept.size >= KEEP) kept.delete(kept.keys().next().value as string)
  kept.set(key, day)
  return day
}

/** Paint the day from midnight to midnight, left to right. Sizes itself to the canvas on screen. */
export function paintBandCanvas(canvas: HTMLCanvasElement, options: BandOptions = {}): BandDay {
  const day = computeBandDay(options)
  const { cols } = day
  const r = canvas.getBoundingClientRect()
  const k = Math.min(2, globalThis.devicePixelRatio || 1)
  const w = Math.max(2, Math.round(r.width * k))
  const h = Math.max(2, Math.round(r.height * k))
  canvas.width = w
  canvas.height = h
  const x = canvas.getContext('2d')
  if (!x) return day

  const small = makeSurface(cols.length, 2)
  cols.forEach((c, i) => {
    small.ctx.fillStyle = css(c.top)
    small.ctx.fillRect(i, 0, 1, 1)
    small.ctx.fillStyle = css(c.low)
    small.ctx.fillRect(i, 1, 1, 1)
  })
  x.imageSmoothingEnabled = true
  x.imageSmoothingQuality = 'high'
  x.drawImage(small.canvas, 0.5, 0.3, cols.length - 1, 1.4, 0, 0, w, h)

  let s = 7
  const rnd = (): number => (s = (s * 16807) % 2147483647) / 2147483647
  for (let i = 0; i < w / k / 5; i++) {
    const px = rnd()
    const py = rnd() * 0.8
    const at = cols[Math.round(px * (cols.length - 1))]!
    const a = at.night * at.stars * (0.25 + 0.6 * rnd())
    if (a <= 0.1) continue
    x.fillStyle = `rgb(255 255 255 / ${a})`
    x.beginPath()
    x.arc(px * w, py * h, (0.4 + 0.5 * rnd()) * k, 0, 7)
    x.fill()
  }
  return day
}

/** The moon as it stands that day. phase 0..1 (0 new, .5 full). Returns an SVG string that uses currentColor. */
export function renderMoonSvg(phase: number, size = 14): string {
  const r = 5
  const k = Math.cos(2 * Math.PI * phase)
  const right = phase < 0.5
  const half = `M6 1A5 5 0 0 ${right ? 1 : 0} 6 11`
  const inner = `A${(r * Math.abs(k)).toFixed(2)} 5 0 0 ${k > 0 === right ? 0 : 1} 6 1Z`
  return `<svg viewBox="0 0 12 12" width="${size}" height="${size}" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="currentColor" opacity=".18"/><path d="${half}${inner}" fill="currentColor"/></svg>`
}

const PHASES = [
  'New moon',
  'Waxing crescent',
  'First quarter',
  'Waxing moon',
  'Full moon',
  'Waning moon',
  'Last quarter',
  'Waning crescent',
] as const

export const moonPhaseName = (phase: number): string => PHASES[((Math.round(phase * 8) % 8) + 8) % 8]!

/** The moon's phase in the evening of a day, there. */
export const moonPhaseOn = (date: DayTuple, tz = 'UTC'): number => moonPhase(zonedToUtc(date, 21, tz)).phase
