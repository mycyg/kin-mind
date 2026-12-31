/* Window frost: feathered crystals that grow inwards from the pane's edges. Drawn once, used as a height map.
   The two canvas helpers at the top are shared with flora.ts. */
import type { EngineGL } from './types.js'

export type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

export interface Surface {
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: Context2D
}

/** A canvas nobody sees. Falls back to an ordinary one where OffscreenCanvas, or its 2D context, does not exist. */
export function makeSurface(w: number, h: number, readBack = false): Surface {
  const settings: CanvasRenderingContext2DSettings = { willReadFrequently: readBack }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d', settings)
    if (ctx) return { canvas, ctx }
  }
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', settings)
  if (!ctx) throw new Error('no 2D canvas')
  return { canvas, ctx }
}

/** Give the memory of a surface back now instead of when the collector comes by. */
export function freeSurface(s: Surface): void {
  s.canvas.width = 0
  s.canvas.height = 0
}

/** Draw a surface onto another of the same size, softened. Where canvas filters do not exist, going through a small copy does it. */
export function drawSoft(to: Context2D, from: Surface, px: number): void {
  const { width: w, height: h } = from.canvas
  if (px <= 0) {
    to.drawImage(from.canvas, 0, 0)
    return
  }
  if (typeof to.filter === 'string') {
    to.filter = `blur(${px}px)`
    to.drawImage(from.canvas, 0, 0)
    to.filter = 'none'
    return
  }
  const k = 1 / (1 + px)
  const small = makeSurface(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)))
  small.ctx.imageSmoothingQuality = 'high'
  small.ctx.drawImage(from.canvas, 0, 0, small.canvas.width, small.canvas.height)
  to.imageSmoothingEnabled = true
  to.drawImage(small.canvas, 0, 0, w, h)
  freeSurface(small)
}

export interface FrostPane {
  /** R, G: slope. B: height. A: how thick the frost lies around here. */
  readonly texture: WebGLTexture
  dispose(): void
}

const W = 1920
const H = 1200

export function createFrostPaneTexture(G: EngineGL): FrostPane {
  const { gl, rng } = G
  const r = rng(29)
  const sharp = makeSurface(W, H, true)
  const x = sharp.ctx
  x.fillStyle = '#000'
  x.fillRect(0, 0, W, H)
  x.lineCap = 'round'
  x.globalCompositeOperation = 'lighter'

  const line = (a: number, b: number, d: number, e: number, w: number, k: number): void => {
    x.strokeStyle = `rgba(255,255,255,${k})`
    x.lineWidth = w
    x.beginPath()
    x.moveTo(a, b)
    x.lineTo(d, e)
    x.stroke()
  }
  const feather = (px: number, py: number, ang: number, len: number, w: number, k: number, depth: number, bend: number): void => {
    const n = Math.max(4, Math.round(len / 5))
    let a = ang
    let X = px
    let Y = py
    for (let i = 0; i < n; i++) {
      const u = i / n
      const st = len / n
      a += bend / n + (r() - 0.5) * 0.025
      const X2 = X + Math.cos(a) * st
      const Y2 = Y + Math.sin(a) * st
      line(X, Y, X2, Y2, w * (1 - u * 0.8), k * (1 - u * 0.55))
      if (depth > 0 && u > 0.03) {
        const L = len * (depth === 2 ? 0.34 : 0.3) * Math.pow(Math.sin(Math.PI * Math.min(1, u * 0.86 + 0.12)), 0.8) * (0.65 + r() * 0.5)
        const open = 0.8 + r() * 0.16
        for (const s of [-1, 1]) if (r() > 0.1) feather(X2, Y2, a + s * open, L, w * 0.55, k * 0.72, depth - 1, -s * 0.32)
      }
      X = X2
      Y = Y2
    }
  }
  const edge = (u: number, side: number): [number, number, number] =>
    side === 0
      ? [u * W, -6, Math.PI / 2]
      : side === 1
        ? [u * W, H + 6, -Math.PI / 2]
        : side === 2
          ? [-6, u * H, 0]
          : [W + 6, u * H, Math.PI]
  const reach = (u: number): number => Math.pow(Math.abs(u - 0.5) * 2, 3.2)

  // a dense fine band hugging the edge, thick in the corners, then a few long ferns over it
  for (let i = 0; i < 1500; i++) {
    const side = i % 4
    const u = r() < 0.72 ? (r() < 0.5 ? Math.pow(r(), 1.7) * 0.34 : 1 - Math.pow(r(), 1.7) * 0.34) : r()
    const [px, py, a] = edge(u, side)
    const k = reach(u)
    feather(px, py, a + (r() - 0.5) * 1.7, 7 + 46 * k * r() + 9 * r(), 0.8, 0.2, 1, (r() - 0.5) * 1.6)
  }
  for (let i = 0; i < 66; i++) {
    const side = i % 4
    const u = r() < 0.5 ? r() * 0.16 : 1 - r() * 0.16
    const [px, py, a] = edge(u, side)
    const k = reach(u)
    feather(px, py, a + (r() - 0.5) * 1.25, 34 + 118 * k * (0.45 + 0.55 * r()), 1.05, 0.2, 2, (r() - 0.5) * 1.5)
  }

  const near = makeSurface(W, H, true)
  drawSoft(near.ctx, sharp, 1.1)
  const wide = makeSurface(W, H, true)
  drawSoft(wide.ctx, sharp, 34)
  const S = sharp.ctx.getImageData(0, 0, W, H).data
  const B = near.ctx.getImageData(0, 0, W, H).data
  const D = wide.ctx.getImageData(0, 0, W, H).data
  for (const s of [sharp, near, wide]) freeSurface(s)

  const out = new Uint8Array(W * H * 4)
  const height = (i: number, j: number): number =>
    B[((j < 0 ? 0 : j >= H ? H - 1 : j) * W + (i < 0 ? 0 : i >= W ? W - 1 : i)) * 4]!
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const o = (j * W + i) * 4
      const gx = height(i + 1, j) - height(i - 1, j)
      const gy = height(i, j + 1) - height(i, j - 1)
      out[o] = Math.max(0, Math.min(255, 128 + gx * 1.6))
      out[o + 1] = Math.max(0, Math.min(255, 128 - gy * 1.6))
      out[o + 2] = Math.min(255, S[o]! * 0.8 + B[o]! * 0.2 + D[o]! * 0.35)
      out[o + 3] = Math.min(255, D[o]! * 2.6 + B[o]! * 0.4)
    }
  }

  const texture = gl.createTexture()
  if (!texture) throw new Error('no texture')
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, out)
  gl.generateMipmap(gl.TEXTURE_2D)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE)
  return { texture, dispose: () => gl.deleteTexture(texture) }
}
