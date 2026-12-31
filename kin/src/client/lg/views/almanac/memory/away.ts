/* What the night put away can come back, also days later. If the archive is unavailable, this browser keeps recent numbers; the words only for as long as the page is open. */
import { createStore } from '../../../store.js'
import type { MemorySleepRun } from '../../lg-fetch.js'

export interface PutAway { readonly id: string; readonly at: number; readonly content?: string | undefined }

const PLACE = 'kin.night.away'
const DAY = 86_400_000, KEPT_FOR = 60 * DAY, MOST = 120

function remembered(): PutAway[] {
  try {
    const found: unknown = JSON.parse(localStorage.getItem(PLACE) ?? '[]')
    return (Array.isArray(found) ? found : []).flatMap(({ id, at }: Partial<PutAway>) => (typeof id === 'string' && typeof at === 'number' && at > Date.now() - KEPT_FOR ? [{ id, at }] : []))
  } catch {
    return []
  }
}

export const awayStore = createStore<{ readonly items: readonly PutAway[] }>({ items: remembered() })

function keep(items: readonly PutAway[]): void {
  awayStore.setState({ items: items.slice(0, MOST) })
  try {
    localStorage.setItem(PLACE, JSON.stringify(awayStore.getSnapshot().items.map(({ id, at }) => ({ id, at }))))
  } catch {
    // a private window: it holds until the page is left
  }
}

export const nowAway = (result: MemorySleepRun): void =>
  keep([...result.archive_proposed.map(({ archive_id: id, content }) => ({ id, content, at: Date.now() })), ...awayStore.getSnapshot().items])

export const nowBack = (ids: readonly string[]): void => keep(awayStore.getSnapshot().items.filter(({ id }) => !ids.includes(id)))
