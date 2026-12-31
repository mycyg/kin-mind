import { canAllowForTask } from '../../lg-fetch.js'
import type { ApprovalMode, LgWork, WaitingApproval, WorkAsk } from '../../lg-fetch.js'
import { requestSays } from '../../../words.js'

type Approval = WaitingApproval & { kind: 'approval'; fullDetail?: string }
export type Ask = Approval | Extract<WorkAsk, { kind: 'question' }>

export const askId = (ask: Ask) => ask.kind === 'question' ? ask.askId : ask.id
export const askKey = (item: LgWork, ask: Ask) => JSON.stringify([item.id, item.generation ?? 1, askId(ask)])

const uncut = (text: string) => text.replace(/(?:…|\.{3})\s*$/, '')
/** The same request out of two fields. What only one of them says is kept. */
function both(one: Approval, other: Approval): Approval {
  const summary = one.summary || other.summary
  const detail = [one.fullDetail ?? one.detail, other.fullDetail ?? other.detail, summary.includes(other.summary) ? '' : other.summary]
    .reduce<string>((all, text = '') => all.includes(uncut(text)) ? all : text.includes(uncut(all)) ? text : `${all}\n${text}`, '')
  return { ...one, ...other, tool: one.tool || other.tool, summary, detail, fullDetail: undefined }
}
/** Everything that waits for a word, each once, whichever of the three fields it came in. */
export function asksOf(item: LgWork): Ask[] {
  const all = new Map<string, Ask>(), { waiting = [], asks = [], pendingApproval: pending } = item
  const rows: Ask[] = [...waiting.map((ask) => ({ ...ask, kind: 'approval' as const })), ...asks]
  if (pending) rows.push({ kind: 'approval', id: pending.id, tool: '', summary: pending.question, detail: pending.detail, fullDetail: pending.fullDetail })
  for (const ask of rows) {
    const known = all.get(askId(ask))
    all.set(askId(ask), ask.kind === 'approval' && known?.kind === 'approval' ? both(known, ask) : ask)
  }
  return [...all.values()]
}

/** Whether the same thing may be allowed for the whole task. Judged by what was sent and by what it says once private passages are in place. */
export function mayRepeat(item: LgWork, sent: Ask, shown: Ask): boolean {
  if (item.tainted || sent.kind !== 'approval' || shown.kind !== 'approval' || sent.canAlwaysAllow === false) return false
  const textOf = (ask: Approval) => [ask.tool, ask.summary, ask.detail, ask.fullDetail].join('\n')
  const unread = textOf(sent).includes('@kin-ref:') && /…|@kin-ref:|（内容已撤回）|（内容暂时无法读取）/.test(textOf(shown))
  return !unread && [sent, shown].every((ask) => canAllowForTask(item, { ...ask, detail: ask.fullDetail ?? ask.detail }) && !requestSays(ask, item.folder).once)
}

export interface Choice { label: string; mode?: ApprovalMode }

const LEAD = /^(?:.*(?:你|您|我们|咱们)|那么?|所以|请问)?(?:更|比较|是)?(?:想要|想|要|选|用|喜欢|希望)?/
/** 短一点, out of 重试的间隔短一点 when the other answer is 长一点: what ends alike is as long. */
const firstOf = (said: string, other: string) => {
  const plain = said.replace(LEAD, '').trim()
  return plain.length > other.length && plain.at(-1) === other.at(-1) ? plain.slice(-other.length).trim() : plain
}
/** Keys for the answers a question itself offers: 甲还是乙, or a plain yes and no. A question that offers none is answered in one's own words. */
export function choicesIn({ question, choices }: Extract<Ask, { kind: 'question' }>): Choice[] {
  if (choices?.length) return choices.map(label => ({ label }))
  const said = question.trim()
  const either = /([^，。；：:？?！!]{1,16})[，,]?\s*还是\s*([^，。；：:？?！!]{1,16})[？?]?$/.exec(said)
  if (either) {
    const second = either[2]!.trim(), first = firstOf(either[1]!, second)
    if (first && second) return [{ label: first }, { label: second }]
  }
  if (/(?:可以|行|能)(?:吗|么)[？?]?$|可不可以|行不行/.test(said)) return [{ label: '可以' }, { label: '暂不' }]
  if (/(?:吗|么)[？?]?$|要不要|需不需要|好不好/.test(said)) return [{ label: '好的' }, { label: '暂不用' }]
  return []
}
