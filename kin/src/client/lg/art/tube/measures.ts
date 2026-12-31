/* Where things are in the tube. The light leaves a little room at both ends, because the tube is round there. */
import { clamp } from '../canvas/tone.js'
import type { TubeParts } from './types.js'

/** All in minutes. LATEST is the last one something can be given. */
export const DAY = 1440
export const LATEST = DAY - 5

/** Below this width there is less room between the drops, and a finger instead of a pointer. */
const NARROW = 560
/** Shares of the tube's height: the room at its ends, the ground from above, and the free glass over the highest sun. */
const PAD = 0.21
const GROUND = 0.765
const CEILING = 0.1
/** The highest sun there is room for, in degrees. */
const HIGHEST = 73

export const minutesOf = (hour: number): number => Math.round(hour * 60)

export class Measures {
  width = 0
  height = 0
  pad = 0

  take({ root, glass }: TubeParts): void {
    this.width = root.clientWidth
    this.height = glass.clientHeight
    this.pad = Math.round(this.height * PAD)
    root.style.setProperty('--pad', `${this.pad}px`)
  }

  get narrow(): boolean {
    return this.width < NARROW
  }
  /** Minutes from one place a drop can lie at to the next. */
  get step(): number {
    return this.narrow ? 15 : 5
  }
  /** From midnight to midnight, in pixels. */
  get span(): number {
    return this.width - 2 * this.pad
  }
  get ground(): number {
    return this.height * GROUND
  }

  xOf(minutes: number): number {
    return this.pad + (minutes / DAY) * this.span
  }
  minuteAt(x: number): number {
    return clamp(((x - this.pad) / this.span) * DAY, 0, DAY - 1)
  }
  yOf(altitude: number): number {
    return this.ground - (altitude * (this.ground - this.height * CEILING)) / HIGHEST
  }
  inside(x: number): number {
    return clamp(x, this.pad, this.width - this.pad)
  }
  toStep(minutes: number): number {
    return clamp(Math.round(minutes / this.step) * this.step, 0, LATEST)
  }
}
