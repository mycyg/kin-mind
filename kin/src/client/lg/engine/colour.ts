/* Colour. The interface takes its colour from the place outside (season, hour, weather, moon), or keeps one that the person chose.
   A person picks hue and vividness. Lightness always stays ours, so the words remain readable whatever they pick. The place itself is never tinted. */
import type { SeasonName, UiKey, UiPalette, Vec3 } from './types.js'

export interface ColourConfig {
  /** auto follows the place, own keeps one colour */
  way: 'auto' | 'own'
  /** what may change the colour in auto */
  hour: boolean
  weather: boolean
  /** 30..140: how much colour in auto */
  strength: number
  /** the person's colour: hue 0..360, vivid 0..100 */
  hue: number
  vivid: number
  /** sky lets the shadow colour lean towards the sky, own uses hue2 */
  second: 'sky' | 'own'
  hue2: number
  /** an own colour still brightens and dims with the hour */
  light: boolean
}

/** The interface colours of one moment, before and after the hour and the weather touched them. */
export interface ColourParts {
  /** the place alone */
  place: UiPalette
  /** after the hour */
  hour: UiPalette
  /** the weather without the hour */
  still?: UiPalette
  /** after both */
  full: UiPalette
}

export interface Lch {
  L: number
  C: number
  H: number
}

export interface Swatch {
  id: string
  name: string
  season: SeasonName
  a: string
  b: string
  hue: number
  vivid: number
  second: 'sky' | 'own'
  hue2?: number
}

export const DEFAULT_COLOUR: Readonly<ColourConfig> = {
  way: 'auto',
  hour: true,
  weather: true,
  strength: 100,
  hue: 12,
  vivid: 60,
  second: 'sky',
  hue2: 300,
  light: true,
}

const R = Math.PI / 180
const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v))
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
const lin = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const gam = (v: number): number => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)

/** `#rrggbb` as three numbers 0..255. */
export const rgb255 = (h: string): Vec3 => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
]

/** Three numbers 0..255, rounded and held in range, as `#rrggbb`. */
export const hex255 = (c: readonly number[]): string =>
  '#' + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')

/** `#rrggbb` as linear light 0..1. */
export function linear(h: string): Vec3 {
  const [r, g, b] = rgb255(h)
  return [lin(r / 255), lin(g / 255), lin(b / 255)]
}

/** Relative luminance as WCAG defines it. */
export function lum(h: string): number {
  const c = linear(h)
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

/** WCAG contrast ratio, 1..21. */
export function contrast(a: string, b: string): number {
  const x = lum(a) + 0.05
  const y = lum(b) + 0.05
  return Math.max(x / y, y / x)
}

/** sRGB hex to OKLCH. */
export function lch(h: string): Lch {
  const [r, g, b] = linear(h)
  const l = Math.cbrt(0.41222147 * r + 0.53633254 * g + 0.05144599 * b)
  const m = Math.cbrt(0.2119035 * r + 0.68069955 * g + 0.10739696 * b)
  const s = Math.cbrt(0.08830246 * r + 0.28171884 * g + 0.6299787 * b)
  const A = 1.9779985 * l - 2.4285922 * m + 0.4505937 * s
  const B = 0.025904 * l + 0.7827718 * m - 0.8086758 * s
  return {
    L: 0.21045426 * l + 0.79361779 * m - 0.00407205 * s,
    C: Math.hypot(A, B),
    H: (Math.atan2(B, A) / R + 360) % 360,
  }
}

/** OKLCH to linear light, not yet held inside what a screen can show. */
function raw(L: number, C: number, H: number): Vec3 {
  const A = C * Math.cos(H * R)
  const B = C * Math.sin(H * R)
  const l = (L + 0.39633778 * A + 0.21580376 * B) ** 3
  const m = (L - 0.10556135 * A - 0.06385417 * B) ** 3
  const s = (L - 0.08948418 * A - 1.29148555 * B) ** 3
  return [
    4.07674166 * l - 3.30771159 * m + 0.23096993 * s,
    -1.268438 * l + 2.6097574 * m - 0.3413194 * s,
    -0.00419609 * l - 0.70341861 * m + 1.7076147 * s,
  ]
}

/** OKLCH to sRGB hex. Outside what a screen can show, give up chroma, never lightness. */
export function hex(L: number, C: number, H: number): string {
  const ok = (c: number): boolean => raw(L, c, H).every((v) => v > -0.0005 && v < 1.0005)
  let chroma = C
  if (!ok(chroma)) {
    let a = 0
    let b = chroma
    for (let i = 0; i < 14; i++) {
      const m = (a + b) / 2
      if (ok(m)) a = m
      else b = m
    }
    chroma = a
  }
  return hex255(raw(L, chroma, H).map((v) => gam(clamp(v, 0, 1)) * 255))
}

const seats = new Map<number, number>()

/** The lightness at which a hue can show the most colour, within what still reads as light: yellow is bright, orange and rose are deeper. */
export function best(H: number): number {
  const k = Math.round(H)
  const known = seats.get(k)
  if (known !== undefined) return known
  let top = 0
  let at = 0.8
  for (let L = 0.74; L <= 0.9; L += 0.01) {
    let a = 0
    let b = 0.3
    for (let i = 0; i < 10; i++) {
      const m = (a + b) / 2
      if (raw(L, m, k).every((v) => v > 0 && v < 1)) a = m
      else b = m
    }
    if (a > top + 0.002) {
      top = a
      at = L
    }
  }
  seats.set(k, at)
  return at
}

const turn = (a: number, b: number, t: number): number => {
  const d = ((b - a + 540) % 360) - 180
  return (a + d * t + 360) % 360
}

/** Shadows outdoors are lit by the sky, so the second colour leans towards blue-violet. */
export const shadeOf = (c: Pick<ColourConfig, 'second' | 'hue' | 'hue2'>): number =>
  c.second === 'own' ? c.hue2 : turn(c.hue, 278, 0.58)

const GROUND: ReadonlySet<UiKey> = new Set<UiKey>(['void', 'canvas', 'plane', 'raised', 'lifted', 'on-solid'])
const WORDS: ReadonlySet<UiKey> = new Set<UiKey>(['ink', 'ink-2', 'ink-3'])

/** One colour of a set, turned towards the person's own hue. */
function own(k: UiKey, L: number, c: ColourConfig): string {
  const v = c.vivid / 100
  const H2 = shadeOf(c)
  if (GROUND.has(k)) return hex(L, 0.008 + 0.026 * v, H2)
  if (WORDS.has(k)) return hex(L, 0.005 + 0.014 * v, c.hue)
  if (k === 'spec') return hex(Math.max(L, 0.965), 0.004 + 0.014 * v, c.hue)
  if (k === 'depth') return hex(L, 0.024 + 0.085 * v, H2)
  if (k === 'accent') return hex(Math.max(L, 0.84), 0.02 + 0.1 * v, c.hue)
  return hex(lerp(clamp(L, 0.76, 0.88), best(c.hue), 0.8 * v), 0.02 + 0.16 * v, c.hue)
}

/** A full set of interface colours from the place's own set and a configuration. */
export function make(base: UiPalette, c: ColourConfig = colour.C): UiPalette {
  const out: UiPalette = { ...base }
  const s = c.strength / 100
  for (const k of Object.keys(base) as UiKey[]) {
    if (c.way !== 'own') {
      if (s === 1) continue
      const o = lch(base[k])
      out[k] = hex(o.L, o.C * (GROUND.has(k) ? lerp(0.45, 1, Math.min(1, s)) * Math.max(1, s * 0.85) : s), o.H)
      continue
    }
    out[k] = own(k, lch(base[k]).L, c)
  }
  return out
}

/** Which of the four sets a configuration starts from. */
export function pick(parts: ColourParts, c: ColourConfig = colour.C): UiPalette {
  if (c.way === 'own') return c.light ? parts.full : (parts.still ?? parts.place)
  if (c.hour) return c.weather ? parts.full : parts.hour
  return c.weather ? (parts.still ?? parts.place) : parts.place
}

/** Turn any two colours into the person's settings. */
export function from(a: string, b?: string): Pick<Swatch, 'hue' | 'vivid' | 'second' | 'hue2'> {
  const x = lch(a)
  const first = { hue: Math.round(x.H), vivid: Math.round(clamp(((x.C - 0.02) / 0.16) * 100, 0, 100)) }
  return b ? { ...first, second: 'own', hue2: Math.round(lch(b).H) } : { ...first, second: 'sky' }
}

const swatch = (id: string, name: string, season: SeasonName, a: string, b: string): Swatch => ({
  id,
  name,
  season,
  a,
  b,
  ...from(a, b),
})

/** Three from each place, taken from the pictures themselves. */
export const SWATCHES: readonly Swatch[] = [
  swatch('dawn', 'Dawn', 'spring', '#ffb3bd', '#8f86b8'),
  swatch('grass', 'New grass', 'spring', '#b7dc8c', '#5f8f86'),
  swatch('dandelion', 'Dandelion', 'spring', '#ffd45e', '#8b8a5a'),
  swatch('leaf', 'Leaf light', 'summer', '#9fe08a', '#4f8f78'),
  swatch('stream', 'Stream', 'summer', '#86d8d6', '#4a86a0'),
  swatch('hydrangea', 'Hydrangea', 'summer', '#aab6ff', '#6a72b8'),
  swatch('ginkgo', 'Ginkgo', 'autumn', '#ffc94a', '#9a7a86'),
  swatch('persimmon', 'Persimmon', 'autumn', '#ff9d66', '#8d6a92'),
  swatch('violet', 'Violet hour', 'autumn', '#cdb0ff', '#7467b0'),
  swatch('ice', 'Moonlit ice', 'winter', '#a9ccf5', '#4d6fa9'),
  swatch('frost', 'Frost flower', 'winter', '#dfe8f2', '#76879c'),
  swatch('lamp', 'Lit window', 'winter', '#ffb877', '#6c6f9e'),
]

/** One person's colour settings, and the last palette made with them. */
export class ColourEngine {
  readonly C: ColourConfig
  private version = 0
  private last: { key: string; ui: UiPalette } | null = null
  private readonly listeners = new Set<() => void>()

  constructor(initial: Partial<ColourConfig> = {}) {
    this.C = { ...DEFAULT_COLOUR }
    this.adopt(initial)
  }

  get way(): ColourConfig['way'] {
    return this.C.way
  }

  /** Change how colour works. The next frame shows it. Unknown keys are ignored; true when something changed. */
  set(patch: Partial<ColourConfig>): boolean {
    if (!this.adopt(patch)) return false
    this.version++
    for (const tell of [...this.listeners]) tell()
    return true
  }

  /** Called after every change. Returns the way to stop. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  make(base: UiPalette): UiPalette {
    return make(base, this.C)
  }

  pick(parts: ColourParts): UiPalette {
    return pick(parts, this.C)
  }

  /** The palette for these parts. `peek` leaves the memory of the current one alone. */
  resolve(parts: ColourParts, peek = false): UiPalette {
    const base = this.pick(parts)
    if (peek) return this.make(base)
    const key = this.version + Object.values(base).join('')
    if (!this.last || this.last.key !== key) this.last = { key, ui: this.make(base) }
    return this.last.ui
  }

  private adopt(patch: Partial<ColourConfig>): boolean {
    const C = this.C as unknown as Record<string, unknown>
    let changed = false
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !Object.hasOwn(DEFAULT_COLOUR, k) || C[k] === v) continue
      C[k] = v
      changed = true
    }
    return changed
  }
}

/** The app-wide engine. A world without its own uses this one. */
export const colour = new ColourEngine()

export const set = (patch: Partial<ColourConfig>): boolean => colour.set(patch)
export const resolve = (parts: ColourParts, peek = false): UiPalette => colour.resolve(parts, peek)
