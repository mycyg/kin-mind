import { asWritten, GOES_ON, human, plainly, SIGNED, unsigned } from './guard.js'
import { beside, helperLetter, helperName, howMany, inARow, type Profiles } from './names.js'
import type { Tone } from './sky.js'
import { known, WORDS } from './tables.js'
import { msOf, sayDay, saySpan, sayTime, sayWhen, type At, type Zone } from './time.js'
import { progressSays, requestSays, toolDoes } from './tools.js'

interface Wait { kind?: string; approvalId?: string; to?: string }
interface Run {
  specialistId?: string; state?: string; role?: string; startedAt?: string; lastActivityAt?: string
  waits?: readonly Wait[]; progress?: { text?: string; at?: number } | null
}
/** An approval or a question, in any of the shapes the backend has for them. */
interface Ask {
  kind?: string; id?: string; askId?: string; specialistId?: string; tool?: string
  summary?: string; question?: string; detail?: string; fullDetail?: string
  plain?: string; means?: string
}
interface Batch { generation?: number; seatTotal: number; okCount: number; sealed?: boolean }
interface Task {
  label?: string; folder?: string; state?: string; generation?: number; started?: string; ended?: string; archivedAt?: string
  creation?: boolean; tainted?: string | false
  progress?: string; result?: string; failureReason?: string; gateVerdict?: string; gateRejections?: number
  progressPct?: number | null
  blind?: { total: number; completed: number } | null
  blindBatches?: readonly Batch[]
  doing?: readonly Run[]
  activeRuns?: readonly Run[]
  asks?: readonly Ask[]
  waiting?: readonly Ask[]
  pendingApproval?: Ask | null
  pendingApprovalCount?: number
  awaitingAdjustment?: boolean
  adjustment?: unknown
  crew?: { tasks?: readonly { status?: string }[] } | null
}

const WITHDRAWN = '（内容已撤回）'

/** The name of a task as it was given, without what a program put into it. */
export function taskName(work: Task | null | undefined): string {
  if (!work) return ''
  if (work.label === WITHDRAWN) return '已撤回的任务'
  return asWritten(work.label) || (work.tainted ? '私密任务' : work.creation ? '手作任务' : '未命名任务')
}

const approvalsOf = (work: Task): Ask[] => {
  const all = [...work.waiting ?? [], ...(work.asks ?? []).filter((ask) => ask.kind !== 'question'), ...work.pendingApproval ? [work.pendingApproval] : []]
  const each = new Map<unknown, Ask>()
  for (const ask of all) each.set(ask.id ?? ask, { ...each.get(ask.id), ...ask })
  return [...each.values()]
}
const questionsOf = (work: Task): Ask[] => (work.asks ?? []).filter((ask) => ask.kind === 'question')
const runsOf = (work: Task): Run[] => {
  const running = [...work.doing ?? [], ...work.activeRuns ?? []].filter((run) => run.state !== 'ended')
  return [...new Map(running.reverse().map((run) => [run.specialistId, run])).values()]
}
const sealedOf = (work: Task) => work.blindBatches?.find((batch) => batch.sealed)

/** Who asks: as the backend says, else whoever waits for this very answer, else whoever the sentence begins with. */
function askerOf(ask: Ask, work?: Task | null): string {
  const waits = work && runsOf(work).find((run) => run.waits?.some((wait) => wait.approvalId && wait.approvalId === ask.id))
  const id = ask.specialistId ?? waits?.specialistId ?? SIGNED.exec(ask.summary ?? ask.question ?? '')?.[1]?.toLowerCase().split(' ')[0]
  return id === 'antigravity' ? 'agy' : id ?? ''
}

/** Whether you are the one it waits for. The number on the studio's tab counts these. */
export function needsYou(work: Task | null | undefined): boolean {
  return !!work && !work.archivedAt && (approvalsOf(work).length > 0 || questionsOf(work).length > 0 || (work.pendingApprovalCount ?? 0) > 0 || !!sealedOf(work))
}

/** Which of the groups it is in: ask 等你点头, doing 正在做, done 做完了, away 收起来的. Name them with WORDS.group. */
export function taskGroup(work: Task): keyof typeof WORDS.group {
  return work.archivedAt ? 'away' : needsYou(work) ? 'ask' : work.state === 'running' ? 'doing' : 'done'
}

/** What the check still has against a task that says it is done. */
const objection = (work: Task | null | undefined) =>
  work?.state === 'done' && !/^pass/.test(work.gateVerdict ?? '') ? known(work.gateVerdict, WORDS.gate) : undefined

/** The dot before the sentence. */
export function taskTone(work: Task | null | undefined): Tone {
  if (needsYou(work)) return 'warn'
  if (work?.state === 'failed' || work?.state === 'interrupted' || objection(work)) return 'bad'
  return work?.state === 'running' ? 'live' : work?.state === 'done' ? 'ok' : 'off'
}

const busiest = (runs: readonly Run[]) =>
  [...runs].sort((a, b) => (msOf(b.lastActivityAt ?? b.startedAt) ?? 0) - (msOf(a.lastActivityAt ?? a.startedAt) ?? 0))[0]

/** AGY 正在用昨晚的记录重放这个补丁: a helper at work, in one line. */
export function runSays(run: Run, work?: Task | null, profiles?: Profiles): string {
  const name = helperName(run.specialistId, profiles), wait = run.waits?.[0]
  if (wait?.kind === 'permission') {
    const yours = !work || approvalsOf(work).some((ask) => ask.id === wait.approvalId)
    return beside(name, yours ? '等待审批' : '等待 Kin 审批')
  }
  if (wait?.kind === 'peer') return beside(name, '等待', helperName(wait.to, profiles), '回复')
  if (wait?.kind === 'workspace') return beside(name, '等待工作区空闲')
  if (wait?.kind === 'needs') return beside(name, '等待 Kin 提供材料')
  const phase = run.state === 'running' ? undefined : known(run.state, WORDS.run)
  if (phase) return beside(name, phase)
  const says = progressSays(unsigned(run.progress?.text ?? '', name)) || known(run.role, WORDS.runRole) || '进行中'
  return says.startsWith(name) ? says : GOES_ON.test(says) ? beside(name, says) : `${name}：${says}`
}

const people = (n: number) => howMany(n, '位帮手')
const wrote = ({ okCount, seatTotal }: Batch) => okCount ? `${people(okCount)}${okCount < seatTotal ? '' : '全部'}已完成` : '本次均未完成'
/** The answers that lie open already. */
const openedOf = (work: Task) => work.blindBatches?.filter((batch) => !batch.sealed && (batch.generation ?? work.generation) === work.generation).at(-1)
function answersSay(work: Task, profiles?: Profiles): string {
  const sealed = sealedOf(work)
  if (sealed) return wrote(sealed) + (sealed.okCount ? '，等待揭晓' : '')
  if (!work.blind) return ''
  const left = work.blind.total - work.blind.completed
  const names = runsOf(work).map((run) => helperName(run.specialistId, profiles))
  if (left <= 0) return `${people(work.blind.total)}均已完成`
  return names.length === left ? beside(inARow(names), '作答中') : `还有${people(left)}作答中`
}

/** One sentence for where it stands: Codex 等待审批, 三位帮手全部已完成，等待揭晓, AGY 正在…, 已完成. */
export function taskSays(work: Task | null | undefined, profiles?: Profiles): string {
  if (!work) return ''
  const ended = work.state === 'running' ? undefined : known(work.state, WORDS.task)
  if (work.label === WITHDRAWN) return ended ?? '进行中'
  const approvals = approvalsOf(work), waiting = Math.max(approvals.length, work.pendingApprovalCount ?? 0)
  if (waiting) {
    const names = inARow(approvals.map((ask) => askerOf(ask, work)).filter(Boolean).map((id) => helperName(id, profiles)))
    return names ? beside(names, '等待审批') : waiting === 1 ? '有 1 项操作等待审批' : `有 ${waiting} 项操作等待审批`
  }
  if (sealedOf(work)) return answersSay(work, profiles)
  const [question] = questionsOf(work)
  if (question) return beside(helperName(askerOf(question, work) || 'kin', profiles), '有待你回复')
  const but = objection(work)
  if (ended) return but ? `${ended}，但${but}` : ended
  if (work.blind) return answersSay(work, profiles)
  if (work.awaitingAdjustment || work.adjustment) return 'Kin 正在调整方案'
  const run = busiest(runsOf(work)), opened = openedOf(work)
  if (run) return runSays(run, work, profiles)
  // nobody waits any more for what has been opened
  return opened && /揭晓|揭开|霜雾/.test(work.progress ?? '') ? wrote(opened) : progressSays(work.progress) || '进行中'
}

/** What came of it, in a clause short enough for a list: 已整理四天行程. '' when the result is too long for that. */
export function taskGist(work: Task | null | undefined): string {
  const said = plainly(work?.state === 'failed' ? work.failureReason : work?.result)
  const [clause = ''] = said.split(/[，。；！？]/)
  return clause.length <= 24 ? clause : ''
}

/** 检查过了, 还要改一改，退回过两次: how the check of the result went. */
export function gateSays(work: Task | null | undefined): string {
  const back = work?.gateRejections ? beside('退回过', howMany(work.gateRejections, '次')) : ''
  return [known(work?.gateVerdict, WORDS.gate), back].filter(Boolean).join('，')
}

/** 5 小时 while it runs; afterwards the clock or the day it ended: 14:20, 昨天, 12月28日. */
export function taskTime(work: Task | null | undefined, now: At = Date.now(), zone?: Zone): string {
  if (!work) return ''
  if (work.state !== 'running') return sayDay(work.ended, now, zone) === '今天' ? sayTime(work.ended, zone) : sayDay(work.ended, now, zone)
  const began = msOf(work.started, zone), here = msOf(now, zone)
  return began === null || here === null ? '' : here - began < 60_000 ? '刚刚' : saySpan(here - began)
}

/** 已经 5 小时: the same where nothing beside it tells what the time is about. */
export function taskLasts(work: Task | null | undefined, now: At = Date.now(), zone?: Zone): string {
  const time = taskTime(work, now, zone)
  return work?.state === 'running' && time && time !== '刚刚' ? `已经 ${time}` : time
}

/** "1,210 / 3,310" or "3/5 步", but not the date 12/30. */
const FRACTION = /(?<![\d/／])(第\s*)?(\d[\d,]*)(\s*[/／]\s*)(\d[\d,]*)(?!\s*[/／])\s*([张个件条封页份段篇次位名首部行步项轮卷只块]?)/
const PERCENT = /(?:完成|进度)[^\d%]{0,6}(\d{1,3}(?:\.\d+)?)\s*%/
function fractionIn(text: string | undefined): number | null {
  const percent = PERCENT.exec(text ?? '')
  if (percent) return Number(percent[1]) / 100
  const [whole = '', step, done = '', slash = '', all = '', unit] = FRACTION.exec(text ?? '') ?? []
  const total = Number(all.replaceAll(',', ''))
  if (!(total > 1) || !(unit || /\s/.test(slash) || whole.includes(','))) return null
  // 第 3/5 步 has two steps behind it
  return (Number(done.replaceAll(',', '')) - (step ? 1 : 0)) / total
}

/** How far a running task is, 0 to 1, or null when nothing in it can be counted. */
export function measureOf(work: Task | null | undefined): number | null {
  if (!work || work.state !== 'running') return null
  const told = work.progressPct
  const answers = sealedOf(work)
  const planned = (work.crew?.tasks ?? []).filter((task) => task.status !== 'deleted')
  const measured = told != null && Number.isFinite(told) ? (told > 0 && told < 1 ? told : told / 100)
    : work.blind?.total ? work.blind.completed / work.blind.total
      : answers?.seatTotal ? answers.okCount / answers.seatTotal
        : [work.progress, ...runsOf(work).map((run) => run.progress?.text)].map(fractionIn).find((part) => part !== null)
          ?? (planned.length ? planned.filter((task) => task.status === 'completed').length / planned.length : null)
  return measured !== null && measured >= 0 && measured <= 1 ? measured : null
}

export interface AskCard {
  /** Codex, or '' when nobody signed it. */
  who: string
  /** The letter in the glass. */
  letter: string
  /** Codex 想删掉 data 这个文件夹 */
  what: string
  /** The consequence, where somebody wrote one: 加载这个补丁，期间读数会暂停一小会儿 */
  then: string
  /** The request word for word, as far as the title does not say it. Not words: it stands in the hollow under 到底会执行什么. */
  command: string
  /** Whether that stands open from the beginning. */
  open: boolean
}

/** The card that waits for your yes, in words. */
export function askSays(ask: Ask, work?: Task | null, profiles?: Profiles): AskCard {
  const id = askerOf(ask, work), who = id ? helperName(id, profiles) : ''
  if (ask.kind === 'question') {
    return { who: who || 'Kin', letter: helperLetter(id || 'kin', profiles), what: asWritten(ask.question), then: '', command: '', open: false }
  }
  const { does, then, command, open } = requestSays(ask, work?.folder, who)
  return { who, letter: id ? helperLetter(id, profiles) : '', what: beside(who || '有个帮手', '想', does), then, command, open: open && !!command }
}

interface Quota {
  state?: string; stale?: boolean; remainingPercent?: number | null; limitedUntil?: string; limitReason?: string
  windows?: readonly { window?: string; windowMinutes?: number; remainingPercent?: number | null; stale?: boolean; resetAt?: string }[]
}
const tells = (quota: Quota | null | undefined): quota is Quota => !!quota && !quota.stale && quota.state !== 'unknown' && quota.state !== 'not-applicable'

/** What is left of a helper's allowance, 0 to 1, for the ring around the letter; null when nobody knows. */
export function leftOf(quota: Quota | null | undefined): number | null {
  if (!tells(quota)) return null
  const windows = (quota.windows ?? []).flatMap(({ remainingPercent, stale }) => remainingPercent == null || stale ? [] : [remainingPercent])
  const percent = quota.remainingPercent ?? (windows.length ? Math.min(...windows) : quota.state === 'limited' ? 0 : null)
  return percent === null ? null : Math.min(1, Math.max(0, percent / 100))
}

const comingUp = (at: At, now?: At, zone?: Zone) => (msOf(at, zone) ?? 0) > (msOf(now ?? Date.now(), zone) ?? 0) ? sayWhen(at, now, zone) : ''

/** 还剩 18%, and only below 30; 配额已用尽，明天 02:00 恢复 when it is used up. Otherwise ''. */
export function leftWord(quota: Quota | null | undefined, now?: At, zone?: Zone): string {
  if (!tells(quota)) return ''
  if (quota.state === 'limited') {
    const back = comingUp(quota.limitedUntil ?? quota.windows?.find((window) => window.resetAt)?.resetAt, now, zone)
    return back ? `配额已用尽，${back} 恢复` : '配额已用尽'
  }
  const left = leftOf(quota)
  return left !== null && left < 0.3 ? `剩余 ${Math.round(left * 100)}%` : ''
}

/** 近 5 小时剩余 18%，今天 22:47 重置: every allowance of a helper, for whoever opens it to look. */
export function leftLines(quota: Quota | null | undefined, now?: At, zone?: Zone): string[] {
  if (!tells(quota)) return []
  const lines = (quota.windows ?? []).flatMap(({ window, windowMinutes, remainingPercent, resetAt, stale }) => {
    if (stale || remainingPercent == null) return []
    const span = known(window, WORDS.quotaWindow) ?? (windowMinutes ? `近 ${saySpan(windowMinutes * 60_000)}` : '当前窗口')
    const back = comingUp(resetAt, now, zone)
    return [`${span}剩余 ${Math.round(remainingPercent)}%${back && `，${back} 重置`}`]
  })
  const over = quota.state === 'limited' ? [known(quota.limitReason, WORDS.quotaLimit), leftWord(quota, now, zone)].filter(Boolean).join('，') : ''
  return over ? [...lines, over] : lines
}

/** 逐项审批, Kin 预审, 工作区自动, 完全自动. */
export function tierWord(mode: string | null | undefined): string {
  return known(mode, WORDS.tier) ?? ''
}

/** Codex Kin 预审, Gemini 工作区自动，剩余 18%, Kin 总指挥: a helper in the row above the room. */
export function helperSays(
  seat: { specialistId: string; mode?: string | null }, quota?: Quota | null, now?: At, zone?: Zone, profiles?: Profiles,
): string {
  const name = helperName(seat.specialistId, profiles)
  if (name === 'Kin') return 'Kin 总指挥'
  const left = leftWord(quota, now, zone), may = known(seat.mode, WORDS.tierShort)
  return beside(name, left.startsWith('配额已用尽') || !may ? left : [may, left].filter(Boolean).join('，'))
}

/** 达成共识, 存在分歧, 仅 Gemini 提及: what a knot of the threads means. */
export function stanceSays(claim: { stance?: string; seats?: readonly string[] }, profiles?: Profiles): string {
  const names = inARow((claim.seats ?? []).map((id) => helperName(id, profiles)))
  return claim.stance === 'unique' && names ? beside('仅', names, '提及') : known(claim.stance, WORDS.stance) ?? ''
}

/** 你已批准, Kin 已拒绝, Kin 交由你决定: an answered card, folded into the record. */
export function verdictSays(approval: { reviewer?: string; decision?: string } | null | undefined): string {
  const word = known(approval?.decision, WORDS.decision)
  if (!word) return ''
  return approval?.reviewer === 'human' ? (approval.decision === 'allow' ? '你已批准' : '你已拒绝') : `Kin ${word}`
}

/** 应用这个补丁之前: a point in time a task can go back to. */
export function pointSays(point: { label?: string } | null | undefined): string {
  return point?.label === 'before restore' ? '上次恢复之前' : plainly(point?.label) || '历史快照'
}

/** 改动 1 个文件，新增 8 行，删除 1 行 */
export function changeSays(change: { files?: number; insertions?: number; deletions?: number } | null | undefined): string {
  if (typeof change?.files !== 'number') return ''
  const { files, insertions = 0, deletions = 0 } = change
  if (!files) return '暂无变动'
  return [`改动 ${files} 个文件`, insertions && `新增 ${insertions} 行`, deletions && `删除 ${deletions} 行`].filter(Boolean).join('，')
}

/** 已检查 2 次，尚未达成: how the goal of 目标模式 is going. */
export function goalSays(goal: { achievedAt?: number; pausedAt?: number; turnsEvaluated?: number } | null | undefined): string {
  if (!goal) return ''
  if (goal.achievedAt) return '已达成目标'
  if (goal.pausedAt) return '已暂停跟踪'
  return goal.turnsEvaluated ? `已检查 ${goal.turnsEvaluated} 次，尚未达成` : '已开始跟踪'
}

/** 允许执行命令: something you allowed for the whole of a task. */
export function allowSays(rule: { summary?: string; tool?: string; toolName?: string }): string {
  const does = toolDoes(rule.toolName ?? rule.tool)
  return human(rule.summary) || (does ? `允许${does}` : '已放行规则')
}

/** The last name of a path, which is what people call the folder: greenhouse-pi. '' for one nobody named. */
export function folderWord(path: string | null | undefined): string {
  if (!/^(?:~?\/|[A-Za-z]:\\)/.test(path ?? '')) return ''
  const name = path!.split(/[\\/]/).filter(Boolean).at(-1)?.replaceAll('_', ' ').trim() ?? ''
  return /^[\p{L}\p{N}][\p{L}\p{N} .+-]{0,39}$/u.test(name) && !/^(?=.*\d)[0-9a-f-]{8,}$|^临时工作区$/i.test(name) ? name : ''
}

/** 目录「greenhouse-pi」, 临时沙箱: where a task works, or '' for a place nobody could read out. */
export function folderSays(path: string | null | undefined): string {
  const name = folderWord(path)
  return name ? `目录「${name}」` : path === '临时工作区' ? '临时沙箱' : ''
}
