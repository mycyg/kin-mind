/* Hour and angle on the ring. Midnight is below, noon above, the morning on the left. */
import type { BoxLike } from '../../engine/types.js'
import { TAU } from '../canvas/tone.js'

export interface HourMark {
  /** The hour of the day, 0..24. */
  readonly at: number
  /** Still to come: a hollow mark. */
  readonly open?: boolean | undefined
}

/** The bead's radius as a share of the painted square. */
export const BEAD = 0.285
/** In radii of the bead: the ring, and the marks that stand between glass and ring, where nothing of the season hangs. */
export const RING = 1.24
export const MARKS = 1.165

export const angleOfHour = (hour: number): number => (hour / 24) * TAU + Math.PI / 2

export const hourOfAngle = (angle: number): number => {
  const turn = (angle - Math.PI / 2) / TAU
  return (turn - Math.floor(turn)) * 24
}

/** The hour a pointer stands at. `box` is the ring's element, or anything else with the same middle. */
export function hourAtPoint(box: BoxLike, x: number, y: number): number {
  return hourOfAngle(Math.atan2(y - box.top - box.height / 2, x - box.left - box.width / 2))
}

/** The mark next to an hour, or null. `reach` is in hours, eleven minutes if left out. */
export function markNear<M extends HourMark>(marks: readonly M[], hour: number, reach = 11 / 60): M | null {
  let nearest: M | null = null
  let least = reach
  for (const mark of marks) {
    const away = Math.abs(mark.at - hour)
    if (away > least) continue
    least = away
    nearest = mark
  }
  return nearest
}

/** The mark under a pointer, or null. `box` is the painted square, `reach` is in pixels. */
export function markAtPoint<M extends HourMark>(box: BoxLike, marks: readonly M[], x: number, y: number, reach = 16): M | null {
  const middleX = box.left + box.width / 2
  const middleY = box.top + box.height / 2
  const radius = Math.min(box.width, box.height) * BEAD * MARKS
  let nearest: M | null = null
  let least = reach
  for (const mark of marks) {
    const angle = angleOfHour(mark.at)
    const away = Math.hypot(middleX + Math.cos(angle) * radius - x, middleY + Math.sin(angle) * radius - y)
    if (away > least) continue
    least = away
    nearest = mark
  }
  return nearest
}
