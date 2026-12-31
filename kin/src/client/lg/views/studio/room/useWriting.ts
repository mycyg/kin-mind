/* Who is seen writing. Who is at work and what has been said come from two different answers of the backend, a moment apart; without this
   somebody would stop writing, be gone, and then have spoken. */
import { useEffect, useRef, useState } from 'react'
import { activeWorkersOf } from '../../../../steward/work-helpers.js'
import type { LgWork, LgWorkRoomMessage as Message } from '../../lg-fetch.js'

type Worker = ReturnType<typeof activeWorkersOf>[number]
/** So long somebody who is no longer at work goes on writing, unless the words come sooner. */
const LINGER = 2600
/** Whoever has just spoken is not writing again already. */
const SPOKEN = 2200

export function useWriting(item: LgWork, messages: readonly Message[]): readonly Worker[] {
  const now = activeWorkersOf(item)
  const known = useRef(new Map<string, { worker: Worker; seen: number; gone?: number }>())
  const heard = useRef<{ seq: number; at: Map<string, number> }>({ seq: messages.at(-1)?.seq ?? 0, at: new Map() })
  const [, again] = useState(0)
  const time = Date.now()

  for (const message of messages) {
    if (message.seq > heard.current.seq && message.kind !== 'status') heard.current.at.set(message.specialistId, time)
  }
  heard.current.seq = Math.max(heard.current.seq, messages.at(-1)?.seq ?? 0)
  const at = new Set(now.map((worker) => worker.specialistId))
  for (const worker of now) known.current.set(worker.specialistId, { worker, seen: known.current.get(worker.specialistId)?.seen ?? time })
  for (const [id, one] of known.current) {
    if (at.has(id)) continue
    one.gone ??= time
    if ((heard.current.at.get(id) ?? 0) >= one.seen || time - one.gone > LINGER || item.state !== 'running') known.current.delete(id)
  }
  const shown = [...known.current.values()].filter(({ worker }) => time - (heard.current.at.get(worker.specialistId) ?? 0) > SPOKEN).map(({ worker }) => worker)
  const waiting = [...known.current.values()].some(({ gone }) => gone !== undefined) || shown.length < known.current.size
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setTimeout(() => again((count) => count + 1), 700)
    return () => clearTimeout(timer)
  })
  return shown
}
