/* The month: one lens on the chosen day, ribbons one can pull longer, and the year behind its name. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { GlassButton, GlassIcon, IconButton } from '../../../ui/Controls.js'
import { useHeld, type MenuList } from '../../../ui/Menu.js'
import { isDomElement } from '../../../ui/motion.js'
import { sayDate } from '../../../words.js'
import { inMonth, monthNumber, monthOf, sheetStart, shiftDay, weekdayOf, WEEK, yearOf, type Day } from './dates.js'
import type { Entry, Tide } from './entries.js'
import { Droplet, MonthHand } from './month-hand.js'
import { MonthSheet, type Stretch } from './MonthSheet.js'
import { useStretching } from './stretching.js'
import { useGrowing } from './passing.js'

export interface MonthProps {
  readonly day: Day
  readonly today: Day
  readonly tz: string
  /** The month one looks at. It may be another one than that of the chosen day. */
  readonly month: number
  readonly onMonth: (month: number) => void
  readonly onPick: (day: Day) => void
  readonly entries: readonly Entry[]
  readonly stretches: readonly Stretch[]
  readonly tides: readonly Tide[]
  /** Days that light up, for something one points at elsewhere. */
  readonly lights: ((day: Day) => boolean) | null
  readonly onLights: (family: Entry['family'] | null) => void
  readonly onStretch: (key: string, from: Day, last: Day, done: boolean) => void
  readonly menuOf: (day: Day) => MenuList
  readonly onYear: (source: HTMLElement) => void
  /** What is being written about several days stands under their ribbon. */
  readonly children?: ReactNode
}

const LEGEND = [['yours', '你的'], ['hers', '她的'], ['date', '纪念日']] as const

/** What the arrows and their neighbours mean from a day. */
function dayFromKey(key: string, day: Day, today: Day): Day | null {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[key]
  if (step !== undefined) return shiftDay(day, step)
  if (key === 'PageDown' || key === 'PageUp') return inMonth(day, monthOf(day) + (key === 'PageDown' ? 1 : -1))
  if (key === 'Home') return shiftDay(day, -weekdayOf(day))
  if (key === 'End') return shiftDay(day, 6 - weekdayOf(day))
  return key === 't' || key === 'T' ? today : null
}

/** The months that lie side by side. One that is far away comes in from the side where it lies, next to the one that was left. */
interface Spread {
  readonly at: number
  readonly months: readonly [number, number, number]
  /** Counts the turns, 1 or -1 in `way`. */
  readonly turn: number
  readonly way: number
}
const around = (at: number): readonly [number, number, number] => [at - 1, at, at + 1]
function turned({ at, turn }: Spread, to: number): Spread {
  const way = to > at ? 1 : -1
  return { at: to, turn: turn + 1, way, months: way > 0 ? [at, to, to + 1] : [to - 1, to, at] }
}

export function Month({ day, today, tz, month, onMonth, onPick, entries, stretches, tides, lights, onLights, onStretch, menuOf, onYear, children }: MonthProps) {
  const [spread, setSpread] = useState<Spread>(() => ({ at: month, months: around(month), turn: 0, way: 0 }))
  if (spread.at !== month) setSpread(turned(spread, month))
  const [over, setOver] = useState(0)

  const root = useRef<HTMLElement | null>(null)
  const box = useRef<HTMLDivElement | null>(null)
  const track = useRef<HTMLDivElement | null>(null)
  const lensNode = useRef<HTMLElement | null>(null)
  const hand = useRef<MonthHand | null>(null)
  const lens = useRef<Droplet | null>(null)
  const walking = useRef(false)
  const latest = useRef({ month, onMonth })
  latest.current = { month, onMonth }
  useGrowing(root)

  useLayoutEffect(() => {
    if (!isDomElement(box.current) || !isDomElement(track.current) || !isDomElement(lensNode.current)) return undefined
    const made = new MonthHand(box.current, track.current, {
      turn: (step) => latest.current.onMonth(latest.current.month + step),
      over: setOver,
      rest: () => setSpread((now) => (now.months[0] === now.at - 1 && now.months[2] === now.at + 1 ? now : { ...now, months: around(now.at) })),
    })
    hand.current = made
    lens.current = new Droplet(lensNode.current)
    return () => made.dispose()
  }, [])

  /* The lens lies on the chosen day, in the month that day belongs to. */
  const seat = useCallback((quick: boolean): void => {
    const cell = track.current?.querySelector<HTMLElement>(`.cal-month[data-month="${monthOf(day)}"] .cell[data-day="${day}"]`)
    const sheet = cell?.closest<HTMLElement>('.cal-month')
    if (!cell || !sheet || cell.offsetWidth === 0) {
      lens.current?.hide()
      return
    }
    const [width, height] = [Math.min(cell.offsetWidth - 4, 60), Math.min(cell.offsetHeight - 2, 56)]
    const left = sheet.offsetLeft + cell.offsetLeft + (cell.offsetWidth - width) / 2
    const top = cell.offsetTop + (cell.offsetHeight - height) / 2
    lens.current?.to({ left, top, right: left + width, bottom: top + height }, quick)
  }, [day])

  const seen = useRef({ turn: spread.turn, day })
  useLayoutEffect(() => {
    const before = seen.current
    seen.current = { turn: spread.turn, day }
    if (before.turn !== spread.turn && hand.current) {
      setOver(0)
      lens.current?.shift(-spread.way * hand.current.width)
      hand.current.arrive(spread.way)
    }
    seat(before.day === day && before.turn === spread.turn)
    if (walking.current) box.current?.querySelector<HTMLElement>(`.cal-month:not([inert]) .cell[data-day="${day}"]`)?.focus({ preventScroll: true })
    walking.current = false
  }, [spread, day, seat])
  useEffect(() => {
    if (!isDomElement(box.current) || typeof ResizeObserver !== 'function') return undefined
    const sizes = new ResizeObserver(() => seat(true))
    sizes.observe(box.current)
    return () => sizes.disconnect()
  }, [seat])

  useHeld(box, '.cell', (cell) => menuOf(cell.dataset.day ?? day), (cell) => sayDate(cell.dataset.day, { tz: 'UTC', weekday: true }))
  const stretching = useStretching({ stretches, onStretch, onPick })

  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const cell = event.target instanceof Element ? event.target.closest<HTMLElement>('.cell') : null
    if (cell?.dataset.day) onPick(cell.dataset.day)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const cell = event.target instanceof Element ? event.target.closest<HTMLElement>('.cell') : null
    if (!cell?.dataset.day || event.metaKey || event.ctrlKey || event.altKey) return
    const to = dayFromKey(event.key, cell.dataset.day, today)
    if (to === null) return
    event.preventDefault()
    walking.current = true
    onPick(to)
  }

  const shown = month + over
  const away = shown !== monthOf(today) || day !== today
  const [first, end] = [sheetStart(month), shiftDay(sheetStart(month), 41)]
  const legend = LEGEND.filter(([family]) => entries.some((entry) => entry.family === family && entry.day <= end && entry.last >= first))
  const tidal = tides.some(({ from, last }) => from <= end && last >= first)
  return (
    <section ref={root} className="month plane" aria-label="月历">
      <header className="month-head">
        <h2>
          <button type="button" className="month-title" aria-haspopup="menu" aria-label={`${yearOf(shown)}年${monthNumber(shown)}月，看这一年`} onClick={(event) => onYear(event.currentTarget)}>
            <span>{monthNumber(shown)}月</span>
            <small>{yearOf(shown)}</small>
            <GlassIcon name="chev-down" size={15} />
          </button>
        </h2>
        {away ? (
          <GlassButton tone="bare" className="month-back" onClick={() => {
            onPick(today)
            onMonth(monthOf(today))
          }}>
            今天
          </GlassButton>
        ) : null}
        <IconButton name="chev-left" label="上个月" onClick={() => onMonth(month - 1)} />
        <IconButton name="chev-right" label="下个月" onClick={() => onMonth(month + 1)} />
      </header>
      <div className="dow" aria-hidden="true">
        {WEEK.map((name) => (
          <span key={name}>{name}</span>
        ))}
      </div>
      <div ref={box} className="cal" data-lit={lights === null ? undefined : ''} onClick={onClick} onKeyDown={onKeyDown} {...stretching}>
        <div ref={track} className="cal-track">
          <i ref={lensNode} className="cal-lens" aria-hidden="true" />
          {spread.months.map((one, place) => (
            <MonthSheet key={one} month={one} place={place} {...{ day, today, tz, entries, stretches, tides, lights }} />
          ))}
        </div>
      </div>
      {children}
      <div className="legend">
        {legend.map(([family, words]) => (
          <Hint key={family} mark={family} words={words} onLit={(on) => onLights(on ? family : null)} />
        ))}
        {tidal ? <Hint mark="tide" words="生理期" onLit={(on) => onLights(on ? 'cycle' : null)} /> : null}
      </div>
    </section>
  )
}

/** What a mark means. Pointed at, its days light up. */
function Hint({ mark, words, onLit }: { readonly mark: string; readonly words: string; readonly onLit: (on: boolean) => void }) {
  return (
    <button type="button" onPointerEnter={() => onLit(true)} onPointerLeave={() => onLit(false)} onFocus={() => onLit(true)} onBlur={() => onLit(false)}>
      <i className="mk" data-k={mark} />
      {words}
    </button>
  )
}
