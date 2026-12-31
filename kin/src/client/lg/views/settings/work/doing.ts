/* Things one asks for: what goes on, what went wrong, and what can still be taken back. */
import { useCallback, useState } from 'react'
import { pushToast } from '../../../store.js'
import { sayError } from '../../../words.js'

/** Something one asked for. Its key turns while it lasts; what went wrong is said in one sentence. */
export function useDoing() {
  const [doing, setDoing] = useState<string | null>(null)
  const run = useCallback(async <T,>(name: string, work: () => Promise<T>, kind: 'read' | 'save' | 'send' | 'act' = 'act'): Promise<T | undefined> => {
    setDoing(name)
    try {
      return await work()
    } catch (error) {
      const message = sayError(error, kind)
      if (message) pushToast({ message, tone: 'bad' })
      return undefined
    } finally {
      setDoing((now) => now === name ? null : now)
    }
  }, [])
  return { doing, run }
}

import { useLater as useChanges } from '../home/later.js'
export function useLater() {
  const { later, cancel } = useChanges()
  return { later, never: cancel }
}
