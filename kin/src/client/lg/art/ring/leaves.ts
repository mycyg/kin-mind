/* Autumn: a ginkgo leaf for every half hour still to come. It turns as it falls. */
import type { Palette } from '../canvas/pane.js'
import { Sprite } from '../canvas/sprite.js'
import type { SpriteContext } from '../canvas/sprite.js'
import { mix, rgba } from '../canvas/tone.js'
import { HALVES } from './circle.js'
import type { Ornament } from './circle.js'
import { angleOfHour } from './hours.js'

/** Minutes a leaf is still in sight after it has let go. */
const FALLS = 45
/** No two edges are alike, but four are enough for nobody to notice. */
const EDGES = [0, 2, 4.4, 6.1]

/** The stem ends in the middle of the square, the leaf fans upwards. */
const leafPainter =
  (edge: number) =>
  (ctx: SpriteContext, { depth, lum, spec }: Palette): void => {
    const fan = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
    fan.addColorStop(0, rgba(mix(depth, lum, 0.35), 0.95))
    fan.addColorStop(0.55, rgba(lum, 0.96))
    fan.addColorStop(1, rgba(mix(lum, spec, 0.45), 0.98))
    ctx.fillStyle = fan
    ctx.beginPath()
    ctx.moveTo(0, 0)
    for (let i = 0; i <= 16; i++) {
      const u = i / 8 - 1
      const reach = 0.8 + 0.028 * Math.sin(u * 15 + edge) - 0.2 * Math.exp(-u * u * 80)
      ctx.lineTo(Math.sin(u * 1.06) * reach, -Math.cos(u * 1.06) * reach - 0.16)
    }
    ctx.closePath()
    ctx.fill()
    ctx.strokeStyle = rgba(depth, 0.55)
    ctx.lineWidth = 0.03
    ctx.beginPath()
    for (let vein = -2; vein <= 2; vein++) {
      ctx.moveTo(0, -0.05)
      ctx.lineTo(Math.sin(vein * 0.36) * 0.72, -Math.cos(vein * 0.36) * 0.84)
    }
    ctx.stroke()
  }

export function createLeaves(): Ornament {
  const leaves = EDGES.map((edge) => new Sprite(leafPainter(edge)))
  return ({ ctx, palette, density, seconds }, c) => {
    const full = c.bead * 0.108
    const out = c.ring + c.bead * 0.035
    for (let i = 0; i < HALVES; i++) {
      const ahead = i * 30 - c.now
      if (ahead < -FALLS) continue
      const gone = Math.max(0, -ahead) / FALLS
      const size = full * c.opened(i / HALVES)
      const picture = leaves[i % leaves.length]?.of(palette, full * 2 * density)
      if (size < 0.4 || !picture) continue
      const angle = angleOfHour(i / 2) + Math.sin(seconds * 0.8 + i) * 0.006
      ctx.save()
      ctx.translate(c.x + Math.cos(angle) * out + gone * c.bead * 0.3, c.y + Math.sin(angle) * out + gone * c.bead * 0.62)
      ctx.rotate(angle + Math.PI / 2 + gone * 2.2 + Math.sin(seconds + i * 2) * 0.05)
      ctx.scale(1 - gone * 0.35, 1)
      ctx.globalAlpha = 1 - gone * 0.55
      ctx.drawImage(picture, -size, -size, size * 2, size * 2)
      ctx.restore()
    }
  }
}
