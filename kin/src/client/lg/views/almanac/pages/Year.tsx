/* A year of light, from today on: how long each day is. The mark says when; where it may be moved it is pulled to another day. */
import { useMemo, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { YEAR, dayAhead, daylightOn } from './days.js'
import type { NamedDay } from './days.js'

const [W, H, EVERY] = [520, 64, 6]
/** So near a day with a name catches the hand. */
const CATCH = 2
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))

interface YearProps {
  readonly now: number
  readonly tz: string
  readonly lat: number
  /** Days from today. */
  readonly ahead: number
  readonly onChange?: ((ahead: number) => void) | undefined
  readonly named?: readonly NamedDay[] | undefined
  /** The day in words, for somebody who hears it. */
  readonly says?: string | undefined
}

export function Year({ now, tz, lat, ahead, onChange, named = [], says }: YearProps) {
  const today = dayAhead(now, 0, tz)
  const { path, heightAt, months } = useMemo(() => {
    const lengths = Array.from({ length: Math.ceil(YEAR / EVERY) + 1 }, (_, i) => daylightOn(dayAhead(now, i * EVERY, tz), lat))
    const [low, high] = [Math.min(...lengths), Math.max(...lengths)]
    const y = (hours: number): number => H - 8 - ((hours - low) / Math.max(1.5, high - low)) * (H - 20)
    const at = (day: number): number => {
      const i = clamp(day / EVERY, 0, lengths.length - 1.001)
      const k = Math.floor(i)
      return y((lengths[k] ?? 12) + ((lengths[k + 1] ?? 12) - (lengths[k] ?? 12)) * (i - k))
    }
    const line = lengths.map((hours, i) => `${Math.min(W, (i * EVERY * W) / YEAR).toFixed(1)} ${y(hours).toFixed(1)}`).join('L')
    const firsts = Array.from({ length: YEAR }, (_, i) => dayAhead(now, i, tz)).flatMap((date, i) => (i > 0 && date.endsWith('-01') ? [{ at: i, month: Number(date.slice(5, 7)) }] : []))
    return { path: line, heightAt: at, months: firsts }
    // another minute is the same year
  }, [today, tz, lat])

  const held = useRef(false)
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect()
    const wanted = clamp(Math.round(((event.clientX - box.left) / box.width) * YEAR), 1, YEAR)
    const near = named.find((day) => Math.abs(day.ahead - wanted) <= CATCH)
    onChange?.(near?.ahead ?? wanted)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const by = { ArrowRight: 1, ArrowUp: 7, ArrowLeft: -1, ArrowDown: -7, PageUp: 30, PageDown: -30 }[event.key]
    if (!by) return
    event.preventDefault()
    onChange?.(clamp(ahead + by, 1, YEAR))
  }
  const mark = { left: `${((ahead / YEAR) * 100).toFixed(2)}%`, '--y': `${((heightAt(ahead) / H) * 100).toFixed(1)}%` } as CSSProperties
  return (
    <div
      className="year"
      {...(onChange ? {
        role: 'slider', tabIndex: 0, 'aria-label': '拆封日期', 'aria-valuemin': 1, 'aria-valuemax': YEAR, 'aria-valuenow': ahead, 'aria-valuetext': says, onKeyDown,
        onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
          if (event.button !== 0) return
          held.current = true
          event.currentTarget.setAttribute('data-held', '')
          event.currentTarget.setPointerCapture(event.pointerId)
          move(event)
        },
        onPointerMove: (event: PointerEvent<HTMLDivElement>) => { if (held.current) move(event) },
        onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => {
          held.current = false
          event.currentTarget.removeAttribute('data-held')
        },
      } : { 'aria-hidden': true })}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <path className="year-light" d={`M0 ${H}L${path}L${W} ${H}Z`} />
        <path className="year-line" d={`M${path}`} />
      </svg>
      {named.map((day) => <i key={day.date} className="year-turn" style={{ left: `${((day.ahead / YEAR) * 100).toFixed(2)}%`, top: `${((heightAt(day.ahead) / H) * 100).toFixed(1)}%` }} />)}
      <i className="year-mark" style={mark} />
      <span className="year-months" aria-hidden="true">{months.map(({ at, month }) => <small key={at} style={{ left: `${((at / YEAR) * 100).toFixed(2)}%` }}>{month}</small>)}</span>
    </div>
  )
}
