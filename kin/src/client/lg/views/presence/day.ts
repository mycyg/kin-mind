/* One day, read once: what she has done and what is still to come. The ring, the card 接下来 and its list all take it from here,
   so they can only ever tell the same day. */
import type { CalendarPreviewData, DayTimelineData } from '../../../api.js'
import type { Item } from '../../../../calendar.js'
import type { HourMark } from '../../art/index.js'
import { hourAt } from '../../engine/daylight.js'
import { countdown, cycleName, daysUntil, human, isPeriod, itemName, itemSays, msOf, sayWhen } from '../../words.js'
import type { AlmanacTabId, LgViewId } from '../types.js'
import type { PlaceClock } from './clock.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A place in the app where the whole story stands. */
export interface Door {
  readonly view: LgViewId
  readonly almanacTab?: AlmanacTabId | undefined
  readonly taskId?: string | undefined
}

const DAYS_DOOR: Door = { view: 'almanac', almanacTab: 'days' }

/** Something that is still to come. */
export interface Plan {
  readonly key: string
  readonly item: Item
  /** The moment, or the midnight a whole day begins with. */
  readonly at: number
  readonly wholeDay: boolean
  /** Days from today. */
  readonly days: number
  readonly name: string
  /** The same beside a number that already says how far away it is. */
  readonly title: string
  /** The small line, '' when there is nothing useful to add. */
  readonly says: string
  /** 今天 16:00 */
  readonly when: string
}

const COMING: ReadonlySet<string> = new Set(['reminder', 'routine', 'daily', 'period', 'mark', 'cycle', 'anniversary', 'promise', 'step', 'letter', 'held', 'waiting'])
/** Notes the calendar writes beside something that will not happen after all. */
const NOT_COMING: ReadonlySet<string> = new Set(['已跳过本次', '已暂停', '提醒任务已失效'])

const known = (items: readonly Item[], routine: NonNullable<CalendarPreviewData['routines']>[number], at: number, tz: string): boolean =>
  items.some((item) => item.kind === 'routine' && msOf(item.at, { tz }) === at && (item.id.startsWith(routine.id + '@') || item.title === routine.title))

type Tracked = NonNullable<CalendarPreviewData['cycles']>[number]

/** What comes round is counted to the day it is expected, and not to the reminder that speaks of it beforehand. */
const itself = (item: Item, cycle: Tracked | undefined, clock: PlaceClock): Item =>
  cycle?.nextPredicted && (daysUntil(cycle.nextPredicted, clock.now, { tz: clock.tz }) ?? -1) >= 0 ? { ...item, kind: 'cycle', at: cycle.nextPredicted } : item

/** Everything ahead, the nearest first. */
export function plansOf(calendar: CalendarPreviewData | undefined, clock: PlaceClock): Plan[] {
  const { now, tz } = clock
  const zone = { tz }
  const items = (calendar?.items ?? []).filter((item) => item.at && !item.done && !item.checked && COMING.has(item.kind) && !NOT_COMING.has(item.note ?? ''))
  for (const routine of calendar?.routines ?? []) {
    const at = routine.effectiveNextAt ?? routine.nextAt
    if (!routine.active || routine.frozen || !at || routine.skippedAt === at || known(items, routine, at, tz)) continue
    items.push({ id: routine.id, kind: 'routine', title: routine.title, at: new Date(at).toISOString() })
  }
  const plans = items.flatMap((given): Plan[] => {
    const cycle = given.cycleId ? calendar?.cycles?.find((one) => one.id === given.cycleId) : undefined
    const item = itself(given, cycle, clock)
    const at = msOf(item.at, zone)
    const days = daysUntil(item.at, now, zone)
    if (at === null || days === null) return []
    const wholeDay = item.at?.length === 10
    if (wholeDay ? Math.max(days, daysUntil(item.until, now, zone) ?? days) < 0 : at <= now) return []
    const name = itemName(item, calendar?.cycles, now, zone)
    const day = days < 0 ? '今天' : sayWhen(item.at, now, zone)
    return [{ key: `${item.id}@${item.at}`, item, at, wholeDay, days, name, title: item.kind === 'cycle' && cycle ? cycleName(cycle) : name, says: itemSays(item, calendar?.cycles, now, zone), when: item.kind === 'cycle' ? `大概 ${day}` : day }]
  })
  plans.sort((a, b) => a.at - b.at)
  // what comes round is announced ahead of its day as well; once is enough
  const said = new Set<string>()
  return plans.filter(({ item: { cycleId } }) => !cycleId || (!said.has(cycleId) && said.add(cycleId)))
}

/**
 * The one the dial counts down to. A whole day counts from its noon, or it would always come first.
 * A period is nobody else's business: it stands in the list one opens, never in the large letters of this page.
 */
export function nextOf(plans: readonly Plan[], now: number): Plan | undefined {
  const comes = (plan: Plan): number => plan.at + (plan.wholeDay ? DAY / 2 : 0)
  return plans.filter((plan) => !isPeriod(plan.name) && (plan.wholeDay ? plan.days > 0 : plan.at > now)).sort((a, b) => comes(a) - comes(b))[0]
}

/** 2 小时, and how much of the ring is still lit. */
export function dialOf(plan: Plan, now: number): { readonly n: number; readonly unit: string; readonly part: number } {
  if (plan.wholeDay) return { n: plan.days, unit: '天', part: Math.min(1, plan.days / 7) }
  const left = plan.at - now
  const { n, unit } = countdown(left)
  return { n, unit, part: Math.min(1, left / (unit === '分钟' ? HOUR : unit === '小时' ? DAY : 7 * DAY)) }
}

/* The ring */

export interface DayMark extends HourMark {
  readonly title: string
  readonly more: string
  readonly door: Door | null
}

const WRITTEN: ReadonlySet<string> = new Set(['diary', 'dream', 'darkroom', 'letter', 'creation', 'outing', 'exploration', 'moment', 'note'])
const ON_A_DAY: ReadonlySet<string> = new Set(['daily', 'reminder', 'routine', 'period', 'mark', 'anniversary', 'promise', 'cycle'])
function doorOf(kind: string, sourceId: string | null | undefined): Door | null {
  if (kind === 'work') return { view: 'studio', taskId: sourceId ?? undefined }
  if (WRITTEN.has(kind)) return { view: 'almanac', almanacTab: 'pages' }
  return ON_A_DAY.has(kind) ? DAYS_DOOR : null
}

/** Closer than this two points on the ring would touch. */
const TOUCHING = 8 / 60
function joined(marks: readonly DayMark[]): DayMark[] {
  const out: DayMark[] = []
  for (const mark of marks) {
    const last = out.at(-1)
    if (last && mark.at - last.at < TOUCHING && last.open === mark.open) out[out.length - 1] = { ...last, more: `还有「${mark.title}」` }
    else out.push(mark)
  }
  return out
}

/** Full: what she has done today. Hollow: what is still to come, read from the same list as the card. */
export function marksOf(timeline: DayTimelineData | undefined, plans: readonly Plan[], { hour, tz }: PlaceClock): DayMark[] {
  const happened = (timeline?.moments ?? []).flatMap(({ localHour, done, kind, title, preview, sourceId }): DayMark[] =>
    typeof localHour !== 'number' || localHour > hour || done === false ? [] : [{ at: localHour, title: human(title), more: human(preview), door: doorOf(kind, sourceId) }],
  )
  const coming = plans.flatMap(({ at, days, wholeDay, name, says }): DayMark[] => (days === 0 && !wholeDay && !isPeriod(name) ? [{ at: hourAt(at, tz), open: true, title: name, more: says, door: DAYS_DOOR }] : []))
  return joined([...happened, ...coming].filter((mark) => mark.title).sort((a, b) => a.at - b.at))
}
