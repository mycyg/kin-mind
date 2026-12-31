import type { ReactNode } from 'react'

export type CardId = 'next' | 'mind' | 'mood' | 'you'
/** From left to right where they stand in one row. */
export const ROW: readonly CardId[] = ['next', 'mind', 'mood', 'you']
export const CARD_NAMES: Readonly<Record<CardId, string>> = { next: '接下来', mind: '她在想', mood: '她的心情', you: '你的状态' }

/** The stylesheet and the turning of the pages know them by these names. */
const GLASS: Readonly<Record<CardId, string>> = { next: 'inst-next', mind: 'inst-thought', mood: 'inst-weather', you: 'inst-self' }

export interface InstrumentProps {
  readonly id: CardId
  readonly onOpen: (id: CardId, card: HTMLElement) => void
  /** What it says, for somebody who only hears it. */
  readonly says?: string | undefined
  readonly quiet?: boolean | undefined
  readonly children?: ReactNode
}

/** One of the four instruments: a piece of glass that shows one thing and opens out of itself wherever it is pressed. */
export function Instrument({ id, onOpen, says, quiet = false, children }: InstrumentProps) {
  return (
    <article className={`inst glass ${GLASS[id]}`} data-card={id} data-lg-card="inst" data-lg-dens="0.40" data-lg-blur="2.6" data-quiet={quiet ? '' : undefined}>
      <button
        type="button"
        className="inst-open"
        aria-haspopup="dialog"
        aria-label={[CARD_NAMES[id], says].filter(Boolean).join('，')}
        onClick={(event) => {
          const card = event.currentTarget.closest<HTMLElement>('.inst')
          if (card) onOpen(id, card)
        }}
      />
      {children}
    </article>
  )
}
