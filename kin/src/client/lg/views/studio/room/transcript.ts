import { useContext, useEffect, useRef, useState } from 'react'
import { getWorkRoom, roomMessagesOf } from '../../lg-fetch.js'
import type { LgWork, LgWorkRoomMessage as Message } from '../../lg-fetch.js'
import { OnShow } from '../../../ui/useEscape.js'
import { sayError } from '../../../words.js'
import { concealed, identity } from './text.js'

import { eventsOpen, roomChanges } from './useTasks.js'

interface History {
  revealed?: string; generation?: number; oldestSeq?: number; newestSeq?: number; revision?: number
  messages: Message[]; more: boolean; loading: boolean; error?: string; ready?: boolean
}
const EMPTY: History = { messages: [], more: false, loading: false }
/** Rooms one has been in stand there at once when one comes back. */
const REMEMBERED = 12

const alike = (a: History, b: History) => a.revealed === b.revealed && a.revision === b.revision && a.generation === b.generation && a.more === b.more && a.loading === b.loading && a.error === b.error && a.ready === b.ready
  && a.messages.length === b.messages.length && a.messages.every((message, index) => message === b.messages[index])

/** A message that says the same stays the same object, so that nothing on the screen is drawn again. */
function keepOld(old: readonly Message[], next: Message[]): Message[] {
  const before = new Map(old.map((message) => [message.seq, message]))
  return next.map((message) => {
    const was = before.get(message.seq)
    return was && JSON.stringify(was) === JSON.stringify(message) ? was : message
  })
}

// Append new events. Read older pages only on demand or to reconcile revised events.
export function useRoomTranscript(item?: LgWork) {
  const enabled = !!item?.swarm && !concealed(item)
  const { id, expectedGeneration } = item ? identity(item) : { id: '', expectedGeneration: 0 }
  // Unsealing replaces the answers at their existing sequence numbers.
  const revealed = JSON.stringify(item?.blindBatches?.filter(batch => !batch.sealed).map(batch => batch.batchId) ?? [])
  const running = item?.state === 'running', isHere = useContext(OnShow)
  const known = useRef(new Map<string, History>())
  const [shown, setShown] = useState<{ id: string; history: History }>({ id, history: EMPTY })
  const [revision, setRevision] = useState(0)
  const earlier = useRef<() => void>(() => {})

  useEffect(() => {
    const rooms = known.current
    const current = () => rooms.get(id)?.generation === expectedGeneration ? rooms.get(id)! : EMPTY
    setShown((last) => last.id === id && last.history === current() ? last : { id, history: current() })
    if (!enabled || !isHere) return
    let active = true, reading = false, backfill = false, pending = false, revise = false
    const commit = (next: History) => {
      if (alike(current(), next)) return
      rooms.delete(id)
      rooms.set(id, next)
      if (rooms.size > REMEMBERED) rooms.delete(rooms.keys().next().value ?? '')
      setShown({ id, history: next })
    }
    const read = async (older = false) => {
      if (!active || document.hidden) return
      if (reading) {
        if (older) backfill = true
        else pending = true
        return
      }
      reading = true
      const before = current()
      const first = before.oldestSeq
      const reconcile = !older && (revise || (before.ready && before.revealed !== revealed))
      if (!older) revise = false
      if (older) commit({ ...before, loading: true })
      try {
        const rows = new Map<number, Message>((reconcile ? [] : before.messages).map((message) => [message.seq, message]))
        const beforeSeq = older ? first : undefined
        let sinceSeq = older ? undefined : reconcile ? Math.max(0, (first ?? 1) - 1) : before.newestSeq
        let revision = before.revision
        let more = before.more
        do {
          const limit = 40
          const page = await getWorkRoom(id, { limit, beforeSeq, sinceSeq })
          // a new round has begun; the list brings it in a moment, and until then what stands here stays
          if (!active || page.workId !== id || page.generation !== expectedGeneration) return
          revision = page.revision ?? revision
          const messages = roomMessagesOf(page)
          messages.forEach((message) => rows.set(message.seq, message))
          if (sinceSeq == null) {
            more = !!page.hasMore && messages.length > 0
            break
          }
          const newest = messages.at(-1)?.seq
          if (!page.hasMore || newest == null || newest <= sinceSeq) break
          sinceSeq = newest
        } while (active)
        const messages = keepOld(before.messages, [...rows.values()].sort((a, b) => a.seq - b.seq))
        commit({ messages, revealed, generation: expectedGeneration, revision, oldestSeq: messages[0]?.seq, newestSeq: messages.at(-1)?.seq ?? 0, more, ready: true, loading: false })
      } catch (error) {
        if (reconcile) revise = true
        if (active) commit({ ...before, generation: expectedGeneration, loading: false, error: sayError(error, 'read') })
      } finally {
        reading = false
        if (pending) { pending = false; void read() }
        else if (backfill && current().more) { backfill = false; void read(true) }
      }
    }
    earlier.current = () => void read(true)
    void read()
    const refresh = (event: Event) => {
      const change = (event as CustomEvent).detail
      if (change && (change.workId !== id || (change.generation != null && change.generation !== expectedGeneration))) return
      const last = current()
      if (change) {
        // A retraction can arrive as a run update at the same sequence, without a revision on the room page.
        const sameSeq = change.latestSeq === last.newestSeq
        const edited = /retract|withdraw|redact|revise|unseal/.test(String(change.changed))
        if (edited || change.latestSeq < (last.newestSeq ?? 0) ||
            (sameSeq && String(change.changed) !== 'waiting' && change.revision !== last.revision)) revise = true
        else if (sameSeq && last.ready && !last.error) return
      }
      void read()
    }
    document.addEventListener('visibilitychange', refresh)
    roomChanges.addEventListener('change', refresh)
    const timer = setInterval(() => { if (!eventsOpen()) void read() }, running ? 8000 : 30_000)
    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      roomChanges.removeEventListener('change', refresh)
    }
  }, [id, expectedGeneration, enabled, running, revision, revealed, isHere])

  const history = !enabled ? EMPTY : shown.id === id && shown.history.generation === expectedGeneration ? shown.history : EMPTY
  return { ...history, earlier: () => earlier.current(), reload: () => setRevision((count) => count + 1) }
}
export type Transcript = ReturnType<typeof useRoomTranscript>

/** What was said in it is still on its way. */
export const isAwaited = (item: LgWork, { ready, error }: Transcript) => !!item.swarm && !concealed(item) && !ready && !error
