import { useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { SeasonName } from '../../engine/types.js'
import { FILL, useEasel } from '../canvas/Painted.js'
import { addMover, dropMover } from '../canvas/easel.js'
import type { Brush, EaselHandle, Mover } from '../canvas/easel.js'
import { Spring } from '../canvas/spring.js'
import { smooth } from '../canvas/tone.js'
import type { HourMark } from './hours.js'
import { createRing, ringPace } from './ring.js'
import type { RingPicture } from './ring.js'

/** Close by it keeps up with the hand; to a far hour the light runs in a quarter of a second. Both in hours. */
const NEAR = { stiffness: 1300, damping: 70 }
const FAR = { stiffness: 230, damping: 29 }
const FAR_AWAY = 40 / 60

/** Seconds in which the marks close and open again. The world outside goes out of focus and comes back in the same time. */
const CLOSING = 0.38
const OPENING = 0.82

/** Keeps the picture of one ring on its way to what it should show. */
class RingKeeper implements Mover {
  readonly hour = new Spring({ value: 0, ...NEAR, rest: 0.004 })
  private readonly picture: RingPicture = { hour: 0, season: 'winter', lose: 0, marks: [] }
  private readonly ring = createRing()
  private easel: EaselHandle | null = null
  private season: SeasonName = 'winter'
  private held: number | undefined
  /** 0 open, 1 closed, on a straight line. */
  private closed = 0
  private begun = false

  readonly paint = (brush: Brush): void => {
    this.picture.hour = this.hour.value
    this.ring(brush, this.picture)
  }

  readonly pace = (): number => ringPace(this.picture.season)

  attach(easel: EaselHandle | null): () => void {
    this.easel = easel
    const stopHour = this.hour.subscribe(() => easel?.repaint())
    const stopPane = easel?.pane.subscribe(() => this.turn())
    return () => {
      stopHour()
      stopPane?.()
      this.hour.stop()
      dropMover(this)
    }
  }

  show(hour: number, marks: readonly HourMark[], season: SeasonName, lose: number | undefined): void {
    const quiet = this.easel?.quiet ?? true
    if (!this.begun) {
      this.begun = true
      this.hour.jump(hour)
      this.picture.season = season
    } else this.hour.go(hour, quiet, Math.abs(hour - this.hour.value) > FAR_AWAY ? FAR : NEAR)
    this.season = season
    this.held = lose
    if (this.picture.marks !== marks) {
      this.picture.marks = marks
      this.easel?.repaint()
    }
    this.turn()
  }

  private get shouldClose(): boolean {
    return this.season !== this.picture.season || (this.easel?.pane.turning ?? false)
  }

  /** The old season closes, and only when nothing of it is left the new one grows. */
  private turn(): void {
    if (this.held !== undefined || (this.easel?.quiet ?? true)) {
      dropMover(this)
      const lose = this.held ?? 0
      if (this.picture.season === this.season && this.picture.lose === lose) return
      this.picture.season = this.season
      this.picture.lose = lose
      this.closed = lose
      this.easel?.repaint()
    } else if (this.shouldClose || this.closed > 0) addMover(this)
  }

  step(seconds: number): boolean {
    if (this.shouldClose) {
      this.closed = Math.min(1, this.closed + seconds / CLOSING)
      this.picture.lose = smooth(this.closed)
      if (this.closed === 1 && !this.easel?.pane.turning) this.picture.season = this.season
    } else {
      this.closed = Math.max(0, this.closed - seconds / OPENING)
      const open = 1 - this.closed
      this.picture.lose = 1 - Math.sqrt(open) * (1.5 - 0.5 * open)
    }
    this.easel?.repaint()
    // closed, it waits for the new place; the pane tells when that has come
    const waiting = this.closed === 1 && (this.easel?.pane.turning ?? false)
    return waiting || (this.closed === 0 && !this.shouldClose)
  }
}

export interface HourRingProps {
  /** The hour the light stands at, 0..24. A number travels there; a Spring is followed exactly. */
  readonly hour: number | Spring
  /** What she has done today, and what is still to come. Keep the list the same while nothing in it changes. */
  readonly marks?: readonly HourMark[] | undefined
  readonly season: SeasonName
  /** 0 open, 1 closed. Left out, the marks close and open again by themselves while the place outside is exchanged. */
  readonly lose?: number | undefined
  readonly style?: CSSProperties | undefined
}

const NONE: readonly HourMark[] = []

/** The day as a ring around the bead: `<div class="eclipse">` is the square it fills. */
export function HourRing({ hour, marks = NONE, season, lose, style }: HourRingProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [keeper] = useState(() => new RingKeeper())
  const easel = useEasel(canvas, { paint: keeper.paint, fps: keeper.pace })
  useLayoutEffect(() => keeper.attach(easel.current), [keeper, easel])
  useLayoutEffect(() => {
    if (typeof hour === 'number') {
      keeper.show(hour, marks, season, lose)
      return undefined
    }
    keeper.show(hour.value, marks, season, lose)
    return hour.subscribe((value) => keeper.hour.jump(value))
  }, [keeper, hour, marks, season, lose])
  return <canvas ref={canvas} data-scene="eclipse" style={style ? { ...FILL, ...style } : FILL} aria-hidden="true" />
}
