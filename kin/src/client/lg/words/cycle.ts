import { asWritten } from './guard.js'
import { beside, howMany } from './names.js'
import { daysUntil, sayDate, sayDay, sayTime, type At, type Zone } from './time.js'

/** What comes round again: a period above all, and under other names a check-up or the cat's worming. */
export interface Cycle {
  title?: string; purpose?: string; state?: string; history?: readonly string[]; durationDays?: number; priorDays?: number; estimatedDays?: number; stdDays?: number
  nextPredicted?: string; windowStart?: string; windowEnd?: string; pinnedLeadDays?: number; leadDays?: number; remindTime?: string; note?: string
}

const PERIOD = /生理期|月经|例假|姨妈|经期/
/** Whether it is a period: the other side says so, or its name tells. */
export function isPeriod(cycle: { title?: string; purpose?: string } | string | null | undefined): boolean {
  if (typeof cycle === 'string') return PERIOD.test(cycle)
  return cycle?.purpose === 'period' || PERIOD.test(cycle?.title ?? '')
}

/** 生理期, 定期复查. A period of any name is 生理期. */
export function cycleName(cycle: { title?: string; purpose?: string } | null | undefined): string {
  if (isPeriod(cycle)) return '生理期'
  return asWritten(cycle?.title).replace(/(?:的?(?:更换)?周期|周期事项)$/, '') || '到日子的事'
}

const days = (n: number) => howMany(n, '天')
const lastOf = (cycle: Cycle) => cycle.history?.at(-1)
const lengthOf = (cycle: Cycle) => Math.round(cycle.estimatedDays ?? cycle.priorDays ?? 0)
/** The day since it last began, counting that day as the first. */
function dayOf(cycle: Cycle, now?: At, zone?: Zone): number | null {
  const since = daysUntil(lastOf(cycle), now, zone)
  return since === null || since > 0 ? null : 1 - since
}
const isHere = (cycle: Cycle, day: number | null): day is number => isPeriod(cycle) && day !== null && day <= Math.max(1, cycle.durationDays ?? 1)

/** How many days the next one has kept itself waiting; 0 while it is not late. */
function lateBy(cycle: Cycle, now?: At, zone?: Zone): number {
  const ahead = lastOf(cycle) && cycle.state !== 'paused' ? daysUntil(cycle.nextPredicted, now, zone) ?? 0 : 0
  const past = (daysUntil(cycle.windowEnd, now, zone) ?? ahead) < 0
  return ahead < 0 && (past || cycle.state === 'due_unconfirmed') ? -ahead : 0
}

/** Later than this it is more likely that nobody wrote it down. Then nothing is counted any more. */
const FORGOTTEN = 14
const isForgotten = (cycle: Cycle, now?: At, zone?: Zone): boolean => lateBy(cycle, now, zone) > FORGOTTEN

export interface CycleRing {
  /** The number in the middle, null when there is nothing to count. When it is late it goes on counting. */
  day: number | null
  /** 大约 28 天一轮, 来的第 2 天 while it is here. That it is late is said by the sentence beside it. */
  under: string
  /** Whether it is here today: then there is no next one to speak of. */
  here: boolean
  late: boolean
  /** Here, late or due within a week: then it belongs right under the plans of the day. */
  near: boolean
  /** How many days the whole ring stands for. */
  length: number
  /** How many days from the first have the colour of their own; 0 for what is not a period. */
  stays: number
  /** The days of the ring on which the next is likely, counted like day; null while nobody can tell. */
  expected: readonly [from: number, to: number] | null
}
export function cycleRing(cycle: Cycle, now?: At, zone?: Zone): CycleRing {
  const length = lengthOf(cycle), day = cycle.state === 'paused' || isForgotten(cycle, now, zone) ? null : dayOf(cycle, now, zone)
  const here = isHere(cycle, day), late = day === null ? 0 : lateBy(cycle, now, zone)
  const onTheRing = (at: string | undefined) => daysUntil(at ?? cycle.nextPredicted, lastOf(cycle), { tz: 'UTC' })
  const from = onTheRing(cycle.windowStart), to = onTheRing(cycle.windowEnd), ahead = daysUntil(cycle.nextPredicted, now, zone)
  return {
    day, here, late: late > 0, near: day !== null && (here || ahead !== null && ahead <= 7), length, stays: isPeriod(cycle) ? Math.max(1, cycle.durationDays ?? 1) : 0,
    under: here ? `来的第 ${day} 天` : length ? `大约 ${length} 天一轮` : '',
    expected: day === null || from === null || to === null ? null : [from + 1, to + 1],
  }
}

/** 前后差两天: half of the days it may fall on. */
function giveOrTake({ nextPredicted, windowEnd, stdDays }: Cycle): string {
  const half = daysUntil(windowEnd, nextPredicted, { tz: 'UTC' }) ?? Math.round(stdDays ?? 0)
  return half > 0 ? `，前后差${days(half)}` : ''
}

/** 大概到周五。 while it is here, as far as one knows how long it stays. */
function staysSays(cycle: Cycle, day: number, now?: At, zone?: Zone): string {
  const left = (cycle.durationDays ?? 0) - day
  if (left < 0 || !cycle.durationDays) return ''
  return left === 0 ? '大概今天就结束了。' : `大概到${sayDay(new Date(Date.parse(lastOf(cycle)!) + (cycle.durationDays - 1) * 86_400_000).toISOString().slice(0, 10), now, zone)}。`
}

/** The one sentence beside the ring: 大约 5 天后来，前后差两天。 '' while it is here and nobody knows for how long. */
export function cycleSays(cycle: Cycle, now?: At, zone?: Zone): string {
  const comes = isPeriod(cycle) ? '来' : ''
  if (cycle.state === 'paused') return '已暂停推算。'
  if (!lastOf(cycle)) return `告诉我上次是哪天${comes && '来的'}，就能推算下一次。`
  const day = dayOf(cycle, now, zone)
  if (isHere(cycle, day)) return staysSays(cycle, day, now, zone)
  const ahead = daysUntil(cycle.nextPredicted, now, zone)
  if (ahead === null) return ''
  const late = lateBy(cycle, now, zone)
  if (late > FORGOTTEN) return `有一阵没记了，上次是 ${sayDate(lastOf(cycle), { tz: 'UTC' })}。`
  if (late) return `比推算的晚了 ${late} 天。`
  if (ahead === 1) return `大概明天${comes}。`
  if (ahead <= 0 || (daysUntil(cycle.windowStart, now, zone) ?? ahead) <= 0) return '就这两天了。'
  if (ahead <= 7) return `大约 ${ahead} 天后${comes}${giveOrTake(cycle)}。`
  return `下次大概 ${sayDate(cycle.nextPredicted, zone)}${giveOrTake(cycle)}。`
}

/** 今天来了, or 就是今天 for what does not come but falls due. */
export function cycleAct(cycle: Cycle): string {
  return isPeriod(cycle) ? '今天来了' : '就是今天'
}

/** 前几天来的 for a day before today, 不是这天来的 once one has been written down. */
export function cycleOther(cycle: Cycle, here: boolean): string {
  return isPeriod(cycle) ? (here ? '不是这天来的' : '前几天来的') : here ? '不是这天' : '是前几天'
}

/** 12月28日来的？ while the light is being turned to the right day. */
export function cycleGuess(cycle: Cycle, day: At, now?: At, zone?: Zone): string {
  const said = sayDay(day, now, zone)
  return said && `${said}${isPeriod(cycle) ? '来的' : ''}？`
}

/** 生理期大概后天来, seen from a day: today, or the day of the page the line stands on. */
export function cycleNews(cycle: Cycle, from?: At, zone?: Zone): string {
  const name = cycleName(cycle), comes = isPeriod(cycle) ? '来' : ''
  const ahead = daysUntil(cycle.nextPredicted, from, zone)
  if (ahead === null) return name
  if (ahead < 0) return comes ? `${name}来了吗` : `${name}，该到了`
  const near = ['今天', '明天', '后天'][ahead]
  return beside(name, near ? `大概${near}` : ahead <= 7 ? `大约 ${ahead} 天后` : `大概 ${sayDate(cycle.nextPredicted, zone)}`, comes)
}

export interface CycleTurn { from: string; day: string; days: number; span: string }
/** The last times, newest first, each with how long it was until the next: 11月24日 and 29 天. */
export function cycleTurns(cycle: Cycle, count = 6): CycleTurn[] {
  const starts = cycle.history ?? []
  return starts.slice(1).flatMap((next, i) => {
    const from = starts[i]!, length = daysUntil(next, from, { tz: 'UTC' })
    return length && length > 0 ? [{ from, day: sayDate(from, { tz: 'UTC' }), days: length, span: `${length} 天` }] : []
  }).slice(-count).reverse()
}

/** 最近几次都差不多，平均 28 天。 worked out from what was written down; a gap where one was forgotten does not count. */
export function cycleHabit(cycle: Cycle): string {
  const usual = cycle.priorDays ?? lengthOf(cycle)
  const lengths = cycleTurns(cycle).map((turn) => turn.days).filter((n) => !usual || n >= usual * 0.6 && n <= usual * 1.65)
  if (!lengths.length) return ''
  if (lengths.length === 1) return `上一轮是 ${lengths[0]} 天。`
  const average = Math.round(lengths.reduce((sum, n) => sum + n, 0) / lengths.length), spread = Math.max(...lengths) - Math.min(...lengths)
  return `${spread <= 3 ? '最近几次都差不多' : spread <= 7 ? '最近几次有早有晚' : '最近几次早晚差得不少'}，平均 ${average} 天。`
}

/** 她自己定, or 提前两天，09:30. */
export function cycleLead(cycle: Cycle): string {
  const lead = cycle.pinnedLeadDays, clock = sayTime(cycle.remindTime)
  return lead == null ? '她自己定' : [lead ? `提前${days(lead)}` : '当天', clock].filter(Boolean).join('，')
}
