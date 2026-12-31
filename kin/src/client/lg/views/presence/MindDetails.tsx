import type { Beat, HealthStatusData, Home, RhythmStatusData } from '../../../api.js'
import { GlassButton } from '../../ui/Controls.js'
import { Again, Fold, Note, Waiting } from '../../ui/Quiet.js'
import { beatSays, healthSays, human, mindLines, msOf } from '../../words.js'
import type { PlaceClock } from './clock.js'
import { CARD_NAMES } from './Instrument.js'
import type { Thought } from './MindCard.js'

const NEXT = '下次想起'
/** So long her next thought may be overdue and still come any moment. Later than this nobody can say, and then nothing is said. */
const SOON = 5 * 60_000

type Lane = keyof Home['heartbeat']
const LANES: readonly Lane[] = ['review', 'enrichment', 'preparation', 'daily']

/** 没人说话的时候，她隔 25 到 90 分钟想一次。 */
function paceSays(rhythm: RhythmStatusData | undefined): string {
  if (!rhythm) return ''
  const { idleMinMinutes: least, idleMaxMinutes: most } = rhythm
  return least === most ? `没人说话的时候，她每 ${least} 分钟想一次。` : `没人说话的时候，她隔 ${least} 到 ${most} 分钟想一次。`
}

export interface MindDetailsProps {
  readonly thought: Thought | undefined
  readonly home: Home | undefined
  readonly health: HealthStatusData | undefined
  readonly rhythm: RhythmStatusData | undefined
  readonly failed: boolean
  readonly clock: PlaceClock
  readonly onRetry: () => void
  readonly onTalk: () => void
  /** Where what is wrong can be looked after. */
  readonly onHealth: () => void
  readonly onRhythm: () => void
}

export function MindDetails({ thought, home, health, rhythm, failed, clock: { now, tz }, onRetry, onTalk, onHealth, onRhythm }: MindDetailsProps) {
  const zone = { tz }
  const rests = !!health?.frozen
  const late = now - (msOf(home?.nextReview) ?? now)
  const lines = mindLines(home, now, zone).flatMap((line) => (line.what !== NEXT ? line : rests || late > SOON ? [] : late > 0 ? { ...line, when: '马上' } : line))
  const beats = LANES.flatMap((lane) => beatSays(lane, home?.heartbeat[lane] as Beat | undefined, now, zone) || [])
  const pace = rests ? '' : paceSays(rhythm)
  // that she rests is said below, with what to do about it
  const when = (!rests && thought?.busy) || thought?.ago
  return (
    <>
      <header className="pres-head">
        <h2 className="micro">{CARD_NAMES.mind}</h2>
        {when ? <span className="micro">{when}</span> : null}
      </header>
      {thought ? (
        <p className="pres-voice">{thought.text || '这会儿没想什么。'}</p>
      ) : failed ? (
        <Again onClick={onRetry} />
      ) : (
        <Waiting lines={4} />
      )}
      <div className="pres-acts">
        <GlassButton tone="solid" onClick={onTalk}>
          {thought?.text ? '和她聊聊这个' : '和她聊聊'}
        </GlassButton>
      </div>
      {rests ? (
        <div className="pres-rests">
          <Note tone="info">{healthSays(health, now, zone)}</Note>
        </div>
      ) : null}
      {(health?.problems ?? []).slice(0, 2).map((problem) => (
        <button type="button" className="pres-trouble" key={problem.key} onClick={onHealth}>
          <Note tone={problem.level === 'error' ? 'bad' : 'warn'}>{human(problem.title, now, zone) || '有件事要看看'}</Note>
        </button>
      ))}
      {lines.length > 0 ? (
        <dl className="pres-facts">
          {lines.map(({ what, when }) => (
            <div key={what}>
              <dt>{what}</dt>
              <dd>{when}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {beats.length > 0 || pace ? (
        <Fold label="更多详情" className="pres-more">
          <ul className="pres-plain">
            {beats.map((beat) => (
              <li key={beat}>{beat}</li>
            ))}
            {pace ? <li>{pace}</li> : null}
          </ul>
          <GlassButton tone="bare" onClick={onRhythm}>
            作息设置
          </GlassButton>
        </Fold>
      ) : null}
    </>
  )
}
