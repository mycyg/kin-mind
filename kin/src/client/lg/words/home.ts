import { known, WORDS } from './tables.js'
import { msOf, sayAgo, sayIn, sayWhen, type At, type Zone } from './time.js'

interface Beat { state?: string; reason?: string; at?: string; done?: string }
const LANES: Readonly<Record<string, readonly [did: string, doing: string]>> = {
  review: ['主动思考过', '正在思考'], daily: ['回顾过今天', '正在回顾今天'], enrichment: ['整理过记忆', '正在整理记忆'], preparation: ['', '正在提前准备'],
}

/** 18 分钟前主动思考过, 正在整理记忆, 等待对话结束: one of the things that go on in her on their own. */
export function beatSays(lane: string, beat: Beat | null | undefined, now?: At, zone?: Zone): string {
  const [did, doing] = LANES[lane] ?? []
  if (!beat || !doing) return ''
  if (beat.state === 'running') return doing
  const waits = known(beat.reason, WORDS.beat)
  if (waits) return waits
  const finished = beat.done ?? (beat.state === 'ok' || beat.state === 'complete' ? beat.at : undefined)
  // What was made ready, and for whom, nobody can tell.
  if (!did) return ''
  return finished ? `${sayAgo(finished, now, zone)}${did}` : known(beat.state, WORDS.beat) ?? ''
}

interface HomeLike {
  nextReview?: string | null
  liveness?: { last?: { contact_sent_at?: string | null; wish_created_at?: string | null; exploration_at?: string | null } }
  heartbeat?: Readonly<Partial<Record<string, Beat>>>
  drives?: { mode?: string; boredom?: { bored?: boolean } }
}
interface Busy {
  frozen?: object | null
  now?: { replying?: boolean; delivering?: boolean; rounds?: readonly { lane?: string }[] }
}

/** 25 分钟后; what is due already comes any moment. */
const soon = (at: At, now?: At, zone?: Zone): string => {
  const due = msOf(at, zone)
  return due === null ? '' : due <= (msOf(now ?? Date.now(), zone) ?? Date.now()) ? '马上' : sayIn(at, now, zone)
}

/** Two or three lines under her thought: 下次思考 25 分钟后, 上次主动联系 今天 11:02. */
export function mindLines(home: HomeLike | null | undefined, now?: At, zone?: Zone): { what: string; when: string }[] {
  const last = home?.liveness?.last
  return [
    { what: '下次思考', when: soon(home?.nextReview, now, zone) },
    { what: '上次主动联系', when: sayWhen(last?.contact_sent_at, now, zone) },
    { what: '上次自主探索', when: sayWhen(last?.exploration_at, now, zone) },
    { what: '上次产生心愿', when: sayWhen(last?.wish_created_at, now, zone) },
  ].filter((line) => line.when)
}

/** 正在回复, 正在思考, 已暂停: what she is busy with this minute, '' when with nothing. */
export function nowSays(home: HomeLike | null | undefined, health?: Busy | null): string {
  if (health?.frozen) return '已暂停'
  if (health?.now?.replying) return '正在回复'
  if (health?.now?.delivering) return '正在发送消息'
  const lane = health?.now?.rounds?.[0]?.lane ?? Object.entries(home?.heartbeat ?? {}).find(([, beat]) => beat?.state === 'running')?.[0]
  const doing = LANES[lane ?? '']?.[1]
  if (doing) return doing
  return home?.drives?.mode === 'resting' ? '休息中' : home?.drives?.boredom?.bored ? '想找点事做' : ''
}

/** 她自己想起，翻记忆，斟酌，掂量: the way something went through her, from the chain in the rear mirror. */
export function traceSays(chain: string | null | undefined): string {
  return (chain ?? '').split('>').map((step) => known(step.trim(), WORDS.waypoint)).filter(Boolean).join('，')
}
