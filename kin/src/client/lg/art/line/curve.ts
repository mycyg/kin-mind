/* A soft line through points. It swings past them a little, as a hand would draw it, and never so far that it says something else. */
import { clamp } from '../canvas/tone.js'

export interface Point {
  readonly x: number
  readonly y: number
}

/** Where a steep way meets a flat one, how much of the steepness it carries on. At 0 it would never pass a point, and look bent. */
const SWING = 0.22

/** The height of the line at any x between the first and the last point. */
export function curveThrough(points: readonly Point[]): (x: number) => number {
  const n = points.length
  const first = points[0]
  const last = points[n - 1]
  if (!first || !last) return () => 0
  if (n === 1) return () => first.y

  const slopes: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const a = points[i]!
    const b = points[i + 1]!
    slopes.push((b.y - a.y) / Math.max(1e-6, b.x - a.x))
  }
  const tangents = points.map((point, i) => {
    const before = slopes[i - 1]
    const after = slopes[i]
    // at its ends the line comes from nowhere in particular
    if (before === undefined) return (after ?? 0) * 0.4
    if (after === undefined) return before * 0.4
    const wideBefore = point.x - points[i - 1]!.x
    const wideAfter = points[i + 1]!.x - point.x
    const through = (before * wideAfter + after * wideBefore) / Math.max(1e-6, wideBefore + wideAfter)
    const [gentle, steep] = [Math.abs(before), Math.abs(after)].sort((a, b) => a - b) as [number, number]
    const most = 3 * gentle + SWING * steep
    return clamp(through, -most, most) * (before * after > 0 ? 1 : 0.35)
  })
  return (x) => {
    if (x <= first.x) return first.y
    if (x >= last.x) return last.y
    let i = 0
    while (i < n - 2 && x > points[i + 1]!.x) i++
    const a = points[i]!
    const b = points[i + 1]!
    const wide = Math.max(1e-6, b.x - a.x)
    const t = (x - a.x) / wide
    const u = 1 - t
    return (
      a.y * (1 + 2 * t) * u * u +
      b.y * t * t * (3 - 2 * t) +
      tangents[i]! * wide * t * u * u -
      tangents[i + 1]! * wide * t * t * u
    )
  }
}
