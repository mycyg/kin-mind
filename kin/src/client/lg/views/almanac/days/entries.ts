/* What stands on a day, made from what the calendar sends: when, whose, and what can be done with it. */
import type { CalendarChange, CalendarItem, CycleTracker } from '../../lg-fetch.js'
import { dayOf, daysBetween, hourOf, instantOf, clock, shiftDay, type Day } from './dates.js'

/** yours: you planned it. hers: something of her own. date: a day one keeps. span: several days with one name. cycle: what comes round again. routine: what is fixed. */
export type Family = 'yours' | 'hers' | 'date' | 'span' | 'cycle' | 'routine'
export type Shelf = 'outing' | 'diary' | 'letters' | 'dreams'

export interface Entry {
  /** Stays the same while a new entry gets its real id. */
  readonly key: string
  readonly item: CalendarItem
  readonly day: Day
  readonly last: Day
  /** null: the whole day */
  readonly hour: number | null
  readonly family: Family
  /** Ticked off. */
  readonly done: boolean
  /** Not to be ticked off, but over: a reminder that has been given. */
  readonly over: boolean
}

/** The part of an id both the list and an answer agree on. */
export const idOf = (item: CalendarItem): string => item.daily ?? item.reminderId ?? item.mark ?? item.id

const PLANS = new Set<string>(['daily', 'reminder'])
/** Marks are called 'period' by the calendar: a stretch of days, nothing to do with a cycle. */
const STRETCH = new Set<string>(['period', 'mark'])
/** A reminder the calendar wrote for a cycle. Its words are meant for her. */
const FOR_A_CYCLE = /^周期(?:预告|待确认)：|kin_cycle/
/** Belongs to a cycle, also where the calendar does not say to which. Nothing of it is written over or taken away as if it were yours. */
const isOfCycle = (item: CalendarItem): boolean => item.kind === 'cycle' || Boolean(item.cycleId) || FOR_A_CYCLE.test(item.title)

function familyOf(item: CalendarItem, days: number): Family {
  if (isOfCycle(item)) return 'cycle'
  if (days > 0) return 'span'
  if (item.kind === 'anniversary') return 'date'
  if (item.kind === 'routine') return 'routine'
  return PLANS.has(item.kind) || STRETCH.has(item.kind) ? 'yours' : 'hers'
}

export function entriesOf(items: readonly CalendarItem[], tz: string, keys: ReadonlyMap<string, string>): Entry[] {
  const used = new Set<string>()
  return items.flatMap((item): Entry[] => {
    if (!item.at) return []
    const day = dayOf(item.at, tz)
    const last = item.until ? dayOf(item.until, tz) : day
    const id = idOf(item)
    let key = keys.get(id) ?? id
    while (used.has(key)) key += '+'
    used.add(key)
    // a dream is known by its night, not by a minute
    const hour = item.kind === 'dream' ? null : hourOf(item.at, tz)
    return [{ key, item, day, last, hour, family: familyOf(item, daysBetween(day, last)), done: Boolean(item.daily && (item.checked || item.done)), over: Boolean(item.reminderId && item.done) }]
  }).sort(inOrder)
}
/** Whole days first, then by the clock. */
const inOrder = (a: Entry, b: Entry): number => a.day.localeCompare(b.day) || (a.hour ?? -1) - (b.hour ?? -1)

export const standsOn = (entry: Entry, day: Day): boolean => entry.day <= day && day <= entry.last

/** What the calendar lets you change: a plan, a reminder, a stretch of days. */
export type Kind = 'daily' | 'reminder' | 'mark'
export function kindOf(item: CalendarItem): Kind | null {
  if (isOfCycle(item)) return null
  return item.daily ? 'daily' : item.reminderId ? 'reminder' : item.mark ? 'mark' : null
}

/** The fixed thing whose turn this is. */
export const routineOf = (item: CalendarItem): string | null => (item.kind === 'routine' ? /^(.+)@/.exec(item.id)?.[1] ?? null : null)

export const SHELVES: Readonly<Partial<Record<CalendarItem['kind'], Shelf>>> = { letter: 'letters', darkroom: 'letters', diary: 'diary', dream: 'dreams', outing: 'outing' }

export function removalOf(item: CalendarItem): CalendarChange | null {
  if (isOfCycle(item)) return null
  return item.daily ? { removeDaily: item.daily } : item.reminderId ? { removeReminder: item.reminderId } : item.mark ? { unmark: item.mark } : item.schedule ? { remove: item.schedule } : null
}

/** What may be different about an entry afterwards. Left out: as it was. */
export interface Edit {
  readonly title?: string
  readonly day?: Day
  /** null: the whole day */
  readonly hour?: number | null
  readonly last?: Day | null
  readonly early?: number
  readonly recipient?: string
  /** The very end it had, to take a move back. */
  readonly until?: string
}

/** Where it ends once its beginning has moved: as long after it as before. Of an end that stays where it was nothing is said. */
function endAfter({ at, until }: CalendarItem, moment: string, days: number): string | undefined {
  if (!until) return undefined
  if (until.length === 10) return days ? shiftDay(until, days) : undefined
  const moved = Date.parse(moment) - Date.parse(at ?? moment)
  return moved ? new Date(Date.parse(until) + moved).toISOString() : undefined
}

export function editOf(entry: Entry, edit: Edit, tz: string): { readonly change: CalendarChange; readonly patch: Partial<CalendarItem> } | null {
  const { item } = entry
  const kind = kindOf(item)
  if (!kind) return null
  const { title = item.title, day = entry.day, early, recipient } = edit
  const hour = edit.hour === undefined ? entry.hour : edit.hour
  const about = { title, ...(early === undefined ? {} : { remindBeforeMinutes: early }), ...(recipient === undefined ? {} : { recipient }) }
  const seen: Partial<CalendarItem> = { title, ...(early === undefined ? {} : { remindBeforeMinutes: early || undefined }), ...(recipient === undefined ? {} : { recipient, recipientName: undefined }) }
  const id = idOf(item)
  if (kind === 'mark') {
    const last = edit.last ?? (edit.day === undefined ? entry.last : edit.day > entry.last ? edit.day : entry.last)
    return { change: { kind: 'edit', entryKind: 'mark', id, date: day, to: last, ...about }, patch: { ...seen, at: day, until: last } }
  }
  const at = hour === null ? day : `${day}T${clock(hour)}:00`
  if (kind === 'daily') return { change: { kind: 'edit', entryKind: 'daily', id, date: day, at: hour === null ? '' : `${day}T${clock(hour)}`, ...about }, patch: { ...seen, at } }
  const moment = instantOf(day, hour ?? 9, tz)
  const until = edit.until ?? (edit.last === undefined ? endAfter(item, moment, daysBetween(entry.day, day)) : edit.last)
  return { change: { kind: 'edit', entryKind: 'reminder', id, date: day, at: moment, ...(until === undefined ? {} : { until }), ...about }, patch: { ...seen, at: moment, ...(until === undefined ? {} : { until: until ?? undefined }) } }
}

/** Something new, before the calendar has given it an id. */
export interface Fresh {
  readonly kind: Kind
  readonly title: string
  readonly day: Day
  readonly hour: number | null
  readonly last: Day | null
  readonly early: number
  readonly recipient: string
}
export function creationOf(fresh: Fresh, tz: string): CalendarChange {
  const { kind, title, day, hour, last, early, recipient } = fresh
  const alert = { recipient, remindBeforeMinutes: early }
  if (kind === 'mark') return { from: day, to: last ?? day, text: title, ...alert }
  if (kind === 'daily') return { daily: { day, time: hour === null ? undefined : clock(hour), text: title, ...alert } }
  return { at: instantOf(day, hour ?? 9, tz), until: last, text: title, ...alert }
}
export function likenessOf(fresh: Fresh, id: string, tz: string): CalendarItem {
  const { kind, title, day, hour, last, early, recipient } = fresh
  const shared = { id, title, by: 'owner' as const, open: true as const, recipient, remindBeforeMinutes: early || undefined }
  if (kind === 'mark') return { ...shared, kind: 'period', at: day, until: last ?? day, mark: id }
  if (kind === 'daily') return { ...shared, kind: 'daily', at: hour === null ? day : `${day}T${clock(hour)}:00`, daily: id, checked: false }
  return { ...shared, kind: 'reminder', at: instantOf(day, hour ?? 9, tz), until: last ?? undefined, reminderId: id }
}

/** Days in the month that belong to a period: those on which it was here, and those on which it is likely. */
export interface Tide {
  readonly from: Day
  readonly last: Day
  readonly likely: boolean
}
export function tidesOf(cycles: readonly CycleTracker[], isPeriod: (cycle: CycleTracker) => boolean, today: Day): Tide[] {
  return cycles.filter(isPeriod).flatMap((cycle): Tide[] => {
    const stays = Math.max(1, cycle.durationDays ?? 1)
    const was = cycle.history.map((from): Tide => ({ from, last: addDays(from, stays - 1), likely: false }))
    const { windowStart, windowEnd } = cycle
    const comes = cycle.state !== 'paused' && windowStart && windowEnd && windowEnd >= today
    return comes ? [...was, { from: windowStart, last: windowEnd, likely: true }] : was
  })
}
const addDays = (day: Day, by: number): Day => new Date(Date.parse(day) + by * 86_400_000).toISOString().slice(0, 10)
