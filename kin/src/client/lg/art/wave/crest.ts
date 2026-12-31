/* A tube of light that ends in a crest where the value is. */
import type { Brush } from '../canvas/easel.js'
import type { Palette } from '../canvas/pane.js'
import { brightness, lerp, mix, rgba } from '../canvas/tone.js'
import type { Rgb } from '../canvas/tone.js'

/** How large the waves are, and how strong the light is on its way to the crest. */
export interface Water {
  /** The bar on the first page is 1. */
  readonly scale: number
  readonly fps: number
  /** The first three strengths; from there on they are all alike. */
  readonly quiet: readonly [start: number, words: number, middle: number]
  readonly line: number
  /** The fine lines that follow the crest. */
  readonly echoes: number
}

export const BAR: Water = { scale: 1, fps: 24, quiet: [0.3, 0.26, 0.31], line: 1, echoes: 5 }
export const METER: Water = { scale: 0.62, fps: 20, quiet: [0.22, 0.23, 0.28], line: 0.8, echoes: 3 }

/** So far the light reaches past the mean of the crest, at scale 1. */
const CREST = 18
/** So far apart the echoes follow. */
const APART = 12

/** Alphas along the light, and the colours that go with them. */
const stopsOf = ({ quiet: [start, words, middle] }: Water): readonly (readonly [at: number, alpha: number])[] => [
  [0, start],
  [0.44, words], // quiet where the words stand
  [0.62, middle],
  [0.9, 0.72],
  [1, 0.95],
]

const coloursOf = ({ depth, lum, spec }: Palette): readonly Rgb[] => [depth, mix(depth, lum, 0.26), mix(depth, lum, 0.55), lum, spec]

export interface CrestShape {
  /** The mean of the crest, in pixels. */
  readonly edge: number
  readonly seconds: number
  /** Turns the waves of bars that stand together against each other. */
  readonly turn: number
  /** How much more it swings than at rest, 1 for not at all. */
  readonly swing: number
}

const edgeAt = ({ edge, seconds: t, turn, swing }: CrestShape, scale: number, y: number): number =>
  edge + (Math.sin((y * 0.1) / scale + t * 0.9 + turn) * 8 + Math.sin((y * 0.048) / scale - t * 0.6 + 1.3 + turn * 1.7) * 12) * scale * swing

/** Tells how strong the light is at an x. */
export function crestStrength(water: Water, palette: Palette, edge: number): (x: number) => number {
  const end = Math.max(1, edge + CREST * water.scale)
  const colours = coloursOf(palette)
  const stops = stopsOf(water).map(([at, alpha], index) => [at, alpha * brightness(colours[index] ?? palette.spec)] as const)
  return (x) => {
    if (x > end) return 0
    const at = Math.max(0, x / end)
    const next = Math.max(1, stops.findIndex(([place]) => place >= at))
    const [from, low] = stops[next - 1] ?? [0, 0]
    const [to, high] = stops[next] ?? [1, 0]
    return lerp(low, high, (at - from) / Math.max(0.001, to - from))
  }
}

export function paintBody({ ctx, height, palette }: Brush, water: Water, shape: CrestShape, light: number): void {
  const colours = coloursOf(palette)
  const body = ctx.createLinearGradient(0, 0, Math.max(1, shape.edge + CREST * water.scale), 0)
  stopsOf(water).forEach(([at, alpha], index) => body.addColorStop(at, rgba(colours[index] ?? palette.spec, alpha)))
  ctx.beginPath()
  ctx.moveTo(0, 0)
  for (let y = 0; y <= height + 2; y += 2) ctx.lineTo(edgeAt(shape, water.scale, y), y)
  ctx.lineTo(0, height)
  ctx.closePath()
  ctx.globalAlpha = light
  ctx.fillStyle = body
  ctx.fill()
  ctx.globalAlpha = 1
}

export function paintLines({ ctx, height, palette: { spec } }: Brush, water: Water, shape: CrestShape, light: number): void {
  const { scale, echoes } = water
  const line = (behind: number): void => {
    ctx.beginPath()
    for (let y = -2; y <= height + 2; y += 2) ctx.lineTo(edgeAt(shape, scale, y) - behind, y)
  }
  ctx.globalAlpha = light
  ctx.lineWidth = water.line
  for (let i = echoes; i >= 1; i--) {
    ctx.strokeStyle = rgba(spec, 0.36 - i * 0.055)
    line(i * APART * scale)
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'lighter'
  line(0)
  for (const [wide, alpha] of [
    [18 * scale, 0.1],
    [8 * scale, 0.22],
    [2, 0.95],
  ] as const) {
    ctx.strokeStyle = rgba(spec, alpha)
    ctx.lineWidth = wide
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'
  ctx.globalAlpha = 1
}
