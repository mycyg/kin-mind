/* The year ahead of a letter: how long each day will be, and the days that have a name. */
import { zonedParts } from '../../../engine/daylight.js'

const DAY = 864e5
export const YEAR = 365

/** 2027-02-06, so many days from today, by the clock of the place. */
export function dayAhead(now: number, ahead: number, tz: string): string {
  const { year, month, day } = zonedParts(now, tz)
  return new Date(Date.UTC(year, month - 1, day) + ahead * DAY).toISOString().slice(0, 10)
}

/** Hours of daylight, from how high the sun gets there. */
export function daylightOn(date: string, lat: number): number {
  const at = Date.parse(date)
  const turn = (at - Date.UTC(new Date(at).getUTCFullYear(), 0, 1)) / DAY
  const tilt = 0.4091 * Math.sin((2 * Math.PI * (turn - 79.7)) / 365.24)
  const φ = (Math.max(-89, Math.min(89, lat)) * Math.PI) / 180
  const cos = (Math.sin(-0.01454) - Math.sin(φ) * Math.sin(tilt)) / (Math.cos(φ) * Math.cos(tilt))
  return (24 / Math.PI) * Math.acos(Math.max(-1, Math.min(1, cos)))
}

/** The turnings of the sun: the month, and the constant of the usual rule of thumb for this century. */
const TURNINGS: readonly (readonly [name: string, month: number, constant: number])[] = [['春分', 3, 20.646], ['夏至', 6, 21.37], ['冬至', 12, 21.94]]
const turningOn = (year: number, constant: number): number => Math.floor((year % 100) * 0.2422 + constant) - Math.floor((year % 100) / 4)
/** Days of the moon are written down: what a browser reckons is a day off when the new moon falls on midnight, as in 2027. */
const OF_THE_MOON: Readonly<Record<string, string>> = Object.fromEntries([
  ...['2027-02-06', '2028-01-26', '2029-02-13', '2030-02-03', '2031-01-23', '2032-02-11', '2033-01-31', '2034-02-19', '2035-02-08', '2036-01-28'].map((date) => [date, '春节']),
  ...['2027-09-15', '2028-10-03', '2029-09-22', '2030-09-12', '2031-10-01', '2032-09-19', '2033-09-08', '2034-09-27', '2035-09-16', '2036-10-04'].map((date) => [date, '中秋']),
])

export interface NamedDay {
  readonly ahead: number
  readonly date: string
  readonly name: string
}

/** What the year ahead has: 春节, 春分, 夏至, 中秋, 冬至, in their order. */
export function namedDays(now: number, tz: string): readonly NamedDay[] {
  const out: NamedDay[] = []
  for (let ahead = 1; ahead <= YEAR; ahead++) {
    const date = dayAhead(now, ahead, tz)
    const [year = 0, month = 0, day = 0] = date.split('-').map(Number)
    const name = OF_THE_MOON[date] ?? TURNINGS.find(([, m, constant]) => m === month && turningOn(year, constant) === day)?.[0]
    if (name) out.push({ ahead, date, name })
  }
  return out
}
