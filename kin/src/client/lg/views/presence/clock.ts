/* The clock of the place outside. Every hour on this page is an hour there, so that the time and the light agree. */
import { useEffect, useMemo, useState } from 'react'
import { placeFor, type AmbientSnapshot, type AppearanceData } from '../lg-fetch.js'
import { hourAt, zonedParts, zonedToUtc } from '../../engine/daylight.js'
import type { DayTuple } from '../../engine/types.js'
import { nearHere } from '../../engine/where.js'

const MINUTE = 60_000
const thisMinute = (): number => Math.floor(Date.now() / MINUTE) * MINUTE

/** Moves when the minute does, and when somebody comes back to the page. */
function useMinute(): number {
  const [now, setNow] = useState(thisMinute)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const tick = (): void => {
      clearTimeout(timer)
      setNow(thisMinute())
      timer = setTimeout(tick, MINUTE - (Date.now() % MINUTE) + 20)
    }
    const look = (): void => {
      if (!document.hidden) tick()
    }
    tick()
    document.addEventListener('visibilitychange', look)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', look)
    }
  }, [])
  return now
}

export interface PlaceClock {
  readonly tz: string
  readonly now: number
  /** 0..24, to the minute. */
  readonly hour: number
  readonly date: DayTuple
  /** 2026-12-30 */
  readonly day: string
  readonly lat: number
  readonly lon: number
  /** Somebody has said where that is. */
  readonly known: boolean
}

export function usePlaceClock(ambient: AmbientSnapshot | null, appearance: AppearanceData | null): PlaceClock {
  const now = useMinute()
  const place = placeFor(ambient, appearance)
  const tz = place?.tz || ambient?.astronomy?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone
  const known = typeof place?.lat === 'number' && typeof place.lon === 'number'
  const { lat, lon } = known ? place : nearHere()
  return useMemo(() => {
    const { year, month, day } = zonedParts(now, tz)
    return { tz, now, hour: hourAt(now, tz), date: [year, month, day], day: [year, String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-'), lat, lon, known }
  }, [now, tz, lat, lon, known])
}

/** The moment an hour of today begins there; hour 24 is the midnight that ends the day. */
export const momentOf = ({ date, tz }: Pick<PlaceClock, 'date' | 'tz'>, hour: number): number => zonedToUtc(date, hour, tz)
