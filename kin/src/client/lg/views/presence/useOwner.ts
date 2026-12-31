import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchOwnerState, postOwnerState } from '../../../api.js'
import type { OwnerStateAction, OwnerStateData } from '../../../api.js'

const EVERY = 180_000
/** Whoever comes back sooner than this finds what was read last. */
const RECENT = 60_000

export interface OwnerReadings {
  readonly owner: OwnerStateData | undefined
  readonly failed: boolean
  readonly retry: () => void
  /** Rejects when it could not be written down. */
  readonly act: (action: OwnerStateAction) => Promise<void>
}

/** How you are. A correction already answers with the new readings, so the phone is not asked again to confirm it. */
export function useOwner(day: string, isHere: boolean): OwnerReadings {
  const [owner, setOwner] = useState<OwnerStateData>()
  const [failed, setFailed] = useState(false)
  const asked = useRef(0)
  const saving = useRef(false)
  const last = useRef({ day: '', at: -Infinity })
  const read = useCallback(async (): Promise<void> => {
    if (saving.current || document.hidden) return
    const mine = ++asked.current
    try {
      const data = await fetchOwnerState()
      if (mine !== asked.current) return
      last.current = { day, at: performance.now() }
      setOwner(data)
      setFailed(false)
    } catch {
      if (mine === asked.current) setFailed(true)
    }
  }, [day])
  useEffect(() => {
    if (!isHere) return undefined
    if (last.current.day !== day || performance.now() - last.current.at > RECENT) void read()
    const look = (): void => void read()
    const timer = setInterval(look, EVERY)
    document.addEventListener('visibilitychange', look)
    return () => {
      asked.current++
      clearInterval(timer)
      document.removeEventListener('visibilitychange', look)
    }
  }, [read, day, isHere])
  const act = useCallback(async (action: OwnerStateAction): Promise<void> => {
    saving.current = true
    asked.current++
    try {
      setOwner(await postOwnerState(action))
      setFailed(false)
    } finally {
      saving.current = false
    }
  }, [])
  const known = owner && (owner.axes || owner.status === 'opted-out') ? owner : undefined
  return { owner: known, failed, retry: () => void read(), act }
}
