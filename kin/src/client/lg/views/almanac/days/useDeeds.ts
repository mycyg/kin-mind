/* What can be done with a thing where it stands. Each is seen at once, and leaves a trace by which one can have it back. */
import { useState } from 'react'
import type { RefObject } from 'react'
import { isDomElement, leave } from '../../../ui/motion.js'
import { itemName, sayDay } from '../../../words.js'
import type { Trace } from './Agenda.js'
import { shiftDay, type Day } from './dates.js'
import { editOf, idOf, kindOf, removalOf, type Edit, type Entry } from './entries.js'
import { TIME_TO_THINK } from './later.js'
import type { Postponed } from './postponed.js'
import type { Calendar } from './useCalendar.js'

export interface DeedsOptions {
  readonly root: RefObject<HTMLElement | null>
  readonly calendar: Calendar
  readonly postponed: Postponed
  readonly day: Day
  readonly today: Day
  readonly hour: number
  readonly tz: string
}

let serial = 0

export function useDeeds({ root, calendar, postponed, day, today, hour, tz }: DeedsOptions) {
  const [traces, setTraces] = useState<readonly Trace[]>([])
  const nameOf = (entry: Entry): string => itemName(entry.item, calendar.cycles, undefined, { tz })

  const edit = (entry: Entry, what: Edit): Promise<boolean> => {
    const asked = editOf(entry, what, tz)
    return asked ? calendar.change(asked.change, { items: { [idOf(entry.item)]: asked.patch } }) : Promise.resolve(false)
  }

  const toggle = (entry: Entry): void => {
    const { daily } = entry.item
    if (!daily) return
    const done = !entry.done
    void calendar.change({ toggleDaily: daily, done }, { items: { [idOf(entry.item)]: { checked: done, done: done || undefined, open: done ? undefined : true } } })
  }

  const leaves = async (entry: Entry): Promise<void> => {
    const row = root.current?.querySelector<HTMLElement>(`.day-card [data-key="${CSS.escape(entry.key)}"]`)
    if (isDomElement(row)) await leave(row, { to: 'right', distance: 30 })
  }
  /** Says what became of it. Returns the end of the trace. */
  const trace = (entry: Entry, words: string, undo?: () => void): (() => void) => {
    const key = `trace-${++serial}`
    const end = (): void => setTraces((all) => all.filter((one) => one.key !== key))
    const back = undo && ((): void => {
      end()
      undo()
    })
    setTraces((all) => [...all, { key, day, hour: entry.hour, words: `「${nameOf(entry)}」${words}`, undo: back }])
    return end
  }

  /** What is left over from a day that is gone goes to today, everything else a day further. A reminder has to lie ahead. */
  const nextDayOf = (entry: Entry): Day => {
    if (entry.day >= today) return shiftDay(entry.day, 1)
    return kindOf(entry.item) === 'reminder' && (entry.hour ?? 0) <= hour ? shiftDay(today, 1) : today
  }
  const putOff = async (entry: Entry): Promise<void> => {
    const next = nextDayOf(entry)
    await leaves(entry)
    const gone = kindOf(entry.item) === 'reminder' && entry.day < today
    const end = trace(entry, `挪到${sayDay(next, today, { tz: 'UTC' })}了`, gone ? undefined : () => void edit({ ...entry, day: next }, { day: entry.day, hour: entry.hour, until: entry.item.until }))
    setTimeout(end, TIME_TO_THINK)
    if (!(await edit(entry, { day: next }))) end()
  }
  const remove = async (entry: Entry): Promise<void> => {
    const request = removalOf(entry.item)
    if (!request) return
    await leaves(entry)
    const key = `entry-${entry.key}`
    const end = trace(entry, '已移除', () => void postponed.take(key))
    postponed.put(key, request, { items: { [idOf(entry.item)]: 'gone' } }, end)
  }

  return { nameOf, edit, toggle, nextDayOf, putOff, remove, traces }
}
export type Deeds = ReturnType<typeof useDeeds>
