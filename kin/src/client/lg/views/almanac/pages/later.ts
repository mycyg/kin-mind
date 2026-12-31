import { useCallback, useRef, useState } from 'react'
import { pushToast, deferChange } from '../../../store.js'
import { sayError } from '../../../words.js'

export interface Later {
  /** Things that are as good as gone. */
  readonly gone: ReadonlySet<string>
  readonly do: (id: string, message: string, act: () => Promise<unknown>) => void
}

export function useLater(): Later {
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set())
  const pending = useRef(new Map<string, ReturnType<typeof deferChange>>())

  const back = useCallback((id: string): void => {
    pending.current.delete(id)
    setGone((now) => new Set([...now].filter((other) => other !== id)))
  }, [])

  const begin = useCallback((id: string, message: string, act: () => Promise<unknown>): void => {
    if (pending.current.has(id)) return
    setGone((now) => new Set(now).add(id))
    const change = deferChange(() => {
      pending.current.delete(id)
      act().catch((error: unknown) => {
        back(id)
        pushToast({ message: sayError(error), tone: 'warn' })
      })
    })
    pending.current.set(id, change)
    pushToast({ id: change.requestId, undoUntil: change.undoUntil, message, action: { label: '撤销', run: () => { if (change.cancel()) back(id) } } })
  }, [back])

  return { gone, do: begin }
}
