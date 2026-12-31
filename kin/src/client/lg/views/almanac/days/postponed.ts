/* A change that is seen at once and asked for only when the time to think is over. */
import { useMemo, useRef } from 'react'
import type { CalendarChange } from '../../lg-fetch.js'
import { useLater } from './later.js'
import type { Calendar, Overlay } from './useCalendar.js'

export interface Postponed {
  /** `sent` is told when it can no longer be taken back. */
  readonly put: (key: string, request: CalendarChange, seen: Overlay, sent?: () => void) => void
  /** Everything as it was. False if it was too late. */
  readonly take: (key: string) => boolean
}

export function usePostponed(calendar: Pick<Calendar, 'change' | 'pretend'>, here: boolean): Postponed {
  const later = useLater(here)
  const { change, pretend } = calendar
  const backs = useRef(new Map<string, () => void>())
  return useMemo((): Postponed => {
    const take = (key: string): boolean => {
      if (!later.take(key)) return false
      backs.current.get(key)?.()
      return backs.current.delete(key)
    }
    return {
      take,
      put: (key, request, seen, sent) => {
        take(key)
        const back = pretend(seen)
        backs.current.set(key, back)
        later.put(key, () => {
          backs.current.delete(key)
          void change(request, seen)
          back()
          sent?.()
        })
      },
    }
  }, [later, change, pretend])
}
