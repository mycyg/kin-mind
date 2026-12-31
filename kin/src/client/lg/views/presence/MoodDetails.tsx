import { useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import type { DayTimelineData, Home } from '../../../api.js'
import { SoftLine, TraceLine } from '../../art/index.js'
import type { LinePoint } from '../../art/index.js'
import { Again, Waiting } from '../../ui/Quiet.js'
import { beatsOf, feelings, heartSays, human, known, moodLine, WORDS } from '../../words.js'
import type { Bar } from '../../words.js'
import { Title } from './Title.js'
import type { PlaceClock } from './clock.js'
import { saidBy } from './HerWords.js'
import { CARD_NAMES } from './Instrument.js'
import { useSteady } from './steady.js'

interface Family {
  readonly id: string
  readonly name: string
  readonly bars: readonly Bar[]
}

/** Her drives have no usual, but they belong to the same families. */
const DRIVES: Readonly<Record<string, string>> = { intimacy: 'attachment', energy: 'drive', boredom: 'drive' }

function familiesOf(home: Home | undefined, energy: number | null | undefined): Family[] {
  if (!home) return []
  const { dimensions, dimension_groups: groups } = home.state
  const { intimacy, boredom } = home.drives ?? {}
  const drives = Object.fromEntries(
    Object.entries({ intimacy: intimacy?.value, energy: energy ?? undefined, boredom: boredom?.value })
      .filter(([key, value]) => value !== undefined && !(key in dimensions))
      .map(([key, value]) => [key, { value }]),
  )
  const bars = new Map([...feelings(dimensions), ...feelings(drives)].map((bar) => [bar.key, bar]))
  const placed = new Set(groups.flatMap((group) => group.members))
  const families = groups.map(({ id, members }) => ({ id, name: known(id, WORDS.feelingGroup) ?? '', keys: [...members, ...Object.keys(drives).filter((key) => DRIVES[key] === id && !placed.has(key))] }))
  const inFamily = new Set(families.flatMap((family) => family.keys))
  const others = [...bars.keys()].filter((key) => !inFamily.has(key))
  return [...families, { id: 'others', name: '别的', keys: others }].map(({ id, name, keys }) => ({ id, name, bars: keys.flatMap((key) => bars.get(key) ?? []) })).filter((family) => family.bars.length > 0)
}

export interface MoodDetailsProps {
  readonly home: Home | undefined
  readonly timeline: DayTimelineData | undefined
  readonly clock: PlaceClock
  readonly failed: boolean
  readonly onRetry: () => void
  /** Opened from what she says under the bead: then her own sentence is what it is about. */
  readonly fromHerWords: boolean
}

export function MoodDetails({ home, timeline, clock: { hour }, failed, onRetry, fromHerWords }: MoodDetailsProps) {
  const [open, setOpen] = useState<string | null>(null)
  const past = useSteady((timeline?.snapshots ?? []).filter((shot) => shot.localHour <= hour))
  const points = useMemo(() => past.map(({ localHour, valence, feeling }): LinePoint => ({ at: localHour, value: valence, label: human(feeling) })), [past])
  if (!home) return failed ? <Again onClick={onRetry} /> : <Waiting lines={6} />

  const latest = past.at(-1)
  const { whole, undertone } = saidBy(home)
  const line = moodLine(home.state.dimensions)
  const beats = beatsOf(home.state), heart = heartSays(home.state)
  return (
    <>
      <p className="micro">{CARD_NAMES.mood}</p>
      <Title text={fromHerWords && whole ? whole : line} />
      {undertone ? <p className="pres-voice">{undertone}</p> : null}
      {fromHerWords ? <p className="pres-sub">{line}</p> : null}
      {points.length > 1 ? (
        <section>
          <h3 className="pres-h">今天的起伏</h3>
          <SoftLine points={points} low={-1} high={1} />
        </section>
      ) : null}
      {familiesOf(home, latest?.energy).map(({ id, name, bars }) => (
        <ul key={id} className="pres-lines" aria-label={name}>
          {bars.map((bar) => (
            <FeelingLine key={bar.key} bar={bar} open={open === bar.key} onToggle={() => setOpen(open === bar.key ? null : bar.key)} />
          ))}
        </ul>
      ))}
      <details className="pres-sub"><summary>更多详情</summary>
        {latest && <p>情绪效价 {latest.valence} · 唤醒度 {latest.arousal}</p>}
        {home.drives?.boredom && <p>无聊 {home.drives.boredom.value}{home.drives.boredom.threshold != null && ` · 阈值 ${home.drives.boredom.threshold}`}</p>}
        {home.drives?.intimacy && <p>亲密 {home.drives.intimacy.value}{home.drives.intimacy.threshold != null && ` · 阈值 ${home.drives.intimacy.threshold}`}</p>}
      </details>
      {heart ? <p className="pres-heart">{beats ? <i style={{ '--beat': `${60 / beats}s` } as CSSProperties} aria-hidden="true" /> : null}{heart}</p> : null}
    </>
  )
}

/** One reading; where she knows why, the line opens. */
function FeelingLine({ bar: { word, value, usual, why }, open, onToggle }: { readonly bar: Bar; readonly open: boolean; readonly onToggle: () => void }) {
  const parts = (
    <>
      <span>{word}</span>
      <TraceLine value={value} usual={usual} />
      <b className="numeral">{value}</b>
    </>
  )
  if (!why) return <li className="pres-line"><div className="pres-reading">{parts}</div></li>
  return (
    <li className="pres-line" data-why="">
      <button type="button" className="pres-reading" aria-expanded={open} onClick={onToggle}>
        {parts}
      </button>
      <div className="fold" data-open={open ? '' : undefined}>
        <div>
          <p className="pres-why">{why}</p>
        </div>
      </div>
    </li>
  )
}
