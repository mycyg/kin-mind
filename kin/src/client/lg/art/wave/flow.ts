/* One long soft light that flows by, for what is going on without anybody knowing how far it is. */
import type { Brush } from '../canvas/easel.js'
import { Field } from '../canvas/field.js'
import type { Palette } from '../canvas/pane.js'
import { TAU, brightness, clamp, lerp, mix, rgba } from '../canvas/tone.js'

/** How wide the light is, as a share of the tube's height. */
const WIDE = 0.4
/** How strong it is beside the light and in its middle. */
const LEAST = 0.2
const MOST = 0.68
const LINES = 4
const STOPS = 24

/** Where it lies in the tube, from the top. */
const lieAt = (u: number, t: number): number => 0.52 + 0.19 * Math.sin(u * 3.6 + t * 0.42) * (0.7 + 0.3 * Math.sin(u * 2.1 - t * 0.21 + 1.1))

/** Its brighter stretch is as long as the tube and passes slowly. Some of it is always in sight, wherever it comes to rest. */
const swellAt = (u: number, t: number): number => 0.6 + 0.3 * Math.sin(TAU * (u * 0.84 - t * 0.065)) + 0.1 * Math.sin(TAU * (u * 1.37 + t * 0.027) + 1.7)

/** How strong the light is in the middle of one column. */
export function flowStrengthAt({ lum }: Palette, u: number, t: number): number {
  const swell = clamp(swellAt(u, t), 0, 1)
  return brightness(lum) * swell * lerp(LEAST, MOST, swell)
}

export class Flow {
  private readonly field = new Field(72, 14)

  /** The light. Its lines are laid on it afterwards. */
  paint({ ctx, width, height, palette: { depth, lum } }: Brush, t: number, light: number): void {
    this.field.lay(
      (u, v) => {
        const away = (v - lieAt(u, t)) / WIDE
        return Math.exp(-away * away) * swellAt(u, t)
      },
      mix(depth, lum, 0.24),
      lum,
      LEAST,
      MOST,
    )
    ctx.globalAlpha = light
    this.field.draw(ctx, 0, 0, width, height)
    ctx.globalAlpha = 1
  }

  /** The lines that follow a crest, lying down. The first of them shines. */
  paintLines({ ctx, width, height, palette: { spec } }: Brush, t: number, lightAt: (u: number) => number): void {
    const along = ctx.createLinearGradient(0, 0, width, 0)
    for (let i = 0; i <= STOPS; i++) along.addColorStop(i / STOPS, rgba(spec, swellAt(i / STOPS, t) ** 2 * lightAt(i / STOPS)))
    ctx.strokeStyle = along
    for (let line = 0; line < LINES; line++) {
      ctx.beginPath()
      for (let i = 0; i <= 40; i++) {
        const u = i / 40
        ctx.lineTo(u * width, height * (lieAt(u, t - line * 0.55) + (line - 1) * 0.085))
      }
      if (line === 0) {
        ctx.globalAlpha = 0.12
        ctx.lineWidth = 7
        ctx.stroke()
      }
      ctx.globalAlpha = line === 0 ? 0.72 : 0.46 - line * 0.1
      ctx.lineWidth = 1
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }
}
