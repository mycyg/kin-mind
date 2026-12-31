/* What was said in other places lately, to be read in full; one of the sentences can be taken along. */
import type { ElsewhereTurn } from '../../../api.js'
import { GlassPopover } from '../../ui/GlassPopover.js'
import { beside, sayWhen } from '../../words.js'
import { channelName } from './turns.js'

export function Elsewhere({ paneRef, anchor, turns, resolve, onBring, onClose }: {
  readonly paneRef: { readonly current: HTMLElement | null }
  readonly anchor: HTMLElement
  readonly turns: readonly ElsewhereTurn[]
  readonly resolve: (text: string) => string
  readonly onBring: (turn: ElsewhereTurn) => void
  readonly onClose: () => void
}) {
  return (
    <GlassPopover kinRef={paneRef} open anchor={anchor} align="end" width={360} label="别处说过的" className="elsewhere" onClose={onClose}>
      <h3>别处说过的</h3>
      <ul>
        {turns.map((turn) => (
          <li key={turn.id}>
            <button type="button" onClick={() => onBring(turn)}>
              <small>{`${beside(channelName(turn.channel), turn.role === 'assistant' ? '她说的' : '对方说的')}，${sayWhen(turn.at)}`}</small>
              <span>{resolve(turn.text)}</span>
            </button>
          </li>
        ))}
      </ul>
    </GlassPopover>
  )
}
