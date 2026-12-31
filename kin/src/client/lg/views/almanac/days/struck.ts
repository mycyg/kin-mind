import { useSyncExternalStore } from 'react'
import type { CalendarItem, CycleTracker } from '../../lg-fetch.js'
import { updateCalendar, invalidateApi, tellOthers } from '../../lg-fetch.js'
import { deferChange, pushToast } from '../../../store.js'
import { daysBetween, shiftDay, type Day } from './dates.js'

type Struck = Readonly<Record<string, readonly Day[]>>
let now: Struck = {}
const listeners = new Set<() => void>()
const waiting = new Map<string, ReturnType<typeof deferChange>>()

export function strike(cycle: string, day: Day, on = true) {
  const key = cycle + ':' + day
  const clear = () => {
    waiting.delete(key)
    now = { ...now, [cycle]: now[cycle]?.filter(value => value !== day) ?? [] }
    for (const listener of listeners) listener()
  }
  if (!on) {
    if (waiting.get(key)?.cancel()) clear()
    return
  }
  if (waiting.has(key)) return waiting.get(key)?.undoUntil
  now = { ...now, [cycle]: [...(now[cycle] ?? []), day] }
  waiting.set(key, deferChange(async () => {
    try {
      const receipt = await updateCalendar({ kind: 'cycle', action: 'unlog', id: cycle, date: day })
      if (!('saved' in receipt && receipt.saved)) throw Error()
      invalidateApi('api/kin/calendar')
      tellOthers('api/kin/calendar')
    } catch { pushToast({ message: '这一天没能去掉', tone: 'warn' }) }
    finally { clear() }
  }))
  for (const listener of listeners) listener()
  return waiting.get(key)?.undoUntil
}

export const useStruck = (): Struck =>
  useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, () => now)

const USUAL_MARGIN = 2

/** The cycle with these beginnings, and what follows from them, worked out as the calendar does it. */
export function begunOn(cycle: CycleTracker, history: readonly Day[]): CycleTracker {
  const last = history.at(-1)
  if (last === undefined) return { ...cycle, history: [], nextPredicted: undefined, windowStart: undefined, windowEnd: undefined, state: 'predicted' }
  const next = shiftDay(last, Math.round(cycle.estimatedDays || cycle.priorDays))
  const { nextPredicted, windowStart, windowEnd } = cycle
  const known = nextPredicted !== undefined && windowStart !== undefined && windowEnd !== undefined
  const [before, after] = known ? [daysBetween(windowStart, nextPredicted), daysBetween(nextPredicted, windowEnd)] : [USUAL_MARGIN, USUAL_MARGIN]
  return { ...cycle, history: [...history], nextPredicted: next, windowStart: shiftDay(next, -before), windowEnd: shiftDay(next, after), state: 'predicted' }
}

/** As it was meant: without the days that were struck out, and two beginnings close together are one that began with the first. */
export function asMeant(cycle: CycleTracker, struck: Struck): CycleTracker {
  const least = (cycle.priorDays || cycle.estimatedDays) / 2
  const kept: Day[] = []
  for (const day of cycle.history) {
    const before = kept.at(-1)
    if (struck[cycle.id]?.includes(day) || (before !== undefined && daysBetween(before, day) < least)) continue
    kept.push(day)
  }
  return kept.length === cycle.history.length ? cycle : { ...begunOn(cycle, kept), state: cycle.state === 'paused' ? 'paused' : 'predicted' }
}

/** What the calendar wrote for a cycle moves with it when its beginning was corrected here. */
export function movedWith(item: CalendarItem, told: readonly CycleTracker[], meant: readonly CycleTracker[]): CalendarItem[] {
  const at = item.cycleId === undefined || !item.at ? -1 : told.findIndex((one) => one.id === item.cycleId)
  const [before, after] = [told[at], meant[at]]
  if (!item.at || before === after || !before?.nextPredicted) return [item]
  if (!after?.nextPredicted) return []
  return [{ ...item, at: shiftDay(item.at.slice(0, 10), daysBetween(before.nextPredicted, after.nextPredicted)) + item.at.slice(10) }]
}
