import { zonedParts, zonedToUtc } from '../engine/daylight.js'

/** Whatever the backend uses for a moment: ISO text, a plain day, the place's own clock without an offset, or milliseconds. */
export type At = string | number | Date | null | undefined
/** The time zone of the place. Without it, or if nobody knows it, the device's own. */
export interface Zone { tz?: string | null }
/** A length of time in its one unit. */
export interface Count { n: number; unit: string }

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const HALF_A_YEAR = 183

const PLAIN_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/
const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s?(?:Z|[+-]\d{2}:?\d{2})$/i
const CLOCK = /^(\d{1,2}):(\d{2})(?::\d{2})?$/

interface Moment { ms: number; year: number; month: number; day: number; hour: number; minute: number; wholeDay: boolean }

let device = { offset: NaN, tz: 'UTC' }
/** Asking Intl for the zone is slow, and it only matters again when the clock here has moved. */
function deviceZone(): string {
  const offset = new Date().getTimezoneOffset()
  if (offset !== device.offset) device = { offset, tz: new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }
  return device.tz
}
const zones = new Map<string, boolean>()
function zoneOf(zone?: Zone): string {
  const tz = zone?.tz
  if (tz && !zones.has(tz)) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz })
      zones.set(tz, true)
    } catch { zones.set(tz, false) }
  }
  return tz && zones.get(tz) ? tz : deviceZone()
}

const pad = (n: number) => String(n).padStart(2, '0')
/** Days since 1970, so that two dates can be subtracted whatever the clocks did in between. */
const dayNumber = ({ year, month, day }: Pick<Moment, 'year' | 'month' | 'day'>) => Date.UTC(year, month - 1, day) / DAY
const weekdayOf = (m: Moment) => WEEKDAYS[(dayNumber(m) % 7 + 11) % 7]!
/** Weeks begin on Monday. */
const weekOf = (m: Moment) => Math.floor((dayNumber(m) + 3) / 7)
const exists = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function onTheWall(found: RegExpExecArray, tz: string, wholeDay: boolean): Moment | null {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0] = found.slice(1).map(Number)
  if (!exists(year, month, day) || hour > 23 || minute > 59) return null
  return { ms: zonedToUtc([year, month, day], hour + minute / 60, tz), year, month, day, hour, minute, wholeDay }
}

function momentOf(at: At, zone?: Zone): Moment | null {
  if (!at) return null
  const tz = zoneOf(zone)
  let ms = NaN
  if (typeof at === 'string') {
    const text = at.trim()
    const day = PLAIN_DAY.exec(text)
    if (day) return onTheWall(day, tz, true)
    const wall = WALL_CLOCK.exec(text)
    if (wall) return onTheWall(wall, tz, false)
    if (INSTANT.test(text)) ms = Date.parse(text)
  } else ms = at instanceof Date ? at.getTime() : at
  if (!(ms > 0 && ms < 8.64e15)) return null
  const { year, month, day, hour, minute } = zonedParts(ms, tz)
  return { ms, year, month, day, hour, minute, wholeDay: false }
}

function between(at: At, now: At, zone?: Zone) {
  const there = momentOf(at, zone)
  const here = momentOf(now ?? Date.now(), zone)
  return there && here ? { there, here, days: dayNumber(there) - dayNumber(here) } : null
}

/** 12月30日; with weekday, 12月30日 周三. */
export function sayDate(at: At, zone?: Zone & { weekday?: boolean }): string {
  const m = momentOf(at, zone)
  return m ? `${m.month}月${m.day}日${zone?.weekday ? ' ' + weekdayOf(m) : ''}` : ''
}

/** 周三 */
export function sayWeekday(at: At, zone?: Zone): string {
  const m = momentOf(at, zone)
  return m ? weekdayOf(m) : ''
}

/** 2026年12月 */
export function sayMonth(at: At, zone?: Zone): string {
  const m = momentOf(at, zone)
  return m ? `${m.year}年${m.month}月` : ''
}

/** 2026年12月，今天: the small line beside the big date. Far from today it is only the month. */
export function sayPage(day: At, now?: At, zone?: Zone): string {
  const days = daysUntil(day, now, zone)
  const near = days === null || Math.abs(days) > 30 ? '' : ['昨天', '今天', '明天'][days + 1] ?? `${Math.abs(days)} 天${days > 0 ? '后' : '前'}`
  return [sayMonth(day, zone), near].filter(Boolean).join('，')
}

/** 今天, 明天, 昨天, 周五, 下周一, 1月6日, and 2027年8月1日 when the year would be a riddle. */
export function sayDay(at: At, now?: At, zone?: Zone): string {
  const found = between(at, now, zone)
  if (!found) return ''
  const { there, here, days } = found
  if (days === 0) return '今天'
  if (days === 1) return '明天'
  if (days === -1) return '昨天'
  if (days > 1 && days < 7) return (weekOf(there) > weekOf(here) ? '下' : '') + weekdayOf(there)
  const plain = there.year === here.year || Math.abs(days) < HALF_A_YEAR
  return `${plain ? '' : there.year + '年'}${there.month}月${there.day}日`
}

/** 16:00, also from a bare "7:05". Nothing for a whole day. */
export function sayTime(at: At, zone?: Zone): string {
  const clock = typeof at === 'string' ? CLOCK.exec(at.trim()) : null
  if (clock) {
    const hour = Number(clock[1]), minute = Number(clock[2])
    return hour > 24 || minute > 59 ? '' : `${pad(hour % 24)}:${pad(minute)}`
  }
  const m = momentOf(at, zone)
  return m && !m.wholeDay ? `${pad(m.hour)}:${pad(m.minute)}` : ''
}

/** 18:30 for the hour 18.5, the way hours of the day are kept in the settings. */
export function sayHour(hour: number | null | undefined): string {
  if (hour == null || !Number.isFinite(hour)) return ''
  const minutes = ((Math.round(hour * 60) % 1440) + 1440) % 1440
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}

/** 今天 16:00, 周五 09:00. A whole day has no clock: 1月6日. */
export function sayWhen(at: At, now?: At, zone?: Zone): string {
  return [sayDay(at, now, zone), sayTime(at, zone)].filter(Boolean).join(' ')
}

/** 1月1日到3日, 今天到周五, 今天 14:00 到 16:00. */
export function sayRange(from: At, until: At, now?: At, zone?: Zone): string {
  const a = momentOf(from, zone), b = momentOf(until, zone)
  if (!a || !b || b.ms <= a.ms) return sayWhen(from ?? until, now, zone)
  const days = dayNumber(b) - dayNumber(a)
  if (!a.wholeDay && !b.wholeDay) {
    return `${sayWhen(from, now, zone)} 到${days ? sayWhen(until, now, zone) : ' ' + sayTime(until, zone)}`
  }
  const first = sayDay(from, now, zone), last = sayDay(until, now, zone)
  return `${first}到${first.endsWith('日') && last.endsWith('日') && a.month === b.month ? b.day + '日' : last}`
}

function inOneUnit(ms: number): Count {
  if (Math.round(ms / MINUTE) < 60) return { n: Math.max(1, Math.round(ms / MINUTE)), unit: '分钟' }
  if (Math.round(ms / HOUR) < 24) return { n: Math.max(1, Math.round(ms / HOUR)), unit: '小时' }
  const days = Math.round(ms / DAY)
  if (days < 100) return { n: days, unit: '天' }
  return days < 700 ? { n: Math.round(days / 30.44), unit: '个月' } : { n: Math.round(days / 365.25), unit: '年' }
}
const inWords = ({ n, unit }: Count) => `${n} ${unit}`

/** 5 小时, 40 分钟, 3 天. */
export function saySpan(ms: number | null | undefined): string {
  return ms != null && Number.isFinite(ms) && ms > 0 ? inWords(inOneUnit(ms)) : ''
}

/** The number and the unit for the dial: 25 and 分钟, 4 and 小时. */
export function countdown(ms: number | null | undefined): Count {
  return ms != null && Number.isFinite(ms) && ms > 0 ? inOneUnit(ms) : { n: 0, unit: '分钟' }
}

/** How far the hand has turned the day: 3 小时后, 2 小时前, 现在. */
export function sayShift(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || Math.abs(ms) < MINUTE) return '现在'
  return inWords(inOneUnit(Math.abs(ms))) + (ms > 0 ? '后' : '前')
}

/** Within the same day, or across one night, the clock counts; after that the days do. */
const byTheClock = (ms: number, days: number) => days === 0 || ms < 12 * HOUR
const hoursAtMost = (ms: number) => inWords(inOneUnit(Math.min(ms, 23 * HOUR)))

/** 刚刚, 18 分钟前, 5 小时前, 昨天, 3 天前, 12月1日. */
export function sayAgo(at: At, now?: At, zone?: Zone): string {
  const found = between(at, now, zone)
  if (!found) return ''
  const { there, here, days } = found
  const gone = here.ms - there.ms
  if (there.wholeDay ? days > 0 : gone < -2 * MINUTE) return sayIn(at, now, zone)
  if (there.wholeDay && days === 0) return '今天'
  if (!there.wholeDay && gone < 2 * MINUTE) return '刚刚'
  if (!there.wholeDay && byTheClock(gone, days)) return hoursAtMost(gone) + '前'
  return days === -1 ? '昨天' : days > -7 ? `${-days} 天前` : sayDay(at, now, zone)
}

/** 马上, 25 分钟后, 4 小时后, 明天, 5 天后, 2月14日. */
export function sayIn(at: At, now?: At, zone?: Zone): string {
  const found = between(at, now, zone)
  if (!found) return ''
  const { there, here, days } = found
  const ahead = there.ms - here.ms
  if (there.wholeDay ? days < 0 : ahead < -2 * MINUTE) return sayAgo(at, now, zone)
  if (there.wholeDay && days === 0) return '今天'
  if (!there.wholeDay && ahead < MINUTE) return '马上'
  if (!there.wholeDay && byTheClock(ahead, days)) return hoursAtMost(ahead) + '后'
  return days === 1 ? '明天' : days <= 30 ? `${days} 天后` : sayDay(at, now, zone)
}

/** Whole days from now, negative for the past, null when it is not a moment. */
export function daysUntil(at: At, now?: At, zone?: Zone): number | null {
  return between(at, now, zone)?.days ?? null
}

/** Milliseconds, or null when it is not a moment. A plain day begins at its midnight there. */
export function msOf(at: At, zone?: Zone): number | null {
  return momentOf(at, zone)?.ms ?? null
}
