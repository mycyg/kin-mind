/* Days are plain dates here, '2026-12-30', at the place outside. Months are whole numbers, so that leafing is adding. */
import { formatLocalHm, localHourOf } from '../../../engine/astronomy.js'
import { moonPhaseOn } from '../../../engine/band.js'
import { zonedParts, zonedToUtc } from '../../../engine/daylight.js'
import type { DayTuple } from '../../../engine/types.js'

export type Day = string

const DAY_MS = 86_400_000
export const WEEK = ['一', '二', '三', '四', '五', '六', '日'] as const

const pad = (n: number): string => String(n).padStart(2, '0')
const dayOfUtc = (ms: number): Day => new Date(ms).toISOString().slice(0, 10)

export const shiftDay = (day: Day, by: number): Day => dayOfUtc(Date.parse(day) + by * DAY_MS)
export const daysBetween = (from: Day, to: Day): number => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS)
/** Monday is 0. */
export const weekdayOf = (day: Day): number => (new Date(day).getUTCDay() + 6) % 7
export const tupleOf = (day: Day): DayTuple => [Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10))]
export const dateNumber = (day: Day): number => Number(day.slice(8, 10))

export function dayAt(ms: number, tz: string): Day {
  const { year, month, day } = zonedParts(ms, tz)
  return `${year}-${pad(month)}-${pad(day)}`
}
export const instantOf = (day: Day, hour: number, tz: string): string => new Date(zonedToUtc(tupleOf(day), hour, tz)).toISOString()

export const monthOf = (day: Day): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1
export const yearOf = (month: number): number => Math.floor(month / 12)
/** 1 to 12 */
export const monthNumber = (month: number): number => month - yearOf(month) * 12 + 1
export const firstOf = (month: number): Day => `${yearOf(month)}-${pad(monthNumber(month))}-01`
/** The Monday on which the sheet of a month begins. It shows six weeks. */
export const sheetStart = (month: number): Day => shiftDay(firstOf(month), -weekdayOf(firstOf(month)))
/** The same date in another month, or its last day where that month is shorter. */
export function inMonth(day: Day, month: number): Day {
  const last = dateNumber(shiftDay(firstOf(month + 1), -1))
  return shiftDay(firstOf(month), Math.min(dateNumber(day), last) - 1)
}

/** The calendar keeps some hours as the clock on the wall, without a zone. Only real moments are converted. */
const ON_THE_WALL = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/
export const dayOf = (at: string, tz: string): Day => (at.length === 10 || ON_THE_WALL.test(at) ? at.slice(0, 10) : dayAt(Date.parse(at), tz))
/** null for a whole day */
export function hourOf(at: string, tz: string): number | null {
  if (at.length === 10) return null
  const clock = ON_THE_WALL.test(at) ? at.slice(11, 16) : formatLocalHm(Date.parse(at), tz)
  return Number(clock.slice(0, 2)) + Number(clock.slice(3, 5)) / 60
}
export const hourNow = (now: number, tz: string): number => localHourOf(now, tz)

/** 16:30 for 16.5 */
export function clock(hour: number): string {
  const minutes = Math.min(1439, Math.max(0, Math.round(hour * 60)))
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}
/** What somebody typed for an hour: 1630, 16:30, 9, 9点半. null when it is none. */
export function readClock(text: string): number | null {
  const found = /^(\d{1,2})(?:[:：.点时]?(\d{2})|点(半))?[分点时]?$/.exec(text.replace(/\s/g, ''))
  if (!found) return null
  const [, hours, minutes, half] = found
  const [h, m] = [Number(hours), half ? 30 : Number(minutes ?? 0)]
  return h < 24 && m < 60 ? h + m / 60 : null
}

const turns = new Map<string, number | null>()
const whole = (v: number): number => ((v % 1) + 1) % 1
/** On the four days when the moon changes its quarter, that quarter: 0 new, .25, .5 full, .75. Any other day null. */
export function moonTurn(day: Day, tz: string): number | null {
  const key = day + tz
  const known = turns.get(key)
  if (known !== undefined) return known
  const [before, here, after] = [-1, 0, 1].map((by) => moonPhaseOn(tupleOf(shiftDay(day, by)), tz)) as [number, number, number]
  const quarter = (v: number): number => Math.floor(v * 4 + 1e-9) / 4
  const [a, b, c] = [quarter(before), quarter(here), quarter(after)]
  const turned = a !== b && whole(here - b) <= whole(b - before) ? b : b !== c && whole(c - here) < whole(after - c) ? c : null
  turns.set(key, turned)
  return turned
}
