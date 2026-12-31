/* Forgetting takes a moment: copies, notes and old versions go as well. Until then she says so, and says when it is over. */
import { useEffect, useState } from 'react'
import { memoryAction } from '../../lg-fetch.js'
import type { MemoryCleanupStatus } from '../../lg-fetch.js'

/** She looks again soon at first, then more and more seldom. */
const FIRST_PAUSE = 1200, LONGEST_PAUSE = 8000
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Ends when nothing of it is left anywhere. Rejects if something could not be cleared away. */
export async function untilGone(receipt: MemoryCleanupStatus, goesOn: () => boolean = () => true): Promise<void> {
  let status = receipt, pause = FIRST_PAUSE
  while (goesOn() && status.cleanup === 'pending') {
    await wait(pause)
    pause = Math.min(LONGEST_PAUSE, pause * 1.5)
    try {
      status = await memoryAction({ action: 'cleanup-status', job_ids: status.job_ids?.length ? status.job_ids : undefined })
    } catch { /* it is asked again after the next pause */ }
  }
  if (status.cleanup_error) throw new Error(status.cleanup_error)
}

type Clearing = 'none' | 'going' | 'over' | 'stuck'

/** What is left from the last time one was here. */
export function useClearing(): { readonly state: Clearing; readonly again: () => void } {
  const [state, setState] = useState<Clearing>('none')
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    let here = true
    void (async () => {
      try {
        const status = await memoryAction({ action: 'cleanup-status' })
        if (!here || (status.cleanup !== 'pending' && !status.cleanup_error)) {
          if (here) setState('none')
          return
        }
        setState('going')
        await untilGone(status, () => here)
        if (!here) return
        setState('over')
        await wait(2600)
        if (here) setState('none')
      } catch { if (here) setState((now) => (now === 'none' ? 'none' : 'stuck')) }
    })()
    return () => { here = false }
  }, [turn])
  return { state, again: () => setTurn((n) => n + 1) }
}
