import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { FILL, useEasel } from './canvas/Painted.js'
import type { Brush } from './canvas/easel.js'
import { Spring } from './canvas/spring.js'
import { TAU, clamp, dot, glow, rgba } from './canvas/tone.js'

const TOP = -Math.PI / 2
const TICKS = 60
const RUN = { stiffness: 90, damping: 19 }
const WHITE = [255, 255, 255] as const

function paintDial({ ctx, width, height, palette: { spec, lum, depth } }: Brush, part: number): void {
  const size = Math.min(width, height)
  const x = width / 2
  const y = height / 2
  const radius = size * 0.37
  const tick = (index: number): void => {
    const angle = (index / TICKS) * TAU + TOP
    const outer = size * (index % 5 ? 0.452 : 0.468)
    ctx.moveTo(x + Math.cos(angle) * size * 0.435, y + Math.sin(angle) * size * 0.435)
    ctx.lineTo(x + Math.cos(angle) * outer, y + Math.sin(angle) * outer)
  }
  ctx.lineCap = 'round'
  ctx.lineWidth = 1
  for (const lit of [true, false]) {
    ctx.beginPath()
    for (let i = 0; i < TICKS; i++) if (i / TICKS <= part === lit) tick(i)
    ctx.strokeStyle = rgba(spec, lit ? 0.62 : 0.2)
    ctx.stroke()
  }

  ctx.strokeStyle = rgba(spec, 0.1)
  ctx.lineWidth = 2
  dot(ctx, x, y, radius)
  ctx.stroke()
  if (part <= 0) return

  const end = TOP + part * TAU
  const headX = x + Math.cos(end) * radius
  const headY = y + Math.sin(end) * radius
  const light = ctx.createLinearGradient(0, y - radius, 0, y + radius)
  light.addColorStop(0, rgba(spec, 1))
  light.addColorStop(0.5, rgba(lum, 1))
  light.addColorStop(1, rgba(depth, 1))
  ctx.globalCompositeOperation = 'lighter'
  ctx.strokeStyle = light
  ctx.beginPath()
  ctx.arc(x, y, radius, TOP, end)
  for (const [wide, alpha] of [
    [14, 0.1],
    [7, 0.2],
    [2.4, 1],
  ] as const) {
    ctx.lineWidth = wide
    ctx.globalAlpha = alpha
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  glow(ctx, headX, headY, 17, spec, 0.8)
  ctx.fillStyle = rgba(WHITE, 1)
  dot(ctx, headX, headY, 3.6)
  ctx.fill()
}

export interface CountDialProps {
  /** How much is left, 0..1. The light stands at the end of it. */
  readonly part: number
  /** What stands in the middle: the number, and its unit in a `<small>`. */
  readonly children?: ReactNode
}

/** A ring with one light that runs around it. It hangs in the glass of its card and has no ground of its own. */
export function CountDial({ part, children }: CountDialProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [light] = useState(() => new Spring({ value: clamp(part, 0, 1), ...RUN, rest: 0.0008 }))
  const [paint] = useState(() => (brush: Brush) => paintDial(brush, clamp(light.value, 0, 1)))
  const easel = useEasel(canvas, { paint, fps: 0 })
  useLayoutEffect(() => {
    const stop = light.subscribe(() => easel.current?.repaint())
    return () => {
      stop()
      light.stop()
    }
  }, [light, easel])
  useLayoutEffect(() => light.go(clamp(part, 0, 1), easel.current?.quiet ?? true), [light, easel, part])
  return (
    <div className="dial">
      <canvas ref={canvas} data-scene="dial" style={FILL} aria-hidden="true" />
      {children}
    </div>
  )
}
