/* Winter: a needle of frost grows for every quarter of an hour that has been lived. */
import { rgba } from '../canvas/tone.js'
import type { Rgb } from '../canvas/tone.js'
import { QUARTERS } from './circle.js'
import type { Circle, Ornament } from './circle.js'
import { angleOfHour } from './hours.js'

/** Where on a needle its twigs begin, and how long they are, as shares of it. */
const TWIGS: readonly (readonly [along: number, reach: number])[] = [
  [0.34, 0.36],
  [0.56, 0.28],
  [0.76, 0.18],
]
const SIXTY_DEGREES = Math.PI / 3
const SHADE: Rgb = [20, 38, 72]

interface Needles {
  readonly key: string
  readonly stems: Path2D
  readonly twigs: Path2D
}

const keyOf = ({ x, y, bead, now, lose }: Circle): string => [x * 2, y * 2, bead * 2, now * 2, lose * 200].map(Math.round).join()

function grow(c: Circle): Needles {
  const stems = new Path2D()
  const twigs = new Path2D()
  for (let i = 0; i < QUARTERS && i * 15 <= c.now; i++) {
    const angle = angleOfHour(i / 4)
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    const grown = Math.min(1, (c.now - i * 15) / 15 + 0.15)
    const length = c.bead * (0.075 + 0.035 * Math.abs(Math.sin(i * 2.4))) * grown * c.opened(i / QUARTERS)
    const x = c.x + cos * (c.ring + c.bead * 0.01)
    const y = c.y + sin * (c.ring + c.bead * 0.01)
    stems.moveTo(x, y)
    stems.lineTo(x + cos * length, y + sin * length)
    for (const [along, reach] of TWIGS) {
      const fromX = x + cos * length * along
      const fromY = y + sin * length * along
      for (const side of [-1, 1]) {
        const branch = angle + side * SIXTY_DEGREES
        twigs.moveTo(fromX, fromY)
        twigs.lineTo(fromX + Math.cos(branch) * length * reach, fromY + Math.sin(branch) * length * reach)
      }
    }
  }
  return { key: keyOf(c), stems, twigs }
}

export function createFrost(): Ornament {
  let needles: Needles | null = null
  return ({ ctx, palette }, c) => {
    if (needles?.key !== keyOf(c)) needles = grow(c)
    const { stems, twigs } = needles
    const draw = (colour: string, thick: number, thin: number): void => {
      ctx.strokeStyle = colour
      ctx.lineWidth = thick
      ctx.stroke(stems)
      ctx.lineWidth = thin
      ctx.stroke(twigs)
    }
    // their small shadow keeps them legible on snow and in mist
    ctx.save()
    ctx.translate(0.7, 0.9)
    draw(rgba(SHADE, 0.52), 1.3, 0.9)
    ctx.restore()
    draw(rgba(palette.spec, 0.88), 0.95, 0.65)
  }
}
