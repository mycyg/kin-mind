/* A month to choose one day from. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { IconButton } from '../../../ui/Controls.js'
import { sayDate, sayMonth } from '../../../words.js'
import { dateNumber, firstOf, inMonth, monthOf, sheetStart, shiftDay, WEEK, type Day } from './dates.js'

const STEPS: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }

export function SmallMonth({ value, today, min, max, label, onPick }: {
  /** The day it opens on, chosen or not. */
  readonly value: Day
  readonly today: Day
  readonly min?: Day | undefined
  readonly max?: Day | undefined
  readonly label: string
  readonly onPick: (day: Day) => void
}) {
  const [at, setAt] = useState(value)
  const walking = useRef(false)
  const grid = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    if (walking.current) grid.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true })
    walking.current = false
  }, [at])
  const month = monthOf(at)
  const start = sheetStart(month)
  const weeks = monthOf(shiftDay(start, 35)) === month ? 42 : 35
  const allowed = (day: Day): boolean => (min === undefined || day >= min) && (max === undefined || day <= max)
  const go = (day: Day): void => setAt(max !== undefined && day > max ? max : min !== undefined && day < min ? min : day)
  const onKeyDown = (event: KeyboardEvent): void => {
    const step = STEPS[event.key]
    if (step === undefined) return
    event.preventDefault()
    event.stopPropagation()
    walking.current = true
    go(shiftDay(at, step))
  }
  return (
    <div className="small-month">
      <header>
        <b>{sayMonth(firstOf(month), { tz: 'UTC' })}</b>
        <IconButton name="chev-left" size={16} label="上个月" disabled={min !== undefined && firstOf(month) <= min} onClick={() => go(inMonth(at, month - 1))} />
        <IconButton name="chev-right" size={16} label="下个月" disabled={max !== undefined && firstOf(month + 1) > max} onClick={() => go(inMonth(at, month + 1))} />
      </header>
      <div className="small-days" aria-hidden="true">
        {WEEK.map((name) => (
          <small key={name}>{name}</small>
        ))}
      </div>
      <div ref={grid} className="small-days" role="group" aria-label={label} onKeyDown={onKeyDown}>
        {Array.from({ length: weeks }, (_, index) => shiftDay(start, index)).map((day) => (
          <button
            key={day}
            type="button"
            className="numeral"
            disabled={!allowed(day)}
            data-out={monthOf(day) === month ? undefined : ''}
            data-today={day === today ? '' : undefined}
            aria-pressed={day === value}
            aria-label={sayDate(day, { tz: 'UTC', weekday: true })}
            tabIndex={day === at ? 0 : -1}
            onClick={() => onPick(day)}
          >
            {dateNumber(day)}
          </button>
        ))}
      </div>
    </div>
  )
}
