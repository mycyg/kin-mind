/* Every weather name is a point in the same small space. Nothing here is a separate picture. */
import { hex255, rgb255 } from './colour.js'
import { mix3 } from './daylight.js'
import type { LookState, UiKey, Vec3, WeatherSlug, WeatherVector } from './types.js'

/** A dry, calm, open day. */
export const WEATHER_DEFAULTS: Readonly<WeatherVector> = {
  cloud: 0,
  rain: 0,
  snow: 0,
  hail: 0,
  ice: 0,
  wind: 0.2,
  bolt: 0,
  dust: 0,
  haze: 0,
  fog: 0,
  burst: 0,
  vis: 40,
}

const w = (patch: Partial<WeatherVector>): Readonly<WeatherVector> => ({ ...WEATHER_DEFAULTS, ...patch })

export const WEATHER_TABLE: Readonly<Record<WeatherSlug, Readonly<WeatherVector>>> = {
  clear: w({ cloud: 0.04, vis: 40 }),
  partly_cloudy: w({ cloud: 0.48, vis: 30 }),
  overcast: w({ cloud: 0.95, vis: 18 }),
  showers: w({ cloud: 0.58, rain: 0.42, burst: 1, vis: 14, wind: 0.35 }),
  thunderstorm: w({ cloud: 0.92, rain: 0.62, bolt: 0.8, burst: 1, wind: 0.6, vis: 6 }),
  thunderstorm_hail: w({ cloud: 0.96, rain: 0.55, hail: 0.9, bolt: 0.9, burst: 1, wind: 0.65, vis: 5 }),
  light_rain: w({ cloud: 0.82, rain: 0.2, vis: 14 }),
  light_to_moderate_rain: w({ cloud: 0.86, rain: 0.32, vis: 11 }),
  moderate_rain: w({ cloud: 0.9, rain: 0.44, vis: 8 }),
  moderate_to_heavy_rain: w({ cloud: 0.93, rain: 0.55, vis: 6 }),
  heavy_rain: w({ cloud: 0.95, rain: 0.65, wind: 0.4, vis: 4.5 }),
  heavy_to_storm_rain: w({ cloud: 0.97, rain: 0.74, wind: 0.5, vis: 3.4 }),
  storm_rain: w({ cloud: 1, rain: 0.82, wind: 0.58, vis: 2.4 }),
  storm_to_severe_rain: w({ cloud: 1, rain: 0.87, wind: 0.65, vis: 1.8 }),
  severe_storm_rain: w({ cloud: 1, rain: 0.91, wind: 0.72, vis: 1.4 }),
  severe_to_extreme_rain: w({ cloud: 1, rain: 0.96, wind: 0.82, vis: 1 }),
  extreme_storm_rain: w({ cloud: 1, rain: 1, wind: 0.95, vis: 0.7 }),
  freezing_rain: w({ cloud: 0.95, rain: 0.3, ice: 1, vis: 6 }),
  sleet: w({ cloud: 0.94, rain: 0.32, snow: 0.4, vis: 5, wind: 0.35 }),
  snow_showers: w({ cloud: 0.55, snow: 0.38, burst: 1, vis: 9 }),
  light_snow: w({ cloud: 0.85, snow: 0.2, vis: 10 }),
  light_to_moderate_snow: w({ cloud: 0.88, snow: 0.33, vis: 7 }),
  moderate_snow: w({ cloud: 0.92, snow: 0.46, vis: 4.5 }),
  moderate_to_heavy_snow: w({ cloud: 0.95, snow: 0.58, vis: 3 }),
  heavy_snow: w({ cloud: 0.97, snow: 0.7, wind: 0.35, vis: 1.8 }),
  heavy_to_blizzard: w({ cloud: 1, snow: 0.85, wind: 0.6, vis: 0.9 }),
  blizzard: w({ cloud: 1, snow: 1, wind: 0.9, vis: 0.4 }),
  fog: w({ cloud: 0.55, fog: 1, vis: 0.35 }),
  haze: w({ cloud: 0.35, haze: 1, vis: 3 }),
  floating_dust: w({ cloud: 0.2, dust: 0.5, wind: 0.08, vis: 6 }),
  blowing_sand: w({ cloud: 0.25, dust: 0.68, wind: 0.65, vis: 3 }),
  sandstorm: w({ cloud: 0.3, dust: 0.85, wind: 0.9, vis: 0.8 }),
  severe_sandstorm: w({ cloud: 0.4, dust: 1, wind: 1, vis: 0.3 }),
  rain: w({ cloud: 0.9, rain: 0.44, vis: 8 }),
  snow: w({ cloud: 0.92, snow: 0.46, vis: 4.5 }),
}

export const WEATHER_SLUGS: readonly WeatherSlug[] = Object.keys(WEATHER_TABLE) as WeatherSlug[]

export const isWeatherSlug = (name: unknown): name is WeatherSlug =>
  typeof name === 'string' && Object.hasOwn(WEATHER_TABLE, name)

/** The vector of a weather name; a dry open day for anything unknown. Always a copy. */
export const weatherOf = (slug: string | null | undefined): WeatherVector => ({
  ...(isWeatherSlug(slug) ? WEATHER_TABLE[slug] : WEATHER_DEFAULTS),
})

const lum3 = (c: Vec3): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k]
const c01 = (v: number): number => Math.max(0, Math.min(1, v))

const SKY_AND_SUN = ['uZen', 'uHor', 'uAmb', 'uSunC'] as const
const SKY_ONLY = ['uZen', 'uHor', 'uAmb'] as const
const TONED = ['lum', 'accent', 'depth'] as const

/** The same place under a weather: light, air, what falls, what reaches the glass, and how the interface dresses for it. */
export function applyWeather(look: LookState, v: WeatherVector): LookState {
  const L: LookState = { ...look }
  const c = v.cloud
  const night = look.uNight > 0.7
  const g = lum3(mix3(look.uHor, look.uZen, 0.45)) * (night ? 1 : 0.8)
  const grey: Vec3 = [g * 0.9, g * 0.98, g * 1.1]

  // cloud: the sun loses its edge, the sky becomes one soft grey light
  const veil = Math.pow(c, 1.4)
  const [g0, g1, g2] = look.uGlow
  L.uSunC = mul(look.uSunC, 1 - 0.93 * veil)
  L.uGlow = [g0 * (1 - 0.75 * veil), g1 * (1 - (0.75 - 0.15) * veil), g2 * (1 - (0.75 - 0.15 * 2) * veil)]
  L.uZen = mix3(look.uZen, mul(grey, 0.82), c * 0.88)
  L.uHor = mix3(look.uHor, mul(grey, 1.22), c * 0.84)
  L.uAmb = mix3(look.uAmb, mul([0.92, 1, 1.1], lum3(look.uAmb) * 1.22), c * 0.55)

  // a snowy night is never black: the clouds hand the town's light back
  if (night && c > 0.5) {
    const k = (c - 0.5) * 2 * (v.snow ? 1 : 0.35)
    L.uZen = mix3(L.uZen, [0.046, 0.048, 0.068], 0.85 * k)
    L.uHor = mix3(L.uHor, [0.108, 0.101, 0.124], 0.85 * k)
    L.uAmb = mix3(L.uAmb, [0.062, 0.064, 0.088], 0.6 * k)
    L.uGlow = mul(L.uGlow, 1 - 0.7 * k)
  }

  // rain darkens what it falls through
  const dim = 1 - 0.36 * v.rain - 0.1 * v.hail - 0.34 * c01((v.rain - 0.62) / 0.38)
  for (const k of SKY_AND_SUN) L[k] = mul(L[k], dim)

  // the colour of the air
  const air = (tint: Vec3, t: number, gain: number): void => {
    for (const q of SKY_ONLY) L[q] = mix3(L[q], mul(tint, lum3(L[q]) * gain), t)
    L.uSunC = mix3(L.uSunC, mul(tint, lum3(L.uSunC) * 0.6), t * 0.8)
  }
  const fade = (by: number, k: Vec3): void => {
    L.uGlow = [L.uGlow[0] * (1 - by * k[0]), L.uGlow[1] * (1 - by * k[1]), L.uGlow[2] * (1 - by * k[2])]
  }
  if (v.dust) {
    air([1.55, 0.92, 0.38], c01(v.dust * 1.05), 1.3 - 0.35 * v.dust)
    fade(c01(v.dust * 1.9), [0.98, 0.86, 0.5])
  }
  if (v.haze) {
    air([1.1, 1, 0.76], 0.92 * v.haze, 1.12)
    fade(v.haze, [0.8, 0.4, 0.1])
  }

  // how far you can see
  const near = c01(1 - Math.log(v.vis / 0.3) / Math.log(40 / 0.3))
  const thick = Math.pow(near, 2.2)
  L.uFogK = look.uFogK * (1 + 5.5 * thick + 2.2 * v.haze + 3.2 * v.dust)
  L.uCloud = c
  L.haze = Math.max(look.haze || 0, c01(thick * 1.25), v.snow ? c01((v.snow - 0.2) * 1.75) : 0)
  L.stars = (look.stars || 0) * (1 - c01(c * 1.25 + near * 0.4))
  L.fly = (look.fly || 0) * (1 - c01(v.rain * 3 + v.wind))
  L.halo = (look.halo || 0) * (1 - c)

  // what reaches the glass
  L.raining = v.rain
  L.drops = c01(v.rain * 1.35 + v.ice * 0.2) * (1 - 0.55 * c01((v.rain - 0.72) / 0.28))
  L.mist = c01(v.rain * 0.62 + v.fog * (look.fogSoft ?? 0.55) + v.ice * 0.2 + v.snow * 0.06)
  L.snowing = c01(v.snow * 1.05)
  L.cap = v.snow ? 0.28 + 0.95 * v.snow : v.dust > 0.8 ? (v.dust - 0.68) * 1.5 : 0
  L.snow = Math.max(look.snow || 0, v.snow * 0.8)
  // thick weather: whoever is at home lights the lamp by day
  L.gloom = c01(Math.max(v.fog * 0.8, (v.snow - 0.35) * 1.7, (v.rain - 0.5) * 1.6, (v.dust - 0.6) * 1.6, v.haze * 0.45))
  L.hail = v.hail
  L.glaze = v.ice
  L.bolt = v.bolt
  L.dust = v.dust
  L.uWind = (look.uWind || 1) * (0.55 + 1.7 * v.wind)
  if (look.rays) {
    const [r0, r1, r2, r3] = look.rays
    L.rays = [r0, r1, r2, r3 * (1 - 0.85 * veil) * (1 + 1.2 * v.fog * (1 - c))]
  }
  L.expo = look.expo * (1 + 0.16 * c + (v.snow ? 0.1 : 0))
  L.sat = look.sat * (1 - 0.1 * c - 0.1 * v.fog - 0.34 * v.haze)

  // the interface dresses for it: greyer under cloud, sandier in dust
  const ui = { ...look.ui }
  const tone = (k: UiKey, to: Vec3, t: number): void => {
    ui[k] = hex255(mix3(rgb255(ui[k]), to, t))
  }
  for (const k of TONED) {
    const q = lum3(rgb255(ui[k]))
    tone(k, [q * 0.97, q, q * 1.05], 0.42 * c * (1 - v.dust))
    if (v.dust) tone(k, k === 'depth' ? [150, 104, 62] : [246, 206, 142], v.dust * 0.85)
    if (v.haze) tone(k, k === 'depth' ? [128, 118, 92] : [232, 218, 178], 0.6)
  }
  L.ui = ui
  L.smoke = v.dust
    ? mix3(look.smoke, [0.02, 0.0125, 0.0065], v.dust)
    : mix3(look.smoke, mul([0.9, 1, 1.15], lum3(look.smoke)), c * 0.5)
  return L
}
