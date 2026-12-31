import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { isReducedMotion } from '../../ui/motion.js'
import { Spring } from '../canvas/spring.js'
import { clamp } from '../canvas/tone.js'
import { hourAtPoint, markNear } from './hours.js'
import type { HourMark } from './hours.js'

/** Under the hand the light keeps up; to a far hour it runs in a quarter of a second; home it goes without hurry. */
const HELD = { stiffness: 1300, damping: 70 }
const RUN = { stiffness: 230, damping: 29 }
const HOME = { stiffness: 120, damping: 20 }

const LAST = 24 - 1 / 60
const FIVE_MINUTES = 1 / 12
const FAR_AWAY = 40 / 60
/** How long an hour stays after the hand has gone: long enough to read, longer where something happened. */
const LINGER = 1500
const LINGER_ON_MARK = 4200
const LINGER_ON_KEYS = 6000

export interface RingHandOptions<M extends HourMark> {
  /** The hour on the clock, 0..24. */
  readonly now: number
  readonly marks: readonly M[]
  /** Every step of the light on its way, and null once it is home again: the place outside goes along with it. */
  readonly onTurn?: ((hour: number | null) => void) | undefined
  /** A mark was pressed twice, or Enter was pressed on it. */
  readonly onOpen?: ((mark: M) => void) | undefined
  /** While true it cannot be turned, for instance during a conversation aloud. */
  readonly off?: boolean | undefined
}

export interface RingHand<M extends HourMark> {
  /** For `HourRing`. */
  readonly light: Spring
  /** The hour it is held at, in steps of five minutes, or null while it rests at now. */
  readonly hour: number | null
  /** The mark it is held at. */
  readonly mark: M | null
  readonly open: () => void
  readonly home: () => void
  /** For the element that is turned, `.orbit`. It still wants an aria-label and an aria-valuetext. */
  readonly props: {
    readonly role: 'slider'
    readonly tabIndex: 0
    readonly 'aria-valuemin': 0
    readonly 'aria-valuemax': 1439
    readonly 'aria-valuenow': number
    readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void
    readonly onPointerMove: (event: PointerEvent<HTMLElement>) => void
    readonly onPointerUp: () => void
    readonly onPointerCancel: () => void
    readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  }
}

/** The ring as something one can turn: it stops at what happened, stays a moment when it is let go, and goes home to now. */
export function useRingHand<M extends HourMark>(options: RingHandOptions<M>): RingHand<M> {
  const { now, marks, off = false } = options
  const latest = useRef(options)
  latest.current = options
  const [light] = useState(() => new Spring({ value: now, ...HELD, rest: 0.004 }))
  const [held, setHeld] = useState<{ hour: number; mark: M | null } | null>(null)
  const state = useRef({ timer: 0, turning: false, moved: false, from: null as M | null, last: 0, mark: null as M | null })

  useEffect(() => {
    const stop = light.subscribe((hour) => {
      const { turning } = state.current
      if (!turning && light.idle) latest.current.onTurn?.(null)
      else latest.current.onTurn?.(hour)
    })
    return () => {
      stop()
      window.clearTimeout(state.current.timer)
      light.stop()
      if (state.current.turning) latest.current.onTurn?.(null)
    }
  }, [light])

  // the clock goes on while nobody holds the ring
  useLayoutEffect(() => {
    if (state.current.turning) return
    if (light.idle) light.jump(now)
    else light.target = now
  }, [light, now])

  const show = (wanted: number): void => {
    const s = state.current
    const mark = markNear(marks, wanted)
    const hour = clamp(mark?.at ?? Math.round(wanted / FIVE_MINUTES) * FIVE_MINUTES, 0, LAST)
    s.turning = true
    s.mark = mark
    light.go(hour, isReducedMotion(), Math.abs(hour - light.value) > FAR_AWAY ? RUN : HELD)
    setHeld((was) => (was?.hour === hour && was.mark === mark ? was : { hour, mark }))
  }
  const release = (after: number): void => {
    const s = state.current
    window.clearTimeout(s.timer)
    s.timer = window.setTimeout(() => {
      s.turning = false
      s.mark = null
      setHeld(null)
      const home = latest.current.now
      if (light.value === home) latest.current.onTurn?.(null)
      light.go(home, isReducedMotion(), HOME)
    }, after)
  }
  const open = (): void => {
    const { mark } = state.current
    release(0)
    if (mark) latest.current.onOpen?.(mark)
  }

  const lift = (): void => {
    const s = state.current
    if (!s.turning) return
    if (!s.moved && s.from !== null && s.from === s.mark) open()
    else release(s.mark ? LINGER_ON_MARK : LINGER)
  }

  return {
    light,
    hour: held?.hour ?? null,
    mark: held?.mark ?? null,
    open,
    home: () => release(0),
    props: {
      role: 'slider',
      tabIndex: 0,
      'aria-valuemin': 0,
      'aria-valuemax': 1439,
      'aria-valuenow': Math.round((held?.hour ?? now) * 60),
      onPointerDown: (event) => {
        if (event.button !== 0 || !event.isPrimary || off) return
        const s = state.current
        event.currentTarget.setPointerCapture(event.pointerId)
        window.clearTimeout(s.timer)
        s.moved = false
        s.from = s.turning ? s.mark : null
        s.last = hourAtPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)
        show(s.last)
      },
      onPointerMove: (event) => {
        const s = state.current
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
        const hour = hourAtPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)
        // the day ends at midnight: the hand does not go through it into another one
        if (Math.abs(hour - s.last) > 12) return
        if (Math.abs(hour - s.last) > 1 / 60) s.moved = true
        s.last = hour
        show(hour)
      },
      onPointerUp: lift,
      onPointerCancel: lift,
      onKeyDown: (event) => {
        const s = state.current
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
          return
        }
        if (event.key === 'Escape') {
          if (!s.turning) return
          event.stopPropagation()
          release(0)
          return
        }
        if (off) return
        const at = held?.hour ?? now
        const order = [...marks].sort((a, b) => a.at - b.at)
        const jump = new Map<string, () => number>([
          ['ArrowRight', () => at + 0.25],
          ['ArrowUp', () => at + 0.25],
          ['ArrowLeft', () => at - 0.25],
          ['ArrowDown', () => at - 0.25],
          ['PageUp', () => order.find((mark) => mark.at > at + 1 / 60)?.at ?? at],
          ['PageDown', () => order.reverse().find((mark) => mark.at < at - 1 / 60)?.at ?? at],
          ['Home', () => 0],
          ['End', () => LAST],
        ]).get(event.key)
        if (!jump) return
        event.preventDefault()
        show(clamp(jump(), 0, LAST))
        release(LINGER_ON_KEYS)
      },
    },
  }
}
