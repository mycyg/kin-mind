/* The day as a ring around the bead: a tick for every quarter of an hour, what the season hangs on it, what she has done and
   what is still to come, and the light of now. */
import type { SeasonName } from '../../engine/types.js'
import type { Brush } from '../canvas/easel.js'
import { clamp, dot, glow, mix, rgba, smooth } from '../canvas/tone.js'
import { QUARTERS } from './circle.js'
import type { Circle, Ornament } from './circle.js'
import { createFrost } from './frost.js'
import { BEAD, MARKS, RING, angleOfHour } from './hours.js'
import type { HourMark } from './hours.js'
import { createLeaves } from './leaves.js'
import { createRaindrops } from './raindrops.js'
import { createTufts } from './tufts.js'

export interface RingPicture {
  /** The hour the light stands at. */
  hour: number
  season: SeasonName
  /** 0: everything is in its place. 1: the marks have closed, because one looks at another place. */
  lose: number
  marks: readonly HourMark[]
}

const ORNAMENTS: Readonly<Record<SeasonName, () => Ornament>> = {
  spring: createTufts,
  summer: createRaindrops,
  autumn: createLeaves,
  winter: createFrost,
}

/** How many minutes the way the light has come stays lit. */
const TRAIL = 330
/** So many minutes from a mark, the light is at it. */
const AT_A_MARK = 12

function paintTicks({ ctx, palette: { spec, lum, void: shade } }: Brush, c: Circle): void {
  const isWhole = (index: number): boolean => index % 4 === 0
  const tick = (index: number): void => {
    const angle = angleOfHour(index / 4)
    const end = c.ring + c.bead * (isWhole(index) ? 0.052 : 0.026)
    ctx.moveTo(c.x + Math.cos(angle) * c.ring, c.y + Math.sin(angle) * c.ring)
    ctx.lineTo(c.x + Math.cos(angle) * end, c.y + Math.sin(angle) * end)
  }
  const litness = (index: number): number => {
    const since = (c.now - index * 15 + 1440) % 1440
    return since < TRAIL ? 1 - since / TRAIL : 0
  }
  const all = Array.from({ length: QUARTERS }, (_, index) => index)

  for (const whole of [false, true]) {
    ctx.beginPath()
    for (const index of all) if (isWhole(index) === whole && litness(index) === 0) tick(index)
    ctx.strokeStyle = rgba(spec, whole ? 0.24 : 0.16)
    ctx.lineWidth = whole ? 1.4 : 1
    ctx.stroke()
  }
  for (const index of all) {
    const lit = litness(index)
    if (lit === 0) continue
    const whole = isWhole(index)
    ctx.beginPath()
    tick(index)
    // a breath of shade, or the brightest hours could not be told from a bright sky
    ctx.translate(0.6, 0.8)
    ctx.strokeStyle = rgba(shade, 0.34 * lit)
    ctx.lineWidth = whole ? 1.8 : 1.4
    ctx.stroke()
    ctx.translate(-0.6, -0.8)
    ctx.strokeStyle = rgba(mix(spec, lum, 0.4), 0.16 + lit * 0.72 + (whole ? 0.08 : 0))
    ctx.lineWidth = whole ? 1.4 : 1
    ctx.stroke()
  }
}

function paintMarks({ ctx, palette: { spec, lum, void: shade } }: Brush, c: Circle, marks: readonly HourMark[]): void {
  for (const mark of marks) {
    if (!Number.isFinite(mark.at)) continue
    const angle = angleOfHour(mark.at)
    const x = c.x + Math.cos(angle) * c.bead * MARKS
    const y = c.y + Math.sin(angle) * c.bead * MARKS
    const near = Math.abs(mark.at * 60 - c.now) < AT_A_MARK
    const radius = near ? 3.9 : 2.7
    glow(ctx, x, y + 0.8, radius * 2.6, shade, 0.46)
    if (near) glow(ctx, x, y, radius * 4, lum, 0.7)
    dot(ctx, x, y, radius)
    if (mark.open) {
      ctx.strokeStyle = rgba(spec, near ? 1 : 0.9)
      ctx.lineWidth = 1.3
      ctx.stroke()
    } else {
      ctx.fillStyle = rgba(near ? spec : mix(lum, spec, 0.5), 1)
      ctx.fill()
    }
  }
}

function paintNow({ ctx, palette: { spec, lum }, pane }: Brush, c: Circle): void {
  const angle = angleOfHour(c.now / 60)
  const out = c.ring + c.bead * 0.02
  const x = c.x + Math.cos(angle) * out
  const y = c.y + Math.sin(angle) * out
  glow(ctx, x, y, c.bead * 0.15, lum, pane.frozen ? 0.26 : 0.85)
  ctx.fillStyle = rgba(spec, 1)
  dot(ctx, x, y, Math.max(2.6, c.bead * 0.021))
  ctx.fill()
}

/** One ring. It keeps the little pictures it is made of. */
export function createRing(): (brush: Brush, picture: RingPicture) => void {
  const made = new Map<SeasonName, Ornament>()
  const ornamentOf = (season: SeasonName): Ornament => {
    const known = made.get(season)
    if (known) return known
    const fresh = ORNAMENTS[season]()
    made.set(season, fresh)
    return fresh
  }
  return (brush, { hour, season, lose, marks }) => {
    const { ctx, width, height } = brush
    const bead = Math.min(width, height) * BEAD
    const circle: Circle = {
      x: width / 2,
      y: height / 2,
      bead,
      ring: bead * RING,
      now: clamp(hour, 0, 24) * 60,
      lose,
      opened: (share) => (lose === 0 ? 1 : smooth(clamp(1.7 * (1 - lose) - 0.7 * share, 0, 1))),
    }
    ctx.lineCap = 'round'
    paintTicks(brush, circle)
    ornamentOf(season)(brush, circle)
    paintMarks(brush, circle, marks)
    paintNow(brush, circle)
  }
}

/** Tufts and leaves stir a little. Drops and frost are still, and so is the loop. */
export const ringPace = (season: SeasonName): number => (season === 'spring' || season === 'autumn' ? 20 : 0)
