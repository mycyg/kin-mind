import type { Brush } from '../canvas/easel.js'

/** One round of the ring, measured. */
export interface Circle {
  readonly x: number
  readonly y: number
  /** The bead's radius. */
  readonly bead: number
  /** The ring's radius. */
  readonly ring: number
  /** The minute the light stands at. */
  readonly now: number
  /** 0: everything is in its place. 1: the marks have closed. */
  readonly lose: number
  /** How far a mark has opened, by its share of the day. They close one after the other, midnight first. */
  readonly opened: (share: number) => number
}

/** Paints what hangs on the ring in one season. It may keep what it need not paint anew each time. */
export type Ornament = (brush: Brush, circle: Circle) => void

export const QUARTERS = 96
export const HALVES = 48
