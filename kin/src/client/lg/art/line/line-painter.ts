/* One line of light through the moments of a day, with an eye that reads them. */
import type { Brush, EaselHandle } from '../canvas/easel.js'
import { Field } from '../canvas/field.js'
import type { Palette } from '../canvas/pane.js'
import { Spring } from '../canvas/spring.js'
import { clamp, dot, glow, mix, rgba } from '../canvas/tone.js'
import { curveThrough } from './curve.js'
import type { Point } from './curve.js'
import { hoursBelow } from './range.js'
import type { LinePoint } from './range.js'

/** What the line is drawn from. */
export interface Drawn {
  readonly points: readonly LinePoint[]
  /** The lowest and the highest a value can be. */
  readonly low: number
  readonly high: number
  /** The hours at its two ends. */
  readonly from: number
  readonly to: number
}

const HAND = { stiffness: 430, damping: 37 }
const FADE = { stiffness: 220, damping: 30 }
/** Pixels between the line and the edges of its canvas. */
export const SIDE = 14
const ABOVE = 16
const BELOW = 18
/** The ground, on which the hours stand, from below. */
const GROUND = 8
/** A quiet day looks quiet: the line is never stretched over less than this share of what a value can be. */
const LEAST_SPAN = 0.36
/** How far down the light under the line reaches, and how far it stays away from its ends and from the ground. */
const GATHERS = 54
const SOFT_ENDS = 60
const SOFT_GROUND = 26
/** The line and the light around it. */
const GLOW: readonly (readonly [width: number, alpha: number])[] = [
  [17, 0.035],
  [12, 0.05],
  [8, 0.08],
  [4.5, 0.16],
  [2, 1],
]

export class LinePainter {
  /** Where the eye stands, in pixels. */
  readonly eye = new Spring({ value: 0, ...HAND, rest: 0.2 })
  /** 1 while somebody reads. */
  private readonly open = new Spring({ value: 0, ...FADE, rest: 0.004 })
  private readonly under = new Field(96, 26)
  private easel: EaselHandle | null = null
  private onWidth: ((width: number) => void) | null = null
  private drawn: Drawn = { points: [], low: 0, high: 100, from: 0, to: 24 }
  private width = 0
  private places: readonly Point[] = []

  attach(easel: EaselHandle | null, onWidth: (width: number) => void): () => void {
    this.easel = easel
    this.onWidth = onWidth
    const stops = [this.eye, this.open].map((spring) => spring.subscribe(() => easel?.repaint()))
    return () => {
      for (const stop of stops) stop()
      this.eye.stop()
      this.open.stop()
    }
  }

  show(drawn: Drawn): void {
    this.drawn = drawn
    this.width = 0
    this.easel?.repaint()
  }

  /** The moment nearest to a pointer. */
  nearest(x: number): number {
    const away = this.places.map((place) => Math.abs(place.x - x))
    return Math.max(0, away.indexOf(Math.min(...away)))
  }
  read(index: number): void {
    const place = this.places[index]
    if (!place) return
    const quiet = this.easel?.quiet ?? true
    this.eye.go(place.x, quiet || this.open.target === 0)
    this.open.go(1, quiet)
  }
  close(): void {
    this.open.go(0, this.easel?.quiet ?? true)
  }

  readonly paint = (brush: Brush): void => {
    const { ctx, width, height, palette } = brush
    if (this.width !== width) this.lay(width, height)
    const ground = height - GROUND
    this.paintHours(ctx, palette, width, ground)
    const last = this.places[this.places.length - 1]
    if (!last) return
    const heightAt = curveThrough(this.places)
    if (this.places.length > 1) this.paintLine(brush, heightAt, ground)

    // every moment that has something to say is a bead on it, the last one shines
    ctx.fillStyle = rgba(palette.spec, 0.95)
    for (const { x, y } of this.places.slice(0, -1)) {
      dot(ctx, x, y, 2)
      ctx.fill()
    }
    const open = clamp(this.open.value, 0, 1)
    glow(ctx, last.x, last.y, 15, palette.spec, 0.8 - open * 0.4)
    ctx.fillStyle = rgba(palette.spec, 1)
    dot(ctx, last.x, last.y, 3.4)
    ctx.fill()
    if (open > 0) this.paintEye(ctx, palette, heightAt, ground, open)
  }

  private lay(width: number, height: number): void {
    this.width = width
    this.onWidth?.(width)
    const { points, low, high } = this.drawn
    const values = points.map((point) => point.value)
    const least = Math.min(...values)
    const most = Math.max(...values)
    const span = Math.max((high - low) * LEAST_SPAN, most - least)
    const middle = clamp((least + most) / 2, low + span / 2, high - span / 2)
    this.places = points.map(({ at, value }) => ({
      x: this.xOf(at, width),
      y: height - BELOW - ((value - middle) / span + 0.5) * (height - ABOVE - BELOW),
    }))
  }

  private xOf(hour: number, width: number): number {
    const { from, to } = this.drawn
    return SIDE + ((hour - from) / Math.max(0.01, to - from)) * (width - 2 * SIDE)
  }

  private paintHours(ctx: CanvasRenderingContext2D, { spec }: Palette, width: number, ground: number): void {
    const { from, to } = this.drawn
    const written = new Set(hoursBelow(from, to, width))
    ctx.strokeStyle = rgba(spec, 0.2)
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let hour = Math.ceil(from); hour <= to; hour++) {
      const x = this.xOf(hour, width)
      ctx.moveTo(x, ground)
      ctx.lineTo(x, ground + (written.has(hour) ? 7 : 3))
    }
    ctx.stroke()
  }

  private paintLine({ ctx, height, palette: { depth, lum, spec } }: Brush, heightAt: (x: number) => number, ground: number): void {
    const from = this.places[0]?.x ?? 0
    const to = this.places[this.places.length - 1]?.x ?? 0
    const long = to - from

    const soft = Math.min(0.3, SOFT_ENDS / long)
    this.under.lay(
      (u, v) => {
        const below = (v * height - heightAt(from + u * long)) / GATHERS
        const near = below < 0 ? below * 5 : below * 1.4
        return Math.exp(-near * near) * clamp(Math.min(u, 1 - u) / soft, 0, 1) * clamp((ground - v * height) / SOFT_GROUND, 0, 1)
      },
      lum,
      lum,
      0,
      0.3,
    )
    this.under.draw(ctx, from, 0, long, height)

    const along = ctx.createLinearGradient(from, 0, to, 0)
    along.addColorStop(0, rgba(mix(depth, lum, 0.3), 0.5))
    along.addColorStop(0.55, rgba(lum, 1))
    along.addColorStop(1, rgba(spec, 1))
    ctx.beginPath()
    for (let x = from; x < to; x += 3) ctx.lineTo(x, heightAt(x))
    ctx.lineTo(to, heightAt(to))
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = along
    ctx.globalCompositeOperation = 'lighter'
    for (const [wide, alpha] of GLOW) {
      ctx.lineWidth = wide
      ctx.globalAlpha = alpha
      ctx.stroke()
    }
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
  }

  private paintEye(ctx: CanvasRenderingContext2D, { lum, spec, void: shade }: Palette, heightAt: (x: number) => number, ground: number, open: number): void {
    const x = this.eye.value
    const y = heightAt(x)
    const hair = ctx.createLinearGradient(0, 0, 0, ground)
    hair.addColorStop(0, rgba(spec, 0.75 * open))
    hair.addColorStop(1, rgba(spec, 0.12 * open))
    ctx.strokeStyle = hair
    ctx.lineWidth = 1.25
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, ground)
    ctx.stroke()
    glow(ctx, x, y, 18, lum, 0.9 * open)
    for (const [colour, alpha, radius] of [
      [shade, 0.35, 5.2],
      [spec, 1, 4.2],
    ] as const) {
      ctx.fillStyle = rgba(colour, alpha * open)
      dot(ctx, x, y, radius)
      ctx.fill()
    }
  }
}
