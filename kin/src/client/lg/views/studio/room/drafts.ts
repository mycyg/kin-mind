/* What one has begun in a room and what one has just said there. It outlives going to another task and coming back. */
import { useCallback, useMemo, useRef, useState } from 'react'
import type { TellAttempt } from '../../../../steward/work-helpers.js'

export interface Draft {
  text: string
  /** Whom it is for: a helper, EVERYONE, or nobody named, which is Kin. */
  target?: string
  /** The next words say why one did not agree. */
  why?: boolean
  /** Settled when the first letter was written: whom the words are for, and which question they answer. */
  held?: { to: string; ask?: string }
}
export const EVERYONE = 'all'

/** Something said or decided a moment ago. It stands in the story until the backend's own line comes and takes its place. */
export interface Echo {
  key: string
  kind: 'said' | 'decision'
  text: string
  at: number
  /** The last line that was there before it. */
  after: number
  target?: string
  ok?: boolean
  /** Who asked, for saying why afterwards. */
  asker?: string
  state: 'going' | 'there' | 'lost'
  error?: string
  attempt?: TellAttempt
}

/** Where one was in a story. */
export interface Place { top: number; seen: number; pinned: boolean }

const NOTHING: Draft = { text: '' }
const NO_ECHOES: readonly Echo[] = []
/** A question that still stands there so long after it was answered was not heard, and is asked again. */
const UNHEARD = 15_000

export function useRoomDrafts() {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map())
  const [echoes, setEchoes] = useState<ReadonlyMap<string, readonly Echo[]>>(new Map())
  const [answered, setAnswered] = useState<ReadonlyMap<string, number>>(new Map())
  const places = useRef(new Map<string, Place>())

  const edit = useCallback((id: string, change: Partial<Draft>) =>
    setDrafts((all) => new Map(all).set(id, { ...all.get(id) ?? NOTHING, ...change })), [])
  const echo = useCallback((id: string, next: Echo) =>
    setEchoes((all) => new Map(all).set(id, [...all.get(id) ?? NO_ECHOES, next])), [])
  const amend = useCallback((id: string, key: string, change: Partial<Echo> | null) =>
    setEchoes((all) => new Map(all).set(id, (all.get(id) ?? NO_ECHOES).flatMap((one) => one.key !== key ? [one] : change ? [{ ...one, ...change }] : []))), [])
  const answer = useCallback((key: string) => setAnswered((all) => new Map(all).set(key, Date.now())), [])

  return useMemo(() => ({
    of: (id: string) => drafts.get(id) ?? NOTHING,
    echoesOf: (id: string) => echoes.get(id) ?? NO_ECHOES,
    isAnswered: (key: string) => Date.now() - (answered.get(key) ?? 0) < UNHEARD,
    edit, echo, amend, answer, places: places.current,
  }), [drafts, echoes, answered, edit, echo, amend, answer])
}
export type Drafts = ReturnType<typeof useRoomDrafts>
