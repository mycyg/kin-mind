import { useMemo, useRef } from 'react'
import { deferChange } from '../../../store.js'
export const TIME_TO_THINK = 6000

export interface Later {
  /** Runs `run` in a while. The same key again: only the last one counts. */
  readonly put: (key: string, run: () => void) => number
  /** Calls it off. False if it has gone out already. */
  readonly take: (key: string) => boolean
}

export function useLater(_here = true, ms = TIME_TO_THINK): Later {
  const waiting = useRef(new Map<string, ReturnType<typeof deferChange>>())
  return useMemo(() => {
    const take = (key: string) => !!waiting.current.get(key)?.cancel() && waiting.current.delete(key)
    return { take, put(key: string, run: () => void) {
      take(key)
      const change = deferChange(() => { waiting.current.delete(key); run() }, ms)
      waiting.current.set(key, change)
      return change.undoUntil
    } }
  }, [ms])
}
