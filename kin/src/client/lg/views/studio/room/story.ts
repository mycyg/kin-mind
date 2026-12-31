/* The messages of a room, put in the order and the groups in which they are told. */
import type { LgWork, LgWorkRoomMessage as Message, WorkFile } from '../../lg-fetch.js'
import { beside, helperName, human, verdictSays } from '../../../words.js'
import type { Profiles } from '../../../words.js'

import type { Echo } from './drafts.js'
import { isKin } from './faces.js'

export const addressOf = (message: Pick<Message, 'target'>) => message.target

export const speakerOf = (message: Pick<Message, 'specialistId'>): 'you' | 'kin' | 'helper' =>
  message.specialistId === 'owner' || message.specialistId === 'human' ? 'you' : isKin(message.specialistId) ? 'kin' : 'helper'

export type Part =
  | { kind: 'apart'; key: string; batch: string; answers: Message[]; at?: string }
  | { kind: 'did'; key: string; steps: Message[]; at?: string }
  | { kind: 'said'; key: string; message: Message; at?: string }
  | { kind: 'decision'; key: string; message: Message; echo?: Echo; at?: string }
  | { kind: 'echo'; key: string; echo: Echo; at?: string }

const plain = (text: string) => text.replace(/\s+/g, ' ').trim()

/** What one said a moment ago is found again in what the backend tells, so that it stands there once and in the same place. */
function meet(messages: readonly Message[], echoes: readonly Echo[]) {
  const taken = new Map<number, Echo>()
  const waiting = echoes.filter((echo) => {
    if (echo.state === 'lost') return true
    const found = messages.find((message) => message.seq > echo.after && !taken.has(message.seq) && (echo.kind === 'decision'
      ? message.approval?.reviewer === 'human' && (message.approval.decision === 'allow') === !!echo.ok
      : message.kind !== 'status' && speakerOf(message) === 'you' && plain(message.message) === plain(echo.text)))
    if (found) taken.set(found.seq, echo)
    return !found
  })
  return { taken, waiting }
}

/** at work: the runs whose last line already says what they are doing. */
export function tell(messages: readonly Message[], echoes: readonly Echo[], atWork: ReadonlySet<string>): Part[] {
  const { taken, waiting } = meet(messages, echoes)
  const parts: Part[] = []
  for (const message of messages) {
    const echo = taken.get(message.seq), key = echo?.key ?? 'm' + message.seq, at = message.timestamp
    const last = parts.at(-1)
    if (message.batchId) {
      if (last?.kind === 'apart' && last.batch === message.batchId) last.answers.push(message)
      else parts.push({ kind: 'apart', key, batch: message.batchId, answers: [message], at })
    } else if (message.approval) parts.push({ kind: 'decision', key, message, echo, at })
    else if (message.kind === 'status') {
      if (atWork.has(message.runId)) continue
      if (last?.kind === 'did') last.steps.push(message)
      else parts.push({ kind: 'did', key, steps: [message], at })
    } else parts.push({ kind: 'said', key, message, at })
  }
  const said = waiting.map((echo): Part => ({ kind: 'echo', key: echo.key, echo, at: new Date(echo.at).toISOString() }))
  // what was said before anybody had answered stands above the answers, also as long as the backend does not repeat it
  const opened = (part: Part) => part.kind === 'echo' && part.echo.after === 0
  return [...said.filter(opened), ...parts, ...said.filter((part) => !opened(part))]
}

const PAUSE = 8 * 60_000
const voiceOf = (part: Part) => part.kind === 'said' ? part.message.specialistId : part.kind === 'echo' && part.echo.kind === 'said' ? 'owner' : undefined
/** The same voice, a moment later: it goes on speaking, so its face and name need not stand there again. */
export function goesOn(before: Part, part: Part): boolean {
  const voice = voiceOf(part)
  if (!voice || voice !== voiceOf(before)) return false
  const target = (one: Part) => one.kind === 'said' ? addressOf(one.message) : one.kind === 'echo' ? one.echo.target : undefined
  return target(before) === target(part) && Math.abs(Date.parse(part.at ?? '') - Date.parse(before.at ?? '')) < PAUSE
}

const DECIDED = /^(?:你|Kin|人工|审批人)?\s*(?:已经|已)?(?:允许|放行|批准|同意|拒绝|驳回)了?(?:本次|这次|一次)?[：:，,\s]*/
/** 重启温室传感器服务: what an answered card was about, out of the backend's sentence; '' when that says no more than the answer. */
function matterOf(message: Message): string {
  const said = human(message.message)
  if (!DECIDED.test(said)) return ''
  const matter = said.replace(DECIDED, '').replace(/的?(?:请求|操作|申请)?[。.]?$/, '').trim()
  return /^[\u3400-\u9fff]/.test(matter) && matter.length >= 2 && matter.length <= 30 ? matter : ''
}

/** 你已批准，可以重启采集服务. One line for a decision, by whoever took it. */
export function decided(ok: boolean, matter: string, by = '你'): string {
  const verdict = by === '你' ? (ok ? '你已批准' : '你已拒绝') : `${by} ${ok ? '已批准' : '已拒绝'}`
  return matter ? `${verdict}，${ok ? '可以' : '先不'}${matter}` : verdict
}

export function decisionSays(message: Message, profiles: Profiles): string {
  const { approval } = message
  if (!approval) return ''
  if (approval.decision === 'escalate') return verdictSays(approval)
  const says = decided(approval.decision === 'allow', matterOf(message), approval.reviewer === 'human' ? '你' : 'Kin')
  const why = approval.reviewer === 'human' ? '' : human(approval.reason)
  if (why && why.length <= 32) return `${says}，${why.replace(/。$/, '')}`
  return approval.targetSpecialistId && !says.includes('，') ? `${says}，${beside(helperName(approval.targetSpecialistId, profiles), approval.decision === 'allow' ? '继续执行' : '换个做法')}` : says
}

/** The files each message brought, shown where they were last mentioned and only there. */
export function filesByMessage(item: LgWork, messages: readonly Message[]) {
  const files = item.files ?? []
  const carrier = new Map<string, number>()
  for (const message of messages) {
    if (message.batchId || message.kind === 'status') continue
    for (const id of message.artifact_ids ?? []) {
      const file = files.find((one) => one.path === id || one.name === id)
      if (file) carrier.set(file.path, message.seq)
    }
  }
  const bySeq = new Map<number, WorkFile[]>()
  for (const file of files) {
    const seq = carrier.get(file.path)
    if (seq !== undefined) bySeq.set(seq, [...bySeq.get(seq) ?? [], file])
  }
  return { bySeq, rest: files.filter((file) => !carrier.has(file.path)) }
}
