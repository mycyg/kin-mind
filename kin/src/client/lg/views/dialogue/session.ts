/* The conversation as the host keeps it: found, held open, and read. */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'

import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

interface Observable<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
const nothing = (): void => undefined

export function useObservable<T>(source: Observable<T> | undefined): T | undefined {
  const subscribe = useCallback((notify: () => void) => source?.subscribe(notify) ?? nothing, [source])
  const read = useCallback(() => source?.getSnapshot(), [source])
  return useSyncExternalStore(subscribe, read, read)
}

export interface Held {
  readonly binding: SessionBinding | undefined
  readonly failed: boolean
  readonly again: () => void
}

export function useBinding(ctx: Context, sessionId: string | undefined): Held {
  const [binding, setBinding] = useState<SessionBinding>()
  const [failed, setFailed] = useState(false)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    setFailed(false)
    const sessions = ctx.sessions as unknown as ISessions | undefined
    if (!sessionId || !sessions?.retain) return undefined
    const controller = new AbortController()
    const { signal } = controller
    const held = sessions.retain(sessionId as SessionId, { source: 'kin', signal })
    held.ready.then(
      (value) => { if (!signal.aborted) setBinding(value) },
      () => { if (!signal.aborted) setFailed(true) },
    )
    return () => {
      controller.abort()
      held.release()
      setBinding(undefined)
    }
  }, [ctx, sessionId, tries])
  const again = useCallback(() => setTries((count) => count + 1), [])
  return { binding: binding?.sessionId === sessionId ? binding : undefined, failed, again }
}

/** True once something has been so for a while; what passes quickly is never mentioned. */
export function useLasting(is: boolean, ms: number): boolean {
  const [lasting, setLasting] = useState(false)
  useEffect(() => {
    if (!is) return undefined
    const timer = setTimeout(() => setLasting(true), ms)
    return () => {
      clearTimeout(timer)
      setLasting(false)
    }
  }, [is, ms])
  return is && lasting
}

const network = (notify: () => void): (() => void) => {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => {
    window.removeEventListener('online', notify)
    window.removeEventListener('offline', notify)
  }
}
export const useOnline = (): boolean => useSyncExternalStore(network, () => navigator.onLine !== false, () => true)
