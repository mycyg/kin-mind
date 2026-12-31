import type { OwnerStateData } from '../../../api.js'
import { WaveFill } from '../../art/index.js'
import { Again } from '../../ui/Quiet.js'
import { ownerLine } from '../../words.js'
import { Clauses } from '../../ui/Phrases.js'
import { CARD_NAMES, Instrument } from './Instrument.js'
import type { InstrumentProps } from './Instrument.js'
import { firstClauses } from './sentences.js'
import { wavesOf } from './waves.js'
import type { WaveOfYou } from './waves.js'

/** Two lines on the card. */
const ROOM = 34

/** One of your three waves. It is read, not set. */
export function Meter({ wave, phase, usual = false }: { readonly wave: WaveOfYou; readonly phase: number; readonly usual?: boolean }) {
  return (
    <div className="meter" data-same={wave.key} data-empty={wave.level === null ? '' : undefined}>
      <WaveFill kind="meter" phase={phase} value={wave.level} state={wave.level === null ? 'quiet' : 'busy'} />
      {usual && wave.usual !== null ? <i className="usual-mark" style={{ left: `${wave.usual}%` }} aria-hidden="true" /> : null}
      <span>{wave.word}</span>
      {wave.reads ? <b className="numeral">{wave.reads}</b> : null}
    </div>
  )
}

export interface YouCardProps extends Pick<InstrumentProps, 'onOpen'> {
  readonly owner: OwnerStateData | undefined
  readonly failed: boolean
  /** Left out when it is already said elsewhere that nothing could be read. */
  readonly onRetry: (() => void) | undefined
}

export function YouCard({ owner, failed, onRetry, onOpen }: YouCardProps) {
  const waves = wavesOf(owner)
  const line = ownerLine(owner)
  const read = waves.map(({ word, reads }) => reads && `${word} ${reads}`).filter(Boolean)
  return (
    <Instrument id="you" onOpen={onOpen} says={[...read, line].join('，')} quiet={read.length === 0}>
      <h2 className="micro">{CARD_NAMES.you}</h2>
      <div className="meters">
        {waves.map((wave, index) => (
          <Meter key={wave.key} wave={wave} phase={index} />
        ))}
      </div>
      {!owner && failed && onRetry ? (
        <Again onClick={onRetry} />
      ) : (
        <p className="self-line">
          <Clauses text={firstClauses(line, ROOM)} />
        </p>
      )}
    </Instrument>
  )
}
