import { CountDial } from '../../art/index.js'
import { Again, Waiting } from '../../ui/Quiet.js'
import { Clauses } from '../../ui/Phrases.js'
import { dialOf } from './day.js'
import type { Plan } from './day.js'
import { CARD_NAMES, Instrument } from './Instrument.js'
import type { InstrumentProps } from './Instrument.js'

/** More than this does not stand in two lines beside the dial. */
const LONG = 13

export interface NextCardProps extends Pick<InstrumentProps, 'onOpen'> {
  /** undefined while it is not known, null when nothing is planned. */
  readonly next: Plan | null | undefined
  readonly now: number
  readonly failed: boolean
  /** Left out when it is already said elsewhere that nothing could be read. */
  readonly onRetry: (() => void) | undefined
}

export function NextCard({ next, now, failed, onRetry, onOpen }: NextCardProps) {
  if (!next) {
    return (
      <Instrument id="next" onOpen={onOpen} says={next === null ? '接下来没有安排' : undefined}>
        {next === null ? <p className="inst-alone">接下来没有安排</p> : <h2 className="micro">{CARD_NAMES.next}</h2>}
        {next === undefined && !failed ? <Waiting lines={2} /> : null}
        {next === undefined && failed && onRetry ? <Again onClick={onRetry} /> : null}
      </Instrument>
    )
  }
  const { n, unit, part } = dialOf(next, now)
  return (
    <Instrument id="next" onOpen={onOpen} says={`${next.name}，${next.when}`}>
      <CountDial part={part}>
        <span className="numeral">{n}</span>
        <small>{unit}</small>
      </CountDial>
      <div className="inst-words">
        <p className="inst-title" key={next.key} data-long={next.title.length > LONG ? '' : undefined}>
          <Clauses text={next.title} />
        </p>
        <p className="inst-when">{next.when}</p>
      </div>
    </Instrument>
  )
}
