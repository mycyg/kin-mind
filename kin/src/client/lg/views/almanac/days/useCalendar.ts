/* The calendar for the month one looks at and the two beside it. What you change is there at once; the calendar is asked
   afterwards, and if it says no, everything goes back and one sentence says why. */
import { useCallback, useMemo, useRef, useState } from 'react'
import { invalidateApi, useApi } from '../../../../api.js'
import type { CalendarChange, CalendarData, CalendarItem, CalendarRoutine, CycleTracker, RecipientOption } from '../../lg-fetch.js'
import { calendarUrl, updateCalendar } from '../../lg-fetch.js'
import { sayError } from '../../../words.js'
import { pushToast } from '../../../store.js'
import { creationOf, entriesOf, idOf, likenessOf, type Entry, type Fresh } from './entries.js'
import { instantOf, sheetStart, shiftDay, type Day } from './dates.js'
import { asMeant, movedWith, useStruck } from './struck.js'

const EVERY_MINUTE = 60_000
/** Always somebody to give a thing to, also before the calendar has answered. */
const HERSELF: RecipientOption = { id: 'own', name: 'Kin' }

type Patch<T> = Partial<T> | 'gone'
export interface Overlay {
  readonly items?: Readonly<Record<string, Patch<CalendarItem>>>
  readonly routines?: Readonly<Record<string, Patch<CalendarRoutine>>>
  readonly cycles?: Readonly<Record<string, Patch<CycleTracker>>>
}

interface Held {
  readonly data: CalendarData
  readonly from: Day
  readonly to: Day
}

export interface Calendar {
  readonly entries: readonly Entry[]
  /** What is still open and has no day. */
  readonly someday: readonly CalendarItem[]
  readonly routines: readonly CalendarRoutine[]
  readonly cycles: readonly CycleTracker[]
  readonly recipients: readonly RecipientOption[]
  /** Whether anything is known about a day yet. */
  readonly knows: (day: Day) => boolean
  /** Something has been read. */
  readonly ready: boolean
  readonly failed: boolean
  readonly partial: boolean
  readonly reload: () => void
  /** Sends a change. `seen` is how things look until the calendar has answered. Resolves to whether it was kept. */
  readonly change: (request: CalendarChange, seen?: Overlay) => Promise<boolean>
  /** The same look, for something that has not been sent yet. Returns the way back. */
  readonly pretend: (seen: Overlay) => () => void
  readonly add: (fresh: Fresh) => Promise<boolean>
}

const over = <T extends object>(list: readonly T[], idOfOne: (one: T) => string, layers: readonly (Readonly<Record<string, Patch<T>>> | undefined)[]): readonly T[] => {
  const some = layers.filter((layer) => layer !== undefined)
  if (some.length === 0) return list
  return list.flatMap((one) => {
    let now: T | null = one
    for (const layer of some) {
      const patch: Patch<T> | undefined = layer[idOfOne(one)]
      if (patch !== undefined && now !== null) now = patch === 'gone' ? null : { ...now, ...patch }
    }
    return now === null ? [] : [now]
  })
}

/** The id under which an answer says it keeps something new. */
function keptAs(answer: Awaited<ReturnType<typeof updateCalendar>>): string | null {
  if ('daily' in answer) return answer.daily.id
  if ('reminder' in answer) return answer.reminder.id
  return 'mark' in answer ? answer.mark.id : null
}

let serial = 0

/** Three months of the calendar around one. While others are on their way, what is known of the last ones stays. */
function useMonths(month: number | null, tz: string, here: boolean) {
  const from = month === null ? '' : sheetStart(month - 1)
  const to = month === null ? '' : shiftDay(sheetStart(month + 1), 42)
  const { data, error, reload } = useApi<CalendarData>(month === null ? undefined : calendarUrl(instantOf(from, 0, tz), instantOf(to, 0, tz)), here ? EVERY_MINUTE : undefined)
  const [held, setHeld] = useState<Held | null>(null)
  if (data !== undefined && held?.data !== data) setHeld({ data, from, to })
  return { held: month === null ? null : held, failed: error !== undefined, reload }
}

const isIn = (held: Held | null, day: Day): boolean => held !== null && held.from <= day && day < held.to
const unique = (items: readonly CalendarItem[]): CalendarItem[] => [...new Map(items.map((item) => [item.id, item])).values()]

/** `month` is the one that is shown, `own` the one of the chosen day: one can leaf far away from it, and the day still knows what it holds. */
export function useCalendar(month: number, own: number, tz: string, here: boolean): Calendar {
  const around = useMonths(month, tz, here)
  const apart = useMonths(Math.abs(month - own) > 1 ? own : null, tz, here)

  const [layers, setLayers] = useState<ReadonlyMap<number, Overlay>>(new Map())
  const [fresh, setFresh] = useState<readonly CalendarItem[]>([])
  const [keys, setKeys] = useState<ReadonlyMap<string, string>>(new Map())
  const reload = async (): Promise<void> => {
    await Promise.all([around.reload(), apart.reload()])
  }
  const latest = useRef({ reload, tz })
  latest.current = { reload, tz }

  const pretend = useCallback((seen: Overlay): (() => void) => {
    const id = ++serial
    setLayers((now) => new Map(now).set(id, seen))
    return () =>
      setLayers((now) => {
        const next = new Map(now)
        next.delete(id)
        return next
      })
  }, [])

  const again = useCallback(async (): Promise<void> => {
    invalidateApi('api/kin/calendar')
    await latest.current.reload()
  }, [])

  // one after the other, in the order in which they were meant
  const line = useRef<Promise<unknown>>(Promise.resolve())
  const send = useCallback(async (request: CalendarChange) => {
    const sent = line.current.then(() => updateCalendar(request))
    line.current = sent.catch(() => undefined)
    const answer = await sent
    if ('removed' in answer && !answer.removed) throw Object.assign(new Error('没有这个安排'), { status: 404 })
    return answer
  }, [])

  const change = useCallback(async (request: CalendarChange, seen?: Overlay): Promise<boolean> => {
    const back = seen && pretend(seen)
    try {
      await send(request)
      await again()
      return true
    } catch (problem) {
      const words = sayError(problem, 'save')
      if (words) pushToast({ message: words, tone: 'warn' })
      return false
    } finally {
      back?.()
    }
  }, [again, pretend, send])

  const add = useCallback(async (one: Fresh): Promise<boolean> => {
    const id = `fresh-${++serial}`
    const zone = latest.current.tz
    setFresh((now) => [...now, likenessOf(one, id, zone)])
    try {
      const real = keptAs(await send(creationOf(one, zone)))
      if (real) setKeys((now) => new Map(now).set(real, id))
      await again()
      return true
    } catch (problem) {
      const words = sayError(problem, 'save')
      if (words) pushToast({ message: words, tone: 'warn' })
      return false
    } finally {
      setFresh((now) => now.filter((item) => item.id !== id))
    }
  }, [again, send])

  const [first, second] = [around.held, apart.held]
  const known = first?.data ?? second?.data
  const seen = useMemo(() => [...layers.values()], [layers])
  const struck = useStruck()
  const told = useMemo(() => over(known?.cycles ?? [], (one) => one.id, seen.map((layer) => layer.cycles)), [known, seen])
  const cycles = useMemo(() => told.map((one) => asMeant(one, struck)), [told, struck])
  const items = useMemo(() => {
    const real = unique([...(first?.data.items ?? []), ...(second?.data.items ?? [])])
    const arrived = new Set(real.map((item) => keys.get(idOf(item))))
    return over([...real, ...fresh.filter((item) => !arrived.has(item.id))], idOf, seen.map((layer) => layer.items)).flatMap((item) => movedWith(item, told, cycles))
  }, [first, second, fresh, keys, seen, told, cycles])
  const entries = useMemo(() => entriesOf(items, tz, keys), [items, tz, keys])
  const someday = useMemo(() => items.filter((item) => !item.at && item.open), [items])
  const routines = useMemo(() => over(known?.routines ?? [], (one) => one.id, seen.map((layer) => layer.routines)), [known, seen])
  const recipients = known?.recipients?.length ? known.recipients : EVERYBODY_KNOWN
  const knows = useCallback((day: Day) => isIn(first, day) || isIn(second, day), [first, second])

  return {
    entries, someday, routines, cycles, recipients, knows, change, pretend, add,
    ready: known !== undefined,
    failed: known === undefined && (around.failed || apart.failed),
    partial: known?.partial ?? false,
    reload: () => void reload(),
  }
}

export const OWNER = 'person:person_a'
const EVERYBODY_KNOWN: readonly RecipientOption[] = [HERSELF, { id: OWNER, name: '你' }]
