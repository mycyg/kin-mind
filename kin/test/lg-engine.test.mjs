/* Tests of the Living Glass engine. Run with Node 22.17+ or 24: `node --test test/lg-engine.test.mjs`. No browser, no packages, no build step,
   and no files besides the engine itself.

   Three kinds of proof:
   - what the engine says is held against numbers, colours, pictures and shaders that are frozen in this file, and against small second
     implementations (WCAG contrast, OKLCH, the area of an SVG path, a reader for GLSL) that share no code with it. An expected value never
     comes from the module it is expected of;
   - the whole engine is driven through a recorded stand-in for WebGL2 and the page, which refuses numbers a graphics card would choke on;
   - what must never appear in the sources is searched for in the sources. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { readFileSync, readdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

// the modules import each other as ./name.js, the way NodeNext wants it; on disk they are ./name.ts
const engineURL = new URL('../src/client/lg/engine/', import.meta.url)
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
      const url = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (url.href.startsWith(engineURL.href)) return { ...next(url.href, context), format: 'module-typescript' }
    }
    return next(specifier, context)
  },
})

const colour = await import('../src/client/lg/engine/colour.js')
const weather = await import('../src/client/lg/engine/weather.js')
const daylight = await import('../src/client/lg/engine/daylight.js')
const plates = await import('../src/client/lg/engine/plates.js')
const spring = await import('../src/client/lg/engine/spring.js')
const summer = await import('../src/client/lg/engine/summer.js')
const autumn = await import('../src/client/lg/engine/autumn.js')
const winter = await import('../src/client/lg/engine/winter.js')
const first = await import('../src/client/lg/engine/first.js')
const band = await import('../src/client/lg/engine/band.js')
const world = await import('../src/client/lg/engine/world.js')
await import('../src/client/lg/engine/types.js')
await import('../src/client/lg/engine/frost.js')
await import('../src/client/lg/engine/flora.js')

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const source = (name) => read('../src/client/lg/engine/' + name)
/** Enough of a digest to know a text or a picture again. */
const digest = (data) => createHash('sha256').update(data).digest('hex').slice(0, 16)

const SCENES = ['spring-1', 'spring-2', 'summer-1', 'summer-2', 'autumn-1', 'winter-1']
const ALTITUDES = [-14, -7, -2, 2, 10, 28, 45, 62]
const UI_KEYS = ['lum', 'depth', 'spec', 'accent', 'void', 'canvas', 'plane', 'raised', 'lifted', 'ink', 'ink-2', 'ink-3', 'on-solid']
const GROUNDS = ['plane', 'raised', 'canvas']
const BASE = {
  spring: spring.springBaseLook,
  summer: summer.summerBaseLook,
  autumn: autumn.autumnBaseLook,
  winter: winter.winterBaseLook,
}

const about = (got, want, by, what) => assert.ok(Number.isFinite(got) && Math.abs(got - want) <= by, `${what}: ${got} is not within ${by} of ${want}`)

/** Everything `want` has, `got` has too: numbers to nine digits (or as many as the frozen ones were written with), the rest exactly. */
function same(got, want, path, by = 1e-9) {
  if (typeof want === 'number') about(got, want, by * Math.max(1, Math.abs(want)), path)
  else if (typeof want === 'function') assert.equal(typeof got, 'function', path)
  else if (want && typeof want === 'object') {
    assert.ok(got && typeof got === 'object', path + ' is missing')
    if (Array.isArray(want)) assert.equal(got.length, want.length, path)
    for (const k of Object.keys(want)) same(got[k], want[k], path + '.' + k, by)
  } else assert.equal(got, want, path)
}

/** A palette written as thirteen (or fewer) colours in a row. */
const palette = (row, keys = UI_KEYS) => {
  const colours = row.split(' ')
  assert.equal(colours.length, keys.length)
  return Object.fromEntries(keys.map((k, i) => [k, '#' + colours[i]]))
}

/* ==== second implementations: contrast and colour ================================================ */

/** The channels of `#rrggbb`, 0..1. */
const channels = (hex) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)

const luminances = new Map()
/** Relative luminance, word for word as in WCAG 2.1. */
function wcagLuminance(hex) {
  let known = luminances.get(hex)
  if (known === undefined) {
    assert.match(hex, /^#[0-9a-f]{6}$/)
    const [R, G, B] = channels(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    luminances.set(hex, (known = 0.2126 * R + 0.7152 * G + 0.0722 * B))
  }
  return known
}

/** Contrast ratio, word for word as in WCAG 2.1: (L1 + 0.05) / (L2 + 0.05), L1 being the lighter one. */
function wcagRatio(a, b) {
  const [L2, L1] = [wcagLuminance(a), wcagLuminance(b)].sort((x, y) => x - y)
  return (L1 + 0.05) / (L2 + 0.05)
}

const times = (m, v) => m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2])

/** sRGB to OKLCH the long way round, through CIE XYZ, with the matrices of CSS Color 4. */
function oklch(hex) {
  const light = channels(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  const xyz = times([
    [506752 / 1228815, 87881 / 245763, 12673 / 70218],
    [87098 / 409605, 175762 / 245763, 12673 / 175545],
    [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
  ], light)
  const cones = times([
    [0.819022437996703, 0.3619062600528904, -0.1288737815209879],
    [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
    [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
  ], xyz).map(Math.cbrt)
  const [L, a, b] = times([
    [0.210454268309314, 0.7936177747023054, -0.0040720430116193],
    [1.9779985324311684, -2.4285922420485799, 0.450593709617411],
    [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
  ], cones)
  return { L, C: Math.hypot(a, b), H: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 }
}

/** The short way round between two angles, in degrees. */
const angleBetween = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180)

/* ==== weather ==================================================================================== */

const WEATHER_FIELDS = ['cloud', 'rain', 'snow', 'hail', 'ice', 'wind', 'bolt', 'dust', 'haze', 'fog', 'burst', 'vis']

/** Every name and its vector, in the order of WEATHER_FIELDS. */
const WEATHER = {
  clear: [0.04, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 40],
  partly_cloudy: [0.48, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 30],
  overcast: [0.95, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 18],
  showers: [0.58, 0.42, 0, 0, 0, 0.35, 0, 0, 0, 0, 1, 14],
  thunderstorm: [0.92, 0.62, 0, 0, 0, 0.6, 0.8, 0, 0, 0, 1, 6],
  thunderstorm_hail: [0.96, 0.55, 0, 0.9, 0, 0.65, 0.9, 0, 0, 0, 1, 5],
  light_rain: [0.82, 0.2, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 14],
  light_to_moderate_rain: [0.86, 0.32, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 11],
  moderate_rain: [0.9, 0.44, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 8],
  moderate_to_heavy_rain: [0.93, 0.55, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 6],
  heavy_rain: [0.95, 0.65, 0, 0, 0, 0.4, 0, 0, 0, 0, 0, 4.5],
  heavy_to_storm_rain: [0.97, 0.74, 0, 0, 0, 0.5, 0, 0, 0, 0, 0, 3.4],
  storm_rain: [1, 0.82, 0, 0, 0, 0.58, 0, 0, 0, 0, 0, 2.4],
  storm_to_severe_rain: [1, 0.87, 0, 0, 0, 0.65, 0, 0, 0, 0, 0, 1.8],
  severe_storm_rain: [1, 0.91, 0, 0, 0, 0.72, 0, 0, 0, 0, 0, 1.4],
  severe_to_extreme_rain: [1, 0.96, 0, 0, 0, 0.82, 0, 0, 0, 0, 0, 1],
  extreme_storm_rain: [1, 1, 0, 0, 0, 0.95, 0, 0, 0, 0, 0, 0.7],
  freezing_rain: [0.95, 0.3, 0, 0, 1, 0.2, 0, 0, 0, 0, 0, 6],
  sleet: [0.94, 0.32, 0.4, 0, 0, 0.35, 0, 0, 0, 0, 0, 5],
  snow_showers: [0.55, 0, 0.38, 0, 0, 0.2, 0, 0, 0, 0, 1, 9],
  light_snow: [0.85, 0, 0.2, 0, 0, 0.2, 0, 0, 0, 0, 0, 10],
  light_to_moderate_snow: [0.88, 0, 0.33, 0, 0, 0.2, 0, 0, 0, 0, 0, 7],
  moderate_snow: [0.92, 0, 0.46, 0, 0, 0.2, 0, 0, 0, 0, 0, 4.5],
  moderate_to_heavy_snow: [0.95, 0, 0.58, 0, 0, 0.2, 0, 0, 0, 0, 0, 3],
  heavy_snow: [0.97, 0, 0.7, 0, 0, 0.35, 0, 0, 0, 0, 0, 1.8],
  heavy_to_blizzard: [1, 0, 0.85, 0, 0, 0.6, 0, 0, 0, 0, 0, 0.9],
  blizzard: [1, 0, 1, 0, 0, 0.9, 0, 0, 0, 0, 0, 0.4],
  fog: [0.55, 0, 0, 0, 0, 0.2, 0, 0, 0, 1, 0, 0.35],
  haze: [0.35, 0, 0, 0, 0, 0.2, 0, 0, 1, 0, 0, 3],
  floating_dust: [0.2, 0, 0, 0, 0, 0.08, 0, 0.5, 0, 0, 0, 6],
  blowing_sand: [0.25, 0, 0, 0, 0, 0.65, 0, 0.68, 0, 0, 0, 3],
  sandstorm: [0.3, 0, 0, 0, 0, 0.9, 0, 0.85, 0, 0, 0, 0.8],
  severe_sandstorm: [0.4, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0.3],
  rain: [0.9, 0.44, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 8],
  snow: [0.92, 0, 0.46, 0, 0, 0.2, 0, 0, 0, 0, 0, 4.5],
}

const DRY_DAY = [0, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 40]
const vectorOf = (slug) => Object.fromEntries(WEATHER_FIELDS.map((k, i) => [k, (WEATHER[slug] ?? DRY_DAY)[i]]))

test('weather: 35 slugs, the exact fields, finite bounds, every vector as frozen', () => {
  const slugs = Object.keys(WEATHER)
  assert.equal(slugs.length, 35)
  assert.equal(weather.WEATHER_SLUGS.length, 35)
  assert.deepEqual([...weather.WEATHER_SLUGS], slugs)
  assert.deepEqual(Object.keys(weather.WEATHER_TABLE), slugs)
  assert.deepEqual(Object.keys(weather.WEATHER_DEFAULTS), WEATHER_FIELDS)
  assert.deepEqual({ ...weather.WEATHER_DEFAULTS }, vectorOf(''))
  for (const slug of slugs) {
    assert.match(slug, /^[a-z_]+$/)
    assert.equal(weather.isWeatherSlug(slug), true, slug)
    const got = weather.weatherOf(slug)
    assert.deepEqual(Object.keys(got), WEATHER_FIELDS, slug)
    for (const [field, v] of Object.entries(got)) {
      assert.ok(Number.isFinite(v), `${slug}.${field} is ${v}`)
      if (field === 'vis') assert.ok(v > 0 && v <= 40, `${slug} lets you see ${v} km`)
      else assert.ok(v >= 0 && v <= 1, `${slug}.${field} is ${v}`)
    }
    assert.deepEqual(got, vectorOf(slug), slug)
    assert.deepEqual({ ...weather.WEATHER_TABLE[slug] }, vectorOf(slug), slug)
  }
  for (const unknown of ['', 'dust', 'nonsense', 'constructor', '__proto__', null, undefined]) {
    assert.deepEqual(weather.weatherOf(unknown), vectorOf(''), String(unknown))
    assert.equal(weather.isWeatherSlug(unknown), false, String(unknown))
  }
  // always a copy: nobody can spoil the table
  weather.weatherOf('clear').cloud = 1
  weather.weatherOf('nonsense').cloud = 1
  assert.equal(weather.weatherOf('clear').cloud, 0.04)
  assert.equal(weather.weatherOf('nonsense').cloud, 0)
})

/** What a name has to mean, whatever the exact numbers are. A thing that falls or hangs in the air and is not named here must not be there at all. */
const MEANING = {
  clear: { cloud: [0, 0.1], wind: [0, 0.3], vis: [30, 40] },
  rain: { cloud: [0.8, 1], rain: [0.35, 0.55], wind: [0.1, 0.4], vis: [6, 12] },
  storm_rain: { cloud: [0.95, 1], rain: [0.75, 0.9], wind: [0.5, 0.7], vis: [1.5, 4] },
  thunderstorm_hail: { cloud: [0.9, 1], rain: [0.4, 0.7], hail: [0.8, 1], bolt: [0.8, 1], burst: [1, 1], wind: [0.5, 0.8], vis: [3, 7] },
  snow: { cloud: [0.85, 1], snow: [0.35, 0.55], wind: [0.1, 0.4], vis: [3, 7] },
  blizzard: { cloud: [0.95, 1], snow: [0.95, 1], wind: [0.8, 1], vis: [0.2, 0.6] },
  fog: { cloud: [0.4, 0.7], fog: [0.95, 1], wind: [0, 0.3], vis: [0.2, 0.6] },
  haze: { cloud: [0.2, 0.5], haze: [0.95, 1], wind: [0, 0.3], vis: [2, 5] },
  // "dust" has two ends: it hangs in still air, or a storm drives it
  floating_dust: { cloud: [0, 0.4], dust: [0.4, 0.6], wind: [0, 0.15], vis: [4, 8] },
  severe_sandstorm: { cloud: [0.2, 0.6], dust: [0.95, 1], wind: [0.95, 1], vis: [0.2, 0.5] },
  freezing_rain: { cloud: [0.9, 1], rain: [0.2, 0.4], ice: [0.95, 1], wind: [0.1, 0.4], vis: [4, 8] },
}

test('weather: representative names lie where their words say', () => {
  for (const [slug, ranges] of Object.entries(MEANING)) {
    const got = weather.weatherOf(slug)
    for (const field of WEATHER_FIELDS) {
      const [low, high] = ranges[field] ?? [0, 0]
      assert.ok(got[field] >= low && got[field] <= high, `${slug}.${field} is ${got[field]}, not within ${low}..${high}`)
    }
  }
  // each step of a ladder is worse than the one before
  const ladders = {
    rain: ['light_rain', 'light_to_moderate_rain', 'moderate_rain', 'moderate_to_heavy_rain', 'heavy_rain', 'heavy_to_storm_rain', 'storm_rain',
      'storm_to_severe_rain', 'severe_storm_rain', 'severe_to_extreme_rain', 'extreme_storm_rain'],
    snow: ['light_snow', 'light_to_moderate_snow', 'moderate_snow', 'moderate_to_heavy_snow', 'heavy_snow', 'heavy_to_blizzard', 'blizzard'],
    dust: ['floating_dust', 'blowing_sand', 'sandstorm', 'severe_sandstorm'],
    cloud: ['clear', 'partly_cloudy', 'overcast'],
  }
  for (const [field, ladder] of Object.entries(ladders)) {
    for (let i = 1; i < ladder.length; i++) {
      const [less, more] = [weather.weatherOf(ladder[i - 1]), weather.weatherOf(ladder[i])]
      assert.ok(more[field] > less[field], `${ladder[i]} has more ${field} than ${ladder[i - 1]}`)
      assert.ok(more.vis < less.vis, `${ladder[i]} hides more than ${ladder[i - 1]}`)
      assert.ok(more.wind >= less.wind, `${ladder[i]} is no calmer than ${ladder[i - 1]}`)
    }
  }
  assert.deepEqual(weather.weatherOf('rain'), weather.weatherOf('moderate_rain'), 'rain without a measure is moderate')
  assert.deepEqual(weather.weatherOf('snow'), weather.weatherOf('moderate_snow'), 'snow without a measure is moderate')
  const having = (field) => weather.WEATHER_SLUGS.filter((slug) => weather.weatherOf(slug)[field] > 0)
  assert.deepEqual(having('hail'), ['thunderstorm_hail'])
  assert.deepEqual(having('bolt'), ['thunderstorm', 'thunderstorm_hail'])
  assert.deepEqual(having('ice'), ['freezing_rain'])
  assert.deepEqual(having('burst'), ['showers', 'thunderstorm', 'thunderstorm_hail', 'snow_showers'])
})

/* ==== daylight =================================================================================== */

/** The frozen looks were written down with six digits. They were computed twice, by the engine and by a separate program written from its description. */
const SIX_DIGITS = 1e-5
const LOOK_NUMBERS = ['expo', 'uNight', 'stars', 'lamp', 'fly', 'nightTint', 'shade']
const LOOK_COLOURS = ['uZen', 'uHor', 'uSunC', 'uAmb', 'uGlow', 'smoke']

/** The four seasons with the sun at these heights, on a morning without a moon; `moonlit`: twenty degrees under, and a bright moon thirty degrees up;
    `crescent`: nine degrees under, and a thin one just over the horizon.
    n: LOOK_NUMBERS. c: LOOK_COLOURS. ray: the strength of the light shafts. ui: UI_KEYS. */
const LOOKS = {
  spring: {
    '-14': { n: [1.64506, 1, 0.85, 1, 0, 0.72, 0.15], c: [[0.00122868, 0.0031192, 0.0112176], [0.00979121, 0.0155733, 0.0446538], [0.0744, 0.0888, 0.1224], [0.0250119, 0.0414726, 0.0826444], [0.1, 0.055, 0.012], [0.00672, 0.006875, 0.01805]], sun: [0.5, 1.2], ray: 0,
      ui: 'dcc3d8 7177a5 fff6f1 e5d4e2 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
    '-2': { n: [1.01695, 0, 0, 0.792593, 0, 0.72, 0.3], c: [[0.0263289, 0.0570061, 0.158115], [0.311538, 0.147315, 0.171346], [0.993311, 0.396157, 0.229734], [0.0885036, 0.0991297, 0.163273], [0.88153, 0.639205, 0.270515], [0.016, 0.0125, 0.019]], sun: [0.275117, 0.516129], ray: 0.2,
      ui: 'ffbab1 927a9d fff6f1 ffcec4 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
    '10': { n: [0.747754, 0, 0, 0.2, 0, 0.72, 0.3], c: [[0.0833748, 0.188228, 0.427338], [0.605275, 0.395647, 0.384231], [3.27793, 2.03031, 1.19861], [0.144299, 0.187133, 0.277161], [1.25933, 0.511364, 0.15458], [0.016, 0.0125, 0.019]], sun: [0.277946, 0.419355], ray: 0.2,
      ui: 'ffbfc5 9083aa fff6f1 ffd2d2 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
    '45': { n: [0.620636, 0, 0, 0.2, 0, 0.72, 0.3], c: [[0.100927, 0.285031, 0.630324], [0.516264, 0.534544, 0.716538], [3.67525, 3.16926, 2.59699], [0.240499, 0.313573, 0.398104], [1.1334, 0.332386, 0.0850191], [0.016, 0.0125, 0.019]], sun: [0.345223, 0.137097], ray: 0.2,
      ui: 'ffbfc6 9084ab fff6f1 ffd2d3 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
    '62': { n: [0.598204, 0, 0, 0.2, 0, 0.72, 0.3], c: [[0.0965392, 0.290409, 0.662374], [0.498462, 0.547171, 0.768462], [3.77458, 3.36734, 2.89665], [0.259739, 0.333804, 0.413222], [1.1334, 0.306818, 0.0772901], [0.016, 0.0125, 0.019]], sun: [0.5, 0], ray: 0.2,
      ui: 'ebdcb8 859298 fff6f1 f0e6c8 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
    moonlit: { n: [1.51346, 1, 0.85, 1, 0, 0.72, 0.15], c: [[0.00122868, 0.0031192, 0.0112176], [0.00979121, 0.0155733, 0.0446538], [0.651, 0.777, 1.071], [0.0250119, 0.0414726, 0.0826444], [0.1, 0.075, 0.012], [0.00672, 0.006875, 0.01805]], sun: [0.4, 0.2], ray: 0.11,
      ui: 'dcc3d8 7177a5 fff6f1 e5d4e2 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
    crescent: { n: [1.41663, 0.925926, 0.787037, 1, 0, 0.72, 0.161111], c: [[0.00587269, 0.0161407, 0.0536166], [0.0447598, 0.0449321, 0.107098], [0.157812, 0.185791, 0.256372], [0.0396662, 0.0585034, 0.114966], [0.1094, 0.0732894, 0.0206093], [0.00740741, 0.00729167, 0.0181204]], sun: [0.6, 0.4], ray: 0.0326389,
      ui: 'dfc3d6 7378a6 fff6f1 e7d3e1 150d10 21171b 291d22 35272d 43323a fff4f0 ecd9d6 d6bfbf 21171b' },
  },
  summer: {
    '-14': { n: [2.32211, 1, 0.85, 1, 1, 0.84, 0.17], c: [[0.00423251, 0.00650377, 0.00693959], [0.00189172, 0.0059017, 0.00853543], [0.0744, 0.0888, 0.1224], [0.00879497, 0.021515, 0.0248478], [0.1, 0.055, 0.012], [0.0021, 0.006875, 0.00855]], sun: [0.5, 1.2], ray: 0,
      ui: 'bbddc2 4d7c89 f7fff0 cae8cf 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
    '-2': { n: [1.43548, 0, 0, 0.792593, 0, 0.84, 0.34], c: [[0.0906966, 0.118862, 0.0978152], [0.0601911, 0.0558269, 0.0327522], [0.826503, 0.345299, 0.142067], [0.0311207, 0.0514261, 0.0490895], [2.02222, 2.10125, 1.00071], [0.005, 0.0125, 0.009]], sun: [0.275117, 0.516129], ray: 1.55,
      ui: 'dad898 638079 f7fff0 e0e5af 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
    '10': { n: [1.0555, 0, 0, 0.2, 0, 0.84, 0.34], c: [[0.287206, 0.392469, 0.264365], [0.116943, 0.149935, 0.0734444], [2.72746, 1.76966, 0.741217], [0.0507402, 0.0970799, 0.083331], [2.88889, 1.681, 0.571833], [0.005, 0.0125, 0.009]], sun: [0.277946, 0.419355], ray: 1.55,
      ui: 'c7eca0 508c78 f7fff0 d3f3b4 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
    '45': { n: [0.876068, 0, 0, 0.2, 0, 0.84, 0.34], c: [[0.34767, 0.59431, 0.389939], [0.0997453, 0.202572, 0.136964], [3.05806, 2.76239, 1.60597], [0.0845671, 0.162674, 0.119694], [2.6, 1.09265, 0.314508], [0.005, 0.0125, 0.009]], sun: [0.345223, 0.137097], ray: 1.55,
      ui: 'c6eda0 4f8d78 f7fff0 d2f4b4 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
    '62': { n: [0.844403, 0, 0, 0.2, 0, 0.84, 0.34], c: [[0.332554, 0.605523, 0.409766], [0.0963058, 0.207357, 0.146889], [3.14071, 2.93504, 1.79128], [0.0913324, 0.17317, 0.124239], [2.6, 1.0086, 0.285917], [0.005, 0.0125, 0.009]], sun: [0.5, 0], ray: 1.55,
      ui: 'a6e7c6 458991 f7fff0 bff1d4 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
    moonlit: { n: [2.13634, 1, 0.85, 1, 1, 0.84, 0.17], c: [[0.00423251, 0.00650377, 0.00693959], [0.00189172, 0.0059017, 0.00853543], [0.651, 0.777, 1.071], [0.00879497, 0.021515, 0.0248478], [0.1, 0.075, 0.012], [0.0021, 0.006875, 0.00855]], sun: [0.4, 0.2], ray: 0.8525,
      ui: 'bbddc2 4d7c89 f7fff0 cae8cf 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
    crescent: { n: [1.99966, 0.925926, 0.787037, 1, 1, 0.84, 0.182593], c: [[0.02023, 0.0336546, 0.033169], [0.00864787, 0.0170276, 0.0204714], [0.15655, 0.184968, 0.252895], [0.0139479, 0.0303502, 0.0345657], [0.131149, 0.117029, 0.0462473], [0.00231481, 0.00729167, 0.00858333]], sun: [0.6, 0.4], ray: 0.252951,
      ui: 'bddebf 4e7e88 f7fff0 cbe9cd 07100b 0f1a14 14221a 1d2f25 294034 f3fbef d2e3cf b4c9b3 0f1a14' },
  },
  autumn: {
    '-14': { n: [1.5845, 1, 0.85, 1, 0, 0.74, 0.21], c: [[0.00243013, 0.00579361, 0.0180961], [0.0103557, 0.0196666, 0.0429288], [0.0744, 0.0888, 0.1224], [0.0276998, 0.0409472, 0.070012], [0.1, 0.055, 0.012], [0.00714, 0.00539, 0.00475]], sun: [0.5, 1.2], ray: 0,
      ui: 'dcc9a3 7e6c6a fff7e6 e5d7b9 120b05 2d1e0d 3d2912 4a3317 5b4020 fff6e8 ecdcc4 d6c2a4 1d140c' },
    '-2': { n: [0.979512, 0, 0, 0.792593, 0, 0.74, 0.42], c: [[0.0520741, 0.105883, 0.255068], [0.3295, 0.186035, 0.164727], [1.12098, 0.477546, 0.225697], [0.0980146, 0.0978738, 0.138316], [0.875199, 0.575392, 0.262739], [0.017, 0.0098, 0.005]], sun: [0.275117, 0.516129], ray: 0.52,
      ui: 'ffc276 a46b4f fff7e6 ffd296 120b05 1d140c 261b11 332518 443221 fff6e8 ecdcc4 d6c2a4 1d140c' },
    '10': { n: [0.720229, 0, 0, 0.2, 0, 0.74, 0.42], c: [[0.164901, 0.349614, 0.689374], [0.640171, 0.499638, 0.369388], [3.69924, 2.44742, 1.17755], [0.159806, 0.184762, 0.234796], [1.25028, 0.460314, 0.150136], [0.017, 0.0098, 0.005]], sun: [0.277946, 0.419355], ray: 0.52,
      ui: 'ffca6c a96f40 fff7e6 ffd88f 120b05 1d140c 261b11 332518 443221 fff6e8 ecdcc4 d6c2a4 1d140c' },
    '45': { n: [0.59779, 0, 0, 0.2, 0, 0.74, 0.42], c: [[0.199617, 0.529416, 1.01683], [0.546028, 0.675042, 0.688858], [4.14763, 3.82037, 2.55135], [0.266344, 0.309601, 0.337253], [1.12526, 0.299204, 0.082575], [0.017, 0.0098, 0.005]], sun: [0.345223, 0.137097], ray: 0.52,
      ui: 'ffca6b a96f3f fff7e6 ffd88f 120b05 1d140c 261b11 332518 443221 fff6e8 ecdcc4 d6c2a4 1d140c' },
    '62': { n: [0.576183, 0, 0, 0.2, 0, 0.74, 0.42], c: [[0.190938, 0.539405, 1.06853], [0.5272, 0.690988, 0.738775], [4.25973, 4.05914, 2.84574], [0.287651, 0.329575, 0.35006], [1.12526, 0.276188, 0.0750682], [0.017, 0.0098, 0.005]], sun: [0.5, 0], ray: 0.52,
      ui: 'ffdb93 977c58 fff7e6 ffe3aa 120b05 1d140c 261b11 332518 443221 fff6e8 ecdcc4 d6c2a4 1d140c' },
    moonlit: { n: [1.45774, 1, 0.85, 1, 0, 0.74, 0.21], c: [[0.00243013, 0.00579361, 0.0180961], [0.0103557, 0.0196666, 0.0429288], [0.651, 0.777, 1.071], [0.0276998, 0.0409472, 0.070012], [0.1, 0.075, 0.012], [0.00714, 0.00539, 0.00475]], sun: [0.4, 0.2], ray: 0.286,
      ui: 'dcc9a3 7e6c6a fff7e6 e5d7b9 120b05 2d1e0d 3d2912 4a3317 5b4020 fff6e8 ecdcc4 d6c2a4 1d140c' },
    crescent: { n: [1.36448, 0.925926, 0.787037, 1, 0, 0.74, 0.225556], c: [[0.0116152, 0.0299797, 0.0864933], [0.0473404, 0.0567419, 0.10296], [0.158778, 0.187107, 0.256212], [0.0439289, 0.0577623, 0.0973935], [0.109279, 0.0713803, 0.0203362], [0.00787037, 0.00571667, 0.00476852]], sun: [0.6, 0.4], ray: 0.0848611,
      ui: 'dfc99f 816c67 fff7e6 e7d7b6 120b05 2c1d0d 3b2812 483217 593f20 fff6e8 ecdcc4 d6c2a4 1d140c' },
  },
  winter: {
    '-14': { n: [2.15, 1, 0.85, 1, 0, 0, 0], c: [[0.0011, 0.0024, 0.0098], [0.012, 0.0215, 0.051], [0.66, 0.76, 0.98], [0.034, 0.056, 0.106], [0.1, 0.055, 0.01], [0.0052, 0.009, 0.0195]], sun: [0.5, 1.2], ray: null,
      ui: 'a9ccf5 4d6fa9 f2f8ff bcd9ff 050912 0a1120 0f1828 172338 22304a eff5ff c8d7ec a6b8d2 0a1120' },
    '-2': { n: [1.27926, 0, 0, 0.792593, 0, 0, 0.12], c: [[0.0183294, 0.0394419, 0.108503], [0.187622, 0.152727, 0.242063], [0.688807, 0.382195, 0.32419], [0.0764392, 0.108713, 0.191262], [0.434951, 0.363636, 0.175633], [0.0075, 0.0125, 0.024]], sun: [0.275117, 0.516129], ray: null,
      ui: 'ffbd98 6e739b f5f9ff ffccae 070b14 101827 152033 1e2b42 2a3a55 f2f6fd cfdbec aebfd6 101827' },
    '10': { n: [0.940634, 0, 0, 0.2, 0, 0, 0.12], c: [[0.058043, 0.130233, 0.293251], [0.364523, 0.410182, 0.542808], [2.27306, 1.95875, 1.69143], [0.124629, 0.205223, 0.324673], [0.621359, 0.290909, 0.100362], [0.0075, 0.0125, 0.024]], sun: [0.277946, 0.419355], ray: null,
      ui: 'ffc3a0 607ba7 f5f9ff ffcfb2 070b14 101827 152033 1e2b42 2a3a55 f2f6fd cfdbec aebfd6 101827' },
    '45': { n: [0.780726, 0, 0, 0.2, 0, 0, 0.12], c: [[0.0702625, 0.197209, 0.432545], [0.310917, 0.554182, 1.01226], [2.54859, 3.05756, 3.66476], [0.207715, 0.343887, 0.466349], [0.559223, 0.189091, 0.055199], [0.0075, 0.0125, 0.024]], sun: [0.345223, 0.137097], ray: null,
      ui: 'ffc3a0 5f7ba8 f5f9ff ffcfb2 070b14 101827 152033 1e2b42 2a3a55 f2f6fd cfdbec aebfd6 101827' },
    '62': { n: [0.752507, 0, 0, 0.2, 0, 0, 0.12], c: [[0.0672076, 0.20093, 0.454539], [0.300195, 0.567273, 1.08562], [2.61747, 3.24866, 4.08762], [0.224332, 0.366073, 0.484058], [0.559223, 0.174545, 0.0501809], [0.0075, 0.0125, 0.024]], sun: [0.5, 0], ray: null,
      ui: 'eeded8 698cb9 f5f9ff f2e5e1 070b14 101827 152033 1e2b42 2a3a55 f2f6fd cfdbec aebfd6 101827' },
    moonlit: { n: [2.15, 1, 0.85, 1, 0, 0, 0], c: [[0.0011, 0.0024, 0.0098], [0.012, 0.0215, 0.051], [0.66, 0.76, 0.98], [0.034, 0.056, 0.106], [0.1, 0.055, 0.01], [0.0052, 0.009, 0.0195]], sun: [0.4, 0.2], ray: null,
      ui: 'a9ccf5 4d6fa9 f2f8ff bcd9ff 050912 0a1120 0f1828 172338 22304a eff5ff c8d7ec a6b8d2 0a1120' },
    crescent: { n: [2.0546, 0.925926, 0.833676, 1, 0, 0, 0.0167078], c: [[0.00187477, 0.00467307, 0.0167982], [0.0158776, 0.0280029, 0.0770033], [0.529206, 0.611072, 0.793364], [0.0340672, 0.0581153, 0.113434], [0.10023, 0.0576044, 0.0118868], [0.00475206, 0.0085571, 0.0203786]], sun: [0.6, 0.4], ray: null,
      ui: 'b7cae7 4f70a8 f3f8ff c7d7f2 060a13 0c1322 111a2b 19253b 24334d f0f5fe cad8ec a8bad3 0c1322' },
  },
}

const MOONS_UP = {
  moonlit: { alt: -20, moon: { moonUp: true, moonPos: [0.4, 0.2], lit: 0.8, moonAlt: 30 } },
  crescent: { alt: -9, moon: { moonUp: true, moonPos: [0.6, 0.4], lit: 0.1, moonAlt: 5 } },
}

test('base looks through the day: night, twilight, low sun, noon, high noon and moonlight are the frozen ones', () => {
  assert.deepEqual(Object.keys(LOOKS), Object.keys(BASE))
  for (const [season, moments] of Object.entries(LOOKS)) {
    assert.deepEqual(Object.keys(moments).sort(), ['-14', '-2', '10', '45', '62', 'moonlit', 'crescent'].sort())
    for (const [moment, want] of Object.entries(moments)) {
      const up = MOONS_UP[moment]
      const sky = up ? { ...daylight.skyForAltitude(up.alt), ...up.moon } : daylight.skyForAltitude(Number(moment))
      const got = daylight.applyDaylight(BASE[season](12, false), sky)
      const at = `${season} at ${moment}`
      LOOK_NUMBERS.forEach((k, i) => {
        if (want.n[i] === null) assert.equal(got[k], undefined, `${at}: ${k}`)
        else about(got[k], want.n[i], SIX_DIGITS * Math.max(1e-3, Math.abs(want.n[i])), `${at}: ${k}`)
      })
      LOOK_COLOURS.forEach((k, i) => {
        assert.equal(got[k].length, 3, `${at}: ${k}`)
        want.c[i].forEach((v, j) => about(got[k][j], v, SIX_DIGITS * Math.max(1e-3, Math.abs(v)), `${at}: ${k}[${j}]`))
      })
      same(got.sun, want.sun, `${at}: sun`, SIX_DIGITS)
      if (want.ray === null) assert.equal(got.rays, undefined, `${at}: rays`)
      else about(got.rays[3], want.ray, SIX_DIGITS, `${at}: rays`)
      assert.deepEqual({ ...got.ui }, palette(want.ui), `${at}: colours`)
    }
  }
})

/** Luminance of linear light. */
const luma = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

test('light only grows from night to noon and only fades from noon to night', () => {
  // along the curve, for every light in it; and the eye opens as it gets darker
  for (let alt = -15; alt < 62; alt++) {
    const [lower, higher] = [daylight.daylightAt(alt), daylight.daylightAt(alt + 1)]
    const held = alt < -14
    for (const k of ['zen', 'hor', 'sun', 'amb']) {
      if (held) assert.equal(luma(higher[k]), luma(lower[k]), `${k} is held below the first stop`)
      else assert.ok(luma(higher[k]) > luma(lower[k]), `${k} from ${alt} to ${alt + 1} degrees`)
    }
    if (!held) assert.ok(higher.expo < lower.expo, `exposure from ${alt} to ${alt + 1} degrees`)
  }
  // and through a real day, at the crossing of the equator and Greenwich on the equinox, before the moon has a say
  const total = (season, hour) => {
    const sky = { ...daylight.skyAt(Date.UTC(2024, 2, 20, 0, Math.round(hour * 60)), 0, 0), moonUp: false }
    // winter brings its own night, lit by as much moon as it is told of; without one that is .16
    const look = daylight.applyDaylight(BASE[season](12, false, null, { moonGain: 0.16 }), sky)
    return luma(look.uZen) + luma(look.uHor) + luma(look.uSunC) + luma(look.uAmb)
  }
  for (const season of Object.keys(BASE)) {
    const light = (hour) => total(season, hour)
    const [night, dawn, morning, noon, afternoon, dusk, late] = [3, 6, 8, 12, 16, 18.25, 22].map(light)
    assert.ok(night < dawn && dawn < morning && morning < noon, `${season}: ${[night, dawn, morning, noon]}`)
    assert.ok(noon > afternoon && afternoon > dusk && dusk > late, `${season}: ${[noon, afternoon, dusk, late]}`)
    assert.ok(noon > 15 * night && noon > 15 * late, `${season}: noon is another world than night`)
    for (let hour = 5.25; hour <= 12; hour += 0.25) assert.ok(light(hour) >= light(hour - 0.25) - 1e-9, `${season} towards ${hour}`)
    for (let hour = 12.25; hour <= 19; hour += 0.25) assert.ok(light(hour) <= light(hour - 0.25) + 1e-9, `${season} towards ${hour}`)
  }
})

/* ==== weather over a place ======================================================================= */

const AIR_NUMBERS = ['expo', 'sat', 'uFogK', 'uCloud', 'haze', 'stars', 'fly', 'halo', 'snow', 'gloom', 'uWind']

/** Spring at noon and winter by night under eleven weathers. n: AIR_NUMBERS. c: LOOK_COLOURS. ui: lum, accent, depth. */
const AIRS = {
  'spring@45': {
    clear: { n: [0.624608, 1.23504, 0.0098, 0.04, 0, 0, 0, 0, 0, 0, 0.6675], c: [[0.106123, 0.284524, 0.618829], [0.511342, 0.530112, 0.707648], [3.63752, 3.13672, 2.57034], [0.242718, 0.314838, 0.398325], [1.12401, 0.330185, 0.0845968], [0.0159268, 0.0125243, 0.0189354]], ray: 0.198124, ui: 'febfc6 fed2d3 9084ab' },
    rain: { n: [0.710008, 1.1284, 0.0144691, 0.9, 0.108282, 0, 0, 0, 0, 0, 0.6675], c: [[0.183327, 0.23028, 0.312812], [0.341281, 0.365947, 0.434688], [0.611015, 0.526893, 0.431753], [0.244425, 0.287849, 0.339232], [0.399926, 0.160305, 0.0520073], [0.0143539, 0.013046, 0.0175467]], ray: 0.0533141, ui: 'eac4cd efd6da 8c86a1' },
    storm_rain: { n: [0.719938, 1.116, 0.0257538, 1, 0.369987, 0, 0, 0, 0, 0.512, 1.152], c: [[0.121378, 0.143218, 0.180341], [0.20677, 0.222826, 0.259916], [0.135285, 0.116659, 0.0955945], [0.15564, 0.181517, 0.212252], [0.283349, 0.132955, 0.0467605], [0.014171, 0.0131067, 0.0173852]], ray: 0.03, ui: 'e7c5cd edd6db 8b86a0' },
    thunderstorm_hail: { n: [0.715966, 1.12096, 0.0180042, 0.96, 0.190264, 0, 0, 0, 0, 0.08, 1.24125], c: [[0.160645, 0.194277, 0.252365], [0.283469, 0.30486, 0.358255], [0.318357, 0.274527, 0.224957], [0.209155, 0.244873, 0.287229], [0.330568, 0.144033, 0.0488857], [0.0142442, 0.0130824, 0.0174498]], ray: 0.0394432, ui: 'e8c5cd eed6db 8c86a0' },
    snow: { n: [0.774058, 1.12592, 0.0189466, 0.92, 0.455, 0, 0, 0, 0.368, 0.187, 0.6675], c: [[0.220429, 0.273368, 0.36594], [0.403053, 0.432607, 0.512057], [0.633855, 0.546589, 0.447893], [0.291539, 0.342658, 0.403191], [0.377006, 0.154928, 0.0509758], [0.0143173, 0.0130582, 0.0175144]], ray: 0.0487303, ui: 'e9c4cd efd6db 8c86a1' },
    blizzard: { n: [0.782002, 1.116, 0.0569729, 1, 1, 0, 0, 0, 0.8, 1, 1.56], c: [[0.230821, 0.272354, 0.34295], [0.393208, 0.423743, 0.494276], [0.257268, 0.221848, 0.18179], [0.295977, 0.345187, 0.403633], [0.283349, 0.132955, 0.0467605], [0.014171, 0.0131067, 0.0173852]], ray: 0.03, ui: 'e7c5cd edd6db 8b86a0' },
    fog: { n: [0.675252, 1.0478, 0.0600346, 0.55, 1, 0, 0, 0, 0, 0.8, 0.6675], c: [[0.172369, 0.278058, 0.472268], [0.448583, 0.473603, 0.594294], [2.1952, 1.89297, 1.55116], [0.271012, 0.330961, 0.401145], [0.765308, 0.246028, 0.0684524], [0.0149941, 0.0128337, 0.0181119]], ray: 0.194635, ui: 'f2c2ca f5d4d8 8e85a5' },
    haze: { n: [0.655392, 0.775, 0.0446618, 0.35, 0.308483, 0, 0, 0, 0, 0.45, 0.6675], c: [[0.317797, 0.300708, 0.253857], [0.606036, 0.556189, 0.443661], [1.99827, 1.78094, 1.3926], [0.379325, 0.351909, 0.279716], [0.18758, 0.171912, 0.0685982], [0.0153599, 0.0127123, 0.0184348]], ray: 0.160903, ui: 'eed0bb efd7c0 867c7a' },
    floating_dust: { n: [0.640497, 1.2152, 0.0321844, 0.2, 0.155483, 0, 0, 0, 0, 0, 0.5145], c: [[0.307805, 0.281103, 0.332787], [0.709127, 0.525669, 0.435838], [3.06368, 2.3354, 1.63865], [0.404311, 0.320996, 0.259448], [0.0720421, 0.0569924, 0.0425248], [0.018, 0.0125, 0.01275]], ray: 0.18214, ui: 'fac6af fad0b6 93787c' },
    severe_sandstorm: { n: [0.660357, 1.1904, 0.09506, 0.4, 1, 0, 0, 0, 0, 0.64, 1.6875], c: [[0.397488, 0.235928, 0.0974486], [0.729206, 0.432819, 0.178773], [2.33204, 1.5308, 0.823458], [0.468347, 0.277986, 0.114821], [0.0179543, 0.0387929, 0.0372058], [0.02, 0.0125, 0.0065]], ray: 0.152866, ui: 'f7cc96 f7cf98 956c4e' },
    freezing_rain: { n: [0.714973, 1.1222, 0.0165044, 0.95, 0.155483, 0, 0, 0, 0, 0, 0.6675], c: [[0.200099, 0.243505, 0.318729], [0.35623, 0.38292, 0.450807], [0.440746, 0.380066, 0.311438], [0.261537, 0.306497, 0.359794], [0.342251, 0.146774, 0.0494115], [0.0142625, 0.0130764, 0.0174659]], ray: 0.0417798, ui: 'e9c5cd eed6db 8c86a0' },
  },
  'winter@-14': {
    clear: { n: [2.16376, 1.21512, 0, 0.04, 0, 0.8075, 0, 0.0288, 0.05, 0, 0.4895], c: [[0.00140111, 0.00268556, 0.00987039], [0.0120794, 0.0213031, 0.0498763], [0.653225, 0.752198, 0.96994], [0.0346084, 0.0562424, 0.10529], [0.0991722, 0.0546358, 0.00995033], [0.0052571, 0.008999, 0.0193159]], ray: null, ui: 'a9ccf4 bcd9fe 4d6fa8' },
    rain: { n: [2.4596, 1.1102, 0, 0.9, 0.108282, 0, 0, 0.003, 0.05, 0, 0.4895], c: [[0.0142641, 0.0152739, 0.0209208], [0.030474, 0.0311775, 0.041329], [0.109726, 0.126351, 0.162926], [0.0421592, 0.0520796, 0.0754761], [0.0283696, 0.0213266, 0.00491818], [0.00648484, 0.0089776, 0.0153567]], ray: null, ui: 'b2cae8 c3d8f3 576e94' },
    storm_rain: { n: [2.494, 1.098, 0, 1, 0.369987, 0, 0, 0, 0.05, 0.512, 0.8448], c: [[0.0103835, 0.011033, 0.0149083], [0.022062, 0.0219246, 0.0278607], [0.0242944, 0.0279754, 0.0360735], [0.0272901, 0.0328486, 0.0463772], [0.018875, 0.01661, 0.0041525], [0.0066276, 0.00897511, 0.0148964]], ray: null, ui: 'b3cae6 c4d8f2 596e92' },
    thunderstorm_hail: { n: [2.48024, 1.10288, 0, 0.96, 0.190264, 0, 0, 0.0012, 0.05, 0.08, 0.91025], c: [[0.0132701, 0.0141391, 0.0191929], [0.0282376, 0.028357, 0.0365912], [0.0571705, 0.0658326, 0.0848895], [0.036448, 0.0443143, 0.0632052], [0.0225921, 0.0184611, 0.00445392], [0.0065705, 0.00897611, 0.0150805]], ray: null, ui: 'b3cae7 c4d8f3 586e93' },
    snow: { n: [2.68148, 1.10776, 0, 0.92, 0.455, 0, 0, 0.0024, 0.368, 0.187, 0.4895], c: [[0.0351393, 0.0368368, 0.0518178], [0.0810664, 0.0769679, 0.0957301], [0.113827, 0.131074, 0.169017], [0.0550531, 0.0627973, 0.0888264], [0.0137045, 0.010562, 0.00247027], [0.00651339, 0.0089771, 0.0152647]], ray: null, ui: 'b2cae7 c3d8f3 586e93' },
    blizzard: { n: [2.709, 1.098, 0, 1, 1, 0, 0, 0, 0.8, 1, 1.144], c: [[0.0403942, 0.0422308, 0.059534], [0.0938978, 0.0883367, 0.108836], [0.0462, 0.0532, 0.0686], [0.0568844, 0.063224, 0.0880984], [0.0075, 0.0066, 0.00165], [0.0066276, 0.00897511, 0.0148964]], ray: null, ui: 'b3cae6 c4d8f2 596e92' },
    fog: { n: [2.3392, 1.0309, 0, 0.55, 1, 0, 0, 0.0135, 0.05, 0.8, 0.4895], c: [[0.00645287, 0.0075662, 0.0124705], [0.0159155, 0.0212385, 0.0381801], [0.394212, 0.453942, 0.585346], [0.0427784, 0.059431, 0.0960623], [0.0658692, 0.0397129, 0.00785415], [0.00598518, 0.00898631, 0.016968]], ray: null, ui: 'afcbed c0d8f8 536e9c' },
    haze: { n: [2.2704, 0.7625, 0, 0.35, 0.308483, 0.29813, 0, 0.0195, 0.05, 0.45, 0.4895], c: [[0.00602211, 0.00559492, 0.00478758], [0.0234758, 0.0220005, 0.0188113], [0.425136, 0.419693, 0.402479], [0.0679027, 0.0635194, 0.0527239], [0.0165503, 0.0284463, 0.00806857], [0.00569966, 0.00899129, 0.0178887]], ray: null, ui: 'd0d4cb d8d9cf 6d7378' },
    floating_dust: { n: [2.2188, 1.1956, 0, 0.2, 0.155483, 0.505671, 0, 0.024, 0.05, 0, 0.3773], c: [[0.00492198, 0.00400504, 0.00572543], [0.0247335, 0.0209302, 0.0261762], [0.611354, 0.555589, 0.578066], [0.0690353, 0.0577079, 0.0612745], [0.00635631, 0.00943054, 0.00500179], [0.0126, 0.01075, 0.013]], ray: null, ui: 'cacdc9 d5d4ce 6d6c7a' },
    severe_sandstorm: { n: [2.2876, 1.1712, 0, 0.4, 1, 0.085, 0, 0.018, 0.05, 0.64, 1.2375], c: [[0.00793852, 0.0047119, 0.00194622], [0.0288015, 0.0170951, 0.00706102], [0.514637, 0.360122, 0.247614], [0.0845911, 0.0502089, 0.0207385], [0.00158411, 0.00641907, 0.00437617], [0.02, 0.0125, 0.0065]], ray: null, ui: 'eace9d edd09f 8b694e' },
    freezing_rain: { n: [2.4768, 1.1041, 0, 0.95, 0.155483, 0, 0, 0.0015, 0.05, 0, 0.4895], c: [[0.0163758, 0.0174614, 0.0237336], [0.034864, 0.0351111, 0.0454947], [0.0791489, 0.0911412, 0.117524], [0.0455022, 0.0554653, 0.0793161], [0.0235385, 0.0189315, 0.00453031], [0.00655622, 0.00897635, 0.0151266]], ray: null, ui: 'b3cae7 c4d8f3 586e93' },
  },
}

/** What each weather brings to the pane: rain, drops, mist, hail, glaze, bolt, dust, snow, cap. Worked out by hand from the vectors above.
    Drops thin out again once the rain is a sheet; fog mists the pane only by .24, except in autumn. */
const GLASS = {
  clear: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  partly_cloudy: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  overcast: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  showers: [0.42, 0.567, 0.2604, 0, 0, 0, 0, 0, 0],
  thunderstorm: [0.62, 0.837, 0.3844, 0, 0, 0.8, 0, 0, 0],
  thunderstorm_hail: [0.55, 0.7425, 0.341, 0.9, 0, 0.9, 0, 0, 0],
  light_rain: [0.2, 0.27, 0.124, 0, 0, 0, 0, 0, 0],
  light_to_moderate_rain: [0.32, 0.432, 0.1984, 0, 0, 0, 0, 0, 0],
  moderate_rain: [0.44, 0.594, 0.2728, 0, 0, 0, 0, 0, 0],
  moderate_to_heavy_rain: [0.55, 0.7425, 0.341, 0, 0, 0, 0, 0, 0],
  heavy_rain: [0.65, 0.8775, 0.403, 0, 0, 0, 0, 0, 0],
  heavy_to_storm_rain: [0.74, 0.959754, 0.4588, 0, 0, 0, 0, 0, 0],
  storm_rain: [0.82, 0.803571, 0.5084, 0, 0, 0, 0, 0, 0],
  storm_to_severe_rain: [0.87, 0.705357, 0.5394, 0, 0, 0, 0, 0, 0],
  severe_storm_rain: [0.91, 0.626786, 0.5642, 0, 0, 0, 0, 0, 0],
  severe_to_extreme_rain: [0.96, 0.528571, 0.5952, 0, 0, 0, 0, 0, 0],
  extreme_storm_rain: [1, 0.45, 0.62, 0, 0, 0, 0, 0, 0],
  freezing_rain: [0.3, 0.605, 0.386, 0, 1, 0, 0, 0, 0],
  sleet: [0.32, 0.432, 0.2224, 0, 0, 0, 0, 0.42, 0.66],
  snow_showers: [0, 0, 0.0228, 0, 0, 0, 0, 0.399, 0.641],
  light_snow: [0, 0, 0.012, 0, 0, 0, 0, 0.21, 0.47],
  light_to_moderate_snow: [0, 0, 0.0198, 0, 0, 0, 0, 0.3465, 0.5935],
  moderate_snow: [0, 0, 0.0276, 0, 0, 0, 0, 0.483, 0.717],
  moderate_to_heavy_snow: [0, 0, 0.0348, 0, 0, 0, 0, 0.609, 0.831],
  heavy_snow: [0, 0, 0.042, 0, 0, 0, 0, 0.735, 0.945],
  heavy_to_blizzard: [0, 0, 0.051, 0, 0, 0, 0, 0.8925, 1.0875],
  blizzard: [0, 0, 0.06, 0, 0, 0, 0, 1, 1.23],
  fog: [0, 0, 0.24, 0, 0, 0, 0, 0, 0],
  haze: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  floating_dust: [0, 0, 0, 0, 0, 0, 0.5, 0, 0],
  blowing_sand: [0, 0, 0, 0, 0, 0, 0.68, 0, 0],
  sandstorm: [0, 0, 0, 0, 0, 0, 0.85, 0, 0.255],
  severe_sandstorm: [0, 0, 0, 0, 0, 0, 1, 0, 0.48],
  rain: [0.44, 0.594, 0.2728, 0, 0, 0, 0, 0, 0],
  snow: [0, 0, 0.0276, 0, 0, 0, 0, 0.483, 0.717],
}
const FOG_ON_THE_PANE = { spring: 0.24, summer: 0.24, autumn: 0.55, winter: 0.24 }
const glassOf = (slug, season) => GLASS[slug].map((v, i) => (slug === 'fog' && i === 2 ? FOG_ON_THE_PANE[season] : v))

test('a weather changes light, air and colours by the frozen amounts', () => {
  for (const [place, weathers] of Object.entries(AIRS)) {
    const [season, alt] = place.split('@')
    const lit = daylight.applyDaylight(BASE[season](12, false), daylight.skyForAltitude(Number(alt)))
    assert.deepEqual(Object.keys(weathers).sort(), Object.keys(MEANING).sort())
    for (const [slug, want] of Object.entries(weathers)) {
      const got = weather.applyWeather(lit, weather.weatherOf(slug))
      const at = `${place} in ${slug}`
      AIR_NUMBERS.forEach((k, i) => about(got[k], want.n[i], SIX_DIGITS * Math.max(1e-3, Math.abs(want.n[i])), `${at}: ${k}`))
      LOOK_COLOURS.forEach((k, i) => {
        assert.equal(got[k].length, 3, `${at}: ${k}`)
        want.c[i].forEach((v, j) => about(got[k][j], v, SIX_DIGITS * Math.max(1e-3, Math.abs(v)), `${at}: ${k}[${j}]`))
      })
      if (want.ray === null) assert.equal(got.rays, undefined, `${at}: rays`)
      else about(got.rays[3], want.ray, SIX_DIGITS, `${at}: rays`)
      same(got.ui, palette(want.ui, ['lum', 'accent', 'depth']), `${at}: colours`)
      for (const k of UI_KEYS) if (!['lum', 'accent', 'depth'].includes(k)) assert.equal(got.ui[k], lit.ui[k], `${at}: ${k} is left alone`)
    }
  }
  for (const [season, base] of Object.entries(BASE)) {
    for (const slug of Object.keys(WEATHER)) {
      const got = weather.applyWeather(daylight.applyDaylight(base(12, false), daylight.skyForAltitude(20)), weather.weatherOf(slug))
      same([got.raining, got.drops, got.mist, got.hail, got.glaze, got.bolt, got.dust, got.snowing, got.cap], glassOf(slug, season), `${season} in ${slug}`, SIX_DIGITS)
    }
  }
})

/** Altitude, zenith, horizon, sun, ambient, glow, exposure. */
const STOPS = [
  [-14, [0.0014, 0.0029, 0.0105], [0.011, 0.0185, 0.043], [0.03, 0.036, 0.055], [0.026, 0.041, 0.082], [0.1, 0.12, 0.14], 2.2],
  [-7, [0.008, 0.018, 0.06], [0.06, 0.062, 0.118], [0.12, 0.1, 0.14], [0.045, 0.062, 0.122], [0.2, 0.6, 1], 1.85],
  [-2, [0.03, 0.053, 0.148], [0.35, 0.175, 0.165], [1, 0.4, 0.23], [0.092, 0.098, 0.162], [0.7, 1.25, 1.75], 1.36],
  [2, [0.06, 0.095, 0.225], [0.67, 0.3, 0.19], [2.4, 0.96, 0.4], [0.122, 0.126, 0.19], [1.15, 1.2, 1.35], 1.1],
  [10, [0.095, 0.175, 0.4], [0.68, 0.47, 0.37], [3.3, 2.05, 1.2], [0.15, 0.185, 0.275], [1, 1, 1], 1],
  [28, [0.12, 0.26, 0.56], [0.6, 0.62, 0.64], [3.6, 3, 2.3], [0.23, 0.29, 0.38], [0.9, 0.7, 0.6], 0.86],
  [62, [0.11, 0.27, 0.62], [0.56, 0.65, 0.74], [3.8, 3.4, 2.9], [0.27, 0.33, 0.41], [0.9, 0.6, 0.5], 0.8],
].map(([alt, zen, hor, sun, amb, glow, expo]) => ({ alt, zen, hor, sun, amb, glow, expo }))

test('the daylight curve has exactly the seven stops', () => {
  assert.deepEqual(daylight.DAYLIGHT_STOPS.map((s) => s.alt), [-14, -7, -2, 2, 10, 28, 62])
  assert.deepEqual(daylight.DAYLIGHT_STOPS.map((s) => ({ ...s })), STOPS)
  same(daylight.daylightAt(-40), STOPS[0], 'held below the first')
  same(daylight.daylightAt(89), STOPS[6], 'held above the last')
  for (const stop of STOPS) same(daylight.daylightAt(stop.alt), stop, 'stop ' + stop.alt)
  // half way between two stops a smooth step is half way too, a quarter of the way it has done 5/32
  const at = (a, b, t) => ({ expo: a.expo + (b.expo - a.expo) * t, sun: a.sun.map((v, i) => v + (b.sun[i] - v) * t) })
  same(daylight.daylightAt(19), at(STOPS[4], STOPS[5], 0.5), 'half way from ten to twenty-eight')
  same(daylight.daylightAt(-1), at(STOPS[2], STOPS[3], 5 / 32), 'a quarter of the way from minus two to two')
})

test('a meta.json has the last word on a look, except on the plain sky', () => {
  const meta = { fov: 33, pitch: 2, look: { expo: 0.5, uSunC: [1, 1, 1], uAmb: [1, 1, 1] }, night: { expo: 3 } }
  for (const season of Object.keys(BASE)) {
    const dressed = BASE[season](6, false, meta)
    assert.equal(dressed.expo, 0.5)
    assert.equal(dressed.fov, 33)
    assert.equal(dressed.pitch, 2)
    assert.notEqual(BASE[season](6, true, meta).expo, 0.5)
  }
  assert.equal(winter.winterBaseLook(6, false, meta).after().expo, 3)
  // between ten and two the sun is clear of the firs
  same(winter.winterBaseLook(12, false, meta).uSunC, [1.95, 1.92, 1.72], 'winter noon')
  same(winter.winterBaseLook(12, false, meta).uAmb, [0.8, 0.86, 0.94], 'winter noon, shade')
})

/* ==== colour ===================================================================================== */

/** What CSS Color 4 and the makers of OKLCH print for these; white and black have no hue. */
const PUBLISHED = [
  ['#ff0000', 0.62796, 0.25768, 29.234],
  ['#00ff00', 0.86644, 0.29483, 142.495],
  ['#0000ff', 0.45201, 0.31321, 264.052],
  ['#ffff00', 0.96798, 0.21101, 109.769],
  ['#008000', 0.51975, 0.17686, 142.495],
  ['#ffffff', 1, 0, null],
  ['#000000', 0, 0, null],
]

/** Lightness .8 with more colour than any screen has, every fifteen degrees. */
const EDGE = 'ff9bba ff9ea6 ffa191 ffa47a ffa658 fcab00 e7b700 cfc200 afce00 74dc00 00e36a 00dfa2 00dcc1 00d8d9 00d5ef 3ecfff 76c7ff 91c1ff a4bbff b6b4ff c9acff e29fff ff8cf6 ff96d3'

test('colour: conversions agree with published values and with the way through CIE XYZ', () => {
  for (const [hex, L, C, H] of PUBLISHED) {
    for (const [what, got] of [['engine', colour.lch(hex)], ['second implementation', oklch(hex)]]) {
      about(got.L, L, 1e-4, `${what}: lightness of ${hex}`)
      about(got.C, C, 1e-4, `${what}: chroma of ${hex}`)
      if (H !== null) about(got.H, H, 0.01, `${what}: hue of ${hex}`)
    }
  }
  const some = ['#8f86b8', '#21171b', '#ffb3bd', '#5f8f86', '#0f1a14', '#ffd45e', '#76879c', '#010101', '#fefefe']
  for (const hex of [...some, ...PUBLISHED.map(([h]) => h)]) {
    const got = colour.lch(hex)
    const want = oklch(hex)
    about(got.L, want.L, 1e-5, hex)
    about(got.C, want.C, 1e-5, hex)
    if (want.C > 0.002) assert.ok(angleBetween(got.H, want.H) < 0.02, `hue of ${hex}: ${got.H}, ${want.H}`)
    about(colour.lum(hex), wcagLuminance(hex), 1e-12, 'luminance of ' + hex)
    assert.equal(colour.hex(got.L, got.C, got.H), hex, 'there and back')
    assert.deepEqual(colour.rgb255(hex), channels(hex).map((c) => Math.round(c * 255)))
    assert.equal(colour.hex255(channels(hex).map((c) => c * 255)), hex)
  }
  assert.equal(colour.hex255([-20, 127.5, 900]), '#0080ff', 'rounded and held in range')
})

test('colour: what no screen can show gives up chroma, never lightness or hue', () => {
  const edge = EDGE.split(' ')
  assert.equal(edge.length, 24)
  edge.forEach((want, i) => {
    const H = i * 15
    const got = colour.hex(0.8, 0.3, H)
    assert.equal(got, '#' + want, 'at ' + H)
    const { L, C, H: hue } = oklch(got)
    about(L, 0.8, 0.004, 'lightness at ' + H)
    assert.ok(angleBetween(hue, H) < 1.2, `hue at ${H} became ${hue}`)
    assert.ok(C > 0.08 && C < 0.3, `chroma at ${H} is ${C}`)
    assert.ok(channels(got).some((c) => c === 0 || c === 1), `${got} lies on the edge of the screen's colours`)
  })
  // what a screen can show stays what it is
  const { L, C, H } = oklch(colour.hex(0.6, 0.05, 200))
  about(L, 0.6, 0.003, 'lightness')
  about(C, 0.05, 0.003, 'chroma')
  assert.ok(angleBetween(H, 200) < 3)
})

/** id, name, season, the two colours of the picture, and what they are as settings. */
const SWATCHES = [
  ['dawn', 'Dawn', 'spring', '#ffb3bd', '#8f86b8', 10, 43, 292],
  ['grass', 'New grass', 'spring', '#b7dc8c', '#5f8f86', 129, 58, 181],
  ['dandelion', 'Dandelion', 'spring', '#ffd45e', '#8b8a5a', 89, 77, 107],
  ['leaf', 'Leaf light', 'summer', '#9fe08a', '#4f8f78', 138, 70, 168],
  ['stream', 'Stream', 'summer', '#86d8d6', '#4a86a0', 194, 38, 228],
  ['hydrangea', 'Hydrangea', 'summer', '#aab6ff', '#6a72b8', 277, 53, 277],
  ['ginkgo', 'Ginkgo', 'autumn', '#ffc94a', '#9a7a86', 85, 82, 354],
  ['persimmon', 'Persimmon', 'autumn', '#ff9d66', '#8d6a92', 49, 73, 322],
  ['violet', 'Violet hour', 'autumn', '#cdb0ff', '#7467b0', 301, 58, 290],
  ['ice', 'Moonlit ice', 'winter', '#a9ccf5', '#4d6fa9', 253, 31, 261],
  ['frost', 'Frost flower', 'winter', '#dfe8f2', '#76879c', 251, 0, 254],
  ['lamp', 'Lit window', 'winter', '#ffb877', '#6c6f9e', 63, 60, 281],
].map(([id, name, season, a, b, hue, vivid, hue2]) => ({ id, name, season, a, b, hue, vivid, second: 'own', hue2 }))

test('colour: the twelve swatches, and the settings read from their pictures', () => {
  assert.deepEqual(colour.SWATCHES.map((s) => ({ ...s })), SWATCHES)
  for (const s of SWATCHES) {
    // the settings are the two colours themselves, seen through the second implementation
    const [a, b] = [oklch(s.a), oklch(s.b)]
    assert.equal(s.hue, Math.round(a.H), s.id)
    assert.equal(s.hue2, Math.round(b.H), s.id)
    assert.equal(s.vivid, Math.round(Math.max(0, Math.min(1, (a.C - 0.02) / 0.16)) * 100), s.id)
  }
  assert.deepEqual(colour.from('#ffb3bd'), { hue: 10, vivid: 43, second: 'sky' }, 'one colour alone leaves the shadow to the sky')
  // a shadow outdoors goes .58 of the short way towards 278 degrees
  for (const [hue, shade] of [[12, 317.48], [90, 350.24], [200, 245.24], [278, 278], [300, 287.24]]) {
    about(colour.shadeOf({ second: 'sky', hue, hue2: 5 }), shade, 1e-9, 'shade of ' + hue)
    assert.equal(colour.shadeOf({ second: 'own', hue, hue2: 5 }), 5)
  }
})

/** The palette of a swatch's own season, turned towards the swatch. UI_KEYS. */
const WORN = {
  dawn: 'f8adb7 8c85ae fff5f6 ffd1d7 100e17 1a1923 211f2a 2c2a35 383641 fef4f5 e5dbdc ccc3c4 1a1923',
  grass: 'bfe595 559a8e f5faf1 cfeab3 041310 0d1e1b 142522 1f302c 2b3c38 f4f9ef dbe0d7 c3c7be 0d1e1b',
  dandelion: 'f5ca53 928f4c fcf8ed f9dc93 111003 1c1b0b 222212 2d2d1c 393928 fbf6eb e2ded2 c9c5ba 1c1b0b',
  leaf: 'acec96 478f75 f7fef5 caf6bb 03110b 0a1b15 11221c 1d2f28 2d3f37 f3fbf1 d9e0d6 bec5bb 0a1b15',
  stream: '96e9e7 5a8699 f5fefe baf4f2 060f14 0e191e 152025 212c31 313c41 f1fafa d6dfdf bbc4c4 0e191e',
  hydrangea: 'b5bfff 747ba8 fbfbff e0e5ff 0b0d17 141621 1c1d29 272935 373946 f6f8ff dbdde6 c0c2ca 141621',
  ginkgo: 'fbc545 aa6682 fdf7ec fdd98e 16070d 211017 29181e 342229 433037 fcf7eb e3ded2 cac4b9 211017',
  persimmon: 'ffa16d 966d9d fff6f1 ffd3bd 120913 1c121d 241925 2f2430 3d323e fff5f0 e7dcd6 cec2bd 1c121d',
  violet: 'cdaffe 7d77a7 f9f6ff e4d6ff 0c0b16 161420 1d1c28 282633 363441 f9f5ff e0dce6 c6c3cc 161420',
  ice: 'a9cbf5 697b99 f5f9fe c3ddfc 070b12 141820 1c2028 272b33 353a42 f1f6fc d6dae0 b9bec3 141820',
  frost: 'c9d3df 717b89 f7f9fb d1dce8 090b0f 16181c 1d2024 282b2f 373a3e f3f6f9 d7dadd bbbec1 16181c',
  lamp: 'f7b170 7275a6 fff7f0 ffd0a7 090a15 161723 1e1f2b 292a37 373946 fdf4ed e1d8d1 c4bcb5 161723',
}

/** The palettes of the seasons with a third, and with nearly half more, of their colour. UI_KEYS. */
const STRENGTHS = {
  spring: {
    30: 'e1cdcf 8d8995 faf7f6 e9dbdb 130e10 1f181b 261f22 32292c 3f3439 f9f6f5 e2dcdb cac3c3 1f181b',
    140: 'ffbfc6 9280b7 fff6f1 ffd2d3 160c10 22161b 2a1c22 37262d 45313a fff4f0 f1d7d3 dcbcbd 22161b',
  },
  summer: {
    30: 'd7e3cc 73837d fafdf8 e1ebd8 0a0f0c 121915 18211c 232d27 303e36 f6f9f5 dadfd9 bec4be 121915',
    140: 'bcf282 2e9275 f7fff0 c9f99d 06100a 0d1b13 122319 1a3024 254133 f1fceb cde5c9 aeccad 0d1b13',
  },
  autumn: {
    30: 'e1d1b8 8c7a6d faf7f2 e8dcc8 100c08 1a1510 231c16 2f261f 3f342a f9f7f3 e2ded6 cac4bb 1a1510',
    140: 'ffca6b b8660e fff7e6 ffd88f 130b04 1e140a 281a0e 352414 46311c fff6e8 f1dbb9 ddc196 1e140a',
  },
  winter: {
    30: 'e0cec3 727b88 f7f9fa e6d7ce 080b11 131821 19202c 232b39 303a4b f5f6f8 d7dadf b9bec5 131821',
    140: 'ffc3a0 537aba f5f9ff ffcfb2 060b16 0e182a 132036 1b2b46 273a5a f1f6ff cbdbf3 a8bfe0 0e182a',
  },
}

test('colour: palettes in a chosen colour and at other strengths are the frozen ones', () => {
  for (const { id, season, hue, vivid, second, hue2 } of SWATCHES) {
    const { ui } = BASE[season](12, false)
    const got = colour.make(ui, { ...colour.DEFAULT_COLOUR, way: 'own', hue, vivid, second, hue2 })
    assert.deepEqual(got, palette(WORN[id]), id)
    // a person picks hue and vividness; the lightness of grounds and words stays ours
    for (const k of ['void', 'canvas', 'plane', 'raised', 'lifted', 'ink', 'ink-2', 'ink-3', 'on-solid', 'depth']) {
      about(oklch(got[k]).L, oklch(ui[k]).L, 0.006, `${id}: lightness of ${k}`)
    }
    if (vivid > 0) assert.ok(angleBetween(oklch(got.lum).H, hue) < 2.5, id + ' looks like itself')
  }
  for (const [season, strengths] of Object.entries(STRENGTHS)) {
    const { ui } = BASE[season](12, false)
    for (const [strength, want] of Object.entries(strengths)) {
      const got = colour.make(ui, { ...colour.DEFAULT_COLOUR, strength: Number(strength) })
      assert.deepEqual(got, palette(want), `${season} at strength ${strength}`)
      const [now, before] = [oklch(got.depth).C, oklch(ui.depth).C]
      assert.ok(Number(strength) < 100 ? now < before * 0.4 : now > before * 1.3, `${season} at ${strength}: chroma ${before} became ${now}`)
    }
    assert.deepEqual(colour.make(ui, { ...colour.DEFAULT_COLOUR }), { ...ui }, season + ' at full strength is the season itself')
  }
})

test('ColourEngine: state, listeners and what each switch starts from', () => {
  const engine = new colour.ColourEngine({ way: 'own', id: 'not a setting' })
  assert.equal(engine.way, 'own')
  assert.equal('id' in engine.C, false)
  let told = 0
  const stop = engine.subscribe(() => told++)
  assert.equal(engine.set({ hue: 200, nonsense: 1 }), true)
  assert.equal(engine.set({ hue: 200 }), false)
  stop()
  engine.set({ hue: 100 })
  assert.equal(told, 1)

  const parts = { place: { a: 1 }, hour: { a: 2 }, still: { a: 3 }, full: { a: 4 } }
  const from = (patch) => new colour.ColourEngine(patch).pick(parts).a
  assert.equal(from({}), 4)
  assert.equal(from({ weather: false }), 2)
  assert.equal(from({ hour: false }), 3)
  assert.equal(from({ hour: false, weather: false }), 1)
  assert.equal(from({ way: 'own' }), 4)
  assert.equal(from({ way: 'own', light: false }), 3)
})

/* ==== contrast =================================================================================== */

/** Ratios as they are printed in the literature and by every checker. */
const KNOWN_RATIOS = [
  ['#000000', '#ffffff', 21],
  ['#777777', '#777777', 1],
  ['#ffffff', '#ffffff', 1],
  ['#777777', '#ffffff', 4.48],
  ['#767676', '#ffffff', 4.54],
  ['#595959', '#ffffff', 7],
  ['#808080', '#000000', 5.32],
  ['#ff0000', '#ffffff', 4],
  ['#0000ff', '#ffffff', 8.59],
  ['#ffff00', '#000000', 19.56],
]

test('contrast: both formulas give the known ratios', () => {
  for (const [a, b, want] of KNOWN_RATIOS) {
    for (const [what, ratio] of [['WCAG 2.1', wcagRatio], ['engine', colour.contrast]]) {
      about(ratio(a, b), want, want === 21 || want === 1 ? 1e-9 : 0.0051, `${what}: ${a} on ${b}`)
      assert.equal(ratio(a, b), ratio(b, a), `${what}: it does not matter which one is the ground`)
    }
  }
  assert.ok(wcagRatio('#777777', '#ffffff') < 4.5 && wcagRatio('#767676', '#ffffff') >= 4.5, 'the famous last grey')
  // over every grey there is
  for (let v = 0; v < 256; v++) {
    const grey = '#' + v.toString(16).padStart(2, '0').repeat(3)
    about(colour.contrast(grey, '#21171b'), wcagRatio(grey, '#21171b'), 1e-12, grey)
  }
})

/** How light the second and third rank of words must be at least, from the frozen vectors. */
function floorsAt(alt, slug) {
  const { snow, fog, dust } = vectorOf(slug)
  const t = Math.max(0, Math.min(1, (alt + 10) / 14))
  const k = Math.max(t * t * (3 - 2 * t), 0.8 * snow, 0.7 * fog, 0.8 * dust)
  return [0.74 + 0.14 * k, 0.56 + 0.26 * k]
}
const WORDS = [['ink', 7], ['ink-2', 4.5], ['ink-3', 4.5]]

test('contrast floors: the formula, and what it lifts', () => {
  const clear = vectorOf('clear')
  same(world.computeContrastFloors(-10, clear), [0.74, 0.56], 'night')
  same(world.computeContrastFloors(4, clear), [0.88, 0.82], 'day')
  same(world.computeContrastFloors(-3, clear), [0.81, 0.69], 'half way')
  same(world.computeContrastFloors(-20, { ...clear, snow: 1 }), [0.74 + 0.14 * 0.8, 0.56 + 0.26 * 0.8], 'snow at night')
  same(world.computeContrastFloors(-20, { ...clear, fog: 1 }), [0.74 + 0.14 * 0.7, 0.56 + 0.26 * 0.7], 'fog at night')
  same(world.computeContrastFloors(-20, { ...clear, dust: 0.5 }), [0.74 + 0.14 * 0.4, 0.56 + 0.26 * 0.4], 'dust at night')

  // a palette nobody could read comes out readable
  const { ui } = spring.springBaseLook(12, true)
  const poor = { ...ui, ink: '#808080', 'ink-2': '#404040', 'ink-3': '#303030', 'on-solid': '#a08080', lum: '#906060' }
  for (const [k, ratio] of WORDS) for (const bg of GROUNDS) assert.ok(wcagRatio(poor[k], poor[bg]) < ratio, `${k} on ${bg} cannot be read before`)
  assert.ok(wcagRatio(poor['on-solid'], poor.lum) < 4.5)
  const worn = world.applyContrastFloors(poor, -20, clear)
  for (const bg of GROUNDS) {
    assert.equal(worn[bg], poor[bg], 'the ground stays')
    for (const [k, ratio] of WORDS) assert.ok(wcagRatio(worn[k], worn[bg]) >= ratio, `${k} on ${bg} is ${wcagRatio(worn[k], worn[bg])}`)
  }
  assert.ok(wcagRatio(worn['on-solid'], worn.lum) >= 4.5)
  assert.ok(wcagLuminance(worn['ink-2']) >= 0.74 && wcagLuminance(worn['ink-3']) >= 0.56, 'and as light as the night asks for')
  assert.equal(poor.ink, '#808080', 'the palette that was given is left alone')

  // one grey after another: what fails is lifted just as far as it has to be, a grey stays a grey
  for (const grey of ['#222222', '#555555', '#6b6b6b', '#7a7a7a', '#8a8a8a']) {
    const lifted = world.applyContrastFloors({ ...ui, ink: grey }, -20, clear).ink
    const least = (h) => Math.min(...GROUNDS.map((bg) => wcagRatio(h, ui[bg])))
    assert.ok(least(grey) < 7, `${grey} fails`)
    assert.ok(least(lifted) >= 7 && least(lifted) < 8, `${grey} became ${lifted}: ${least(lifted)}`)
    assert.ok(new Set([1, 3, 5].map((i) => lifted.slice(i, i + 2))).size === 1, lifted)
  }
  // and what can be read already is not touched
  const fine = { ...ui, ink: '#ffffff', 'ink-2': '#ffffff', 'ink-3': '#ffffff', 'on-solid': '#000000', lum: '#ffffff' }
  assert.deepEqual(world.applyContrastFloors(fine, 45, clear), fine)
})

test('contrast matrix: 6 places x 8 altitudes x 35 weathers x (auto + 12 swatches) meet WCAG', () => {
  const ways = [
    ['auto', undefined],
    ...SWATCHES.map((s) => [s.id, { way: 'own', hue: s.hue, vivid: s.vivid, second: s.second, hue2: s.hue2 }]),
  ]
  assert.equal(ways.length, 13)
  const misses = []
  const seen = new Set()
  let palettes = 0
  for (const scene of SCENES) {
    for (const alt of ALTITUDES) {
      for (const slug of Object.keys(WEATHER)) {
        const [two, three] = floorsAt(alt, slug)
        const conditions = vectorOf(slug)
        for (const [name, way] of ways) {
          const ui = world.resolveScenePalette(scene, alt, slug, way)
          const where = [scene, alt, slug, name].join(' ')
          palettes++
          seen.add(Object.values(ui).join())
          if (Object.keys(ui).join() !== UI_KEYS.join()) misses.push(`${where}: has ${Object.keys(ui)}`)
          for (const k of UI_KEYS) if (!/^#[0-9a-f]{6}$/.test(ui[k])) misses.push(`${where}: ${k} is ${ui[k]}`)
          for (const bg of GROUNDS) {
            for (const [k, ratio] of WORDS) {
              const got = wcagRatio(ui[k], ui[bg])
              if (!(got >= ratio)) misses.push(`${where}: ${k} on ${bg} is ${got.toFixed(2)}`)
            }
          }
          const label = wcagRatio(ui['on-solid'], ui.lum)
          if (!(label >= 4.5)) misses.push(`${where}: on-solid on lum is ${label.toFixed(2)}`)
          if (!(wcagLuminance(ui['ink-2']) >= two && wcagLuminance(ui['ink-3']) >= three)) misses.push(`${where}: below its floor`)
          // Stock inks can already pass. Force a 1:1 pair in each real palette
          // and measure the repair independently, even when no stock ink needed it.
          const repaired = world.applyContrastFloors({ ...ui, ink: ui.plane }, alt, conditions)
          const least = Math.min(...GROUNDS.map((bg) => wcagRatio(repaired.ink, ui[bg])))
          if (!(least >= 7)) misses.push(`${where}: repaired ink only reaches ${least.toFixed(2)}`)
        }
      }
    }
  }
  assert.equal(palettes, 21840)
  assert.deepEqual(misses.slice(0, 20), [], misses.length + ' misses')
  assert.ok(seen.size > 5000, `${seen.size} palettes of them differ, so it is not one palette counted over and over`)
})

/* ==== sky, band, moon ============================================================================ */

test('sun and moon stand where an almanac says, for any coordinates and any zone', () => {
  const equinox = Date.UTC(2024, 2, 20, 12)
  assert.ok(daylight.sunAltitude(equinox, 0, 0) > 87)
  assert.ok(daylight.sunAltitude(Date.UTC(2024, 2, 20, 0), 0, 0) < -87)
  about(daylight.sunAltitude(Date.UTC(2024, 2, 20, 18), 0, -90), daylight.sunAltitude(equinox, 0, 0), 0.2, 'a quarter turn west')

  const day = daylight.sunArc(equinox, 0, 0)
  about((day.sets - day.rose) / 36e5, 12.11, 0.03, 'hours of day at the equator')
  assert.equal(day.always, undefined)
  assert.equal(daylight.sunArc(Date.UTC(2024, 5, 21, 12), 80, 0).always, 'up')
  const polar = daylight.skyAt(Date.UTC(2024, 11, 21, 12), 80, 0)
  assert.equal(polar.sun.always, 'down')
  assert.ok(polar.sunPos.every(Number.isFinite))

  assert.ok(daylight.moonPhase(Date.UTC(2000, 0, 21, 4, 40)).lit > 0.99, 'a known full moon')
  assert.ok(daylight.moonPhase(Date.UTC(2000, 0, 6, 18, 14)).lit < 0.01, 'a known new moon')
  about(daylight.moonPhase(Date.UTC(2000, 0, 14, 13, 34)).phase, 0.25, 0.02, 'a known first quarter')

  assert.equal(daylight.zonedToUtc([2024, 1, 1], 0), Date.UTC(2024, 0, 1))
  assert.equal(daylight.zonedToUtc([2024, 1, 1], 0, 'Etc/GMT-3'), Date.UTC(2023, 11, 31, 21))
  assert.equal(daylight.zonedParts(Date.UTC(2024, 0, 1, 23, 30), 'Etc/GMT-3').day, 2)
  assert.equal(daylight.zonedToUtc([2024, 1, 1], 6, 'No/Such_Zone'), Date.UTC(2024, 0, 1, 6))
})

/** name, moment, latitude, longitude, altitude of the sun and of the moon in degrees, lit part, phase, lean in radians. */
const SKIES = [
  ['London', 1718913600000, 51.5074, -0.1278, 1.79384, 2.667622, 0.9799975, 0.4548299, -1.296429],
  ['Tromso', 1734777900000, 69.6492, 18.9553, -3.089342, 2.77217, 0.6395351, 0.7049869, 1.6130187],
  ['Greenwich', 1578684060000, 51.4769, 0, -28.30325, 29.857239, 0.9997858, 0.4953413, 0.3948815],
  ['New York', 1774045800000, 40.7128, -74.006, 6.371231, 30.392081, 0.0444524, 0.067619, -2.9808254],
  ['Honolulu', 1727066400000, 21.3069, -157.8583, -3.701812, -35.461398, 0.6850125, 0.6896746, 1.9466141],
  ['Sydney', 1868698800000, -33.8688, 151.2093, -35.313587, -3.763908, 0.2406966, 0.1632254, 2.263168],
]

test('sun and moon of six cities are the frozen ones', () => {
  for (const [name, ms, lat, lon, sun, moon, lit, phase, lean] of SKIES) {
    about(daylight.sunAltitude(ms, lat, lon), sun, 2e-6, name + ' sun')
    about(daylight.moonAltitude(ms, lat, lon), moon, 2e-6, name + ' moon')
    about(daylight.moonPhase(ms).lit, lit, 1e-7, name + ' lit')
    about(daylight.moonPhase(ms).phase, phase, 1e-7, name + ' phase')
    about(Math.cos(daylight.moonLean(ms, lat, lon) - lean), 1, 1e-12, name + ' lean')
    const sky = daylight.skyAt(ms, lat, lon)
    about(sky.alt, sun, 2e-6, name + ' sky')
    assert.equal(sky.moonUp, moon > 0.13, name)
    about(sky.moonAlt, moon > 0.13 ? moon : -10, 2e-6, name + ' height of the moon')
    assert.equal(sky.sun.up, sun > -0.833, name)
  }
})

test('band: a day of the caller, wherever that is', () => {
  const date = [2024, 3, 20]
  const day = band.computeBandDay({ scene: 'summer-1', date })
  assert.equal(day.cols.length, 49)
  assert.match(day.sunrise, /^06:0\d$/)
  assert.match(day.sunset, /^18:1\d$/)
  assert.match(day.length, /^12 h 0\d min$/)
  assert.ok(day.cols[0].night > 0.9 && day.cols[24].night === 0)
  for (const c of day.cols) {
    for (const v of [...c.top, ...c.low]) assert.ok(Number.isInteger(v) && v >= 0 && v <= 255)
    assert.match(c.plane, /^#[0-9a-f]{6}$/)
  }
  assert.equal(band.computeBandDay({ scene: 'summer-1', date }), day, 'kept')

  about(band.computeBandDay({ scene: 'summer-1', date, tz: 'Etc/GMT-3' }).rise - day.rise, 3, 0.02, 'three zones on')
  about(band.computeBandDay({ scene: 'summer-1', date, lon: -30 }).rise - day.rise, 2, 0.03, 'thirty degrees west')
  const polar = band.computeBandDay({ scene: 'winter-1', date: [2024, 12, 21], lat: 80, weather: 'snow' })
  assert.deepEqual([polar.sunrise, polar.rise, polar.length], [null, null, '0 h 00 min'])
  assert.ok(polar.cols.every((c) => c.top.every(Number.isFinite)))
})

/** One SVG elliptical arc as points, by the conversion in the SVG specification (F.6.5 and F.6.6). */
function arcPoints([x1, y1], [rx, ry, large, sweep, x2, y2], n = 720) {
  assert.ok(rx >= 0 && ry >= 0, 'SVG arc radii must be non-negative')
  if (rx === 0 || ry === 0) return [[x2, y2]]
  const [hx, hy] = [(x1 - x2) / 2, (y1 - y2) / 2]
  const wide = (hx / rx) ** 2 + (hy / ry) ** 2
  if (wide > 1) {
    rx *= Math.sqrt(wide)
    ry *= Math.sqrt(wide)
  }
  const down = (rx * hy) ** 2 + (ry * hx) ** 2
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * ry) ** 2 - down) / down)
  const [cx, cy] = [(k * rx * hy) / ry, (-k * ry * hx) / rx]
  const from = Math.atan2((hy - cy) / ry, (hx - cx) / rx)
  let turn = Math.atan2((-hy - cy) / ry, (-hx - cx) / rx) - from
  if (sweep && turn < 0) turn += 2 * Math.PI
  if (!sweep && turn > 0) turn -= 2 * Math.PI
  const middle = [cx + (x1 + x2) / 2, cy + (y1 + y2) / 2]
  return Array.from({ length: n }, (_, i) => {
    const a = from + (turn * (i + 1)) / n
    return [middle[0] + rx * Math.cos(a), middle[1] + ry * Math.sin(a)]
  })
}

/** The lit shape of a drawn moon: which part of the disc it covers, and where its middle lies (left or right of 6). */
function litShape(d) {
  const number = '(-?\\d+(?:\\.\\d+)?)'
  const arc = `A${number} ${number} 0 ([01]) ([01]) ${number} ${number}`
  const found = new RegExp(`^M${number} ${number}${arc}${arc}Z$`).exec(d)
  assert.ok(found, 'not a moon: ' + d)
  const v = found.slice(1).map(Number)
  const start = [v[0], v[1]]
  const points = [start, ...arcPoints(start, v.slice(2, 8)), ...arcPoints([v[6], v[7]], v.slice(8, 14))]
  about(Math.hypot(points.at(-1)[0] - start[0], points.at(-1)[1] - start[1]), 0, 1e-9, 'the outline is closed: ' + d)
  let area = 0
  let x = 0
  points.forEach(([ax, ay], i) => {
    const [bx, by] = points[(i + 1) % points.length]
    const cross = ax * by - bx * ay
    area += cross / 2
    x += ((ax + bx) * cross) / 6
    assert.ok(Math.hypot(ax - 6, ay - 6) < 5 + 1e-9, 'inside the disc: ' + d)
  })
  return { part: Math.abs(area) / (25 * Math.PI), middle: Math.abs(area) < 1e-6 ? 6 : x / area }
}

const MOONS = [
  [0, 'M6 1A5 5 0 0 1 6 11A5.00 5 0 0 0 6 1Z', 'New moon'],
  [0.1, 'M6 1A5 5 0 0 1 6 11A4.05 5 0 0 0 6 1Z', 'Waxing crescent'],
  [0.25, 'M6 1A5 5 0 0 1 6 11A0.00 5 0 0 0 6 1Z', 'First quarter'],
  [0.4, 'M6 1A5 5 0 0 1 6 11A4.05 5 0 0 1 6 1Z', 'Waxing moon'],
  [0.5, 'M6 1A5 5 0 0 0 6 11A5.00 5 0 0 0 6 1Z', 'Full moon'],
  [0.6, 'M6 1A5 5 0 0 0 6 11A4.05 5 0 0 0 6 1Z', 'Waning moon'],
  [0.8, 'M6 1A5 5 0 0 0 6 11A1.55 5 0 0 1 6 1Z', 'Last quarter'],
  [0.9, 'M6 1A5 5 0 0 0 6 11A4.05 5 0 0 1 6 1Z', 'Waning crescent'],
]

test('the moon is drawn as much lit as it is, on the side it is, and has its eight names', () => {
  for (const [phase, d, name] of MOONS) {
    assert.equal(band.renderMoonSvg(phase, 20),
      `<svg viewBox="0 0 12 12" width="20" height="20" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="currentColor" opacity=".18"/><path d="${d}" fill="currentColor"/></svg>`)
    assert.equal(band.moonPhaseName(phase), name)
  }
  assert.match(band.renderMoonSvg(0.3), / width="14" height="14" /)

  // through the whole month: the drawn part is the lit part, (1 - cos) / 2, waxing on the right and waning on the left
  const names = MOONS.map(([, , name]) => name)
  let before = null
  for (let i = 0; i <= 200; i++) {
    const p = i / 200
    assert.equal(band.moonPhaseName(p), names[Math.floor((i + 12.5) / 25) % 8], 'phase at ' + p)
    const { part, middle } = litShape(/<path d="([^"]+)"/.exec(band.renderMoonSvg(p, 20))[1])
    about(part, (1 - Math.cos(2 * Math.PI * p)) / 2, 0.0008, 'lit part at ' + p)
    if (part > 0.001 && part < 0.999) assert.equal(middle > 6, p < 0.5, `at ${p} the light is on the wrong side`)
    if (before !== null) assert.ok(p <= 0.5 ? part >= before - 1e-9 : part <= before + 1e-9, 'it grows until it is full, then it wanes: ' + p)
    before = part
  }

  // each name holds for an eighth of the month around its own moment
  names.forEach((name, i) => {
    for (const off of [-0.0625, 0, 0.062]) {
      const p = i / 8 + off
      for (const turn of [-1, 0, 1]) assert.equal(band.moonPhaseName(p + turn), name, String(p + turn))
    }
  })
  // evenings of the almanac: new, first quarter, full, last quarter, in Universal Time
  for (const [date, name] of [[[2024, 4, 8], 'New moon'], [[2024, 6, 14], 'First quarter'], [[2024, 6, 22], 'Full moon'], [[2024, 9, 24], 'Last quarter']]) {
    assert.equal(band.moonPhaseName(band.moonPhaseOn(date)), name, date.join('-'))
  }
})

test('band: moonrise stays inside the local day on both clock changes', () => {
  const place = { tz: 'America/New_York', lat: 41, lon: -74 }
  const short = band.computeBandDay({ ...place, date: [2026, 3, 8] })
  const long = band.computeBandDay({ ...place, date: [2026, 11, 1] })
  assert.equal(short.moonrise, null, 'the rise just after the next midnight belongs to tomorrow')
  assert.ok(long.moonRise >= 23 && long.moonRise < 24, 'the last hour of a 25 hour day counts')
})

/* ==== small pure helpers ========================================================================= */

test('sizes, light and render scale', () => {
  assert.deepEqual(world.formOf(1440, 900), { form: 'wide', low: false, short: false })
  assert.deepEqual(world.formOf(834, 1194), { form: 'tall', low: false, short: false })
  // The shell uses short instruments on every phone and in every low window.
  assert.deepEqual(world.formOf(390, 844), { form: 'phone', low: false, short: true })
  assert.deepEqual(world.formOf(844, 390), { form: 'flat', low: true, short: true })
  assert.deepEqual(world.formOf(1280, 700), { form: 'wide', low: true, short: true })
  for (const [w, h, form, low] of [
    [559, 400, 'phone', true], [560, 479, 'flat', true], [560, 480, 'phone', true],
    [599, 739, 'phone', true], [599, 740, 'phone', false], [600, 740, 'tall', true],
    [939, 760, 'tall', true], [940, 760, 'wide', false], [940, 759, 'wide', true],
    [1126, 939, 'tall', true], [1127, 940, 'tall', false], [1128, 940, 'wide', false],
  ]) assert.deepEqual(world.formOf(w, h), { form, low, short: low || form === 'phone' })

  assert.deepEqual(world.lightTokens([0.5, 0.1]), { '--sun-x': '50.0%', '--sun-y': '10.0%', '--rim-a': '180deg' })

  const frames = (ms) => Array(12).fill(ms)
  about(world.adaptiveQuality(0.62, frames(17), 1200 * 800), 0.62, 1e-9, 'on time')
  assert.equal(world.adaptiveQuality(0.62, frames(8.3), 1200 * 800), 0.8)
  assert.equal(world.adaptiveQuality(0.62, frames(80), 1200 * 800), 0.4)
  about(world.adaptiveQuality(0.62, frames(80), 390 * 800), 345 / Math.sqrt(390 * 800), 1e-9, 'a small window')
  about(world.adaptiveQuality(0.62, [...frames(17), 5000], 1200 * 800), 0.62, 1e-9, 'one long frame does not count')
  assert.equal(world.adaptiveQuality(0.62, [], 1), 0.62)
})

test('plates: addresses, shared seeds and tiers', () => {
  const urlBuilder = (scene, file, tier) => `mem://${scene}/${tier}/${file}`
  assert.equal(plates.plateUrl('autumn-1', 'D', { urlBuilder }), 'mem://autumn-1/full/D.webp')
  assert.equal(plates.plateUrl('autumn-1', 'D', { urlBuilder, tier: 'mobile' }), 'mem://autumn-1/mobile/D.webp')
  assert.equal(plates.plateUrl('spring-2', 'N', { urlBuilder }), 'mem://spring-2/full/seeds.webp')
  for (const scene of ['spring-1', 'spring-2']) {
    assert.equal(plates.plateUrl(scene, 'N', { urlBuilder, sharedSeedsUrl: 'mem://seeds.webp' }), 'mem://seeds.webp')
  }
})

/* ==== a page and a graphics card made of notes =================================================== */

const kebab = (k) => 'data-' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())

class FakeStyle {
  values = new Map()
  setProperty(k, v) {
    this.values.set(k, String(v))
  }
  removeProperty(k) {
    this.values.delete(k)
  }
  getPropertyValue(k) {
    return this.values.get(k) ?? ''
  }
}

let measured = 0

class FakeElement extends EventTarget {
  constructor(document, attributes = {}, [left = 0, top = 0, width = 0, height = 0] = []) {
    super()
    const attrs = new Map(Object.entries(attributes))
    this.ownerDocument = document
    this.attrs = attrs
    this.rect = { left, top, width, height }
    this.children = []
    this.parentElement = null
    this.style = new FakeStyle()
    this.opacity = '1'
    this.visibility = 'visible'
    this.dataset = new Proxy(
      {},
      {
        get: (_, k) => (typeof k === 'string' ? attrs.get(kebab(k)) : undefined),
        set: (_, k, v) => Boolean(attrs.set(kebab(k), String(v))),
        deleteProperty: (_, k) => attrs.delete(kebab(k)) || true,
      },
    )
  }
  append(...kids) {
    for (const kid of kids) kid.parentElement = this
    this.children.push(...kids)
  }
  hasAttribute(name) {
    return this.attrs.has(name)
  }
  matches(selector) {
    return selector.split(',').some((part) => {
      const [, className, name, value] = /^(?:\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\])$/.exec(part.trim())
      if (className) return (this.attrs.get('class') ?? '').split(' ').includes(className)
      return this.attrs.has(name) && (value === undefined || this.attrs.get(name) === value)
    })
  }
  closest(selector) {
    for (let e = this; e; e = e.parentElement) if (e.matches(selector)) return e
    return null
  }
  querySelectorAll(selector) {
    return this.children.flatMap((kid) => [...(kid.matches(selector) ? [kid] : []), ...kid.querySelectorAll(selector)])
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  getBoundingClientRect() {
    measured++
    const { left, top, width, height } = this.rect
    return { left, top, width, height, right: left + width, bottom: top + height }
  }
  get clientWidth() {
    return this.rect.width
  }
  get clientHeight() {
    return this.rect.height
  }
}

const context2D = () => {
  const gradient = () => ({ addColorStop() {} })
  const known = {
    filter: 'none',
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    createRadialGradient: gradient,
    createLinearGradient: gradient,
  }
  return new Proxy(known, { get: (t, k) => (k in t ? t[k] : () => undefined) })
}

const GLSL = {
  float: 'FLOAT',
  vec2: 'FLOAT_VEC2',
  vec3: 'FLOAT_VEC3',
  vec4: 'FLOAT_VEC4',
  mat3: 'FLOAT_MAT3',
  mat4: 'FLOAT_MAT4',
  int: 'INT',
  sampler2D: 'SAMPLER_2D',
  sampler2DArray: 'SAMPLER_2D_ARRAY',
}

/** What the card hands back the nth time somebody asks for the bead: no byte is 0, no two neighbours are alike, and no two pictures. */
const beadPixels = (n) => Uint8Array.from({ length: 112 * 112 * 4 }, (_, i) => 1 + ((i * 31 + (i >> 9) * 7 + n * 97) % 255))

/** A WebGL2 context that draws nothing, remembers what matters and notes everything a real one would refuse. */
function fakeWebGL(canvas) {
  const codes = new Map()
  const code = (name) => codes.get(name) ?? codes.set(name, 0x1000 + codes.size).get(name)
  const notes = {
    /** objects made and not yet given back */
    live: new Set(),
    refused: [],
    reads: [],
    /** what was copied out of a pixel buffer, by whom and when */
    fetched: [],
    /** every program that was linked, with its two sources */
    programs: [],
    /** set it to [] to have every draw call noted with the program, its uniforms at that moment, and where it went */
    passes: null,
    using: null,
    blits: [],
    copies: [],
    uploads: [],
    alignment: 4,
    flip: false,
    scissor: true,
    uniforms: {},
    instances: [],
    viewport: [],
    /** draw calls that went straight to the screen */
    direct: 0,
    draws: 0,
    fence: 'ALREADY_SIGNALED',
    lost: false,
  }
  const bound = { READ_FRAMEBUFFER: null, DRAW_FRAMEBUFFER: null, PIXEL_PACK_BUFFER: null }
  notes.bound = bound
  const make = (kind) => () => {
    const o = { kind }
    notes.live.add(o)
    return o
  }
  const drop = (o) => void notes.live.delete(o)
  /** Uniforms belong to the program in use, and keep the numbers they had when they were set. */
  const given = (at, v) => void notes.using?.values.set(at.name.replace('[0]', ''), v)
  /** pixels that were asked for and have not reached their buffer yet */
  let onTheirWay = null
  const vector = (size) => (at, ...rest) => {
    const v = rest[rest.length - 1]
    given(at, Array.from(v ?? []))
    notes.uniforms[at.name] = v
    const good = v && v.length > 0 && v.length % size === 0 && Array.from(v).every(Number.isFinite)
    if (!good) notes.refused.push(`${at.name} = ${v}`)
  }
  const drawn = () => {
    notes.draws++
    if (notes.passes) {
      const { vertex, fragment, values } = notes.using
      notes.passes.push({ vertex, fragment, values: new Map(values), target: bound.DRAW_FRAMEBUFFER })
    }
    if (bound.DRAW_FRAMEBUFFER === null) notes.direct++
  }
  const calls = {
    finish: () => notes.refused.push('synchronous GPU finish'),
    getError: () => notes.refused.push('synchronous GPU error query'),
    getExtension: (name) => (name.startsWith('EXT_color_buffer') ? {} : null),
    isContextLost: () => notes.lost,
    getInternalformatParameter: () => new Int32Array([8, 4, 2]),
    checkFramebufferStatus: () => code('FRAMEBUFFER_COMPLETE'),
    getProgramInfoLog: () => '',
    getShaderInfoLog: () => '',
    getShaderParameter: () => true,

    createTexture: make('texture'),
    createBuffer: make('buffer'),
    createFramebuffer: make('framebuffer'),
    createRenderbuffer: make('renderbuffer'),
    createVertexArray: make('vertex array'),
    createShader: (type) => Object.assign(make('shader')(), { type }),
    createProgram: () => Object.assign(make('program')(), { text: '', values: new Map() }),
    useProgram: (p) => void (notes.using = p),
    fenceSync(condition, flags) {
      assert.equal(condition, code('SYNC_GPU_COMMANDS_COMPLETE'))
      assert.equal(flags, 0)
      const brings = onTheirWay
      onTheirWay = null
      return Object.assign(make('fence')(), { brings })
    },
    deleteTexture: drop,
    deleteBuffer: drop,
    deleteFramebuffer: drop,
    deleteRenderbuffer: drop,
    deleteVertexArray: drop,
    deleteShader: drop,
    deleteProgram: drop,
    deleteSync: drop,

    shaderSource: (s, text) => void (s.text = text),
    attachShader(p, s) {
      p[s.type === code('VERTEX_SHADER') ? 'vertex' : 'fragment'] = s.text
      p.text += s.text + '\n'
    },
    linkProgram(p) {
      notes.programs.push(p)
      const stages = p.text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').split('#version 300 es')
      assert.equal(stages.length, 3, 'vertex and fragment shaders must use ES 3.00')
      const varyings = (src, dir) => {
        const found = {}
        const declarations = new RegExp('\\b(flat )?' + dir + ' (\\w+) ([\\w, ]+);', 'g')
        for (const [, flat, type, names] of src.matchAll(declarations)) {
          for (const name of names.split(',')) found[name.trim()] = (flat ?? '') + type
        }
        return found
      }
      const out = varyings(stages[1], 'out')
      for (const [name, type] of Object.entries(varyings(stages[2], 'in'))) assert.equal(out[name], type, name)
      const found = new Map()
      for (const [, type, names] of p.text.matchAll(/\buniform\s+(\w+)\s+([^;]+);/g)) {
        for (const entry of names.split(',')) {
          const [, name, size] = /^(\w+)(?:\[(\d+)\])?$/.exec(entry.trim())
          if (found.has(name)) assert.equal(found.get(name).type, code(GLSL[type]), name)
          found.set(name, { name: size ? name + '[0]' : name, type: code(GLSL[type]), size: Number(size ?? 1) })
        }
      }
      p.uniforms = [...found.values()]
    },
    getProgramParameter: (p, what) => (what === code('ACTIVE_UNIFORMS') ? p.uniforms.length : true),
    getActiveUniform: (p, i) => p.uniforms[i],
    getUniformLocation: (p, name) => ({ name }),
    uniform1f(at, v) {
      given(at, v)
      notes.uniforms[at.name] = v
      if (!Number.isFinite(v)) notes.refused.push(`${at.name} = ${v}`)
    },
    uniform1i(at, v) {
      given(at, v)
      notes.uniforms[at.name] = v
      if (!Number.isInteger(v)) notes.refused.push(`${at.name} = ${v}`)
    },
    uniform1fv: vector(1),
    uniform2fv: vector(2),
    uniform3fv: vector(3),
    uniform4fv: vector(4),
    uniformMatrix3fv: vector(9),
    uniformMatrix4fv: vector(16),

    bindFramebuffer(target, fb) {
      if (target !== code('READ_FRAMEBUFFER')) bound.DRAW_FRAMEBUFFER = fb
      if (target !== code('DRAW_FRAMEBUFFER')) bound.READ_FRAMEBUFFER = fb
    },
    bindBuffer(target, b) {
      if (target === code('PIXEL_PACK_BUFFER')) bound.PIXEL_PACK_BUFFER = b
    },
    bufferData(target, data) {
      if (target === code('PIXEL_PACK_BUFFER')) bound.PIXEL_PACK_BUFFER.bytes = new Uint8Array(data)
    },
    drawArrays: drawn,
    drawArraysInstanced(mode, first, count, n) {
      notes.instances.push(n)
      drawn()
    },
    disable(cap) {
      if (cap === code('SCISSOR_TEST')) notes.scissor = false
    },
    viewport: (...rect) => void (notes.viewport = rect),
    blitFramebuffer() {
      if (notes.scissor) notes.refused.push('clipped blit')
      notes.blits.push({ from: bound.READ_FRAMEBUFFER, to: bound.DRAW_FRAMEBUFFER })
    },
    copyTexImage2D: () => void notes.copies.push(bound.READ_FRAMEBUFFER),
    readPixels(...args) {
      const into = bound.PIXEL_PACK_BUFFER
      notes.reads.push({ args, into })
      onTheirWay = into && { into, bytes: beadPixels(notes.reads.length) }
    },
    getBufferSubData(target, offset, into) {
      const from = target === code('PIXEL_PACK_BUFFER') ? bound.PIXEL_PACK_BUFFER : null
      if (!from) return void notes.refused.push('getBufferSubData without a pixel buffer')
      into.set(from.bytes.subarray(offset, offset + into.length))
      notes.fetched.push({ from, target, offset, bytes: Uint8Array.from(into) })
    },
    clientWaitSync(sync, flags, timeout) {
      assert.equal(flags, 0)
      assert.equal(timeout, 0)
      // only now have the pixels arrived where readPixels sent them
      if (notes.fence !== 'TIMEOUT_EXPIRED' && sync.brings) sync.brings.into.bytes.set(sync.brings.bytes)
      return code(notes.fence)
    },
    pixelStorei(name, value) {
      if (name === code('UNPACK_ALIGNMENT')) notes.alignment = value
      if (name === code('UNPACK_FLIP_Y_WEBGL')) notes.flip = value
    },
    texImage2D(...args) {
      const last = args[args.length - 1]
      if (last && last.file) notes.uploads.push({ file: last.file, internal: args[2], format: args[3], alignment: notes.alignment, flip: notes.flip })
    },
  }
  const gl = new Proxy(calls, {
    get(t, k) {
      if (k === 'drawingBufferWidth') return canvas.width
      if (k === 'drawingBufferHeight') return canvas.height
      if (typeof k !== 'string') return undefined
      if (/^[A-Z][A-Z0-9_]*$/.test(k)) return code(k)
      return t[k] ?? (() => undefined)
    },
  })
  return { gl, notes }
}

const META = {
  'spring-1': { fov: 46, seedFrom: [0.7, 0.4, 1.2] },
  'spring-2': { pics: ['A', 'B', 'C', 'S', 'D'] },
  'summer-1': { shader: { water: 1.1, flow: [0.3, 0.9], mist: [0.6, 1.4, 0.8, 3] } },
  'summer-2': { pitch: 5, shader: { mist: [0.4, 1.2, 0.8, 2] } },
  'autumn-1': { look: { expo: 0.7 }, shader: { clear: 8 } },
  'winter-1': { look: { uSunC: [1.8, 1.1, 0.8], uAmb: [0.1, 0.15, 0.24], uFogK: 0.006 }, night: { expo: 2 }, shader: { lamp: 0.8 } },
}

class Page {
  frames = new Map()
  intervals = []
  mutations = []
  sizes = []
  fetched = []
  bitmaps = []
  mostOpen = 0
  /** object URLs that were made and taken back, and the blobs they were made of */
  addresses = { made: [], revoked: [], blobs: [] }
  /** every picture that was put on a canvas pixel by pixel */
  beadImages = []
  drawnBeads = []
  errors = []
  now = 0
  lastFrame = 0

  constructor() {
    const page = this
    const canvasElement = () => {
      const e = page.element()
      const x = context2D()
      x.putImageData = (image, left, top) => {
        assert.ok(image instanceof page.globals.ImageData, 'putImageData requires an ImageData')
        e.pixels = Uint8ClampedArray.from(image.data)
        page.drawnBeads.push({ x: left, y: top, width: image.width, height: image.height, pixels: e.pixels })
      }
      const toBlob = (done, type) => {
        const { width, height } = e
        const pixels = e.pixels?.slice()
        queueMicrotask(() => done({ size: 1, type, width, height, pixels }))
      }
      return Object.assign(e, { width: 300, height: 150, getContext: () => x, toBlob })
    }
    this.visibility = new EventTarget()
    this.document = {
      createElement: canvasElement,
      createRange: () => ({
        selectNodeContents(e) {
          this.on = e
        },
        getBoundingClientRect() {
          return this.on.getBoundingClientRect()
        },
      }),
    }
    const observer = (list) =>
      class {
        constructor(tell) {
          this.tell = tell
          this.on = null
          list.push(this)
        }
        observe(target, options) {
          this.on = { target, options }
        }
        disconnect() {
          this.on = null
        }
      }
    this.globals = {
      // the engine may make a canvas; anything else about the page around it is out of bounds
      document: new Proxy(
        {},
        {
          get(_, k) {
            if (k === 'createElement') return canvasElement
            if (k === 'hidden') return !!page.document.hidden
            if (k === 'addEventListener' || k === 'removeEventListener') return page.visibility[k].bind(page.visibility)
            throw new Error('the engine reached for document.' + String(k))
          },
        },
      ),
      getComputedStyle: (e) => ({ opacity: e.opacity, visibility: e.visibility, borderTopLeftRadius: '26px' }),
      MutationObserver: observer(this.mutations),
      ResizeObserver: observer(this.sizes),
      MessageChannel: undefined,
      matchMedia: undefined,
      devicePixelRatio: 1,
      requestAnimationFrame: (run) => {
        page.frames.set(++page.lastFrame, run)
        return page.lastFrame
      },
      cancelAnimationFrame: (id) => void page.frames.delete(id),
      setInterval: (run, ms) => {
        const t = { run, ms, on: true }
        page.intervals.push(t)
        return t
      },
      clearInterval: (t) => void (t.on = false),
      ImageData: class {
        constructor(data, width, height) {
          assert.ok(data instanceof Uint8ClampedArray)
          assert.equal(data.length, width * height * 4)
          page.beadImages.push(data.slice())
          Object.assign(this, { data, width, height })
        }
      },
      Image: class {
        async decode() {}
      },
      createImageBitmap: async (blob, options) => {
        const bitmap = { file: blob.file, options, open: true, close: () => void (bitmap.open = false) }
        page.bitmaps.push(bitmap)
        page.mostOpen = Math.max(page.mostOpen, page.bitmaps.filter((b) => b.open).length)
        return bitmap
      },
      fetch: async (url) => {
        page.fetched.push(url)
        const parts = url.split('/')
        return { ok: true, status: 200, json: async () => META[parts[2]], blob: async () => ({ file: parts.at(-1) }) }
      },
    }
  }

  element(attributes, rect) {
    return new FakeElement(this.document, attributes, rect)
  }

  /** Her page with a bead, her words, a card with a dial, and the dock that belongs to no page. */
  root(width = 1200, height = 800) {
    const kin = this.element({}, [0, 0, width, height])
    const view = this.element({ class: 'view', 'data-active': '' }, [0, 0, width, height])
    const words = this.element({}, [400, 500, 400, 80])
    const card = this.element({ 'data-lg-card': 'next', 'data-lg-dens': '.42', 'data-lg-blur': '2.4' }, [100, 200, 300, 120])
    card.append(this.element({ 'data-lg-role': 'dial' }, [110, 210, 100, 100]))
    words.append(
      this.element({ 'data-lg-role': 'say' }, [450, 510, 300, 30]),
      this.element({ 'data-lg-role': 'say' }, [470, 545, 260, 20]),
    )
    view.append(this.element({ 'data-lg-role': 'bead' }, [450, 150, 300, 300]), words, card)
    kin.append(view, this.element({ 'data-lg-card': 'dock' }, [350, 720, 500, 64]))
    return Object.assign(kin, { view, words, card })
  }

  /** A canvas that hands out this context, or null. */
  screen(withWebGL = true) {
    const canvas = Object.assign(this.element(), { width: 300, height: 150, asked: [] })
    const card = withWebGL ? fakeWebGL(canvas) : { gl: null, notes: null }
    canvas.getContext = (kind, attributes) => {
      canvas.asked.push([kind, attributes])
      return card.gl
    }
    return { canvas, ...card }
  }

  options(extra) {
    return {
      lat: 0, lon: 0,
      weather: 'partly_cloudy',
      hour: 9,
      date: [2024, 3, 20],
      urlBuilder: (scene, file, tier) => `mem://${scene}/${tier}/${file}`,
      sharedSeedsUrl: 'mem://shared/seeds.webp',
      onError: (error) => this.errors.push(error),
      ...extra,
    }
  }

  /** One frame of the browser. */
  async tick(ms = 17) {
    this.now = Math.max(this.now, performance.now()) + ms
    const due = [...this.frames.values()]
    this.frames.clear()
    for (const run of due) run(this.now)
    await new Promise((done) => setImmediate(done))
  }

  async until(done, what) {
    for (let i = 0; i < 4000 && !done(); i++) {
      await this.tick()
      await new Promise((go) => setTimeout(go, 1))
    }
    assert.ok(done(), 'never happened: ' + what)
  }
}

/** Run with a page in place of the browser, and take it away again. */
async function onPage(run) {
  const page = new Page()
  const before = new Map()
  for (const [k, value] of Object.entries(page.globals)) {
    before.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
  }
  const { createObjectURL, revokeObjectURL } = URL
  URL.createObjectURL = (blob) => {
    page.addresses.blobs.push(blob)
    page.addresses.made.push('blob:' + (page.addresses.made.length + 1))
    return page.addresses.made.at(-1)
  }
  URL.revokeObjectURL = (url) => void page.addresses.revoked.push(url)
  try {
    await run(page)
  } finally {
    Object.assign(URL, { createObjectURL, revokeObjectURL })
    for (const [k, d] of before) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
  }
}

const leftovers = (notes) => [...notes.live].map((o) => o.kind)

/* ==== a reader for GLSL ========================================================================== */

const withoutComments = (glsl) => glsl.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')

/** Everything of the language itself that is followed by an opening parenthesis in these shaders. */
const GLSL_WORDS = new Set(('if for while return layout float int vec2 vec3 vec4 mat2 mat3 mat4 '
  + 'sin cos tan asin acos atan pow exp log exp2 log2 sqrt inversesqrt abs sign floor ceil fract mod min max clamp mix step smoothstep '
  + 'length distance dot cross normalize reflect refract radians degrees texture textureSize').split(' '))

/** One stage: what it declares, its functions, and all the code that main() can get to. Refuses what a compiler would refuse at first sight. */
function readShader(text, what) {
  assert.ok(text.startsWith('#version 300 es\n'), what + ' begins with its version')
  assert.equal(text.split('#version').length, 2, what + ' has one version')
  assert.match(text, /^precision highp float;/m, what + ' says how precise it is')
  assert.doesNotMatch(text, /undefined|NaN|\[object|\$\{/, what + ' was put together from whole pieces')
  const code = withoutComments(text.slice('#version 300 es\n'.length))
  assert.doesNotMatch(code, /\/\*|\*\/|#/, what + ' closes its comments')
  const partner = { ')': '(', ']': '[', '}': '{' }
  const open = []
  for (const c of code) {
    if ('([{'.includes(c)) open.push(c)
    else if (partner[c]) assert.equal(open.pop(), partner[c], what + ' closes what it opened')
  }
  assert.deepEqual(open, [], what + ' closes everything it opens')

  // cut the functions out; what is left are the declarations
  const functions = new Map()
  let outside = ''
  let at = 0
  const head = /\b(?:void|float|int|vec[234])\s+(\w+)\s*\([^()]*\)\s*\{/g
  for (let found; (found = head.exec(code)); ) {
    const begin = head.lastIndex
    let end = begin
    for (let depth = 1; depth > 0; end++) {
      if (code[end] === '{') depth++
      else if (code[end] === '}') depth--
    }
    assert.equal(functions.has(found[1]), false, `${what} has two ${found[1]}`)
    functions.set(found[1], code.slice(begin, end - 1))
    outside += code.slice(at, found.index)
    at = head.lastIndex = end
  }
  outside += code.slice(at)

  const uniforms = {}
  for (const [, type, names] of outside.matchAll(/\buniform\s+(\w+)\s+([^;]+);/g)) for (const name of names.split(',')) uniforms[name.trim()] = type
  const flows = (way) => {
    const found = {}
    for (const [, place, type, names] of outside.matchAll(new RegExp(`(?:layout\\(location=(\\d)\\) )?\\b(?:flat )?${way} (\\w+) ([\\w, ]+);`, 'g'))) {
      for (const name of names.split(',')) found[name.trim()] = place === undefined ? type : `${type} at ${place}`
    }
    return found
  }
  const [ins, outs] = [flows('in'), flows('out')]
  const bare = Object.keys(uniforms).map((name) => name.replace(/\[\d+\]$/, ''))

  // whatever a function names has to be there, and to be there before it
  const order = [...functions.keys()]
  order.forEach((name, i) => {
    for (const [, called] of functions.get(name).matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
      if (functions.has(called)) assert.ok(order.indexOf(called) < i, `${what}: ${name} calls ${called} before it is written`)
      else assert.ok(GLSL_WORDS.has(called), `${what}: ${name} calls ${called}, which is nowhere`)
    }
    for (const [used] of functions.get(name).matchAll(/\bu[A-Z]\w*/g)) assert.ok(bare.includes(used), `${what}: ${name} uses ${used}, which is not declared`)
    for (const [used] of functions.get(name).matchAll(/\b(?:v[A-Z]\w*|a[QAB])\b/g)) assert.ok(used in ins || used in outs, `${what}: ${name} uses ${used}, which is not declared`)
  })
  assert.equal(order.at(-1), 'main', what + ' ends with main')
  assert.ok(functions.get('main').trim().length > 20, what + ' does something')

  const reached = new Set()
  const visit = (name) => {
    if (reached.has(name)) return
    reached.add(name)
    for (const [, called] of functions.get(name).matchAll(/\b(\w+)\s*\(/g)) if (functions.has(called)) visit(called)
  }
  visit('main')
  const live = [...reached].map((name) => functions.get(name)).join('\n')
  return { text, uniforms, ins, outs, functions, reached, live, uses: (name) => new RegExp(`\\b${name}\\b`).test(live) }
}

/* ==== shaders ==================================================================================== */

/** Which pass a program is, by something only its fragment shader has. */
const MARKS = [
  ['plate', 'uniform sampler2D uPA,'],
  ['drifting seeds', 'flat in float vBias'],
  ['motes', 'o=vec4(vL*k*k*k,0.);'],
  ['falling leaves', 'uniform sampler2DArray uTex;'],
  ['diamond dust', 'star=max('],
  ['rays', 'uniform vec4 uRay;'],
  ['up', 'uniform float uMix;'],
  ['composite', 'uniform sampler2D uS,uBloom,'],
  ['small bead', 'uniform vec4 uBox;'],
  ['down', 'uniform sampler2D uA; uniform vec2 uTx;'],
]
function passOf(fragment) {
  const found = MARKS.find(([, mark]) => fragment.includes(mark))
  assert.ok(found, 'a program nobody knows: ' + fragment.slice(-200))
  return found[0]
}

const PARTICLES = { spring: 'drifting seeds', summer: 'motes', autumn: 'falling leaves', winter: 'diamond dust' }

/** What each pass must declare, and the functions main() must be able to get to. */
const DUTIES = {
  plate: {
    uniforms: { uPA: 'sampler2D', uPB: 'sampler2D', uPC: 'sampler2D', uPS: 'sampler2D', uPD: 'sampler2D', uPW: 'vec3', uLit: 'float', uMist: 'vec4', uWhite: 'float', uLow: 'float', uMid: 'vec3', uHalo: 'float' },
    // light and weather of a place: the sky with its clouds, stars and moon, the wind, the air
    calls: ['ray', 'data', 'skyIn', 'clouds', 'starField', 'moonDisc', 'sway', 'far', 'grade', 'fbm', 'vn'],
    uses: ['uSunC', 'uAmb', 'uHor', 'uZen', 'uGlow', 'uFogK', 'uCloud', 'uNight', 'uStars', 'uMoon', 'uMoonOn', 'uMoonPh', 'uMoonLean', 'uWind', 'uT', 'uSun'],
  },
  'drifting seeds': { uniforms: { uTex: 'sampler2D' }, vertex: { uSeedF: 'vec3', uFrom: 'vec3' }, calls: [], uses: ['uTex'], moves: ['uT', 'uWind', 'uVP', 'uCam', 'uSun', 'uSunC'] },
  motes: { uniforms: {}, calls: [], uses: [], moves: ['uT', 'uWind', 'uVP', 'uCam', 'uSun', 'uSunC', 'uCloud', 'uNight'] },
  'falling leaves': {
    uniforms: { uTex: 'sampler2DArray', uLeafA: 'vec3', uLeafB: 'vec3', uLeafC: 'vec3', uTrans: 'float' },
    vertex: { uBlurs: 'float', uFall: 'float' },
    calls: ['leafLight', 'mistAt', 'skyBase'],
    uses: ['uSunC', 'uAmb', 'uTrans', 'uLeafA'],
    moves: ['uT', 'uWind', 'uVP', 'uCam', 'uFocus', 'uAper', 'uFogK'],
  },
  'diamond dust': { uniforms: {}, calls: [], uses: [], moves: ['uT', 'uVP', 'uCam', 'uSun', 'uSunC', 'uAmb', 'uCloud'] },
  down: { uniforms: { uA: 'sampler2D', uTx: 'vec2' }, calls: [], uses: ['uA', 'uTx'] },
  up: { uniforms: { uA: 'sampler2D', uB: 'sampler2D', uTx: 'vec2', uMix: 'float' }, calls: [], uses: ['uA', 'uB', 'uTx', 'uMix'] },
  rays: { uniforms: { uA: 'sampler2D', uRay: 'vec4' }, calls: ['ign'], uses: ['uA', 'uRay', 'uRayC'] },
  composite: {
    uniforms: {
      uS: 'sampler2D', uBloom: 'sampler2D', uL1: 'sampler2D', uL5: 'sampler2D', uRaysT: 'sampler2D', uPane: 'sampler2D', uPrev: 'sampler2D', uLeaf: 'sampler2D',
      uN: 'int', 'uRect[9]': 'vec4', 'uCard[9]': 'vec4', uDial: 'vec4', uBead: 'vec4', uBm: 'vec4', uBx: 'vec4', uSmoke: 'vec3', uTint: 'vec3', uShadeBox: 'vec4',
      uCap: 'float', uSnow: 'float', uRain: 'float', uDrops: 'float', uMist: 'float', uHail: 'float', uGlaze: 'float', uBolt: 'float', uDust: 'float',
      uExpo: 'float', uSat: 'float', uVig: 'float', uFade: 'float', uLose: 'float', uRead: 'float',
    },
    calls: ['bead', 'envS', 'fold', 'soft', 'tent', 'dusk', 'rr', 'lens', 'tube', 'keep', 'seen', 'agx', 'drops', 'streaks', 'flakes', 'snowOn', 'capH', 'hailOn', 'splash', 'iceUnder'],
    uses: ['uRect', 'uCard', 'uCap', 'uSnow', 'uRain', 'uDrops', 'uMist', 'uHail', 'uGlaze', 'uBolt', 'uDust', 'uFly', 'uLamp', 'uShade', 'uFade', 'uPrev', 'uExpo', 'uSunC', 'uAmb', 'uHor'],
  },
  'small bead': { uniforms: { uA: 'sampler2D', uBox: 'vec4' }, calls: ['view'], uses: ['uA', 'uBox'] },
}

/** Every program the engine links for a place, and one whole frame of it on a clear noon. */
async function programsOf(scene) {
  let made
  await onPage(async (page) => {
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene, weather: 'clear', hour: 12 })
    assert.equal(await living.start(), true, String(page.errors[0]))
    notes.passes = []
    await page.tick(40)
    made = { programs: notes.programs, passes: notes.passes }
    living.destroy()
  })
  return made
}

test('shaders: every program of every place is whole, declares what it needs and can get to its effects', async () => {
  for (const scene of SCENES) {
    const { programs, passes } = await programsOf(scene)
    const particles = PARTICLES[scene.slice(0, -2)]
    assert.deepEqual(programs.map(({ fragment }) => passOf(fragment)).sort(),
      ['plate', particles, 'down', 'up', 'rays', 'composite', 'small bead'].sort(), scene + ' has these programs')
    const byPass = new Map()
    for (const { vertex, fragment } of programs) {
      const pass = passOf(fragment)
      const what = `${scene}, ${pass}`
      const [vs, fs] = [readShader(vertex, what + ', vertex'), readShader(fragment, what + ', fragment')]
      byPass.set(pass, { vs, fs })
      const { uniforms, vertex: needs = {}, calls, uses, moves = [] } = DUTIES[pass]

      assert.match(vs.functions.get('main'), /\bgl_Position=/, what + ' puts its corners somewhere')
      assert.deepEqual(fs.outs, { o: 'vec4' }, what + ' has one output')
      assert.match(fs.functions.get('main'), /\bo=vec4\(/, what + ' writes its colour')
      for (const [name, type] of Object.entries(fs.ins)) {
        assert.equal(vs.outs[name], type, `${what}: ${name} comes from the vertex shader`)
        assert.match(vs.functions.get('main'), new RegExp(`\\b${name}=`), `${what}: ${name} is given a value`)
      }
      for (const [name, type] of Object.entries(uniforms)) assert.equal(fs.uniforms[name], type, `${what} declares ${name}`)
      for (const [name, type] of Object.entries(needs)) assert.equal(vs.uniforms[name], type, `${what} declares ${name}`)
      for (const name of calls) assert.ok(fs.reached.has(name), `${what}: main() cannot get to ${name}()`)
      for (const name of uses) assert.ok(fs.uses(name), `${what}: ${name} has no effect`)
      for (const name of moves) assert.ok(vs.uses(name), `${what}: ${name} does not move or light anything`)
      if (pass === 'small bead') {
        assert.deepEqual(fs.uniforms, uniforms)
        assert.match(fs.functions.get('main'), /j<6;.*i<6;.*view\(.*c\/=36\./s)
        assert.match(fs.functions.get('main'), /clamp\(N\*\.5-length\(p\*N-N\*\.5\),0\.,1\.\)/)
      }
      if (pass === particles) assert.deepEqual(vs.ins, { aQ: 'vec2 at 0', aA: 'vec4 at 1', aB: 'vec4 at 2' }, what)
      else assert.deepEqual(vs.ins, {}, what + ' needs no corners')
    }

    // a frame: the place and what drifts through it, down the ladder and up again, the shafts, then glass and tone
    const shafts = scene === 'winter-1' ? [] : ['rays', 'up'] // the sun never stands high enough over the ice
    // (the small bead is taken from the finished frame now and then, and has its own tests)
    assert.deepEqual(passes.map(({ fragment }) => passOf(fragment)).filter((pass) => pass !== 'small bead'),
      ['plate', particles, ...Array(6).fill('down'), ...Array(5).fill('up'), ...shafts, 'composite'], scene + ' draws in this order')
    // and no shader reads a uniform that nobody set
    for (const { fragment, values } of passes) {
      const { vs, fs } = byPass.get(passOf(fragment))
      for (const name of new Set([...Object.keys(vs.uniforms), ...Object.keys(fs.uniforms)].map((n) => n.replace(/\[\d+\]$/, '')))) {
        if ((vs.uses(name) || fs.uses(name)) && !/^uTubeV?$/.test(name)) assert.ok(values.has(name), `${scene}, ${passOf(fragment)}: ${name} was never set`)
      }
    }
  }
})

test('shaders: glass refracts, light is counted, and each weather has its own gate', async () => {
  const { programs } = await programsOf('winter-1')
  const { functions } = readShader(programs.find(({ fragment }) => passOf(fragment) === 'composite').fragment, 'composite')
  const has = (name, ...pieces) => {
    for (const piece of pieces) assert.ok(functions.get(name).includes(piece), `${name}() lacks ${piece}`)
  }
  // the bead is a real ball of glass: in, through, out, and each colour bent a little differently
  has('bead', 'for(int k=0;k<3;k++)', 'ior=uBm.x+(float(k)-1.)*fr', 'refract(d0,n1,1./ior)', 'refract(d1,-p2,ior)', 'col.r=e.r', 'col.g=e.g', 'col.b=e.b', 'exp(-uBabs*len*.5)', 'reflect(d0,n1)')
  // a card bends what lies behind its rim, red more than blue
  has('main', 'for(int i=0;i<uN;i++)', 'b.r=soft(uv+du*1.10,lv).r', 'b.g=soft(uv+du,lv).g', 'b.b=soft(uv+du*.90,lv).b')
  // what falls, hangs in the air or lies on an edge comes only with its own weather
  has('main', 'if(uDrops>0.) drops(', 'if(uMist>0.) col=', 'if(uBolt>0.){', 'if(uDust>0.){', 'if(uRain>0.){', 'if(uHail>0.){', 'if(uSnow>0.){', 'if(uGlaze>0.) ', 'if(uFly>0.){', 'if(uShade>0.){', 'if(uDial.w>0.) lens(', 'if(uFade>0.) col=mix(col,texture(uPrev,uv).rgb,uFade)')
  has('snowOn', 'uCap<=0.) return col')
  has('hailOn', 'if(uHail<=0.')
  has('splash', 'if(uRain<.30')
  has('iceUnder', 'if(uGlaze<=0.')
  has('drops', '>uDrops*')
  // the way to the screen: exposure and film first, the glass's own ceiling, grain, the picture before
  const main = functions.get('main')
  const steps = ['texture(uS,q).rgb', 'bead(px,a)', 'uVig*pow(', 'col=agx(col*uExpo)', 'if(hold>0.)', 'if(uFade>0.)', 'o=vec4(col,1.)'].map((piece) => main.indexOf(piece))
  assert.ok(steps.every((at, i) => at > (steps[i - 1] ?? -1)), 'in this order: ' + steps)
})

/** The text of every shader as it was signed off. A new digest here means: somebody looked at the picture and wants it that way. */
const SIGNED = {
  'autumn-1 plate': '4ebfac16d99ded65',
  'diamond dust': '825359a592cef158',
  'drifting seeds': 'fe02ae3ad244114d',
  'falling leaves': 'ab694c4ba0c04d42',
  'small bead': '98a7ea1302623f00',
  'spring-1 plate': '7593a1d44f8db1bd',
  'spring-2 plate': '7593a1d44f8db1bd',
  'summer-1 plate': '4bc277eea6dae6b0',
  'summer-2 plate': 'd26dd1bbf4acfdc3',
  'winter-1 plate': 'e39db6526cf9aac5',
  composite: '4a823c7ee96933d4',
  down: '13e59d1cc8336842',
  motes: '94aaeeb0ca64371f',
  rays: 'e052680e95713fb8',
  up: '7295609a77457520',
}

test('shaders: the text of every pass is the one that was signed off', async () => {
  const found = {}
  for (const scene of SCENES) {
    for (const { vertex, fragment } of (await programsOf(scene)).programs) {
      const pass = passOf(fragment)
      const name = pass === 'plate' ? scene + ' plate' : pass
      const now = digest(vertex + '\n====\n' + fragment)
      assert.equal(found[name] ?? now, now, name + ' is the same in every place')
      found[name] = now
    }
  }
  assert.deepEqual(found, SIGNED)
})

const SWAY = 'vec2 sway(vec2 q,float g,float d){ return vec2(0.); }'
const PLATE_SPECS = {
  'nothing but sway': { sway: SWAY },
  'running water and mist': { sway: SWAY, sun: 1.2, sky: 2.5, clear: 5, water: 1.35, flow: [0.2, -0.9], mist: [0.5, 1.4, 0.7, 3] },
  'ice, lamp and halo': { sway: SWAY, clear: 9, halo: true, mirror: true, lamp: 0.8, over: '{ w*=1.; }' },
  'own grade, light and air': { sway: SWAY, grade: 'c*=1.1;', light: 'lit*=.9;', far: 'vec3 far(vec3 rd,vec3 m){ return m*.5; }' },
}
const SIGNED_PLATES = {
  'ice, lamp and halo': '92ddfb0481e05a16',
  'nothing but sway': 'ddfa13dfd6182360',
  'own grade, light and air': '6d10e6bf5685391c',
  'running water and mist': '7a22e7240dd2e1cf',
}

test('plate shaders: what a place says about itself is in its painter, and nothing else is', async () => {
  const COMMON = (await programsOf('winter-1')).programs.find(({ fragment }) => passOf(fragment) === 'plate').fragment.split('in vec2 uv; out vec4 o;')[0]
  assert.match(COMMON, /^#version 300 es\n/)
  const made = Object.fromEntries(Object.entries(PLATE_SPECS).map(([what, spec]) => [what, plates.plateShader(COMMON, spec)]))
  const parts = Object.fromEntries(Object.entries(made).map(([what, text]) => [what, readShader(text, what)]))
  for (const [what, text] of Object.entries(made)) {
    assert.ok(text.startsWith(COMMON + 'in vec2 uv; out vec4 o;'), what)
    assert.match(parts[what].functions.get('main'), /\bo\s*=\s*vec4\(\s*[^)\s]/, what + ' writes a colour')
    assert.equal(text.split(SWAY).length, 2, what + ' sways in its own way')
    assert.equal(plates.plateShader(COMMON, PLATE_SPECS[what]), text, what + ' comes out the same twice')
  }
  const main = (what) => parts[what].functions.get('main')
  const [plain, water, ice, own] = Object.keys(PLATE_SPECS)

  // light: sun, open sky, and how far the air is clear
  const lit = (sun, open) => `vec3 c=grade(lit*uSunC*${sun}+open*uAmb*${open},D,q,d,rd);`
  const air = (metres) => `max(d-${metres},0.)*uFogK`
  for (const [what, sun, open, metres] of [[plain, '1.300', '3.000', '7.00'], [water, '1.200', '2.500', '5.00'], [ice, '1.300', '3.000', '9.00'], [own, '1.300', '3.000', '7.00']]) {
    assert.ok(main(what).includes(lit(sun, open)), what + ': its light')
    assert.ok(main(what).includes(air(metres)), what + ': its air')
  }
  // water, ice, lamp and halo only where they are asked for
  const only = (piece, where) => {
    for (const [what, { text }] of Object.entries(parts)) assert.equal(text.includes(piece), what === where, `${what}: ${piece}`)
  }
  only('vec2 onWater(vec3 rd){ return rd.xz*1.350/max(-rd.y,.012); }', water)
  only('vec2 f=vec2(0.200,-0.900);', water)
  only('ripple(wp,uT)', water)
  only(',uPM', ice)
  only('texture(uPM,q)', ice)
  only(',uPL', ice)
  only('texture(uPL,q).rgb)*4.*0.800', ice)
  only('smoothstep(21.0,21.75,ha)', ice)
  only('vec3 w=mix(b,c,al); { w*=1.; } o=vec4(w,1.-al);', ice)
  only('vec3 grade(vec3 c,vec3 D,vec2 q,float d,vec3 rd){ c*=1.1; return c; }', own)
  only('lit*=.9;', own)
  only('vec3 far(vec3 rd,vec3 m){ return m*.5; }', own)
  for (const [what, { text }] of Object.entries(parts)) assert.equal(text.includes('vec3 far(vec3 rd,vec3 m){ return m; }'), what !== own, what)
  assert.deepEqual(Object.fromEntries(Object.entries(made).map(([what, text]) => [what, digest(text.slice(COMMON.length))])), SIGNED_PLATES)
})

/* ==== glass ====================================================================================== */

test('CardRegistry: behind another page nothing is measured, on her page all visible glass is', () =>
  onPage((page) => {
    const kin = page.root()
    const box = { left: 0, top: 0, width: 1200, height: 800 }
    const cards = new world.CardRegistry(kin)
    assert.equal(page.mutations.length, 1)
    assert.equal(page.mutations[0].on.target, kin)
    assert.deepEqual(page.mutations[0].on.options, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-lg-card', 'data-lg-role', 'data-active', 'data-leaving', 'data-bare'],
    })

    measured = 0
    for (const progress of [0.98, 0.985, 1]) {
      const none = cards.collect(progress, box, 2, { dens: 0, blur: 0 }, 0)
      assert.equal(none.uN, 0)
      assert.equal(none.uDial[3], 0)
      assert.equal(none.entries.length, 0)
    }
    assert.equal(measured, 0, 'getBoundingClientRect was called')

    const all = cards.collect(0, box, 2, { dens: 0.1, blur: 0.2 }, 0.02)
    assert.ok(measured > 0)
    assert.equal(all.uN, 3)
    assert.equal(all.entries.length, 3)
    const [say, card, dock] = all.entries
    assert.ok(say.op < 0, 'the pane under her words shows only where it is bright')
    assert.deepEqual([say.left, say.top, say.right, say.bottom], [426, 501, 774, 578])
    assert.equal(card.el, kin.card)
    same(Array.from(all.uRect.slice(4, 8)), [500, 520, 300, 120], 'the card')
    const [radius, dens, blur, op] = all.uCard.slice(4, 8)
    about(radius, 52, 1e-4, 'radius')
    about(dens, 0.54, 1e-4, 'density')
    about(blur, 2.6, 1e-4, 'blur')
    about(op, 1, 1e-4, 'opacity')
    same(all.uDial, [320, 520, 70.4, 1], 'the dial')

    about(cards.collect(0.5, box, 1).entries[2].op, 0.5, 1e-9, 'the dock fades while somebody reads')
    assert.equal(dock.dens, 0.4 + 0.02 + 0.1)

    // glass comes, hides and leaves; the one observer says so
    const more = page.element({ 'data-lg-card': 'thought' }, [800, 200, 200, 100])
    kin.view.append(more, page.element({ 'data-lg-card': 'far away' }, [5000, 200, 200, 100]))
    page.mutations[0].tell([{ type: 'childList' }])
    assert.equal(cards.collect(0, box, 1).uN, 4)
    more.visibility = 'hidden'
    assert.equal(cards.collect(0, box, 1).uN, 3)
    kin.view.attrs.delete('data-active')
    page.mutations[0].tell([{ type: 'attributes' }])
    assert.deepEqual(cards.collect(0, box, 1).entries.map((e) => e.el.dataset.lgCard), ['dock'])
    assert.equal(cards.bead, null)
    const host = page.element({ class: 'view' })
    host.append(kin)
    const other = page.element({ 'data-lg-view': 'other', 'data-active': '' })
    const bead = page.element({ 'data-lg-role': 'bead' })
    other.append(bead, page.element({ 'data-lg-card': 'collapsed' }, [0, 0, 40, 0]))
    kin.append(other)
    page.mutations[0].tell([{ type: 'childList' }])
    assert.equal(cards.bead, bead)
    assert.deepEqual(cards.collect(0, box, 1).entries.map((e) => e.el.dataset.lgCard), ['dock'])

    // there is room for nine
    kin.view.attrs.set('data-leaving', '')
    more.visibility = 'visible'
    for (let i = 0; i < 12; i++) kin.view.append(page.element({ 'data-lg-card': '' }, [10 * i, 10, 100, 100]))
    page.mutations[0].tell([{ type: 'attributes' }])
    assert.equal(cards.bead, kin.view.querySelector('[data-lg-role="bead"]'))
    assert.equal(cards.collect(0, box, 1).uN, 9)

    cards.dispose()
    assert.equal(page.mutations[0].on, null)
  }))

/* ==== the world without a graphics card ========================================================== */

test('LivingWorld without WebGL2: the colours stay alive on the root element', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas } = page.screen(false)
    let now = Date.UTC(2024, 2, 20, 12)
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1', hour: null, date: null, clock: () => now })
    let awake = 0
    kin.addEventListener('kin:awake', () => awake++)
    assert.equal(kin.dataset.webgl, 'off')
    assert.equal(await living.start(), false)
    assert.equal(kin.dataset.webgl, 'off')
    assert.equal(awake, 1, 'a placeholder does not wait for a picture that never comes')
    assert.deepEqual(canvas.asked, [
      ['webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: false }],
    ])
    assert.equal(kin.dataset.form, 'wide')

    const token = (k) => kin.style.getPropertyValue(k)
    for (const k of UI_KEYS) assert.match(token('--' + k), /^#[0-9a-f]{6}$/, k)
    assert.match(token('--sun-x'), /^-?[\d.]+%$/)
    assert.match(token('--sun-y'), /^-?[\d.]+%$/)
    assert.match(token('--rim-a'), /^-?\d+deg$/)
    // spring on the equator at noon with some clouds: its pollen green, and words as light as the day asks for
    const expected = palette('e7dcc2 869298 fff6f1 ede6d0 150d10 21171b 291d22 35272d 43323a fff4f0 f7f0ef f1e9e9 21171b')
    for (const k of UI_KEYS) assert.equal(token('--' + k), expected[k], k)

    assert.equal(page.intervals.length, 1)
    const [beat] = page.intervals
    assert.equal(beat.ms, 30000)
    now += 12 * 36e5
    beat.run()
    assert.notEqual(token('--lum'), expected.lum, 'at midnight it is another colour')

    const night = token('--lum')
    living.update({ weather: 'severe_sandstorm' })
    assert.notEqual(token('--lum'), night, 'news from outside does not wait for the timer')
    assert.equal(living.state.weather, 'severe_sandstorm')

    assert.equal(page.frames.size, 0, 'nothing asks for frames')
    living.destroy()
    assert.equal(beat.on, false)
    assert.equal(page.sizes[0].on, null)
    assert.equal(page.mutations[0].on, null)
    assert.deepEqual(page.errors, [])
  }))

test('LivingWorld with a context that cannot draw into half floats falls back the same way', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, gl, notes } = page.screen()
    canvas.getContext = () =>
      new Proxy(gl, { get: (t, k) => (k === 'checkFramebufferStatus' ? () => 1 : t[k]) })
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1' })
    assert.equal(await living.start(), false)
    assert.equal(kin.dataset.webgl, 'off')
    assert.equal(page.errors.length, 1)
    assert.equal(page.intervals.filter((t) => t.on && t.ms === 30000).length, 1)
    assert.deepEqual(leftovers(notes), [])
    living.destroy()
  }))

/* ==== the world with one ========================================================================= */

test('Image fallback: mobile metadata, odd-width grey upload and cleanup on failure', () =>
  onPage(async (page) => {
    globalThis.createImageBitmap = undefined
    globalThis.Image = class {
      width = 31
      async decode() {}
    }
    const { canvas, gl, notes } = page.screen()
    const upload = gl.texImage2D
    let grey = 0
    gl.texImage2D = (...args) => {
      if (args.at(-1) instanceof Image) {
        assert.equal(notes.flip, true)
        if (args[2] === gl.R8) {
          assert.equal(notes.alignment, 1)
          grey++
          throw new Error('texture upload failed')
        }
      }
      upload(...args)
    }
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene: 'summer-1', tier: 'mobile' })
    assert.equal(await living.start(), false)
    assert.match(page.errors[0].message, /texture upload failed/)
    assert.equal(grey, 1)
    assert.equal(notes.flip, false)
    assert.equal(notes.alignment, 4)
    assert.equal(page.fetched[0], 'mem://summer-1/mobile/meta.json')
    assert.ok(page.fetched.every((url) => url.includes('/mobile/')))
    assert.deepEqual(page.addresses.revoked, page.addresses.made)
    assert.deepEqual(leftovers(notes), [])
    living.destroy()
  }))

test('plate metadata cannot omit coverage or distance and still report a live frame', () =>
  onPage(async (page) => {
    const { canvas, notes } = page.screen()
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ pics: ['A', 'S'] }) })
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root() })
    assert.equal(await living.start(), false)
    assert.match(page.errors[0].message, /D\.webp/)
    assert.deepEqual(leftovers(notes), [])
    living.destroy()
  }))

test('a failed buffer allocation releases the other buffers before falling back', () =>
  onPage(async (page) => {
    for (const failAt of [2, 4]) {
      const { canvas, gl, notes } = page.screen()
      const make = gl.createBuffer
      let n = 0
      gl.createBuffer = () => ++n === failAt ? null : make()
      const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene: 'spring-1' })
      assert.equal(await living.start(), false)
      assert.match(page.errors.at(-1).message, /buffer/)
      assert.equal(notes.bound.PIXEL_PACK_BUFFER, null)
      assert.deepEqual(leftovers(notes), [])
      living.destroy()
    }
  }))

test('a change during the first download cancels it and starts the requested scene', () =>
  onPage(async (page) => {
    const { canvas, notes } = page.screen()
    const fetch = globalThis.fetch
    let loading
    globalThis.fetch = (url, options) => {
      if (!url.includes('spring-1')) return fetch(url, options)
      loading = options.signal
      return new Promise((_, reject) => loading.addEventListener('abort', () => reject(loading.reason)))
    }
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene: 'spring-1' })
    const started = living.start()
    await page.until(() => loading, 'metadata request')
    living.update({ scene: 'summer-1' })
    assert.equal(loading.aborted, true)
    assert.equal(await started, true)
    assert.equal(living.state.scene, 'summer-1')
    assert.deepEqual(page.errors, [])
    living.destroy()
    assert.deepEqual(leftovers(notes), [])
  }))

test('destroy during bitmap decoding closes it without uploading to a dead context', () =>
  onPage(async (page) => {
    const { canvas, notes } = page.screen()
    const decoded = Promise.withResolvers()
    let pending = false
    let closed = 0
    globalThis.createImageBitmap = () => {
      pending = true
      return decoded.promise
    }
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root() })
    const started = living.start()
    await page.until(() => pending, 'bitmap decoding')
    living.destroy()
    decoded.resolve({ file: 'A.webp', close: () => closed++ })
    assert.equal(await started, false)
    assert.equal(closed, 1)
    assert.deepEqual(notes.uploads, [])
    assert.deepEqual(leftovers(notes), [])
    assert.deepEqual(page.errors, [])
  }))

for (const scene of SCENES) {
  test(scene + ': loads, draws in every weather, and gives everything back', () =>
    onPage(async (page) => {
      const kin = page.root()
      const { canvas, gl, notes } = page.screen()
      const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene })
      assert.equal(await living.start(), true, String(page.errors[0]))
      assert.equal(kin.dataset.webgl, 'on')
      assert.equal(canvas.width, Math.round(1200 * 0.62))
      assert.equal(canvas.height, Math.round(800 * 0.62))

      // every picture was turned while it was unpacked, one at a time, and its copy given back
      assert.ok(page.bitmaps.length >= 5)
      assert.equal(page.mostOpen, 1)
      for (const b of page.bitmaps) {
        assert.equal(b.open, false, b.file)
        assert.equal(b.options.colorSpaceConversion, 'none')
        assert.equal(b.options.imageOrientation, 'flipY')
        assert.equal(b.options.premultiplyAlpha, 'none')
      }
      // grey pictures take one byte per texel, coloured ones four
      const upload = new Map(notes.uploads.map((u) => [u.file, u]))
      for (const [file, u] of upload) {
        const grey = file === 'D.webp' || file === 'M.webp'
        assert.equal(u.internal, grey ? gl.R8 : gl.RGBA8, file)
        assert.equal(u.format, grey ? gl.RED : gl.RGBA, file)
        assert.equal(u.alignment, grey ? 1 : 4, file)
        assert.equal(u.flip, false, file)
      }
      assert.equal(notes.alignment, 4)
      assert.equal(notes.flip, false)
      assert.equal(upload.has('M.webp'), scene === 'winter-1')
      assert.equal(upload.has('L.webp'), scene === 'winter-1')
      assert.equal(upload.has('seeds.webp'), scene.startsWith('spring'))
      assert.equal(page.fetched.includes('mem://shared/seeds.webp'), scene.startsWith('spring'))
      assert.equal(page.fetched.some((url) => url.includes(scene + '/full/seeds')), false)

      const u = notes.uniforms
      const season = world.seasonOf(scene)
      assert.deepEqual(notes.instances, [{ spring: 118, summer: 240, autumn: 900, winter: 260 }[season]])
      assert.equal(u.uBeadOn, 1)
      assert.equal(u.uN, 3)
      assert.deepEqual([u.uPA, u.uPB, u.uPC, u.uPS, u.uPD], [0, 1, 2, 3, 4])
      if (season === 'autumn') assert.deepEqual([u.uFall, u.uBlurs, u.uBx[2], u.uLeaf], [1, 3, 1, 10])
      if (season === 'winter') {
        assert.deepEqual([u.uPM, u.uPL, u.uPane], [5, 6, 8])
        assert.ok(u.uPaneK > 0 && u.uHalo > 0)
      }
      for (const slug of weather.WEATHER_SLUGS) {
        assert.equal(await living.change({ weather: slug }), true)
        for (const hour of [1, 5.8, 12, 18.2]) {
          living.update({ hour })
          await page.tick()
          assert.equal(living.state.weather, slug)
          const pane = glassOf(slug, season)
          same([u.uRain, u.uDrops, u.uMist, u.uHail, u.uGlaze, u.uBolt, u.uDust, u.uSnow, u.uCap], pane, `${slug} at ${hour}`, SIX_DIGITS)
          about(u.uWhite, pane[7], SIX_DIGITS, `${slug} at ${hour}: snow on the ground`)
          about(u.uCloud, WEATHER[slug][0], 1e-9, `${slug} at ${hour}: cloud`)
          about(u.uPW.reduce((sum, v) => sum + v, 0), 1, 1e-9, 'sun weights')
          if (slug === 'clear' && hour === 1) {
            if (season === 'summer') assert.ok(u.uFly > 0)
            if (season === 'winter') assert.ok(u.uLit > 0 && u.uStars > 0)
          }
        }
      }
      assert.deepEqual(page.errors, [])
      assert.deepEqual([...new Set(notes.refused)], [], 'uniforms a graphics card would refuse')
      assert.ok(notes.draws > 100)
      assert.equal(notes.direct, 0, 'nothing is drawn straight to the screen')

      living.destroy()
      assert.deepEqual(leftovers(notes), [])
      assert.equal(page.frames.size, 0)
    }))
}

/** Where the pane must be, whatever the exact numbers: at least and at most, for uniforms that the last pass is drawn with. */
const ON_THE_PANE = {
  clear: { uRain: [0, 0], uHail: [0, 0], uDrops: [0, 0], uSnow: [0, 0], uDust: [0, 0], uBolt: [0, 0], uGlaze: [0, 0], uCap: [0, 0], uMist: [0, 0], uCloud: [0, 0.1] },
  storm_rain: { uRain: [0.75, 0.9], uHail: [0, 0], uDrops: [0.6, 1], uSnow: [0, 0], uDust: [0, 0], uBolt: [0, 0], uGlaze: [0, 0], uCap: [0, 0], uMist: [0.4, 0.6], uCloud: [0.95, 1] },
  thunderstorm_hail: { uRain: [0.45, 0.65], uHail: [0.85, 1], uDrops: [0.6, 0.9], uSnow: [0, 0], uDust: [0, 0], uBolt: [0.85, 1], uGlaze: [0, 0], uCap: [0, 0], uMist: [0.2, 0.5], uCloud: [0.9, 1] },
  blizzard: { uRain: [0, 0], uHail: [0, 0], uDrops: [0, 0], uSnow: [0.95, 1], uDust: [0, 0], uBolt: [0, 0], uGlaze: [0, 0], uCap: [1.1, 1.3], uMist: [0, 0.1], uCloud: [0.95, 1] },
  // "dust": hanging in the air, and driven by a storm that leaves some on the ledges
  floating_dust: { uRain: [0, 0], uHail: [0, 0], uDrops: [0, 0], uSnow: [0, 0], uDust: [0.4, 0.6], uBolt: [0, 0], uGlaze: [0, 0], uCap: [0, 0], uMist: [0, 0], uCloud: [0.1, 0.3] },
  severe_sandstorm: { uRain: [0, 0], uHail: [0, 0], uDrops: [0, 0], uSnow: [0, 0], uDust: [0.95, 1], uBolt: [0, 0], uGlaze: [0, 0], uCap: [0.4, 0.6], uMist: [0, 0], uCloud: [0.3, 0.5] },
  freezing_rain: { uRain: [0.2, 0.4], uHail: [0, 0], uDrops: [0.5, 0.7], uSnow: [0, 0], uDust: [0, 0], uBolt: [0, 0], uGlaze: [0.95, 1], uCap: [0, 0], uMist: [0.3, 0.5], uCloud: [0.9, 1] },
}

test('rain, hail, snow and dust are on the card in the very pass that draws them', () =>
  onPage(async (page) => {
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene: 'spring-1', hour: 12 })
    assert.equal(await living.start(), true, String(page.errors[0]))
    // back and forth, so that nothing of one weather can be left over from another
    for (const slug of [...Object.keys(ON_THE_PANE), 'dust', ...Object.keys(ON_THE_PANE).reverse()]) {
      assert.equal(await living.change({ weather: slug }), true)
      notes.passes = []
      notes.blits.length = 0
      await page.tick(40)
      const finished = notes.passes.filter(({ fragment }) => passOf(fragment) === 'composite')
      assert.equal(finished.length, 1, slug + ' is composed once')
      const [{ values, target }] = finished
      // The literal "dust" is unknown. It must clear the previous weather.
      if (slug === 'dust') {
        assert.deepEqual(['uRain', 'uHail', 'uDust'].map((name) => values.get(name)), [0, 0, 0], slug)
        continue
      }
      for (const [name, [low, high]] of Object.entries(ON_THE_PANE[slug])) {
        const v = values.get(name)
        assert.ok(v >= low && v <= high, `${slug}: ${name} is ${v}, not within ${low}..${high}`)
      }
      const [rain, drops, mist, hail, glaze, bolt, dust, snow, cap] = glassOf(slug, 'spring')
      const want = { uRain: rain, uDrops: drops, uMist: mist, uHail: hail, uGlaze: glaze, uBolt: bolt, uDust: dust, uSnow: snow, uCap: cap }
      for (const [name, v] of Object.entries(want)) about(values.get(name), v, 1e-5, `${slug}: ${name}`)
      // what was drawn with them is what comes to the screen
      assert.equal(target.kind, 'framebuffer', slug + ' is composed into a frame of its own, not straight onto the screen')
      assert.deepEqual(notes.blits.at(-1), { from: target, to: null }, slug)

      // the same in the place itself: snow lies on the plate, and wet heads keep their seeds
      const plate = notes.passes.find(({ fragment }) => passOf(fragment) === 'plate')
      about(plate.values.get('uWhite'), snow, 1e-5, slug + ': snow on the meadow')
      const seeds = notes.passes.find(({ fragment }) => passOf(fragment) === 'drifting seeds')
      const dry = 1 - 4 * rain - 3 * snow
      assert.equal(seeds !== undefined, dry > 0, slug + ': seeds in the air')
      if (seeds) about(seeds.values.get('uSeedF')[2], dry, 1e-5, slug + ': how many')
    }
    living.destroy()
  }))

test('the bead comes back through a pixel buffer and a fence, without waiting', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, gl, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1' })
    let awake = 0
    kin.addEventListener('kin:awake', () => awake++)
    await living.start()
    notes.fence = 'TIMEOUT_EXPIRED'
    await page.until(() => notes.reads.length > 0, 'a reading')
    const drawn = notes.draws
    for (let i = 0; i < 5; i++) await page.tick(40)
    assert.ok(notes.draws > drawn, 'drawing goes on while the picture is on its way')
    assert.equal(kin.style.getPropertyValue('--bead'), '')
    assert.equal(awake, 1)

    notes.fence = 'CONDITION_SATISFIED'
    await page.until(() => kin.style.getPropertyValue('--bead') !== '', 'the small bead')
    assert.equal(kin.style.getPropertyValue('--bead'), 'url(blob:1)')
    assert.deepEqual(notes.viewport, [0, 0, canvas.width, canvas.height])
    assert.deepEqual(notes.bound, { READ_FRAMEBUFFER: null, DRAW_FRAMEBUFFER: null, PIXEL_PACK_BUFFER: null })
    await page.tick(3000)
    await page.until(() => notes.reads.length === 2, 'second bead request')
    assert.notEqual(notes.reads[0].into, notes.reads[1].into)
    await page.until(() => kin.style.getPropertyValue('--bead') === 'url(blob:2)', 'second decoded bead')
    assert.deepEqual(page.addresses.revoked, [], 'the previous picture is still usable during the transition')
    for (const { args, into } of notes.reads) {
      assert.deepEqual(args, [0, 0, 112, 112, gl.RGBA, gl.UNSIGNED_BYTE, 0])
      assert.ok(into, 'readPixels without a pixel buffer waits for the graphics card')
    }
    living.destroy()
    assert.equal(kin.style.getPropertyValue('--bead'), '')
    assert.deepEqual([...page.addresses.revoked].sort(), [...page.addresses.made].sort())
    assert.deepEqual(leftovers(notes), [])
  }))

test('the pixels of the bead travel from the card through the buffer into the picture, byte for byte', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, gl, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1' })
    await living.start()
    const pictures = []
    for (const n of [1, 2, 3]) {
      const seeded = beadPixels(n)
      assert.equal(seeded.length, 112 * 112 * 4)
      assert.ok(seeded.every((v) => v > 0), 'no byte of it could be one that nobody wrote')
      // the card is not ready yet: nothing may be fetched, and nothing shown
      notes.fence = 'TIMEOUT_EXPIRED'
      await page.until(() => notes.reads.length === n, 'reading ' + n)
      const buffer = notes.reads[n - 1].into
      for (let i = 0; i < 3; i++) await page.tick(40)
      assert.equal(notes.fetched.length, n - 1, 'the buffer is left alone until the fence says it is filled')
      const previous = n === 3 ? pictures[0] : Buffer.alloc(seeded.length)
      assert.deepEqual(Buffer.from(buffer.bytes), previous, 'the pending transfer has not overwritten the buffer')

      notes.fence = 'CONDITION_SATISFIED'
      await page.until(() => kin.style.getPropertyValue('--bead') === `url(blob:${n})`, 'bead ' + n)
      assert.equal(notes.fetched.length, n, 'the buffer is read once')
      const { from, target, offset, bytes } = notes.fetched[n - 1]
      assert.equal(from, buffer, 'the one the card has written to')
      assert.deepEqual([target, offset], [gl.PIXEL_PACK_BUFFER, 0])
      assert.deepEqual(Buffer.from(bytes), Buffer.from(seeded), 'getBufferSubData')
      assert.equal(page.beadImages.length, n, 'one ImageData per read')
      assert.deepEqual(Buffer.from(page.beadImages[n - 1]), Buffer.from(seeded), 'ImageData')
      assert.deepEqual(Buffer.from(page.drawnBeads[n - 1].pixels), Buffer.from(seeded), 'putImageData')

      const picture = page.addresses.blobs[n - 1]
      assert.deepEqual([picture.width, picture.height, picture.type], [112, 112, 'image/webp'])
      assert.deepEqual(Buffer.from(picture.pixels), Buffer.from(seeded), 'toBlob')
      const corner = (x, y) => Array.from(picture.pixels.subarray((y * 112 + x) * 4, (y * 112 + x) * 4 + 4))
      assert.deepEqual(corner(0, 0), Array.from(seeded.subarray(0, 4)))
      assert.deepEqual(corner(111, 111), Array.from(seeded.subarray(-4)))
      pictures.push(Buffer.from(picture.pixels))
      await page.tick(3000)
    }
    assert.equal(pictures[0].equals(pictures[1]) || pictures[1].equals(pictures[2]), false, 'each picture is a new one')
    assert.deepEqual(page.drawnBeads.map(({ x, y, width, height }) => [x, y, width, height]), Array(3).fill([0, 0, 112, 112]), 'putImageData')
    assert.notEqual(notes.reads[0].into, notes.reads[1].into, 'two buffers take turns')
    assert.equal(notes.reads[0].into, notes.reads[2].into)
    assert.deepEqual(page.errors, [])
    living.destroy()
    assert.deepEqual(leftovers(notes), [])
  }))

test('a frame behind another page reads no layout at all', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'summer-1' })
    await living.start()
    kin.dataset.view = 'thoughts'
    for (let i = 0; i < 80; i++) await page.tick(34)
    measured = 0
    const drawn = notes.draws
    page.sizes[0].tell([{ contentRect: { width: 390, height: 844 } }])
    for (let i = 0; i < 20; i++) await page.tick(34)
    assert.ok(notes.draws > drawn)
    assert.equal(measured, 0)
    kin.dataset.view = 'presence'
    await page.tick(34)
    assert.ok(measured > 0, 'back on her page the glass is measured again')
    assert.deepEqual(page.errors, [])
    living.destroy()
  }))

test('a bead decoding during context loss cannot overwrite the restored picture', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, notes } = page.screen()
    const late = Promise.withResolvers()
    globalThis.Image = class {
      decode() { return this.src === 'blob:1' ? late.promise : Promise.resolve() }
    }
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1' })
    await living.start()
    await page.until(() => page.addresses.made.length === 1, 'pending decode')
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
    canvas.dispatchEvent(new Event('webglcontextrestored'))
    assert.equal(await living.start(), true)
    await page.until(() => kin.style.getPropertyValue('--bead') === 'url(blob:2)', 'a fresh bead')
    late.resolve()
    await page.tick()
    assert.equal(kin.style.getPropertyValue('--bead'), 'url(blob:2)')
    assert.deepEqual(page.addresses.revoked, ['blob:1'])
    living.destroy()
    assert.deepEqual(page.addresses.revoked, page.addresses.made)
    assert.deepEqual(leftovers(notes), [])
  }))

test('still motion freezes particle time, but weather and light still update', () =>
  onPage(async (page) => {
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene: 'summer-1' })
    await living.start()
    await page.tick()
    const t = notes.uniforms.uT
    living.update({ motion: 'still', hour: 1 })
    await living.change({ weather: 'snow' })
    await page.tick(1100)
    assert.equal(notes.uniforms.uT, t)
    assert.ok(notes.uniforms.uSnow > 0 && notes.uniforms.uNight > 0.9)
    assert.equal(notes.copies.length, 0)
    living.update({ motion: 'living' })
    await page.tick()
    assert.ok(notes.uniforms.uT > t)
    living.destroy()
  }))

test('the render scale is set once, from the first sixteen frames', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-2' })
    await living.start()
    for (let i = 0; i < 14; i++) await page.tick(8.5)
    assert.equal(living.state.quality, 0.62)
    await page.tick(8.5)
    const chosen = living.state.quality
    assert.ok(chosen > 0.62 && chosen <= 0.8, 'a fast machine draws finer: ' + chosen)
    for (let i = 0; i < 30; i++) await page.tick(60)
    assert.equal(living.state.quality, chosen)
    assert.equal(canvas.width, Math.round(1200 * chosen))

    // the canvas follows the root element, and only that
    page.sizes[0].tell([{ borderBoxSize: [{ inlineSize: 390, blockSize: 844 }], contentRect: { width: 390, height: 844 } }])
    assert.equal(kin.dataset.form, 'phone')
    await page.tick(60)
    assert.deepEqual([canvas.width, canvas.height], [Math.round(390 * chosen), Math.round(844 * chosen)])
    living.destroy()
  }))

test('a journey fades from the finished frame that is still on the graphics card', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1' })
    let moved = 0
    kin.addEventListener('kin:place', () => moved++)
    await living.start()
    for (let i = 0; i < 20; i++) await page.tick()

    let arrived
    const journey = living.change({ scene: 'winter-1', weather: 'light_snow' }).then((ok) => (arrived = ok))
    assert.equal(kin.dataset.turning, '')
    assert.equal(living.state.scene, 'spring-1', 'the old place stays until the new one is there')
    const overtaken = living.change({ scene: 'summer-1' })
    const last = living.change({ scene: 'summer-2' })
    await page.until(() => living.state.scene === 'summer-2', 'arrival')
    assert.equal(await last, true)
    await journey
    assert.equal(arrived, false)
    assert.equal(await overtaken, false)
    assert.equal(living.state.weather, 'light_snow', 'what was asked for on the way is not forgotten')
    assert.ok(moved >= 2)

    const shown = notes.blits.filter((b) => b.to === null)
    assert.equal(notes.copies.length, 1)
    assert.ok(notes.copies[0] && shown.some((b) => b.from === notes.copies[0]), 'the copy is taken from T.final')
    await page.until(() => kin.dataset.turning === undefined, 'the end of the turn')
    assert.deepEqual(page.errors, [])
    assert.deepEqual([...new Set(notes.refused)], [])
    living.destroy()
    assert.deepEqual(leftovers(notes), [])
  }))

test('webglcontextlost: colours go on alone; webglcontextrestored: the place comes back', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'autumn-1' })
    assert.equal(await living.start(), true, String(page.errors[0]))
    for (let i = 0; i < 4; i++) await page.tick()
    assert.equal(page.frames.size, 1)
    const beating = () => page.intervals.filter((t) => t.on && t.ms === 30000)
    assert.equal(beating().length, 0)

    notes.lost = true
    const lost = new Event('webglcontextlost', { cancelable: true })
    canvas.dispatchEvent(lost)
    assert.equal(lost.defaultPrevented, true, 'or it would never come back')
    assert.equal(kin.dataset.webgl, 'off')
    assert.equal(page.frames.size, 0)
    assert.equal(beating().length, 1)
    kin.style.values.delete('--sun-x')
    beating()[0].run()
    assert.notEqual(kin.style.getPropertyValue('--sun-x'), '')

    // a wish made in the dark is kept
    assert.equal(await living.change({ scene: 'spring-2' }), true)
    assert.equal(living.state.webgl, false)

    notes.lost = false
    canvas.dispatchEvent(new Event('webglcontextrestored'))
    assert.equal(beating().length, 0)
    await page.until(() => kin.dataset.webgl === 'on', 'the return')
    assert.equal(living.state.scene, 'spring-2')
    assert.equal(living.state.webgl, true)
    await page.tick()
    assert.deepEqual(page.errors, [])

    living.destroy()
    assert.equal(kin.dataset.webgl, 'off')
    assert.equal(page.frames.size, 0)
    assert.deepEqual(page.intervals.filter((t) => t.on), [])
    assert.equal(page.sizes[0].on, null)
    assert.equal(page.mutations[0].on, null)
    assert.deepEqual(leftovers(notes), [])
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
    assert.deepEqual(page.intervals.filter((t) => t.on), [], 'nobody listens any more')
    assert.equal(await living.change({ scene: 'summer-1' }), false)
  }))

test('destroy() in the middle of a load leaves nothing behind', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, notes } = page.screen()
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'winter-1' })
    const started = living.start()
    await Promise.resolve()
    living.destroy()
    assert.equal(await started, false)
    await page.tick()
    assert.deepEqual(leftovers(notes), [])
    assert.equal(kin.dataset.webgl, 'off')
    assert.deepEqual(page.errors, [])
  }))

test('a place that cannot be fetched leaves the colours alive, and start() may be tried again', () =>
  onPage(async (page) => {
    const kin = page.root()
    const { canvas, notes } = page.screen()
    const working = globalThis.fetch
    globalThis.fetch = async () => ({ ok: false, status: 503 })
    const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'summer-2' })
    assert.equal(await living.start(), false)
    assert.equal(kin.dataset.webgl, 'off')
    assert.equal(page.errors.length, 1, 'one cause, told once')
    assert.match(String(page.errors[0]), /503/)
    assert.equal(page.intervals.filter((t) => t.on).length, 1)
    assert.deepEqual(leftovers(notes), [])

    globalThis.fetch = working
    assert.equal(await living.start(), true)
    assert.equal(kin.dataset.webgl, 'on')
    assert.equal(page.intervals.filter((t) => t.on).length, 0)
    assert.equal(await living.start(), true, 'and once it runs there is nothing more to start')
    assert.equal(page.frames.size, 1)
    living.destroy()
    assert.deepEqual(leftovers(notes), [])
  }))

/* ==== the first moment =========================================================================== */

/** By day, at dusk, at night: what the eighteen pictures are, by their digests, and how many bytes each has. */
const FIRST_PICTURES = {
  'spring-1': [[222, '5659623273173f33'], [280, '5f7d4e4d6db65398'], [140, '097e6c00b484635b']],
  'spring-2': [[282, 'b6a33c61dfe640ae'], [266, '166a8c2ac092f39b'], [166, 'cbc661a8abcb8ee0']],
  'summer-1': [[338, 'ae75b9372376e846'], [316, 'd90f323984a8e2b5'], [134, '7decf29ec635f4b0']],
  'summer-2': [[308, 'a8b66efca42e1eb8'], [302, '7316a3988178a42f'], [200, '7f7c8a1b0563a5a0']],
  'autumn-1': [[260, '4d85ba22b5086c46'], [258, '79cfdbfcf4eb5c08'], [142, 'f80929f23cf2af59']],
  'winter-1': [[248, '71a6142c72870062'], [248, 'b386af0e7cdb4493'], [284, '32311c88003c0096']],
}

test('first light: eighteen whole WebP pictures, six places by three times of day', () => {
  assert.deepEqual(Object.keys(first.FIRST_FRAMES), SCENES)
  const seen = new Set()
  let bytes = 0
  for (const [scene, times] of Object.entries(first.FIRST_FRAMES)) {
    assert.equal(times.length, 3, scene)
    times.forEach((text, i) => {
      const what = `${scene}, ${['by day', 'at dusk', 'at night'][i]}`
      assert.match(text, /^UklGR[A-Za-z0-9+/]+={0,2}$/, what)
      const file = Buffer.from(text, 'base64')
      assert.equal(file.toString('base64'), text, what + ' is plain base64')
      assert.equal(file.toString('latin1', 0, 4), 'RIFF', what)
      assert.equal(file.readUInt32LE(4), file.length - 8, what + ' is as long as it says')
      assert.equal(file.toString('latin1', 8, 16), 'WEBPVP8 ', what)
      const chunk = file.readUInt32LE(16)
      assert.ok(chunk + (chunk % 2) === file.length - 20, what + ' holds one picture')
      assert.equal(file[20] & 1, 0, what + ' is a key frame')
      assert.deepEqual([...file.subarray(23, 26)], [0x9d, 0x01, 0x2a], what + ' has the start code of VP8')
      assert.deepEqual([file.readUInt16LE(26) & 0x3fff, file.readUInt16LE(28) & 0x3fff], [48, 30], what)
      assert.deepEqual([file.length, digest(file)], FIRST_PICTURES[scene][i], what)
      seen.add(text)
      bytes += file.length
    })
  }
  assert.equal(seen.size, 18, 'no picture stands in for another')
  assert.equal(bytes, 4394, 'and they stay small')
})

test('first light: which third of the day, and which third of the picture', () => {
  for (const [scene, hour, want, ...real] of [
    ['spring-1', 12, 0], ['spring-1', 18.5, 1], ['spring-1', 23, 2], ['spring-1', 3.3, 2], ['spring-1', 3.5, 1], ['spring-1', 5.8, 1], ['spring-1', 6, 0], ['spring-1', 19.8, 2],
    ['summer-2', 5.2, 1], ['summer-2', 5.4, 0], ['summer-2', 19.7, 1], ['summer-2', 19.9, 2], ['autumn-1', 7.2, 1], ['autumn-1', 7.4, 0], ['autumn-1', 17, 1], ['autumn-1', 17.2, 2],
    ['winter-1', 6, 2], ['winter-1', 6, 1, 5, 20], ['winter-1', 12, 0], ['winter-1', 16.6, 1], ['winter-1', 16.6, 0, 5, 20],
  ]) assert.equal(first.firstLight(scene, hour, ...real), want, [scene, hour, ...real].join(' '))

  for (const [scene, width, height, want] of [
    ['spring-1', 1600, 900, null], ['spring-1', 1600, 1000, null], ['spring-1', 0, 0, null], ['spring-1', 400, 0, null],
    ['spring-1', 400, 800, '76.2%'], ['spring-2', 400, 800, '84.9%'], ['summer-1', 400, 800, '29.6%'], ['summer-2', 400, 800, '38.4%'], ['autumn-1', 400, 800, '50.0%'], ['winter-1', 400, 800, '61.6%'],
    ['spring-1', 1200, 800, '50.0%'],
  ]) assert.equal(first.firstAim(scene, width, height), want, [scene, width, height].join(' '))
})

test('first light: it waits for the world, wakes once, and takes back what it wrote', (t) =>
  onPage(async (page) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const kin = page.root(400, 800)
    const softEl = Object.assign(page.element({ 'data-lg-role': 'first' }), { hidden: true })
    kin.append(softEl)
    const fades = []
    softEl.animate = (frames, options) => {
      const fade = { frames, options, cancelled: 0, ...Promise.withResolvers(), cancel: () => fade.cancelled++ }
      fade.finished = fade.promise
      fades.push(fade)
      return fade
    }
    let woken = 0
    const light = new first.FirstLight({ kinEl: kin, scene: 'spring-1', hour: 12, onWake: () => woken++ })
    assert.equal(softEl.hidden, false, 'its layer is found by its role')
    assert.equal(kin.dataset.waking, '')
    const shown = /^url\(data:image\/webp;base64,([^)]+)\)$/.exec(kin.style.getPropertyValue('--first'))
    assert.equal(digest(Buffer.from(shown[1], 'base64')), FIRST_PICTURES['spring-1'][0][1], 'the picture of the day')
    assert.equal(kin.style.getPropertyValue('--first-x'), '76.2%')
    t.mock.timers.tick(6999)
    assert.deepEqual([woken, fades.length], [0, 0], 'it is still waiting')

    kin.dispatchEvent(new Event('kin:awake'))
    kin.dispatchEvent(new Event('kin:awake'))
    light.wake()
    t.mock.timers.tick(10_000)
    assert.equal(woken, 1)
    assert.equal(kin.dataset.waking, undefined)
    assert.equal(fades.length, 1)
    assert.deepEqual(fades[0].frames, [{ opacity: 1 }, { opacity: 0 }])
    assert.deepEqual([fades[0].options.duration, fades[0].options.fill], [1000, 'forwards'])
    assert.equal(softEl.hidden, false, 'it is seen until it has faded')
    assert.notEqual(kin.style.getPropertyValue('--first'), '', 'the picture stays for a page without WebGL')
    fades[0].resolve()
    await new Promise((done) => setImmediate(done))
    assert.equal(softEl.hidden, true)
    light.dispose()
    assert.deepEqual([kin.style.getPropertyValue('--first'), kin.style.getPropertyValue('--first-x')], ['', ''])

    // nobody waits for ever; at night, in a wide window, quickly
    kin.rect.width = 1600
    const slow = new first.FirstLight({ kinEl: kin, scene: 'winter-1', hour: 23, timeout: 50, calm: true, onWake: () => woken++ })
    assert.ok(kin.style.getPropertyValue('--first').includes(first.FIRST_FRAMES['winter-1'][2]))
    assert.equal(kin.style.getPropertyValue('--first-x'), '', 'the whole width is seen')
    t.mock.timers.tick(49)
    assert.equal(woken, 1)
    t.mock.timers.tick(1)
    assert.equal(woken, 2)
    assert.equal(fades[1].options.duration, 200)
    slow.dispose()
    assert.equal(fades[1].cancelled, 1)
    assert.equal(softEl.hidden, true)

    // taken away before anything came: it never wakes
    const gone = new first.FirstLight({ kinEl: kin, scene: 'summer-1', onWake: () => woken++ })
    assert.equal(kin.dataset.waking, '')
    gone.dispose()
    assert.equal(kin.dataset.waking, undefined)
    kin.dispatchEvent(new Event('kin:awake'))
    t.mock.timers.tick(10_000)
    gone.wake()
    assert.equal(woken, 2)
    assert.equal(fades.length, 2)
  }))

test('a cancelled first-light fade cannot hide a new wake on the same element', () =>
  onPage(async (page) => {
    const kinEl = page.root()
    const softEl = page.element()
    const fade = Promise.withResolvers()
    softEl.animate = () => ({ finished: fade.promise, cancel: () => fade.reject() })
    const old = new first.FirstLight({ kinEl, softEl, scene: 'spring-1' })
    old.wake()
    old.dispose()
    const current = new first.FirstLight({ kinEl, softEl, scene: 'summer-1' })
    await page.tick()
    assert.equal(softEl.hidden, false)
    current.dispose()
  }))

/* ==== the sources ================================================================================ */

test('sources: scoped, erasable, plain ASCII', () => {
  const files = readdirSync(new URL('../src/client/lg/engine/', import.meta.url)).sort()
  assert.deepEqual(files, [
    'astronomy.ts', 'autumn.ts', 'band.ts', 'colour.ts', 'daylight.ts', 'first.ts', 'flora.ts', 'frost.ts',
    'picture.ts', 'plates.ts', 'spring.ts', 'summer.ts', 'types.ts', 'weather.ts', 'where.ts', 'winter.ts', 'world.ts',
  ])
  const never = {
    'the size of the window': /\binner(Width|Height)\b/,
    'the root of the document': /document\s*\.\s*(documentElement|body)\b/,
    'a global window': /\bwindow\s*\.\s*\w/,
    'a kept drawing buffer': /preserveDrawingBuffer:\s*true/,
    'script tags': /createElement\(\s*['"]script/,
    'an enum': /^\s*(export\s+)?(const\s+)?enum\s/m,
    'a namespace': /^\s*(export\s+)?(declare\s+)?namespace\s/m,
    'a parameter property': /constructor\s*\(\s*(public|private|protected|readonly)\b/,
    'a fixed nine hour zone': /Asia\/|\b9\s*\*\s*(36e5|3600)/,
  }
  for (const file of [...files.map((f) => '../src/client/lg/engine/' + f), './lg-engine.test.mjs']) {
    const text = read(file)
    assert.equal(/[^\x00-\x7F]/.test(text), false, file + ' is not plain ASCII')
    if (file.endsWith('.mjs')) continue
    for (const [what, pattern] of Object.entries(never)) assert.equal(pattern.test(text), false, file + ' has ' + what)
    for (const [, from] of text.matchAll(/from '([^']+)'/g)) assert.match(from, /^\.\/[a-z]+\.js$/, file)
    // types do not exist at run time, so a plain import of them would fail there
    assert.equal(/^import \{[^}]*\} from '\.\/types\.js'/m.test(text), false, file + ' imports types as values')
  }
})

test('static constraints on the engine, plate loader and autumn renderer', () => {
  const engine = source('world.ts')
  assert.match(engine, /preserveDrawingBuffer: false/)
  assert.match(engine, /fenceSync\(gl\.SYNC_GPU_COMMANDS_COMPLETE, 0\)/)
  assert.match(engine, /clientWaitSync\(slot\.fence, 0, 0\)/)
  assert.equal(engine.match(/\.readPixels\(/g).length, 1)
  assert.equal(/\bgl\.finish\(|\.getError\(/.test(engine), false)

  const loader = source('plates.ts')
  assert.match(loader, /gl\.R8, gl\.RED, gl\.UNSIGNED_BYTE/)
  assert.match(loader, /createImageBitmap\(blob, \{ colorSpaceConversion: 'none'/)
  assert.match(loader, /ia=1\.\/max\(al,\.06\)/)

  const avenue = source('autumn.ts')
  assert.match(avenue, /loadPlate\(G, id, PLATE, options\)/)
  assert.equal(/\btree\s*\(|\bBACK\b|\bGVS\b|\bGFS\b|26000|drawElements|\bspray\b|\blimb\b/.test(avenue), false)
})

test('visibility freezes the frame clock, caps pixel density and releases superseded scenes', () => onPage(async page => {
  globalThis.devicePixelRatio = 4
  const { canvas, notes } = page.screen()
  const listeners = () => getEventListeners(page.visibility, 'visibilitychange').length
  const before = listeners()
  const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: page.root(), scene: 'spring-1' })
  const visibility = hidden => {
    page.document.hidden = hidden
    page.visibility.dispatchEvent(new Event('visibilitychange'))
  }
  const resources = () => [...notes.live].filter(o => ['texture', 'framebuffer'].includes(o.kind))
  try {
    page.document.hidden = true
    assert.equal(await living.start(), true)
    assert.equal(canvas.width, Math.round(1200 * 2 * .62))
    assert.ok(listeners() > before)
    assert.equal(page.frames.size, 0)
    visibility(false)
    assert.equal(page.frames.size, 1)
    await page.tick()
    const time = notes.uniforms.uT
    const draws = notes.draws
    visibility(true)
    assert.equal(page.frames.size, 0)
    await page.tick(60000)
    assert.equal(notes.draws, draws)
    visibility(false)
    assert.equal(page.frames.size, 1)
    await page.tick()
    assert.ok(notes.uniforms.uT > time && notes.uniforms.uT - time < .091)
    const original = resources()
    const other = living.change({ scene: 'winter-1' })
    const last = living.change({ scene: 'summer-2' })
    await page.until(() => living.state.scene === 'summer-2', 'summer')
    assert.deepEqual(await Promise.all([other, last]), [false, true])
    assert.ok(original.some(o => o.kind === 'texture' && !notes.live.has(o)))
    const back = living.change({ scene: 'spring-1' })
    await page.until(() => living.state.scene === 'spring-1', 'spring')
    assert.equal(await back, true)
    await page.tick(80)
    await page.until(() => notes.uniforms.uFade === 0, 'fade completed')
    assert.deepEqual(resources().map(o => o.kind).sort(), original.map(o => o.kind).sort())
    assert.deepEqual(page.errors, [])
  } finally { living.destroy() }
  assert.equal(listeners(), before)
  visibility(true)
  visibility(false)
  assert.equal(page.frames.size, 0)
  assert.equal(notes.live.size, 0)
}))

test('the same instant at 120 east wears the evening palette', () => onPage(async page => {
  const kin = page.root()
  const { canvas } = page.screen(false)
  const living = new world.LivingWorld({ ...page.options(), canvas, kinEl: kin, scene: 'spring-1', lat: 35, lon: 120, hour: 12 })
  try {
    assert.equal(await living.start(), false)
    const expected = palette('d7c4d7 72779d fff6f1 e1d5e2 150d10 21171b 291d22 35272d 43323a fff4f0 eedddb d8c3c3 21171b')
    for (const k of UI_KEYS) assert.equal(kin.style.getPropertyValue('--' + k), expected[k], k)
  } finally { living.destroy() }
}))
