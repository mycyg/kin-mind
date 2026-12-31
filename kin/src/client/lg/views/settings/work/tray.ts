/* Changes that wait on the save bar, and requests that take several of them at once. */
import { useRef, useState } from 'react'
import { draftStore, stageDraft, useStore, type DraftState } from '../../../store.js'

const alike = (a: unknown, b: unknown): boolean => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b)

export interface Change<T> {
  /** Begins with the id of the section: 'models.chat'. */
  readonly key: string
  readonly label: string
  readonly before: T
  readonly after: T
  /** How a value is said on the save bar. A secret always needs one. */
  readonly say?: ((value: T) => string) | undefined
  readonly commit: (value: T) => Promise<unknown>
}

/** Lays a change on the save bar. Back at what it was, it is no change any more. */
export function put<T>({ key, label, before, after, say, commit }: Change<T>): void {
  const lying = draftStore.getSnapshot()
  const first = Object.hasOwn(lying, key) ? lying[key]!.before as T : before
  stageDraft({
    key, label, before: first, after: alike(first, after) ? first : after,
    say: say && ((value) => say(value as T)), onCommit: () => commit(after),
  })
}

export const useDrafts = (): DraftState => useStore(draftStore, (drafts) => drafts)

/** Whatever is kept in the same moment goes out as one request. */
function gathered<T>(send: (items: readonly T[]) => Promise<unknown>): (item: T) => Promise<unknown> {
  let batch: { readonly items: T[]; readonly sent: Promise<unknown> } | null = null
  return (item) => {
    if (batch === null) {
      const items: T[] = []
      batch = { items, sent: Promise.resolve().then(() => { batch = null; return send(items) }) }
    }
    batch.items.push(item)
    return batch.sent
  }
}

/** The same for one place on the page, whichever of its lines were changed and however long ago. */
export function useGathered<T>(send: (items: readonly T[]) => Promise<unknown>): (item: T) => Promise<unknown> {
  const latest = useRef(send)
  latest.current = send
  return useState(() => gathered<T>((items) => latest.current(items)))[0]
}
