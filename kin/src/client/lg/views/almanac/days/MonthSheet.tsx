/* One month as six weeks: its days, the ribbons behind them, and the days of a period under their numbers. */
import { memo } from 'react'
import type { CSSProperties } from 'react'
import { MoonSign, moonName } from '../../../art/index.js'
import { howMany, sayDate } from '../../../words.js'
import { dateNumber, daysBetween, monthOf, moonTurn, sheetStart, shiftDay, type Day } from './dates.js'
import { standsOn, type Entry, type Tide } from './entries.js'

/** Several days with one name. The one being written has no entry yet. */
export interface Stretch {
  readonly key: string
  readonly title: string
  readonly from: Day
  readonly last: Day
  readonly draft?: boolean | undefined
  /** Its ends can be pulled. */
  readonly loose?: boolean | undefined
}

export interface MonthSheetProps {
  readonly month: number
  readonly place: number
  readonly day: Day
  readonly today: Day
  readonly tz: string
  readonly entries: readonly Entry[]
  readonly stretches: readonly Stretch[]
  readonly tides: readonly Tide[]
  readonly lights: ((day: Day) => boolean) | null
}

type Mark = 'yours' | 'hers' | 'date'
const MARKS: readonly Mark[] = ['yours', 'hers', 'date']
/** Several days have their ribbon, a cycle its own colour, and what comes every day is no news on any. */
const markOf = ({ family }: Entry): Mark | null => (family === 'yours' || family === 'hers' || family === 'date' ? family : null)

interface Piece {
  readonly row: number
  readonly from: number
  readonly last: number
  readonly begins: boolean
  readonly ends: boolean
}
/** A stretch of days, cut where a week ends. */
function piecesOf(start: Day, from: Day, last: Day): Piece[] {
  const [a, b] = [daysBetween(start, from), daysBetween(start, last)]
  return Array.from({ length: 6 }, (_, row): Piece | null => {
    const [first, end] = [Math.max(a, row * 7), Math.min(b, row * 7 + 6)]
    return first > end ? null : { row, from: first - row * 7, last: end - row * 7, begins: first === a, ends: end === b }
  }).filter((piece) => piece !== null)
}
const areaOf = ({ row, from, last }: Piece) => ({ gridArea: `${row + 1} / ${from + 1} / ${row + 2} / ${last + 2}` })

export const MonthSheet = memo(function MonthSheet({ month, place, day, today, tz, entries, stretches, tides, lights }: MonthSheetProps) {
  const start = sheetStart(month)
  const days = Array.from({ length: 42 }, (_, index) => shiftDay(start, index))
  const held = ({ from, last, draft }: Stretch): boolean => draft === true || (from <= day && day <= last)
  /** The months beside the one in the middle are only there to be seen. */
  const only = (node: HTMLElement | null): void => {
    if (node) node.inert = place !== 1
  }
  return (
    <div ref={only} className="cal-month" role="grid" aria-label={sayMonthName(month)} data-month={month} data-here={place === 1 ? '' : undefined} style={{ '--i': place - 1 } as CSSProperties}>
      {stretches.map((one) =>
        piecesOf(start, one.from, one.last).map((piece) => (
          <i key={`${one.key}-${piece.row}`} className="ribbon" data-id={one.key} style={areaOf(piece)} data-a={piece.begins ? '' : undefined} data-z={piece.ends ? '' : undefined} data-in={held(one) ? '' : undefined} data-draft={one.draft ? '' : undefined} />
        )),
      )}
      {tides.map((tide) =>
        piecesOf(start, tide.from, tide.last).map((piece) => (
          <i key={`${tide.from}-${piece.row}`} className="tide" style={areaOf(piece)} data-likely={tide.likely ? '' : undefined} data-a={piece.begins ? '' : undefined} data-z={piece.ends ? '' : undefined} />
        )),
      )}
      {stretches.filter((one) => one.loose).flatMap((one) =>
        piecesOf(start, one.from, one.last).flatMap((piece) =>
          (['from', 'last'] as const).filter((end) => (end === 'from' ? piece.begins : piece.ends)).map((end) => (
            // for a hand only: with keys the days are chosen in the menu of the line
            <i
              key={`${one.key}-${end}`}
              className="ribbon-grip"
              aria-hidden="true"
              data-id={one.key}
              data-end={end}
              data-in={held(one) ? '' : undefined}
              style={areaOf({ ...piece, from: end === 'from' ? piece.from : piece.last, last: end === 'from' ? piece.from : piece.last })}
            />
          )),
        ),
      )}
      {Array.from({ length: 6 }, (_, row) => (
        <div key={row} role="row" className="cal-week">
          {days.slice(row * 7, row * 7 + 7).map((one) => (
            <Cell key={one} one={one} chosen={one === day} out={monthOf(one) !== month} today={today} tz={tz} entries={entries.filter((entry) => standsOn(entry, one))} tides={tides} lit={lights?.(one) ?? false} />
          ))}
        </div>
      ))}
    </div>
  )
})

const sayMonthName = (month: number): string => `${Math.floor(month / 12)}年${(month % 12) + 1}月`

function Cell({ one, chosen, out, today, tz, entries, tides, lit }: {
  readonly one: Day
  readonly chosen: boolean
  readonly out: boolean
  readonly today: Day
  readonly tz: string
  readonly entries: readonly Entry[]
  readonly tides: readonly Tide[]
  readonly lit: boolean
}) {
  const moon = moonTurn(one, tz)
  const marks = MARKS.filter((mark) => entries.some((entry) => markOf(entry) === mark))
  const tide = tides.find(({ from, last }) => from <= one && one <= last)
  const words = [
    sayDate(one, { tz: 'UTC', weekday: true }), one === today && '今天', entries.length > 0 && howMany(entries.length, '件事'),
    tide && (tide.likely ? '生理期可能来' : '生理期'), moon !== null && moonName(moon),
  ]
  return (
    <button
      type="button"
      className="cell"
      role="gridcell"
      data-day={one}
      data-out={out ? '' : undefined}
      data-today={one === today ? '' : undefined}
      data-lit={lit ? '' : undefined}
      aria-selected={chosen}
      aria-current={one === today ? 'date' : undefined}
      aria-label={words.filter(Boolean).join('，')}
      tabIndex={chosen && !out ? 0 : -1}
    >
      <span className="numeral">{dateNumber(one)}</span>
      <span className="marks">
        {marks.map((mark) => (
          <i key={mark} className="mk" data-k={mark} />
        ))}
      </span>
      {moon === null || out ? null : (
        <span className="cell-moon">
          <MoonSign phase={moon} size={11} />
        </span>
      )}
    </button>
  )
}
