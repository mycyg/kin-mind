/* When something fixed comes round: read from either spelling of a rule, and written in the one the calendar takes. */
import { zonedToUtc } from '../../../engine/daylight.js'
import { clock, dayAt, shiftDay, tupleOf, weekdayOf, type Day } from './dates.js'

export interface Rhythm {
  /** Monday is 0. All seven: every day. */
  readonly days: readonly number[]
  readonly hour: number
  /** A rule of another kind (每月 1 号, 每两周), as it was written: this page can neither make one nor say on which days it falls. */
  readonly other?: string
}

const CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const
export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6] as const
export const WORKDAYS = [0, 1, 2, 3, 4] as const

export function readRule(rule: string | null | undefined): Rhythm | null {
  if (!rule) return null
  const part = (name: string): string => new RegExp(`(?:^|[;:\\s])${name}=([^;\\s]+)`, 'i').exec(rule)?.[1]?.toUpperCase() ?? ''
  if (/FREQ=/i.test(rule)) {
    const at = Number(part('BYHOUR') || 9) + Number(part('BYMINUTE') || 0) / 60
    if (!/^(DAILY|WEEKLY)$/.test(part('FREQ')) || Number(part('INTERVAL') || 1) !== 1 || part('COUNT') || part('UNTIL')) return { days: [], hour: at, other: rule }
    const days = part('BYDAY').split(',').map((code) => CODES.findIndex((one) => one === code)).filter((day) => day >= 0)
    return { days: days.length > 0 ? days : EVERY_DAY, hour: at }
  }
  const plain = /^(\w+)?\s*([1-7](?:\s*,\s*[1-7])*)?\s*(\d{1,2}):(\d{2})$/.exec(rule.trim())
  if (!plain) return null
  const [, kind = '', on, hour, minute] = plain
  const days = on ? on.split(',').map((day) => Number(day) - 1) : /^weekday/i.test(kind) ? WORKDAYS : /^weekend/i.test(kind) ? [5, 6] : EVERY_DAY
  return { days, hour: Number(hour) + Number(minute) / 60 }
}

export function writeRule({ days, hour, other }: Rhythm): string {
  const [h, m] = clock(hour).split(':').map(Number)
  if (other !== undefined) return `${other.replace(/;?\s*BY(HOUR|MINUTE)=[^;\s]*/gi, '')};BYHOUR=${h};BYMINUTE=${m}`
  const at = `BYHOUR=${h};BYMINUTE=${m}`
  return days.length === 7 ? `FREQ=DAILY;${at}` : `FREQ=WEEKLY;BYDAY=${[...days].sort().map((day) => CODES[day]).join(',')};${at}`
}

export const fallsOn = ({ days }: Rhythm, day: Day): boolean => days.includes(weekdayOf(day))

/** The next time it comes round, in ms. */
export function nextOf(rhythm: Rhythm, now: number, tz: string): number | null {
  const today = dayAt(now, tz)
  for (let by = 0; by <= 7; by++) {
    const day = shiftDay(today, by)
    const at = fallsOn(rhythm, day) ? zonedToUtc(tupleOf(day), rhythm.hour, tz) : 0
    if (at > now) return at
  }
  return null
}
