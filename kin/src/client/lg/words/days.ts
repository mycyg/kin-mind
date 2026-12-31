import { cycleNews, isPeriod, type Cycle } from './cycle.js'
import { asWritten, human } from './guard.js'
import { beside, howMany } from './names.js'
import { known, WORDS } from './tables.js'
import { daysUntil, msOf, sayDay, sayIn, saySpan, sayTime, sayWhen, type At, type Zone } from './time.js'

/** Anything that stands on a day of the calendar. */
interface DayItem {
  kind?: string; title?: string; note?: string; at?: string; until?: string; done?: boolean; checked?: boolean; open?: boolean
  remindBeforeMinutes?: number | null; target?: string; recipient?: string; recipientName?: string; by?: string; cycleId?: string
}
type Cycles = readonly (Cycle & { id?: string })[] | null

const cycleOf = (item: DayItem, cycles?: Cycles) => {
  const found = cycles?.find((cycle) => cycle.id && cycle.id === item.cycleId)
  return found ?? (item.kind === 'cycle' ? { title: item.title, nextPredicted: item.at } : undefined)
}
const WRITTEN_BY_SOMEBODY: ReadonlySet<string> = new Set(['reminder', 'daily', 'routine', 'period', 'mark', 'anniversary', 'promise'])
/** A reminder the calendar wrote for a cycle carries instructions for her, not words for you. */
const FOR_HER = /^周期(?:预告|待确认)：|kin_cycle/
const forgotten = (title: string): Cycle => ({
  title: /：(?:.*?的)?「?(.+?)」?\s*(?:预计|原推算)/.exec(title)?.[1] ?? '', nextPredicted: /\d{4}-\d{2}-\d{2}/.exec(title)?.[0],
})

/**
 * The name of what stands on a day. What belongs to a cycle is said by us: 生理期大概后天来, seen from the item's own day,
 * or from another one when it is shown elsewhere.
 */
export function itemName(item: DayItem, cycles?: Cycles, from: At = item.at, zone?: Zone): string {
  const cycle = cycleOf(item, cycles) ?? (FOR_HER.test(item.title ?? '') ? forgotten(item.title!) : undefined)
  if (cycle) return cycleNews(cycle, from, zone)
  const title = WRITTEN_BY_SOMEBODY.has(item.kind ?? '') ? asWritten(item.title) : human(item.title).replace(/（已封存）$/, '')
  return title || known(item.kind, WORDS.calendar) || '一件小事'
}

/** For a notice, a widget, the studio: 日历册里有件事 instead of a period. */
export function itemDiscreet(item: DayItem, cycles?: Cycles): string {
  return isPeriod(cycleOf(item, cycles)) || isPeriod(item.title) ? '日历册里有件事' : itemName(item, cycles)
}

/** 提前 15 分钟告诉你 */
export function leadSays(minutes: number | null | undefined, whom = '你'): string {
  return minutes && minutes > 0 ? beside(`提前 ${saySpan(minutes * 60_000)}告诉`, whom) : ''
}

/** The notes the calendar writes itself, and what each of them means to you. */
const NOTES: Readonly<Record<string, string>> = {
  已暂停: '已暂停', 已提前提醒: '已提前提醒', 已跳过本次: '已跳过本次', 提醒任务已失效: '此提醒已失效', 在做了: '进行中', 还在外面: '探索中',
  主动发的: '主动发出', 转告的: '转达消息', 还在做: '', 做完了: '', 重复: '',
}
const NO_NEWS = /^(?:完成于|到\s|推算周期|已过推算日|每(?:天|周[一二三四五六日、]*|\s?\d+\s?(?:天|周|小时|分钟))$)/
const noteSays = (note: string, now?: At, zone?: Zone) =>
  Object.hasOwn(NOTES, note) ? NOTES[note]! : NO_NEWS.test(note) ? ''
    : human(note.replace(/^下一步：(.+) · [^·]+$/, '接下来，$1').replace(/^(?:还在做|做完了)：/, ''), now, zone)

const isHers = (item: DayItem) => item.recipient ? item.recipient === 'own' : item.target === 'own'
/** The small line under it, only when it is of use: 提前 15 分钟告诉你, 到周日，每天只安排一件事. */
export function itemSays(item: DayItem, cycles?: Cycles, now?: At, zone?: Zone): string {
  const cycle = cycleOf(item, cycles)
  if (cycle) return asWritten(cycle.note)
  if (FOR_HER.test(item.title ?? '')) return ''
  const lasts = (daysUntil(item.until, item.at, zone) ?? 0) > 0 ? `到${sayDay(item.until, now, zone)}` : ''
  const lead = item.done || item.checked ? '' : leadSays(item.remindBeforeMinutes, isHers(item) ? '她' : item.recipientName?.trim() || '你')
  return [lasts, noteSays(item.note?.trim() ?? '', now, zone), lead].filter(Boolean).slice(0, 2).join('，')
}

const WEEK = ['一', '二', '三', '四', '五', '六', '日']
const RRULE_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
function weekdaysSay(on: readonly number[]): string {
  const key = [...new Set(on)].sort().join('')
  if (key === '0123456') return '每天'
  if (key === '01234') return '工作日'
  if (key === '56') return '周末'
  return `每周${[...key].map((day) => WEEK[Number(day)]).join('、')}`
}

const dayOfMonth = (days: string): string => (days === '-1' ? '最后一天' : /^\d+(,\d+)*$/.test(days) ? `${days.split(',').join('、')} 号` : '')

/** 每天 08:30, 每周日 20:00, 工作日 09:00, 每月 1 号 09:00: when something fixed comes round, from the rule in either of its spellings. '' for one that cannot be read. */
export function ruleSays(rule: string | null | undefined): string {
  const text = rule?.trim() ?? ''
  if (/FREQ=/i.test(text)) {
    const part = (name: string) => new RegExp(`(?:^|[;:\\s])${name}=([^;\\s]+)`, 'i').exec(text)?.[1]?.toUpperCase() ?? ''
    const often = Number(part('INTERVAL') || 1), hour = part('BYHOUR'), clock = hour ? sayTime(`${hour}:${(part('BYMINUTE') || '0').padStart(2, '0')}`) : ''
    const on = part('BYDAY').split(',').map((day) => RRULE_DAYS.indexOf(day)).filter((day) => day >= 0)
    if (part('COUNT') === '1' || !Number.isInteger(often) || often < 1) return ''
    const each = part('FREQ') === 'DAILY' ? (often === 1 ? '每天' : beside('每', howMany(often, '天')))
      : part('FREQ') === 'MONTHLY' ? beside(often === 1 ? '每月' : beside('每', howMany(often, '个月')), dayOfMonth(part('BYMONTHDAY')))
      : part('FREQ') === 'YEARLY' && often === 1 ? '每年'
      : part('FREQ') !== 'WEEKLY' ? '' : often === 1 ? (on.length ? weekdaysSay(on) : '每周') : beside('每', howMany(often, '周'))
    return [each, each && clock].filter(Boolean).join(' ')
  }
  const found = /^(daily|weekly|weekdays?|weekends?)?\s*([1-7](?:\s*,\s*[1-7])*)?\s*(\d{1,2}:\d{2})$/i.exec(text)
  if (!found) return ''
  const [, kind = '', on, clock] = found
  const each = on ? weekdaysSay(on.split(',').map((day) => Number(day) - 1)) : /^weekday/i.test(kind) ? '工作日' : /^weekend/i.test(kind) ? '周末' : '每天'
  return `${each} ${sayTime(clock)}`
}

/** 每天 08:30, and after a comma what is out of the ordinary: 已暂停, 下次跳过. */
export function routineSays(routine: {
  rule?: string; label?: string; active?: boolean; desiredActive?: boolean; frozen?: boolean; skippedAt?: number | null
}): string {
  const often = ruleSays(routine.rule) || human(routine.label)
  const odd = routine.desiredActive === false || routine.active === false && !routine.frozen ? '已暂停' : routine.frozen ? '后台暂停中' : routine.skippedAt ? '下次跳过' : ''
  return [often, odd].filter(Boolean).join('，')
}

/** 还有 7 天, 明天可拆封, 今天 09:00 可拆封, 可以拆封了, 12月27日已拆封. */
export function letterSays(letter: { state?: string; unlock_at?: string; opened_at?: string | null }, now?: At, zone?: Zone): string {
  if (letter.state === 'opened') {
    const day = sayDay(letter.opened_at ?? letter.unlock_at, now, zone)
    return day ? `${day}已拆封` : '已拆封'
  }
  const left = daysUntil(letter.unlock_at, now, zone), at = msOf(letter.unlock_at, zone), here = msOf(now ?? Date.now(), zone)
  if (left === null || at === null || here === null) return ''
  if (at <= here || left <= 0 && !sayTime(letter.unlock_at, zone)) return '可以拆封了'
  return left === 0 ? `今天 ${sayTime(letter.unlock_at, zone)} 可拆封` : left === 1 ? '明天可拆封' : `还有 ${left} 天`
}

interface Wish { status?: string; kind?: string; topic?: string; content?: string }
/** What she would like, in her words. */
export function wishName(wish: Wish): string {
  return human(wish.content) || human(wish.topic) || '一个还没说出口的心愿'
}
/** 想做出来, 正在做, 等时机. */
export function wishSays(wish: Wish): string {
  const state = known(wish.status, WORDS.wish) ?? ''
  return wish.status === 'wanted' ? known(wish.kind, WORDS.wishKind) ?? state : state
}

interface Plan {
  title?: string; goal?: string; status?: string
  steps?: readonly { goal?: string; state?: string; not_before?: string | null; execution?: { host_gate?: { state?: string; reason?: string | null } | null } | null }[]
}
const isOver = (state: string | undefined) => ['done', 'completed', 'abandoned'].includes(state ?? '')
/** 接下来，等待允许重启…: the step a plan is waiting for, or how it ended. */
export function planSays(plan: Plan, now?: At, zone?: Zone): string {
  if (plan.status !== 'active') return known(plan.status, WORDS.plan) ?? ''
  const step = plan.steps?.find((one) => !isOver(one.state))
  if (!step) return ''
  const held = step.execution?.host_gate?.state === 'blocked' ? known(step.execution.host_gate.reason, WORDS.reach) ?? '先等等' : ''
  const when = step.not_before ? sayWhen(step.not_before, now, zone) : ''
  const goal = human(step.goal)
  return [goal && `接下来，${goal}`, held || when].filter(Boolean).join('，')
}

/** 正在探索「…」, 正在创作手作「…」: the one live line on the shelf; '' when she is at home. */
export function outingSays(outing: { exploration?: { current?: { title?: string } | null } | null; creation?: { current?: { title?: string } | null } | null } | null | undefined): string {
  const out = outing?.exploration?.current, making = outing?.creation?.current
  if (out) return human(out.title) ? `正在探索「${human(out.title)}」` : '正在自主探索'
  if (making) return human(making.title) ? `正在创作手作「${human(making.title)}」` : '正在创作手作'
  return ''
}

/** 下次探索 1 小时后: when she may go out again. */
export function cadenceSays(cadence: { state?: string; next_at?: string } | null | undefined, now?: At, zone?: Zone): string {
  const next = cadence?.state === 'waiting' ? sayIn(cadence.next_at, now, zone) : ''
  return next ? `下次探索 ${next}` : known(cadence?.state, WORDS.cadence) ?? ''
}
