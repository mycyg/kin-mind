/* A ring of glass. The first day stands at the top and one turn is one round; the light on it is today.
   It can be turned back to the day on which it really began. */
import { useLayoutEffect, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { isDomElement, isReducedMotion, rubber } from '../../../ui/motion.js'
import { Spring } from '../../../ui/spring.js'
import type { CycleRing as Ring } from '../../../words.js'
import { Digits } from './Digits.js'

const TURN = { k: 210, c: 25 }
/** Nearer to the middle than this one means the page, not the ring. As a share of its width. */
const INSIDE = 0.27
const GIVES = 14

const part = (turn: number): number => (turn > 1 ? turn - 1 : turn)
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))

export interface CycleRingProps {
  readonly ring: Ring
  /** The day it is turned to, while somebody is choosing one. */
  readonly guess: number | null
  readonly onGuess: (day: number | null) => void
  /** A mouse rests on it. */
  readonly onPoint: (on: boolean) => void
  readonly label: string
}

interface Hold {
  readonly id: number
  readonly x: number
  readonly y: number
  /** Where it was before. */
  readonly from: number
  /** The way of the hand so far, in turns, without a break at the top. */
  turn: number
  last: number
  /** A finger may only be on its way down the page. */
  sure: boolean
}

export function CycleRing({ ring, guess, onGuess, onPoint, label }: CycleRingProps) {
  const { day, length, stays, expected, late, under } = ring
  const node = useRef<HTMLDivElement | null>(null)
  const spring = useRef<Spring | null>(null)
  const hold = useRef<Hold | null>(null)
  const last = Math.max(1, length)
  const usual = day === null ? 0 : late ? 1 : (day - 1) / last
  const at = guess === null ? usual : (guess - 1) / last
  const most = late ? last : Math.min(day ?? 1, last)
  const turns = day !== null && length > 1

  useLayoutEffect(() => {
    if (!isDomElement(node.current)) return undefined
    const { style } = node.current
    const made: Spring = new Spring({ value: usual, ...TURN, near: 0.0004, onUpdate: () => style.setProperty('--p', made.value.toFixed(4)) })
    style.setProperty('--p', usual.toFixed(4))
    spring.current = made
    return () => made.stop()
  }, [])
  useLayoutEffect(() => {
    if (hold.current) return
    if (isReducedMotion()) spring.current?.set(at)
    else spring.current?.to(at)
  }, [at])

  const turnAt = (event: PointerEvent<HTMLElement>): number => {
    const box = event.currentTarget.getBoundingClientRect()
    const angle = Math.atan2(event.clientX - box.left - box.width / 2, -(event.clientY - box.top - box.height / 2)) / (2 * Math.PI)
    return (angle + 1) % 1
  }
  /** Where the light may stand: from the first day to today, and a little further, like rubber. When it is late, the days after the top are open as well. */
  const lightAt = (turn: number, width: number): number => {
    const [low, high] = [0, late ? 2 : (most - 1) / last]
    const inside = clamp(turn, low, high)
    const around = Math.PI * width
    return inside + rubber((turn - inside) * around, GIVES) / around
  }
  const show = (turn: number, event: PointerEvent<HTMLElement>, glide: boolean): void => {
    const light = lightAt(turn, event.currentTarget.clientWidth)
    const seen = part(light)
    if (glide && !isReducedMotion()) spring.current?.to(seen)
    else spring.current?.set(seen)
    const next = clamp(Math.floor(clamp(seen, 0, 1) * last + 0.5) + 1, 1, most)
    onGuess(next === day ? null : next)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect()
    const far = Math.hypot(event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2) / box.width
    if (!turns || event.button !== 0 || far < INSIDE) return
    const onKnob = event.target instanceof Element && event.target.closest('.cycle-knob') !== null
    const sure = event.pointerType === 'mouse' || onKnob
    const pressed = turnAt(event)
    // when it is late the light stands at the top, which is also the first day
    const turn = late && pressed < 0.5 ? pressed + 1 : pressed
    hold.current = { id: event.pointerId, x: event.clientX, y: event.clientY, from: at, turn: onKnob ? (late ? 1 : at) : turn, last: pressed, sure }
    event.currentTarget.setPointerCapture(event.pointerId)
    if (!sure) return
    event.currentTarget.setAttribute('data-held', '')
    if (!onKnob) show(turn, event, true)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const now = hold.current
    if (now?.id !== event.pointerId) return
    if (!now.sure) {
      const [x, y] = [Math.abs(event.clientX - now.x), Math.abs(event.clientY - now.y)]
      if (x < 9 || y > x) return
      now.sure = true
      event.currentTarget.setAttribute('data-held', '')
    }
    const angle = turnAt(event)
    now.turn += ((angle - now.last + 1.5) % 1) - 0.5
    now.last = angle
    show(now.turn, event, false)
  }
  const letGo = (event: PointerEvent<HTMLDivElement>): void => {
    const now = hold.current
    if (now?.id !== event.pointerId) return
    hold.current = null
    event.currentTarget.removeAttribute('data-held')
    if (event.type === 'pointercancel') onGuess(null)
    else if (!now.sure) show(now.turn, event, true)
    // the guess it came to is known after the next render; a light that was let go between two days still has to settle
    requestAnimationFrame(() => {
      if (!hold.current) spring.current?.to(atNow.current)
    })
  }
  const atNow = useRef(at)
  atNow.current = at

  const onKeyDown = (event: KeyboardEvent): void => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
    if (step === 0 || !turns) return
    event.preventDefault()
    const from = guess ?? (late ? (step > 0 ? 0 : last + 1) : day ?? 1)
    const next = clamp(from + step, 1, most)
    onGuess(next === day ? null : next)
  }

  const shown = guess ?? day
  const style = {
    '--stay': length > 0 ? Math.min(1, stays / last) : 0,
    '--w0': expected ? (expected[0] - 1) / last : 0,
    '--w': expected ? Math.min(0.5, (expected[1] - expected[0] + 1) / last) : 0,
  } as CSSProperties
  return (
    <div
      ref={node}
      className="cycle-ring"
      style={style}
      data-empty={day === null ? '' : undefined}
      data-plain={stays === 0 ? '' : undefined}
      role={turns ? 'slider' : 'img'}
      tabIndex={turns ? 0 : undefined}
      aria-label={label}
      aria-valuemin={turns ? 1 : undefined}
      aria-valuemax={turns ? most : undefined}
      aria-valuenow={turns ? shown ?? undefined : undefined}
      aria-valuetext={turns ? `第 ${shown} 天` : undefined}
      onPointerEnter={(event) => event.pointerType === 'mouse' && onPoint(true)}
      onPointerLeave={() => onPoint(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={letGo}
      onPointerCancel={letGo}
      onKeyDown={onKeyDown}
    >
      {expected && !ring.here && guess === null ? <i className="cycle-likely" aria-hidden="true" /> : null}
      <i className="cycle-tube" aria-hidden="true" />
      {day === null ? null : (
        <i className="cycle-knob" aria-hidden="true">
          <b />
        </i>
      )}
      <span className="cycle-in" aria-hidden="true">
        {shown === null ? null : <Digits className="numeral" text={String(shown)} />}
        {under ? <small>{guess === null || !ring.here ? under : `第 ${guess} 天`}</small> : null}
      </span>
    </div>
  )
}
