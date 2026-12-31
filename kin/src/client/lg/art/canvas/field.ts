/* Light without an edge: worked out on a very small field and drawn large. */
import { makeSurface } from '../../engine/frost.js'
import type { Surface } from '../../engine/frost.js'
import { lerp } from './tone.js'
import type { Rgb } from './tone.js'

export class Field {
  private surface: Surface | null = null
  private pixels: ImageData | null = null

  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {}

  /** `light` says for every place, both 0..1, how bright it is, 0..1. The colours go from dim to bright, and so does the alpha. */
  lay(light: (u: number, v: number) => number, dim: Rgb, bright: Rgb, least: number, most: number): void {
    const { columns, rows } = this
    const surface = (this.surface ??= makeSurface(columns, rows, true))
    const pixels = (this.pixels ??= surface.ctx.createImageData(columns, rows))
    const { data } = pixels
    let at = 0
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < columns; i++) {
        const q = light(i / (columns - 1), j / (rows - 1))
        data[at++] = lerp(dim[0], bright[0], q)
        data[at++] = lerp(dim[1], bright[1], q)
        data[at++] = lerp(dim[2], bright[2], q)
        data[at++] = 255 * lerp(least, most, q)
      }
    }
    surface.ctx.putImageData(pixels, 0, 0)
  }

  draw(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): void {
    if (!this.surface) return
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    // half a cell is left out all around: at the very rim there is nothing to blend with
    ctx.drawImage(this.surface.canvas, 0.5, 0.5, this.columns - 1, this.rows - 1, x, y, width, height)
  }
}
