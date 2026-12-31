/* Summer: a drop for every half hour still to come, large ones for the hours. Each falls when its time is there. */
import type { Palette } from '../canvas/pane.js'
import { Sprite } from '../canvas/sprite.js'
import type { SpriteContext } from '../canvas/sprite.js'
import { TAU, mix, rgba } from '../canvas/tone.js'
import { HALVES } from './circle.js'
import type { Ornament } from './circle.js'
import { angleOfHour } from './hours.js'

/** Minutes a drop is still in sight after it has let go. */
const FALLS = 30

/** A hanging drop turns the wood upside down: it is dark above and holds the sky below. */
function paintDrop(ctx: SpriteContext, { void: shade, depth, lum, spec }: Palette): void {
  ctx.scale(2 / 3, 2 / 3)
  ctx.translate(0, 0.12)
  const outline = (): void => {
    ctx.beginPath()
    ctx.moveTo(0, -1.18)
    ctx.bezierCurveTo(0.34, -0.92, 0.93, -0.6, 0.93, 0.08)
    ctx.arc(0, 0.08, 0.93, 0, Math.PI)
    ctx.bezierCurveTo(-0.93, -0.6, -0.34, -0.92, 0, -1.18)
    ctx.closePath()
  }
  const around = ctx.createRadialGradient(0, 0.14, 0.6, 0, 0.14, 1.42)
  around.addColorStop(0, rgba(shade, 0.5))
  around.addColorStop(0.62, rgba(shade, 0.26))
  around.addColorStop(1, rgba(shade, 0))
  ctx.fillStyle = around
  ctx.fillRect(-1.5, -1.6, 3, 3.2)

  const inside = ctx.createLinearGradient(0, -1.1, 0, 1)
  inside.addColorStop(0, rgba(mix(shade, depth, 0.55), 0.8))
  inside.addColorStop(0.46, rgba(mix(depth, lum, 0.45), 0.62))
  inside.addColorStop(0.86, rgba(spec, 0.96))
  inside.addColorStop(1, rgba(lum, 0.92))
  outline()
  ctx.fillStyle = inside
  ctx.fill()

  // dark at the rim, where the light is bent away
  ctx.save()
  outline()
  ctx.clip()
  const rim = ctx.createRadialGradient(0, 0.02, 0.62, 0, 0.02, 1.02)
  rim.addColorStop(0, rgba(shade, 0))
  rim.addColorStop(1, rgba(shade, 0.58))
  ctx.fillStyle = rim
  ctx.fillRect(-1.2, -1.3, 2.4, 2.4)
  ctx.restore()

  outline()
  ctx.strokeStyle = rgba(spec, 0.62)
  ctx.lineWidth = 0.085
  ctx.stroke()
  ctx.fillStyle = rgba([255, 255, 255], 0.97)
  ctx.beginPath()
  ctx.ellipse(-0.36, -0.3, 0.17, 0.27, 0.5, 0, TAU)
  ctx.fill()
}

export function createRaindrops(): Ornament {
  const drop = new Sprite(paintDrop)
  return ({ ctx, palette, density }, c) => {
    const picture = drop.of(palette, c.bead * 0.045 * 3 * density)
    const out = c.ring + c.bead * 0.068
    for (let i = 0; i < HALVES; i++) {
      const ahead = i * 30 - c.now
      if (ahead < -FALLS) continue
      const gone = Math.max(0, -ahead) / FALLS
      const radius = c.bead * (i % 2 ? 0.025 : 0.041) * (0.92 + 0.16 * Math.abs(Math.sin(i * 1.7))) * c.opened(i / HALVES)
      if (radius < 0.5) continue
      const angle = angleOfHour(i / 2)
      const x = c.x + Math.cos(angle) * out
      const y = c.y + Math.sin(angle) * out + gone * gone * c.bead * 0.9
      const half = radius * 1.5
      ctx.globalAlpha = 1 - gone * 0.6
      ctx.drawImage(picture, x - half, y - half * 1.08, half * 2, half * 2)
    }
    ctx.globalAlpha = 1
  }
}
