/* The day by its name: a large date and the weekday; and what the sky will do. */
import { useMemo, useRef } from 'react'
import type { MouseEvent } from 'react'
import { dayWords, MoonSign } from '../../../art/index.js'
import { GlassButton } from '../../../ui/Controls.js'
import { sayPage, sayWeekday } from '../../../words.js'
import { dateNumber, tupleOf, type Day } from './dates.js'
import { usePassing } from './passing.js'
import type { Spot } from './place.js'

interface OfDay {
  readonly day: Day
  readonly today: Day
  /** From where one came: 1 from an earlier day, -1 from a later one. */
  readonly way: number
}

export function DayHead({ day, today, way, onAdd }: OfDay & { readonly onAdd: (source: HTMLElement) => void }) {
  const date = useRef<HTMLSpanElement | null>(null)
  const name = useRef<HTMLHeadingElement | null>(null)
  const near = useRef<HTMLElement | null>(null)
  usePassing(date, day, way, { far: 26 })
  usePassing(name, day, way)
  usePassing(near, day, way)
  return (
    <header className="day-top">
      <span ref={date} className="numeral" aria-hidden="true">
        {dateNumber(day)}
      </span>
      <div className="day-is">
        <h2 ref={name}>{sayWeekday(day)}</h2>
        <small ref={near}>{sayPage(day, today)}</small>
      </div>
      <GlassButton className="day-add" icon="plus" ariaLabel="给这一天添加" onClick={(event: MouseEvent<HTMLButtonElement>) => onAdd(event.currentTarget)}>
        <span>添加</span>
      </GlassButton>
    </header>
  )
}

export function DaySky({ day, today, way, spot, onWhere }: OfDay & { readonly spot: Spot; readonly onWhere: () => void }) {
  const { scene, lat, lon, tz } = spot
  const sky = useMemo(() => dayWords({ scene, date: tupleOf(day), lat, lon, tz }, day === today), [scene, day, today, lat, lon, tz])
  const words = useRef<HTMLParagraphElement | null>(null)
  usePassing(words, day, way, { far: 14 })
  if (!spot.known) return <div className="day-sky"><GlassButton tone="bare" onClick={onWhere}>告诉我你们在哪儿，就知道几点天黑</GlassButton></div>
  return (
    <p ref={words} className="day-sky">
      <span>{sky.light}</span>
      <span>
        <MoonSign phase={sky.phase} size={14} />
        {sky.moon}
      </span>
    </p>
  )
}
