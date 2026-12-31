/* Reads everything that lies on the shelf. Each part comes by itself; one that fails leaves the others alone. */
import { useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { invalidateApi, useApi, useDiary, useNowTick, useSensitiveRefs } from '../../lg-fetch.js'
import type { CreationItem, Dreams, ExploreData, LettersData, MemeItem, OutingData, TraitsData, WindowNotes } from '../../lg-fetch.js'
import { OnShow } from '../../../ui/useEscape.js'
import type { Zone } from '../../../words.js'
import { pagesOf } from './shelf.js'
import type { Everything, Kind, Page } from './shelf.js'

const MINUTE = 60_000
/** So long the shelf waits for the slowest part before it shows what is there. */
const PATIENCE = 1200

export interface ShelfReads {
  readonly all: Everything
  readonly pages: readonly Page[]
  readonly now: number
  /** False only until the first answers are in. */
  readonly ready: boolean
  /** Parts that could not be read and have nothing to show from before. */
  readonly missing: readonly Kind[]
  /** Reads these again, or everything that is missing. */
  readonly again: (kinds?: readonly Kind[]) => Promise<void>
  readonly olderDiary: { readonly run: () => void; readonly busy: boolean } | undefined
}

export function usePages(zone: Zone): ShelfReads {
  const isHere = useContext(OnShow)
  const every = (minutes: number): number | undefined => (isHere ? minutes * MINUTE : undefined)
  const now = useNowTick(true, MINUTE / 2)
  const creations = useApi<{ creations: CreationItem[] }>('api/kin/creations', every(1))
  const outing = useApi<OutingData>('api/kin/outing', every(1 / 4))
  const explore = useApi<ExploreData>('api/kin/explore', every(1 / 2))
  const memes = useApi<{ items: MemeItem[] }>('api/kin/memes', every(1))
  const letters = useApi<LettersData>('api/kin/letters', every(1 / 2))
  const dreams = useApi<Dreams>('api/kin/dreams', every(1 / 2))
  const notes = useApi<WindowNotes>('api/kin/window-notes', every(1))
  const traits = useApi<TraitsData>('api/kin/traits', every(5))
  const diary = useDiary()

  const all = useMemo((): Everything => ({
    creations: creations.data?.creations, outing: outing.data, explore: explore.data, memes: memes.data?.items, letters: letters.data,
    dreams: dreams.data, notes: notes.data, traits: traits.data, diary: diary.data,
  }), [creations.data, outing.data, explore.data, memes.data, letters.data, dreams.data, notes.data, traits.data, diary.data])

  const told = [...(explore.data?.explorations ?? []).flatMap((one) => [one.title, one.text]), ...(explore.data?.findings ?? []).map((one) => one.result?.summary), ...(explore.data?.wishes ?? []).flatMap((one) => [one.content, one.topic])]
  const { resolve } = useSensitiveRefs(told)
  const pages = useMemo(() => pagesOf(all, now, zone, resolve), [all, now, zone, resolve])

  const parts: Readonly<Record<Kind, readonly { data?: unknown; error?: string | undefined; reload: () => unknown }[]>> = {
    creations: [creations], outing: [explore, outing], memes: [memes], diary: [diary], letters: [letters], dreams: [dreams], moments: [notes], traits: [traits],
  }
  const kinds = Object.keys(parts) as Kind[]
  const missing = kinds.filter((kind) => parts[kind].some((part) => part.error !== undefined && part.data === undefined))
  const settled = kinds.every((kind) => parts[kind].every((part) => part.data !== undefined || part.error !== undefined))
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), PATIENCE)
    return () => clearTimeout(timer)
  }, [])

  const again = useCallback(async (wanted?: readonly Kind[]): Promise<void> => {
    const which = wanted ?? missing
    for (const kind of which) invalidateApi(`api/kin/${kind === 'moments' ? 'window-notes' : kind === 'outing' ? 'explore' : kind}`)
    invalidateApi('api/kin/world/summary')
    await Promise.all(which.flatMap((kind) => parts[kind].map((part) => part.reload())))
    // every reload is stable; only what is missing may change
  }, [missing.join()])

  return {
    all, pages, now, missing, again,
    ready: settled || (late && pages.length > 0),
    olderDiary: diary.data?.cursor != null ? { run: diary.more, busy: diary.loading } : undefined,
  }
}
