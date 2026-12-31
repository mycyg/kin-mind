import type { Home } from '../../../api.js'
import { TraceLine } from '../../art/index.js'
import { Waiting } from '../../ui/Quiet.js'
import { moodLine, strongest } from '../../words.js'
import { Clauses } from '../../ui/Phrases.js'
import { CARD_NAMES, Instrument } from './Instrument.js'
import type { InstrumentProps } from './Instrument.js'

export interface MoodCardProps extends Pick<InstrumentProps, 'onOpen'> {
  readonly home: Home | undefined
  readonly failed: boolean
}

/** How today is unlike her other days. What she says of it herself stands under the bead and not here again. */
export function MoodCard({ home, failed, onOpen }: MoodCardProps) {
  const dimensions = home?.state.dimensions
  const line = moodLine(dimensions)
  const readings = strongest(dimensions, 4)
  return (
    <Instrument id="mood" onOpen={onOpen} says={line}>
      <header>
        <h2 className="micro">{CARD_NAMES.mood}</h2>
        {line ? (
          <p className="inst-title">
            <Clauses text={line} />
          </p>
        ) : null}
      </header>
      {home && !line && readings.length === 0 ? <p className="inst-alone">这会儿还说不上来</p> : null}
      {home ? (
        <dl className="reads">
          {readings.map(({ key, word, value, usual }) => (
            <div className="read" key={key}>
              <dt>{word}</dt>
              <dd>
                <TraceLine value={value} usual={usual} />
              </dd>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : failed ? null : (
        <Waiting lines={5} />
      )}
    </Instrument>
  )
}
