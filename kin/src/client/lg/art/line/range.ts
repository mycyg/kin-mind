/* Which hours a line of the day covers, and which of them are written below it. */
import { clamp } from '../canvas/tone.js'

export interface LinePoint {
  /** The hour of the day, 0..24. */
  readonly at: number
  readonly value: number
  /** What there was to say then: 专注投入. */
  readonly label?: string | undefined
}

/** The fewest hours it covers, so that two moments close together do not look like a whole day. */
const LEAST_HOURS = 6
/** The room an hour needs in writing, in pixels. */
const HOUR_WIDTH = 52

/** Whole hours around the first and the last moment. */
export function hoursAround(points: readonly LinePoint[]): readonly [from: number, to: number] {
  const first = Math.floor(points[0]?.at ?? 0)
  const last = Math.ceil(points[points.length - 1]?.at ?? 24)
  const more = Math.max(0, LEAST_HOURS - (last - first)) / 2
  const from = clamp(first - Math.ceil(more), 0, 24 - LEAST_HOURS)
  return [from, Math.min(24, Math.max(last + Math.floor(more), from + LEAST_HOURS))]
}

/** As many as fit without crowding, five at most. */
export function hoursBelow(from: number, to: number, width: number): number[] {
  const fit = Math.min(5, Math.floor(width / HOUR_WIDTH))
  const step = [1, 2, 3, 6].find((hours) => (to - from) / hours <= fit) ?? 12
  return Array.from({ length: Math.ceil(24 / step) }, (_, i) => i * step).filter((hour) => hour > from && hour < to)
}
