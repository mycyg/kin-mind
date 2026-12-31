/* What she holds of somebody, and the ways to change it. Every change is seen at once and can be taken back. */
import { useState } from 'react'
import { pushToast, createStore, useStore } from '../../../store.js'
import { editImpression, invalidateApi } from '../../lg-fetch.js'
import type { ImpressionBucket, ImpressionItem, ImpressionsResponse, PersonImpressionCard } from '../../lg-fetch.js'
import { sorry } from '../memory/room.js'
import type { Live } from '../memory/useLive.js'

export const BUCKETS: readonly ImpressionBucket[] = ['fact', 'preference', 'dated_cue', 'recent']
/** What one writes down of somebody. */
export interface Words {
  readonly text: string
  readonly bucket: ImpressionBucket
  readonly asOf?: string | undefined
  readonly expiresAt?: string | undefined
  readonly recallHint?: string | undefined
}
type Extras = Pick<Words, 'asOf' | 'expiresAt' | 'recallHint'>

/** A day given here is shown until the other side says something about it. */
const extras = createStore<Readonly<Record<string, Extras>>>({})
const withExtras = (item: ImpressionItem, own: Extras | undefined): ImpressionItem => (own ? {
  ...item, asOf: item.asOf === undefined ? own.asOf : item.asOf, expiresAt: item.expiresAt === undefined ? own.expiresAt : item.expiresAt,
  recallHint: item.recallHint === undefined ? own.recallHint : item.recallHint,
} : item)

/** Somebody she knows nothing of has no card yet; the first sentence makes one. */
const blank = (personId: string): PersonImpressionCard => ({ personId, name: '', revision: 0, refreshedAt: null, dirty: false, charCount: 0, budget: 0, rendered: '', items: [] })
const onCard = (id: string, change: (card: PersonImpressionCard) => PersonImpressionCard) => (now: ImpressionsResponse): ImpressionsResponse => ({
  ...now, people: (now.people.some((card) => card.personId === id) ? now.people : [...now.people, blank(id)]).map((card) => (card.personId === id ? change(card) : card)),
})
const wordsOf = (item: ImpressionItem): Words => ({ text: item.text, bucket: item.bucket, asOf: item.asOf ?? undefined, expiresAt: item.expiresAt ?? undefined, recallHint: item.recallHint ?? undefined })

export interface Facts {
  readonly busy: boolean
  readonly error: string
  readonly items: readonly ImpressionItem[]
  readonly keep: (words: Words, item?: ImpressionItem) => Promise<void>
  readonly take: (item: ImpressionItem) => void
  readonly agree: (item: ImpressionItem) => Promise<void>
  readonly refuse: (item: ImpressionItem) => Promise<void>
}

export function useFacts(personId: string, live: Live<ImpressionsResponse>, thinking: boolean): Facts {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const own = useStore(extras, (state) => state)
  const card = live.data?.people.find((each) => each.personId === personId)
  const items = (card?.items ?? []).map((item) => withExtras(item, own[item.id]))
  const over = (): void => { invalidateApi('api/kin/impressions'); invalidateApi('api/kin/world/summary') }

  const keep = async (words: Words, item?: ImpressionItem): Promise<void> => {
    const { bucket, text } = words
    const more: Extras = { asOf: words.asOf || undefined, expiresAt: bucket === 'recent' ? words.expiresAt || undefined : undefined, recallHint: words.recallHint?.trim() || undefined }
    const fresh: ImpressionItem = { basis: 'owner_edited', ...item, id: item?.id ?? 'new', personId, bucket, text, updatedAt: new Date().toISOString(), ...more }
    const known = new Set(items.map((each) => each.id))
    if (item) extras.setState({ [item.id]: more })
    try {
      await live.write(onCard(personId, (now) => ({ ...now, items: item ? now.items.map((each) => (each.id === item.id ? fresh : each)) : [...now.items, fresh] })), async () => {
        const { person } = await editImpression({ action: 'upsert', personId, id: item?.id, bucket, text, ...more })
        const made = item ? undefined : person?.items.find((each) => !known.has(each.id) && each.text === text)
        if (made) extras.setState({ [made.id]: more })
      })
      over()
    } catch (error) { sorry(error) }
  }
  const take = (item: ImpressionItem): void => {
    void live.write(onCard(personId, (now) => ({ ...now, items: now.items.filter((each) => each.id !== item.id) })), () => editImpression({ action: 'delete', personId, id: item.id }))
      .then(over, (error: unknown) => sorry(error))
    pushToast({ message: '已删除', action: { label: '撤销', run: () => void keep(wordsOf(item)) } })
  }
  const decide = async (item: ImpressionItem, yes: boolean) => {
    if (busy || thinking || !item.pendingSuggestion) return
    setBusy(true)
    setError('')
    try {
      const result = await editImpression({ action: yes ? 'accept_suggestion' : 'dismiss_suggestion', personId, id: item.id })
      if (!result.ok) throw Error()
      over()
      await live.reload()
      if (yes) pushToast({ message: item.pendingSuggestion.action === 'retire' ? '已删除' : '已采纳', action: { label: '撤销', run: () => void keep(wordsOf(item), item.pendingSuggestion?.action === 'retire' ? undefined : { ...item, pendingSuggestion: null }) } })
    } catch (reason) {
      setError(reason instanceof Error && reason.message || '这次没能保存')
    } finally { setBusy(false) }
  }
  return { items, keep, take, busy: busy || thinking, error, agree: item => decide(item, true), refuse: item => decide(item, false) }
}
