/* Colour and measure for a brush. */

/** Red, green and blue, 0..255. */
export type Rgb = readonly [red: number, green: number, blue: number]

export const TAU = Math.PI * 2

export const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
export const smooth = (t: number): number => t * t * (3 - 2 * t)

export const mix = (a: Rgb, b: Rgb, t: number): Rgb => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]

const linear = (channel: number): number => (channel / 255) ** 2.2
/** How bright a colour is to the eye, 0..1. */
export const brightness = ([red, green, blue]: Rgb): number => 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)

export const rgba = (colour: Rgb, alpha: number): string =>
  `rgba(${Math.round(colour[0])},${Math.round(colour[1])},${Math.round(colour[2])},${clamp(alpha, 0, 1).toFixed(3)})`

/** A round light without an edge. */
export function glow(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, colour: Rgb, alpha: number): void {
  const light = ctx.createRadialGradient(x, y, 0, x, y, radius)
  light.addColorStop(0, rgba(colour, alpha))
  light.addColorStop(0.45, rgba(colour, alpha * 0.4))
  light.addColorStop(1, rgba(colour, 0))
  ctx.fillStyle = light
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
}

export function dot(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, TAU)
}
