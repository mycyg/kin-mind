export type MoonPhaseName =
  | '新月' | '蛾眉月' | '上弦月' | '盈凸月'
  | '满月' | '亏凸月' | '下弦月' | '残月'

export interface SkyBodyPosition {
  altDeg: number
  azDeg: number
}

export interface TwilightWindow {
  civilDawn: string | null
  sunrise: string | null
  goldenMorningEnd: string | null
  goldenEveningStart: string | null
  sunset: string | null
  civilDusk: string | null
  daylightMinutes: number
  polarState: 'normal' | 'polar-day' | 'polar-night'
}

export interface AstronomySnapshot {
  dateLocal: string
  tz: string
  sun: SkyBodyPosition
  moon: SkyBodyPosition & { leanRad: number }
  twilight: TwilightWindow
  moonPhase: number
  moonPhaseName: MoonPhaseName
  moonIllumination: number
  moonIlluminationPct5: number
  moonrise: string | null
  moonset: string | null
  moonVisibleTonight: boolean
}

// Low-precision ecliptic series from the scene renderer. Azimuth is west-positive from south.
const R = Math.PI / 180
const DAY = 86_400_000
const OB = 23.4397 * R
const { sin, cos, tan, asin, acos, atan2, PI } = Math
const days = (t: number) => t / DAY - 10957.5
const phases: MoonPhaseName[] = ['新月', '蛾眉月', '上弦月', '盈凸月', '满月', '亏凸月', '下弦月', '残月']

function equatorial(l: number, b: number, dist: number) {
  return {
    ra: atan2(sin(l) * cos(OB) - tan(b) * sin(OB), cos(l)),
    dec: asin(sin(b) * cos(OB) + cos(b) * sin(OB) * sin(l)), dist,
  }
}
function sun(d: number) {
  const m = R * (357.5291 + .98560028 * d)
  return equatorial(m + R * (1.9148 * sin(m) + .02 * sin(2 * m) + .0003 * sin(3 * m) + 102.9372) + PI, 0, 149598000)
}
function moon(d: number) {
  const l = R * (218.316 + 13.176396 * d), m = R * (134.963 + 13.064993 * d), f = R * (93.272 + 13.22935 * d)
  return equatorial(l + R * 6.289 * sin(m), R * 5.128 * sin(f), 385001 - 20905 * cos(m))
}
const hourAngle = (d: number, lon: number, ra: number) => R * (280.16 + 360.9856235 * d + lon) - ra
function at(body: typeof sun, t: number, lat: number, lon: number): SkyBodyPosition {
  const d = days(t), c = body(d), h = hourAngle(d, lon, c.ra), p = R * lat
  return {
    altDeg: asin(sin(p) * sin(c.dec) + cos(p) * cos(c.dec) * cos(h)) / R,
    azDeg: atan2(sin(h), cos(h) * sin(p) - tan(c.dec) * cos(p)) / R,
  }
}
export const sunAt = (t: number, lat: number, lon: number) => at(sun, t, lat, lon)
export const moonAt = (t: number, lat: number, lon: number) => at(moon, t, lat, lon)
function limb(s: ReturnType<typeof sun>, m: ReturnType<typeof moon>) {
  return atan2(cos(s.dec) * sin(s.ra - m.ra), sin(s.dec) * cos(m.dec) - cos(s.dec) * sin(m.dec) * cos(s.ra - m.ra))
}
export function moonPhaseInfo(t: number) {
  const d = days(t), s = sun(d), m = moon(d)
  const e = acos(sin(s.dec) * sin(m.dec) + cos(s.dec) * cos(m.dec) * cos(s.ra - m.ra))
  const inc = atan2(s.dist * sin(e), m.dist - s.dist * cos(e))
  const phase = .5 + .5 * inc * (limb(s, m) < 0 ? -1 : 1) / PI
  return { phase, lit: (1 + cos(inc)) / 2, name: phases[Math.round(phase * 8) % 8] }
}
export function moonLeanRad(t: number, lat: number, lon: number) {
  const d = days(t), m = moon(d), h = hourAngle(d, lon, m.ra)
  return limb(sun(d), m) - atan2(sin(h), tan(lat * R) * cos(m.dec) - sin(m.dec) * cos(h))
}

export function computeAstronomy(lat: number, lon: number, tz: string, nowMs = Date.now()): AstronomySnapshot {
  let date: Intl.DateTimeFormat
  try { date = new Intl.DateTimeFormat('sv-SE', { timeZone: tz }) }
  catch { date = new Intl.DateTimeFormat('sv-SE') }
  tz = date.resolvedOptions().timeZone
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false })
  const dateLocal = date.format(nowMs)
  // Locate both calendar boundaries independently, including 23/25-hour days.
  function midnight(utc: number) {
    const target = new Date(utc).toISOString().slice(0, 10)
    let lo = utc - DAY, hi = utc + DAY
    while (hi - lo > 60_000) {
      const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000
      if (date.format(mid) < target) lo = mid
      else hi = mid
    }
    return hi
  }
  const utc = Date.parse(dateLocal)
  const start = midnight(utc), end = midnight(utc + DAY)
  const solar = (t: number) => sunAt(t, lat, lon).altDeg
  const lunar = (t: number) => moonAt(t, lat, lon).altDeg
  const step = 240_000
  function crossings(alt: typeof solar, threshold: number) {
    let rise = null, set = null, duration = 0
    let up = alt(start) >= threshold
    for (let t = start; t < end; t += step) {
      const next = Math.min(t + step, end)
      if (up === (alt(next) >= threshold)) {
        if (up) duration += next - t
        continue
      }
      let lo = t, hi = next
      while (hi - lo > 15_000) {
        const mid = (lo + hi) / 2
        if ((alt(mid) >= threshold) === up) lo = mid
        else hi = mid
      }
      const crossing = (lo + hi) / 2
      duration += up ? crossing - t : next - crossing
      if (up) set = clock.format(crossing)
      else rise = clock.format(crossing)
      up = !up
    }
    return { rise, set, duration }
  }
  const civil = crossings(solar, -6), day = crossings(solar, -.833), gold = crossings(solar, 6)
  const moonDay = crossings(lunar, .133)
  const { phase, lit, name } = moonPhaseInfo(nowMs)
  let moonVisibleTonight = false
  for (let t = (start + end) / 2; t < end + DAY / 2 && lit >= .05; t += step) {
    if (solar(t) < -6 && lunar(t) > 5) { moonVisibleTonight = true; break }
  }
  return {
    dateLocal, tz, sun: sunAt(nowMs, lat, lon), moon: { ...moonAt(nowMs, lat, lon), leanRad: moonLeanRad(nowMs, lat, lon) },
    twilight: {
      civilDawn: civil.rise, sunrise: day.rise, goldenMorningEnd: gold.rise,
      goldenEveningStart: gold.set, sunset: day.set, civilDusk: civil.set,
      daylightMinutes: Math.round(day.duration / 60_000),
      polarState: !day.duration ? 'polar-night' : day.duration === end - start ? 'polar-day' : 'normal',
    },
    moonrise: moonDay.rise, moonset: moonDay.set, moonVisibleTonight,
    moonPhase: phase, moonPhaseName: name, moonIllumination: lit, moonIlluminationPct5: Math.round(lit * 20) * 5,
  }
}
