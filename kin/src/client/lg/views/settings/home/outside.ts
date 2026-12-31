/* What is held still outside the window: a place, an hour, a weather. It is seen at once, everywhere; the save bar keeps it or lets it go again. */
import { draftStore, stageDraft } from '../../../store.js'
import { commitAppearance, settle } from '../kit.js'
import type { AppearancePatch } from '../../lg-fetch.js'

export interface Held<T> {
  readonly key: string
  readonly label: string
  /** null: nothing is held. */
  readonly kept: T | null
  readonly say: (value: T | null) => string
  readonly patch: (value: T | null) => AppearancePatch
  /** Shows it; undefined: what is kept counts again. */
  readonly show: (value: T | null | undefined) => void
  readonly refresh: () => Promise<void>
  /** What has to give way once it is kept. */
  readonly clear?: (() => Promise<void>) | undefined
}

export function hold<T extends string | number>({ key, label, kept, say, patch, show, refresh, clear }: Held<T>, value: T | null): void {
  show(value)
  stageDraft({
    key, label, before: kept, after: value,
    say: (one) => say(one as T | null),
    onUndo: () => show(undefined),
    onCommit: () => settle(key, value, async () => {
      await commitAppearance(patch(value), refresh)
      await clear?.()
      show(undefined)
    }),
  })
  // back to what is kept: there is nothing to show any more
  if (!Object.hasOwn(draftStore.getSnapshot(), key)) show(undefined)
}
