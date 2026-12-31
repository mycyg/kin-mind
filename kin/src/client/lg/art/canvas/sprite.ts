/* Small things that are painted once and stamped many times. */
import { makeSurface } from '../../engine/frost.js'
import type { Surface } from '../../engine/frost.js'
import type { Palette } from './pane.js'

export type SpriteContext = Surface['ctx']

/** One small picture. It is painted again only for other colours or another size. */
export class Sprite {
  private surface: Surface | null = null
  private palette: Palette | null = null

  /** `paint` gets a square whose middle is 0, 0 and whose half side is 1. */
  constructor(private readonly paint: (ctx: SpriteContext, palette: Palette) => void) {}

  /** `size` is the side in device pixels. */
  of(palette: Palette, size: number): CanvasImageSource {
    const side = Math.max(8, Math.ceil(size / 4) * 4)
    if (this.surface === null || this.surface.canvas.width !== side) {
      this.surface = makeSurface(side, side)
      this.palette = null
    }
    const { canvas, ctx } = this.surface
    if (this.palette === palette) return canvas
    this.palette = palette
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, side, side)
    ctx.setTransform(side / 2, 0, 0, side / 2, side / 2, side / 2)
    this.paint(ctx, palette)
    return canvas
  }
}
