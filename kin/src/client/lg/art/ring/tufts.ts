/* Spring: a tuft of dandelion for every quarter of an hour still to come. The wind takes each one when its time is there. */
import type { Brush } from '../canvas/easel.js'
import { TAU, rgba } from '../canvas/tone.js'
import { QUARTERS } from './circle.js'
import type { Circle, Ornament } from './circle.js'
import { angleOfHour } from './hours.js'

interface Tuft {
  readonly x: number
  readonly y: number
  readonly angle: number
  readonly opened: number
  /** 0 on the ring, 1 away with the wind. */
  readonly gone: number
}

/** Minutes a tuft is still in sight after it has let go. */
const FLIES = 50
/** Hairs to each side of the middle one. */
const HAIRS = 6
/** The shade is laid in rings, densest a little within the middle. */
const BANDS = 9
const DENSEST = 0.42

function tuftsOn(c: Circle, seconds: number): Tuft[] {
  const tufts: Tuft[] = []
  for (let i = 0; i < QUARTERS; i++) {
    const ahead = i * 15 - c.now
    if (ahead < -FLIES) continue
    const gone = Math.max(0, -ahead) / FLIES
    const angle = angleOfHour(i / 4) + Math.sin(seconds * 0.9 + i) * 0.004
    const out = c.ring + c.bead * (0.055 + gone * 0.55)
    const drift = gone * c.bead * 0.5
    tufts.push({ x: c.x + Math.cos(angle) * out + drift, y: c.y + Math.sin(angle) * out - drift * 0.5, angle, opened: c.opened(i / QUARTERS), gone })
  }
  return tufts
}

/** White tufts need a little shade behind them where they pass over white flowers. It has no beginning, no end and no edge. */
function paintShade({ ctx, palette: { void: shade } }: Brush, c: Circle): void {
  const from = angleOfHour(c.now / 60)
  const to = angleOfHour(24)
  const span = (to - from) / TAU
  const soft = Math.min(0.09, span / 2)
  if (soft <= 0) return
  if (typeof ctx.createConicGradient === 'function') {
    const along = ctx.createConicGradient(from, c.x, c.y)
    along.addColorStop(0, rgba(shade, 0))
    along.addColorStop(soft, rgba(shade, 1))
    along.addColorStop(span - soft, rgba(shade, 1))
    along.addColorStop(Math.min(1, span), rgba(shade, 0))
    ctx.strokeStyle = along
  } else ctx.strokeStyle = rgba(shade, 1)
  const wide = (c.bead * 0.19) / BANDS
  ctx.lineCap = 'butt'
  ctx.lineWidth = wide + 0.6
  for (let band = 0; band < BANDS; band++) {
    const across = (band + 0.5) / BANDS
    ctx.globalAlpha = 0.2 * (1 - c.lose) * (across < DENSEST ? across / DENSEST : (1 - across) / (1 - DENSEST))
    ctx.beginPath()
    ctx.arc(c.x, c.y, c.ring + c.bead * 0.01 + (band + 0.5) * wide, from, to)
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  ctx.lineCap = 'round'
}

export const createTufts = (): Ornament => (brush, c) => {
  const { ctx, palette, seconds } = brush
  paintShade(brush, c)
  const tufts = tuftsOn(c, seconds)
  const hair = (tuft: Tuft, k: number): void => {
    const angle = tuft.angle + k * 0.155 * tuft.opened + tuft.gone * 0.5
    const length = c.bead * (0.098 - Math.abs(k) * 0.0035) * tuft.opened
    ctx.moveTo(tuft.x, tuft.y)
    ctx.lineTo(tuft.x + Math.cos(angle) * length, tuft.y + Math.sin(angle) * length)
  }
  const pair = (tuft: Tuft, k: number): void => {
    hair(tuft, k)
    if (k > 0) hair(tuft, -k)
  }
  ctx.lineWidth = 0.7
  for (let k = 0; k <= HAIRS; k++) {
    const alpha = 0.62 - k * 0.045
    // hairs of one brightness are one stroke
    ctx.strokeStyle = rgba(palette.spec, alpha)
    ctx.beginPath()
    for (const tuft of tufts) if (tuft.gone === 0) pair(tuft, k)
    ctx.stroke()
    for (const tuft of tufts) {
      if (tuft.gone === 0) continue
      ctx.strokeStyle = rgba(palette.spec, alpha * (1 - tuft.gone * 0.75))
      ctx.beginPath()
      pair(tuft, k)
      ctx.stroke()
    }
  }
}
