import { useState } from 'react'
import { sorry } from './room.js'

type Page<T> = { events: T[]; has_more?: boolean; next_offset?: number }

export function useMore<T>(first: Page<T> | undefined, read: (offset: number) => Promise<Page<T>>) {
  const [tail, setTail] = useState<{ first: Page<T>; page: Page<T> }>()
  const [busy, setBusy] = useState(false)
  const page = first && tail?.first === first ? tail.page : first
  async function load() {
    if (busy || !first || !page?.has_more) return
    setBusy(true)
    try {
      const next = await read(page.next_offset ?? page.events.length)
      setTail({ first, page: { ...next, events: [...page.events, ...next.events] } })
    } catch (error) { sorry(error, 'read') } finally { setBusy(false) }
  }
  return { page, busy, load }
}
