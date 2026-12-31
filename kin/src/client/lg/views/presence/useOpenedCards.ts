/* Which card stands open. There is one at a time, but the last one may still be folding back while the next already grows. */
import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { navStore, setUnfold, useStore } from '../../store.js'
import { paneOf } from '../../ui/motion.js'
import type { CardId } from './Instrument.js'

export type Panel = CardId | 'sky'
/** From what she says under the bead, or from 不太对？ in a menu: the same card, begun somewhere else. */
export type Way = 'words' | 'correct' | undefined

export interface OpenedCard {
  readonly key: number
  readonly id: Panel
  readonly from: HTMLElement | null
  readonly way: Way
}

export interface OpenedCards {
  readonly cards: readonly OpenedCard[]
  readonly isOpen: (card: OpenedCard) => boolean
  readonly open: (id: Panel, from: HTMLElement | null, way?: Way) => void
  readonly close: () => void
  /** It was caught on its way back. */
  readonly reopen: (card: OpenedCard) => void
  readonly gone: (card: OpenedCard) => void
}

const lies = ({ left, top, right, bottom }: DOMRect, { clientX: x, clientY: y }: MouseEvent): boolean => x >= left && x <= right && y >= top && y <= bottom

export function useOpenedCards(kinRef: { readonly current: HTMLElement | null }, cockpitRef: RefObject<HTMLElement | null>): OpenedCards {
  const [cards, setCards] = useState<readonly OpenedCard[]>([])
  const count = useRef(0)
  const unfoldId = useStore(navStore, (state) => state.unfoldId)
  const last = cards.at(-1)
  const current = last && last.id === unfoldId ? last : undefined

  const reopen = (card: OpenedCard): void => {
    setCards((all) => [...all.filter(({ key }) => key !== card.key), card])
    setUnfold(card.id)
  }
  const open: OpenedCards['open'] = (id, from, way) => {
    const same = cards.find((card) => card.id === id && card.way === way)
    count.current += 1
    reopen(same ?? { key: count.current, id, from, way })
  }
  const close = (): void => setUnfold(null)
  useEffect(() => close, [])

  /* where the other cards stay in sight, a press on one of them means that card, not only an end of this one */
  const latest = useRef(open)
  latest.current = open
  const shown = current?.id
  useEffect(() => {
    const cockpit = cockpitRef.current
    const kin = paneOf(kinRef, cockpit)
    if (!shown || !cockpit || !kin) return undefined
    const through = (event: MouseEvent): void => {
      if (kin.dataset.form !== 'wide' || !(event.target instanceof Element) || !event.target.matches('.unfold-scrim')) return
      const other = [...cockpit.querySelectorAll<HTMLElement>('[data-card]')].find((card) => card.dataset.card !== shown && lies(card.getBoundingClientRect(), event))
      if (!other) return
      event.stopPropagation()
      latest.current(other.dataset.card as CardId, other)
    }
    kin.addEventListener('click', through, true)
    return () => kin.removeEventListener('click', through, true)
  }, [kinRef, cockpitRef, shown])

  return { cards, isOpen: (card) => card === current, open, close, reopen, gone: (card) => setCards((all) => all.filter(({ key }) => key !== card.key)) }
}
