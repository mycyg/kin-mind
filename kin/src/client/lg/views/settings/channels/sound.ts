/* What a voice looks like: three threads of light that swing the way it sounds. */
import { rgba, type Brush } from '../../../art/index.js'

export interface Sound {
  /** How many swings there are across the picture: a high voice has many. */
  readonly swings: number
  readonly strength: number
  /** The breath in it. */
  readonly grain: number
  /** Milliseconds for one character. */
  readonly pace: number
}

const THREADS = [0, 1, 2]
const POINTS = 90
const AT_REST = 1.3

export function paintSound({ ctx, width, height, seconds, palette }: Brush, { swings, strength, grain }: Sound, speaking: boolean): void {
  const time = speaking ? seconds : AT_REST
  const energy = speaking ? .6 + .6 * Math.abs(Math.sin(seconds * 8.6)) : .8
  const light = ctx.createLinearGradient(0, 0, width, 0)
  light.addColorStop(0, rgba(palette.depth, .1))
  light.addColorStop(.3, rgba(palette.depth, 1))
  light.addColorStop(.68, rgba(palette.lum, 1))
  light.addColorStop(1, rgba(palette.spec, .2))
  ctx.strokeStyle = light
  ctx.lineCap = 'round'
  for (const thread of THREADS) {
    ctx.globalAlpha = 1 - thread * .3
    ctx.lineWidth = thread ? 1 : 1.75
    ctx.beginPath()
    for (let i = 0; i <= POINTS; i++) {
      const across = i / POINTS
      const swell = Math.sin(Math.PI * across) ** .9 * energy * (1 - thread * .24)
      const swing = Math.sin(across * swings * Math.PI * 2 + time * 5 + thread * .55) * strength + Math.sin(across * swings * 17 - time * 7.3 + thread) * grain
      ctx.lineTo(across * width, height / 2 + swing * swell * height * .44)
    }
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}
