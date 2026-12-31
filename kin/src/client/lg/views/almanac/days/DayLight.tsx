/* The day as light. The tube knows how to be touched; here it learns what happened that day, and what to do with a drop. */
import { useCallback, useMemo } from 'react'
import type { DayTimelineData } from '../../../../api.js'
import { DayTube, type DayItem } from '../../../art/index.js'
import { hourSays, itemName } from '../../../words.js'
import type { CycleTracker } from '../../lg-fetch.js'
import { dayAt, hourNow, tupleOf, type Day } from './dates.js'
import { kindOf, type Entry } from './entries.js'
import type { Spot } from './place.js'

/** Something that is still being written. */
export interface Guess {
  readonly hour: number
  readonly title: string
}
export const DRAFT = 'draft'

export interface DayLightProps {
  readonly day: Day
  readonly today: Day
  readonly now: number
  readonly spot: Spot
  readonly entries: readonly Entry[]
  readonly cycles: readonly CycleTracker[]
  readonly draft: Guess | null
  /** The weather of that day, and how she felt. */
  readonly timeline: DayTimelineData | undefined
  readonly lit: string | null
  readonly onLit: (key: string | null) => void
  readonly onHour: (hour: number | null) => void
  readonly onMoving: (key: string, hour: number) => void
  readonly onMove: (key: string, hour: number) => void | Promise<unknown>
  readonly onOpen: (key: string) => void
  readonly onMenu: (key: string, source: HTMLElement) => void
  readonly onAdd: (hour: number, source: HTMLElement) => Promise<unknown>
}

const DROPS: Readonly<Record<Entry['family'], DayItem['kind']>> = { yours: 'yours', hers: 'hers', date: 'date', span: 'date', cycle: 'date', routine: 'hers' }

export function DayLight({ day, today, now, spot, entries, cycles, draft, timeline, ...hand }: DayLightProps) {
  const { scene, lat, lon, tz, weather } = spot
  const isToday = day === today
  const hour = hourNow(now, tz)

  const place = useMemo(() => ({ scene, date: tupleOf(day), lat, lon, tz, weather: isToday ? weather : null }), [scene, day, lat, lon, tz, isToday, weather])
  const items = useMemo((): DayItem[] => {
    const drops = entries.filter((entry) => entry.hour !== null && entry.day === day).map((entry): DayItem => {
      const kind = kindOf(entry.item)
      const own = kind === 'daily' || kind === 'reminder'
      return {
        id: entry.key, at: entry.hour ?? 0, title: itemName(entry.item, cycles, undefined, { tz }), kind: DROPS[entry.family], done: entry.done || entry.over,
        movable: own, early: own ? entry.item.remindBeforeMinutes : undefined,
      }
    })
    return draft === null ? drops : [...drops, { id: DRAFT, at: draft.hour, title: draft.title || '新的这件', kind: 'yours', movable: true, draft: true }]
  }, [entries, cycles, day, draft, tz])

  // the weather of an hour is known by its moment, so that it never speaks for another day
  const story = useMemo(() => ({
    snapshots: timeline?.date === day ? timeline.snapshots : [],
    hourlyWeather: (timeline?.date === day ? timeline.hourlyWeather ?? [] : []).flatMap((one) => {
      const at = Date.parse(one.fxTime)
      return Number.isFinite(at) && dayAt(at, tz) === day ? [{ ...one, localHour: hourNow(at, tz) }] : []
    }),
  }), [timeline, day, tz])
  const felt = isToday ? hour : day < today ? 24 : -1
  const says = useCallback((at: number) => hourSays(story, at, felt) || null, [story, felt])

  return <DayTube place={place} now={hour} today={isToday} items={items} says={says} {...hand} />
}
