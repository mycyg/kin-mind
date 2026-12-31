/* What a cycle looks like after one more beginning has been written down, before the calendar has worked it out itself. */
import type { CycleTracker } from '../../lg-fetch.js'
import type { Day } from './dates.js'
import type { Entry } from './entries.js'
import { idOf } from './entries.js'
import { begunOn } from './struck.js'
import type { Overlay } from './useCalendar.js'

/** What the calendar had said about this cycle no longer holds. */
export function overlayOf(cycle: CycleTracker, day: Day, entries: readonly Entry[]): Overlay {
  const stale = entries.filter(({ item }) => item.cycleId === cycle.id || (item.kind === 'cycle' && item.title === cycle.title))
  return {
    cycles: { [cycle.id]: begunOn(cycle, [...new Set([...cycle.history, day])].sort()) },
    items: Object.fromEntries(stale.map(({ item }) => [idOf(item), 'gone' as const])),
  }
}
