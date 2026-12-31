/* What she has said while nobody was looking: counted, and told once. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import { isDesktopNotifyMuted } from '../../../Settings.js'
import type { Hers, Item } from './turns.js'

export interface UnseenOptions {
  readonly sessionId: string | undefined
  readonly ready: boolean
  readonly items: readonly Item[]
  /** The last thing she said to the end. */
  readonly latest: Hers | undefined
  readonly visible: boolean
  readonly atEnd: MutableRefObject<boolean>
  /** She has said something new, and the conversation was closed. */
  readonly onMissed: (said: Hers) => void
  /** The notice of the desktop was pressed. */
  readonly onOpen: () => void
}

export function useUnseen({ sessionId, ready, items, latest, visible, atEnd, onMissed, onOpen }: UnseenOptions): readonly [number, () => void] {
  const [unseen, setUnseen] = useState(0)
  const known = useRef<number | null>(null)
  const seen = useCallback((): void => setUnseen(0), [])
  useEffect(() => {
    known.current = null
    setUnseen(0)
  }, [sessionId])
  useEffect(() => {
    if (!ready) return
    const was = known.current
    known.current = Math.max(was ?? -1, latest?.seq ?? -1)
    if (was === null || !latest || latest.seq <= was) return
    const fresh = new Set(items.flatMap((item) => (item.kind === 'kin' && !item.live && item.seq > was && item.text ? [item.seq] : [])))
    if (!visible || !atEnd.current) setUnseen((count) => count + fresh.size)
    if (!visible) onMissed(latest)
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || isDesktopNotifyMuted() || (!document.hidden && document.hasFocus())) return
    // what was put away as private is not written on the desktop
    const notice = new Notification('Kin', { tag: 'kin-chat', body: latest.sensitive ? '有句话给你' : latest.text.slice(0, 140) })
    notice.onclick = () => {
      window.focus()
      onOpen()
      notice.close()
    }
  }, [ready, latest?.seq, sessionId])
  return [unseen, seen]
}
