/* Small paintings of the settings: colours side by side, a drop of glass with one colour in it, and the sky under some weather. */
import { hex255, rgb255 } from '../../../engine/colour.js'
import { skyForAltitude } from '../../../engine/daylight.js'
import type { Vec3, WeatherSlug } from '../../../engine/types.js'
import { weatherOf } from '../../../engine/weather.js'
import { composeLook, sceneBaseLook } from '../../../engine/world.js'

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
const smooth = (from: number, to: number, value: number): number => {
  const t = clamp((value - from) / (to - from), 0, 1)
  return t * t * (3 - 2 * t)
}
const toLight = (value: number): number => {
  const v = value / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}
const toScreen = (light: number): number => 255 * (light <= 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055)
const lightOf = (hex: string): Vec3 => rgb255(hex).map(toLight) as Vec3

export const density = (): number => Math.min(2, globalThis.devicePixelRatio || 1)

/** Gives a canvas the pixels it needs for the size it has on the page. */
export function fitCanvas(canvas: HTMLCanvasElement): { readonly ctx: CanvasRenderingContext2D; readonly width: number; readonly height: number; readonly k: number } | null {
  const k = density()
  const width = Math.max(2, Math.round(canvas.clientWidth * k))
  const height = Math.max(2, Math.round(canvas.clientHeight * k))
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const ctx = canvas.getContext('2d')
  return ctx && { ctx, width, height, k }
}

/** A little light on the upper edge, as on any glass. */
export function gloss(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): void {
  const light = ctx.createLinearGradient(0, y, 0, y + height)
  light.addColorStop(0, 'rgb(255 255 255 / .26)')
  light.addColorStop(0.14, 'rgb(255 255 255 / .1)')
  light.addColorStop(0.5, 'rgb(255 255 255 / 0)')
  light.addColorStop(1, 'rgb(10 8 20 / .2)')
  ctx.fillStyle = light
  ctx.fillRect(x, y, width, height)
}

/** Colours side by side, softly. colourAt takes 0..1; `half` is half a lens, so that the colour under its middle is the colour one gets. */
export function paintRibbon(canvas: HTMLCanvasElement, half: number, colourAt: (t: number) => string, steps = 48): void {
  const sheet = fitCanvas(canvas)
  if (!sheet) return
  const { ctx, width, height, k } = sheet
  const colours = ctx.createLinearGradient(half * k, 0, width - half * k, 0)
  for (let i = 0; i <= steps; i++) colours.addColorStop(i / steps, colourAt(i / steps))
  ctx.fillStyle = colours
  ctx.fillRect(0, 0, width, height)
  gloss(ctx, 0, 0, width, height)
}

const GLASS = 1.42

/**
 * A small ball of glass with the light of one colour in it. Every pixel is a ray: in, across, out, and then it looks at a simple sky made of the two colours.
 * The sun stands behind it, so the light gathers on the other side, as in the large bead.
 */
export function paintDrop(canvas: HTMLCanvasElement, light: string, shade: string, sun: readonly [number, number] = [0.3, 0.2]): void {
  const size = Math.max(8, Math.round((canvas.clientWidth || 48) * density()))
  if (canvas.width !== size) canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const image = ctx.createImageData(size, size)
  const data = image.data
  const [A, B] = [lightOf(light), lightOf(shade)]
  const from = [clamp((sun[0] - 0.5) * 2.4, -0.8, 0.8), clamp((sun[1] - 0.62) * 1.7, -0.95, -0.25)] as const
  const far = Math.hypot(from[0], from[1], 0.85)
  const [sx, sy, sz] = [from[0] / far, from[1] / far, 0.85 / far]
  const flat = Math.hypot(sx, sy)
  const edge = 1.6 / size
  for (let row = 0, at = 0; row < size; row++) {
    for (let column = 0; column < size; column++, at += 4) {
      const u = ((column + 0.5) / size) * 2 - 1
      const v = ((row + 0.5) / size) * 2 - 1
      const r = Math.hypot(u, v)
      if (r > 1) continue
      const z = Math.sqrt(Math.max(0, 1 - r * r))
      const bent = 2 * (Math.asin(Math.min(1, r)) - Math.asin(r / GLASS))
      const inverse = r > 0.0001 ? 1 / r : 0
      const [ex, ey, ez] = [-Math.sin(bent) * u * inverse, -Math.sin(bent) * v * inverse, Math.cos(bent)]
      const up = smooth(-0.46, 0.62, -ey)
      const near = Math.max(0, ex * sx + ey * sy + ez * sz)
      const pool = near ** 34 * 1.1 + near ** 8 * 0.62
      const rim = smooth(0.7, 0.97, r)
      const shine = Math.max(0, (2 * z * u * sx + 2 * z * v * sy + (2 * z * z - 1) * 0.5) / Math.hypot(sx, sy, 0.5))
      const spark = smooth(0.945, 0.992, shine) * 0.92 + shine ** 18 * 0.14
      const mirror = 0.02 + 0.9 * (1 - z) ** 3.6
      const lit = Math.max(0, ((u * sx + v * sy) * inverse) / flat)
      for (let c = 0; c < 3; c++) {
        const own = A[c] ?? 0
        let seen = lerp((B[c] ?? 0) * 0.34, own * 0.8, up)
        seen = seen * (1 - 0.55 * rim) + own * pool * 1.1 + pool * 0.09
        seen = lerp(seen, 0.6 * own + 0.4, mirror * (0.22 + 0.78 * lit ** 1.5)) + spark
        data[at + c] = clamp(toScreen(seen), 0, 255)
      }
      data[at + 3] = 255 * smooth(1, 1 - edge * 1.6, r)
    }
  }
  ctx.putImageData(image, 0, 0)
}

/** Light as a film shows it. */
export const filmHex = (light: Vec3, exposure: number): string =>
  hex255(light.map((value) => {
    const x = Math.max(0, value * exposure * 1.35)
    return 255 * Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)) ** (1 / 2.2)
  }))

const white = (alpha: number): string => `rgb(255 255 255 / ${alpha.toFixed(2)})`
const flake = (x: number, y: number, size: number, alpha: number): string => `radial-gradient(circle at ${x}% ${y}%, ${white(alpha)} 0 ${size}%, transparent ${size + 5}%)`

/** The sky under some weather, as a small round window: for the menu, where it stands before the word. */
export function skyWindow(weather: WeatherSlug | null): HTMLElement {
  const look = composeLook(sceneBaseLook('autumn-1', 11, true), skyForAltitude(32), weather).look
  const { rain, snow, hail, bolt, cloud, fog, haze, dust, wind } = weatherOf(weather)
  const veil = fog + haze
  const layers: string[] = []
  if (bolt) layers.push('linear-gradient(112deg, transparent 45%, rgb(255 240 190) 47% 54%, transparent 56%)')
  if (hail) layers.push(flake(30, 62, 9, 0.95), flake(62, 78, 9, 0.95), flake(72, 44, 8, 0.9))
  if (snow) layers.push(flake(28, 40, 5 + 5 * snow, 0.95), flake(66, 32, 4 + 4 * snow, 0.9), flake(50, 66, 5 + 6 * snow, 0.95), flake(78, 68, 4 + 4 * snow, 0.85), flake(24, 78, 4 + 4 * snow, 0.85))
  if (rain) layers.push(`repeating-linear-gradient(${104 + 14 * wind}deg, ${white(0.5 + 0.4 * rain)} 0 1px, transparent 1.4px ${(6.4 - 3.6 * rain).toFixed(1)}px)`)
  if (veil || dust) layers.push(`linear-gradient(transparent 26%, ${white(0.26 + 0.3 * veil)} 34% 44%, transparent 52%, ${white(0.2 + 0.34 * veil)} 62% 72%, transparent 80%)`)
  if (cloud > 0.3 && !dust && !veil) layers.push(`radial-gradient(46% 30% at 40% 34%, ${white(0.8 - 0.4 * cloud)}, transparent)`, `radial-gradient(40% 26% at 68% 44%, ${white(0.7 - 0.4 * cloud)}, transparent)`)
  if (cloud < 0.5 && !dust && !veil && !snow) layers.push('radial-gradient(circle at 70% 28%, rgb(255 250 228) 0 15%, rgb(255 246 214 / .4) 22%, transparent 40%)')
  const node = document.createElement('i')
  node.className = 'sky-dot'
  node.style.background = [...layers, `linear-gradient(${filmHex(look.uZen, look.expo)}, ${filmHex(look.uHor, look.expo)})`].join(', ')
  return node
}
