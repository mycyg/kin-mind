/**
 * Her calendar (client/Calendar.tsx): three kinds of time, gathered for a stretch of days.
 * - Ahead, what has a time set: reminders, daily plans, replies she chose to give later, words waiting for quiet hours to
 *   end, letters' opening days, timed steps of her plans, when she means to think again.
 * - Open, what is still to do: her plans with their next step, work with her helpers, her wishes, what the
 *   two of them agreed on. One with a time of its own sits on its day as well.
 * - Behind, what a day held: diary pages, dreams, outings, steps and work that ended, what she sent on her own.
 * - Whole days: stretches of days she or the owner marked (a trip, an exam week; one day for a dated note), and
 *   the owner's anniversaries as Core keeps them.
 * Most of it is read from what she already keeps. Written here: reminders (calendar.json + DSH schedules),
 * daily plan items (calendar.json + optional DSH `own` schedules), marks (calendar.json), and her routines,
 * DSH schedules into her own conversation made with kin_routine (calendar-tools.ts). She reads the same
 * gathering (`kinCalendar`, `agenda`, `reviewContext`), so she and the owner look at one calendar.
 */
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Delivery } from './contact/deliveries.js'
import type { People } from './contact/people.js'
import type { Host } from './index.js'
// Her page reads this file's words and order too (client/Calendar.tsx): nothing here may need Node to load.
import { stamp } from './render.js'
import type { Work } from './steward/work.js'
import type { Held } from './talk/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinCalendar: KinCalendar
  }
}

const OWNER_ID = 'person:person_a'
const MAX_APPLIED_EVENTS = 200
const MAX_REMIND_BEFORE_MINUTES = 1440

/** Her calendar for the main session: the things her page shows, for the days asked. */
export interface KinCalendar {
  /** `ahead`: only what is still to come or to do, without the days behind. */
  items(from: Date, to: Date, ahead?: boolean): Promise<Item[]>
  /** The stretch of days she is in, in a line for her context (a trip, an exam week under way); nothing when none is. */
  current(): string
  /** The marks not over yet, soonest first. */
  marks(): Mark[]
  /** Marks a stretch of days (`to` defaults to `from`: one day). */
  mark(mark: Pick<Mark, 'from' | 'text' | 'by'> & { to?: string }): Mark
  /** Takes a mark off; false when there was none by that id. */
  unmark(id: string): boolean
  /** Her routines: the DSH schedules `routine` made, into her own conversation. */
  routines(): Promise<ScheduleCatalogEntry[]>
  /** A routine of her own at `time` (HH:MM), every day or on `weekdays` (1 Monday … 7 Sunday). */
  routine(what: string, time: string, weekdays?: number[]): Promise<ScheduleCatalogEntry>
  /** Ends one of her routines; false when it is not one. */
  unroutine(id: string): Promise<boolean>
  /** Daily plan items for `day` (YYYY-MM-DD, defaults to local today). */
  daily(day?: string): DailyPlan[]
  /** Adds a checkable daily plan item, creating an `own` DSH schedule when a future `time` is given. */
  addDaily(input: {
    day?: string
    text: string
    time?: string
    remindBeforeMinutes?: number
    recipient?: string
    by: 'kin' | 'owner'
  }): Promise<DailyPlan>
  /** Checks off or unchecks a daily plan item; checking off deletes any pending linked DSH schedule. */
  toggleDaily(id: string, done?: boolean): Promise<DailyPlan | null>
  /** Removes a daily plan item and deletes any pending linked DSH schedule. */
  removeDaily(id: string): Promise<boolean>
  /** Tracked one-shot reminders (Kin, background review, and owner). */
  reminders(): CalendarReminder[]
  /** Creates a tracked one-shot reminder with optional pre-due lead time and per-recipient routing. */
  remind(input: {
    at: string
    text: string
    target?: 'own' | 'owner'
    recipient?: string
    remindBeforeMinutes?: number
    by: 'kin' | 'owner'
  }): Promise<CalendarReminder>
  /** Removes a tracked reminder and deletes its DSH schedule. */
  unremind(id: string): Promise<boolean>
  /** Idempotently applies Core background review `calendar_changes` keyed by `eventId`. */
  applyChanges(eventId: string, changes: CalendarChange[]): Promise<{ applied: number; skipped: number; errors: string[] }>
  /** Concise calendar summary with IDs and recipient IDs for Core background reviews. */
  reviewContext(now?: Date): Promise<string>
  /** Display name of a recipient (`own`, `person:*`, `group:*`) for tools and labels. */
  recipientLabel(recipient?: string): string
  /**
   * Brings her Kin-owned schedules (routines, timed daily plans, `own`/Kin-initiated reminders) in line with
   * the owner's freeze as it stands now: frozen, they rest; thawed, each goes on from its next time.
   */
  rest(): Promise<void>
}

/** A stretch of days on her calendar, or with `from === to` a dated note for one whole day. */
export interface Mark {
  id: string
  /** Its first and last day, YYYY-MM-DD. */
  from: string
  to: string
  /** What it is, in the words of whoever marked it. */
  text: string
  by: 'owner' | 'kin'
  at: string
}

/** A checkable single-day plan item, optionally timed with a pre-due `own` reminder schedule. */
export interface DailyPlan {
  id: string
  /** Local date, YYYY-MM-DD. */
  day: string
  /** Optional local wall-clock time, HH:MM. */
  time?: string
  text: string
  done?: boolean
  doneAt?: string
  remindBeforeMinutes?: number
  scheduleId?: string
  /** Who this daily plan is for: `'own'` (Kin herself) or a directory `person:*` / `group:*`. */
  recipient?: string
  by: 'kin' | 'owner'
  at: string
}

/** A tracked one-shot calendar reminder with optional pre-due lead time and explicit recipient routing. */
export interface CalendarReminder {
  id: string
  /** Target event time, ISO-8601 UTC. */
  at: string
  /** Actual DSH schedule fire time (`at - remindBeforeMinutes`), ISO-8601 UTC. */
  fireAt: string
  text: string
  /** Coarse backward-compatible target (`'owner'` for 小光, `'own'` otherwise). */
  target: 'own' | 'owner'
  /** Exact recipient (`'own'`, `'person:person_a'`, or another bound `person:*` / `group:*`). */
  recipient?: string
  remindBeforeMinutes?: number
  scheduleId?: string
  by: 'kin' | 'owner'
  createdAt: string
}

/** Structured change returned by Core background reviews (`answer.result.calendar_changes`). */
export interface CalendarChange {
  kind: 'daily_plan' | 'mark' | 'reminder' | 'routine'
  action: 'add' | 'complete' | 'remove'
  id?: string
  text?: string
  day?: string
  from_day?: string
  to_day?: string
  time?: string
  weekdays?: number[]
  at?: string
  target?: 'own' | 'owner'
  recipient_person_id?: string | null
  remind_before_minutes?: number
}

interface CalendarBook {
  marks: Mark[]
  routines: string[]
  daily: DailyPlan[]
  reminders: CalendarReminder[]
  appliedEvents: string[]
}

/** What a thing on her calendar is, in a word: her page's tags, and `agenda`. */
export const KINDS = {
  reminder: '提醒', routine: '自己的打算', daily: '今日打算', held: '晚点回', waiting: '待发', letter: '时光信', darkroom: '暗房日记', review: '再想想',
  step: '计划的一步', plan: '计划', work: '帮手的活', wish: '心愿', promise: '约好的',
  sent: '发出的话', diary: '日记', dream: '梦', outing: '出门', period: '记着的日子', anniversary: '纪念日',
} as const
export type Kind = keyof typeof KINDS

/** One thing on her calendar. Its words name nobody as 你, so the owner and she read the same line. */
export interface Item {
  id: string
  kind: Kind
  /** An instant, or a bare YYYY-MM-DD for what belongs to a whole day (a dream: the day its night began). Absent on an open thing with no time of its own. */
  at?: string
  title: string
  /** A second line: why, which plan, how it repeats, how it ended. */
  note?: string
  /** Already happened. */
  done?: true
  /** Still to do: on the 还没做的 list, and on its day when it has one. */
  open?: true
  /** A helper's work: the folder it is in. */
  folder?: string
  /** A reminder the owner set by hand (or tracked schedule): the DSH schedule behind it. */
  schedule?: string
  /** A stretch of days: its last day (its first is `at`), its mark, which her page may take off, and who marked it. */
  until?: string
  mark?: string
  by?: Mark['by']
  /** A daily plan item's id, for toggling or removing from her page. */
  daily?: string
  /** Whether a daily plan item is checked off. */
  checked?: boolean
  /** Pre-due reminder lead time in minutes, when set. */
  remindBeforeMinutes?: number
  /** A tracked calendar reminder's id, for removing from her page. */
  reminderId?: string
  /** Coarse reminder target (`'own'` | `'owner'`). */
  target?: 'own' | 'owner'
  /** Exact recipient id (`'own'`, `'person:*'`, `'group:*'`). */
  recipient?: string
  /** Resolved recipient display name for display in UI and agenda. */
  recipientName?: string
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = '一二三四五六日'
const RRULE_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
const pad = (n: number) => String(n).padStart(2, '0')
/** YYYY-MM-DD of a date, in local time. */
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const midnight = (day: string) => new Date(day + 'T00:00:00')
const isValidCalendarDate = (day: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!match) return false
  const year = Number(match[1]), month = Number(match[2]), date = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, date))
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date
}
const normalizeTime = (raw: string): string => {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim())
  if (!match) throw new Error('时间写成 21:30 这样')
  const hour = Number(match[1]), minute = Number(match[2]), second = Number(match[3] ?? '0')
  if (hour > 23 || minute > 59 || second > 59) throw new Error('时间写成 21:30 这样')
  return `${pad(hour)}:${pad(minute)}`
}
const normalizeLeadMinutes = (raw?: number): number | undefined => {
  if (raw === undefined || raw === null) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > MAX_REMIND_BEFORE_MINUTES) {
    throw new Error(`提前提醒时间需在 0 到 ${MAX_REMIND_BEFORE_MINUTES} 分钟之间`)
  }
  const rounded = Math.round(value)
  return rounded > 0 ? rounded : undefined
}
const parseAt = (raw: string): Date => {
  const text = raw?.trim() ?? ''
  if (!text) throw new Error('写上要提醒的时间')
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (local) {
    const [, day, hh, mm, ss = '00'] = local
    if (!isValidCalendarDate(day!)) throw new Error('日期写成 2026-01-31 这样')
    const hour = Number(hh), minute = Number(mm), second = Number(ss)
    if (hour > 23 || minute > 59 || second > 59) throw new Error('时间写成 21:30 这样')
    const parsed = new Date(`${day}T${pad(hour)}:${pad(minute)}:${pad(second)}`)
    if (Number.isNaN(parsed.getTime())) throw new Error('时间格式不对')
    return parsed
  }
  const datePrefix = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(text)
  if (datePrefix && !isValidCalendarDate(datePrefix[1]!)) throw new Error('日期写成 2026-01-31 这样')
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime())) throw new Error('时间格式不对，请写成 2026-01-31T15:30 或 ISO 时间')
  return parsed
}
const dayAfter = (day: string) => {
  const date = midnight(day)
  date.setDate(date.getDate() + 1)
  return dayKey(date)
}
/** A day in words: 11月15日 周日. */
const dayWords = (day: string) => {
  const date = midnight(day)
  return `${date.getMonth() + 1}月${date.getDate()}日 周${WEEK[(date.getDay() + 6) % 7]}`
}
/** The days of a mark in words. */
export const daysOf = (mark: Pick<Mark, 'from' | 'to'>) => (mark.from === mark.to ? dayWords(mark.from) : `${dayWords(mark.from)} 到 ${dayWords(mark.to)}`)

/** When an item is, in ms; a whole-day one at its local midnight. */
export const timeOf = (item: Item) => Date.parse(item.at!.length === 10 ? item.at + 'T00:00:00' : item.at!)
/** When a whole-day item is over: the midnight after its (last) day. */
const over = (item: Item) => midnight(dayAfter(item.until ?? item.at!)).getTime()
const last = (item: Item) => timeOf(item) + (item.kind === 'dream' ? DAY - 1 : 0)
/** A day's order: what belongs to the whole day, then by the clock, and the night's dream last. */
export const inOrder = (a: Item, b: Item) => last(a) - last(b)

const say = (item: Item) => {
  const who = item.recipient && item.recipient !== 'own' ? `（给 ${item.recipientName ?? item.recipient}）` : ''
  const details = [
    item.remindBeforeMinutes ? `提前 ${item.remindBeforeMinutes} 分钟提醒` : '',
    item.note ?? '',
  ].filter(Boolean).join(' · ')
  return `${item.done ? '✓ ' : ''}${KINDS[item.kind]}${who}：${item.title}${details ? `（${details}）` : ''}`
}

/**
 * Her calendar in plain lines for her to read: each day's things in order, what already happened marked ✓,
 * then what is still to do with no day of its own. Model-facing: 你 is Kin.
 */
export function agenda(items: Item[]): string {
  const lines: string[] = []
  let day = ''
  for (const item of items.filter((item) => item.at).sort(inOrder)) {
    const at = new Date(timeOf(item))
    const head = `${at.getFullYear()}年${at.getMonth() + 1}月${at.getDate()}日 周${WEEK[(at.getDay() + 6) % 7]}`
    if (head !== day) lines.push(day = head)
    const time = item.kind === 'dream' ? '夜里' : item.at!.length === 10 ? '全天' : `${pad(at.getHours())}:${pad(at.getMinutes())}`
    lines.push(`- ${time} ${say(item)}`)
  }
  const open = items.filter((item) => item.open && !item.at)
  if (open.length) lines.push('还没做、也没定日子的', ...open.map((item) => '- ' + say(item)))
  return lines.join('\n') || '这段日子里，你的日程上没有记着的事。'
}

/** A line of a longer text. */
const line = (text: string, length = 90) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > length ? flat.slice(0, length) + '…' : flat
}
const each = (n: number, unit: string) => (n === 1 ? '每' + unit : `每 ${n} ${unit}`)
const weekly = (weekdays: number[]) => '每周' + weekdays.map((day) => WEEK[day - 1]).join('、')

/** How a reminder repeats: in words, and for the plain rules its step from one time to the next. */
interface Repeat { words: string; ms?: number; days?: number; weekdays?: number[] }

export function repeatOf(task: ScheduleCatalogEntry): Repeat | undefined {
  switch (task.kind) {
    case 'every': {
      const seconds = task.everySeconds
      return { words: seconds % 86_400 === 0 ? each(seconds / 86_400, '天') : seconds % 3600 === 0 ? each(seconds / 3600, '小时') : each(Math.round(seconds / 60), '分钟'), ms: seconds * 1000 }
    }
    case 'daily': return { words: '每天', days: 1 }
    case 'weekly': return { words: weekly(task.weekdays), days: 1, weekdays: task.weekdays }
    case 'cron': return { words: '重复' }
    case 'rrule': {
      // Her own tools write RRULE, a one-time reminder as COUNT=1. The plain daily and weekly rules step on like
      // the typed kinds; DSH keeps the evaluator for the rest, so any other rule shows its next time only.
      const { FREQ, INTERVAL = '1', BYDAY, ...more } = Object.fromEntries(
        task.rrule.split('\n')[1]!.slice('RRULE:'.length).split(';').map((part) => part.split('=') as [string, string]))
      const n = Number(INTERVAL)
      if (more.COUNT === '1') return undefined
      if (Object.keys(more).length) return { words: '重复' }
      if (FREQ === 'DAILY') return { words: each(n, '天'), days: n }
      if (FREQ === 'WEEKLY' && !BYDAY) return { words: each(n, '周'), days: 7 * n }
      if (FREQ === 'WEEKLY' && n === 1) {
        const weekdays = BYDAY.split(',').map((day) => RRULE_DAYS.indexOf(day) + 1)
        return { words: weekly(weekdays), days: 1, weekdays }
      }
      return { words: '重复' }
    }
  }
}

/** When a reminder comes before `to`: its next time, then on along a plain repeat, one mark a day at most. Days are this machine's, which are the owner's. */
function times(task: ScheduleCatalogEntry, repeat: Repeat | undefined, to: number): string[] {
  const found: string[] = []
  for (let at = new Date(task.scheduledAt); at.getTime() < to;) {
    if (!repeat?.weekdays || repeat.weekdays.includes((at.getDay() + 6) % 7 + 1)) found.push(at.toISOString())
    if (repeat?.ms) {
      // The first of them on or after the next midnight.
      const wait = new Date(at).setHours(24, 0, 0, 0) - at.getTime()
      at = new Date(at.getTime() + Math.ceil(wait / repeat.ms) * repeat.ms)
    } else if (repeat?.days) {
      at = new Date(at)
      at.setDate(at.getDate() + repeat.days)
    } else break
  }
  return found
}

interface Step { id: string; goal: string; state: string; not_before?: string | null; execution?: { plan_run?: { finished_at?: string | null } | null } }
interface Plan { id: string; title?: string; goal?: string; status: string; updated_at?: string; steps: Step[] }

const STEP: Record<string, string> = { pending: '还没开始', ready: '准备做', running: '正在做', waiting: '在等时机', unconfirmed: '结果还没确认' }
const unfinished = (step: Step) => !['completed', 'abandoned'].includes(step.state)

/** A plan on her calendar: itself while it is open, its timed steps on their days, its finished steps where they ended. */
function planItems(plan: Plan): Item[] {
  const name = plan.title ?? plan.goal ?? ''
  const next = plan.steps.find(unfinished)
  const how = next && (STEP[next.state] ?? next.state)
  return [
    ...(plan.status === 'active' ? [{ id: 'plan:' + plan.id, kind: 'plan' as const, title: name, note: next && (next.goal === name ? how : `下一步：${next.goal} · ${how}`), open: true as const }] : []),
    ...plan.steps.flatMap((step): Item[] => {
      const item = { id: `step:${plan.id}:${step.id}`, kind: 'step' as const, title: step.goal, note: name === step.goal ? undefined : name }
      // Core keeps a finish time for what an executor ran; a step settled another way is dated by its plan once that is done.
      const ended = step.execution?.plan_run?.finished_at ?? (plan.status === 'completed' ? plan.updated_at : undefined)
      if (step.state === 'completed') return ended ? [{ ...item, at: ended, done: true }] : []
      return plan.status === 'active' && unfinished(step) && step.not_before ? [{ ...item, at: step.not_before }] : []
    }),
  ]
}

const WAITING: Record<string, string> = { waiting: '在等时机', in_progress: '在做了' }
const ENDED: Record<Work['state'], string> = { running: '还在做', done: '做完了', stopped: '停下了', failed: '没做成', interrupted: '断在了半路' }
const SENT: Partial<Record<Delivery['kind'], string>> = { contact: '主动发的', relay: '转告的', chime: '在群里说的' }
const OUTING: Record<string, string> = { complete: '带回了结果', failed: '没做成', interrupted: '中途停下', partial: '还没查完', running: '还在外面' }

const compareDaily = (a: DailyPlan, b: DailyPlan) => {
  if (a.day !== b.day) return a.day.localeCompare(b.day)
  if (!a.time && b.time) return -1
  if (a.time && !b.time) return 1
  if (a.time && b.time && a.time !== b.time) return a.time.localeCompare(b.time)
  return a.at.localeCompare(b.at)
}

export function calendar(host: Host) {
  const { mind } = host
  // Her finished plans, read whole from Core each time: kept a few minutes, so an open calendar does not
  // keep her mind's one resident process busy with it.
  let finished: { at: number; items: Item[] } | undefined
  // Short-lived gather dedupe so concurrent widgets (<Today /> + <UseWeek />) share one Core read.
  const gatheredCache = new Map<string, { at: number; value: Promise<{ items: Item[]; partial: boolean }> }>()
  const invalidateCalendar = () => gatheredCache.clear()
  // Backward-compatible calendar.json: marks, routine ids, daily plans, tracked reminders, and applied background events.
  const rawBook = host.load<Partial<CalendarBook>>('calendar.json', {})
  const book: CalendarBook = {
    marks: Array.isArray(rawBook.marks) ? rawBook.marks : [],
    routines: Array.isArray(rawBook.routines) ? rawBook.routines : [],
    daily: Array.isArray(rawBook.daily) ? rawBook.daily : [],
    reminders: Array.isArray(rawBook.reminders) ? rawBook.reminders : [],
    appliedEvents: Array.isArray(rawBook.appliedEvents) ? rawBook.appliedEvents : [],
  }
  const keep = () => host.save('calendar.json', book)
  const applyingEvents = new Set<string>()

  const directory = (): People => host.load<People>('people.json', {
    people: [{ id: OWNER_ID, name: '', proactive: true, accounts: {} }],
    groups: [],
  })
  const ownerNameOf = (dir: People) => dir.people.find((p) => p.id === OWNER_ID)?.name.trim() || '小光'
  const labelOf = (recipient?: string, forModel = false): string => {
    if (!recipient || recipient === 'own') return forModel ? '自己' : 'Kin'
    const dir = directory()
    if (recipient === OWNER_ID) return ownerNameOf(dir)
    const found = [...dir.people, ...dir.groups].find((entry) => entry.id === recipient)
    if (found?.name.trim()) return found.name.trim()
    return host.ctx.get('kin')?.nameOf(recipient) ?? recipient
  }
  const recipientOptions = () => {
    const dir = directory()
    return [
      { id: 'own', name: 'Kin 自己' },
      { id: OWNER_ID, name: ownerNameOf(dir) },
      ...dir.people.filter((p) => p.id !== OWNER_ID).map((p) => ({ id: p.id, name: p.name.trim() || p.id })),
      ...dir.groups.map((g) => ({ id: g.id, name: g.name.trim() || g.id, group: true })),
    ]
  }
  function resolveRecipient(
    input?: { recipient?: string; recipient_person_id?: string | null; target?: 'own' | 'owner' },
    fallback = 'own',
  ): string {
    const raw = (input?.recipient_person_id ?? input?.recipient)?.trim()
    if (!raw) {
      if (input?.target === 'owner') return OWNER_ID
      if (input?.target === 'own') return 'own'
      return fallback
    }
    const lower = raw.toLowerCase()
    if (lower === 'own' || lower === 'kin' || lower === 'agent:kin' || raw === '自己' || raw === '她自己' || raw === 'Kin 自己') return 'own'
    if (lower === 'owner' || raw === OWNER_ID || raw === '主人' || raw === '小光') return OWNER_ID
    const dir = directory()
    const all = [...dir.people, ...dir.groups]
    const byId = all.find((entry) => entry.id === raw)
    if (byId) return byId.id
    const byName = all.find((entry) => entry.name.trim() && entry.name.trim() === raw)
    if (byName) return byName.id
    throw new Error(`找不到提醒对象「${raw}」`)
  }

  let resting: Promise<void> = Promise.resolve()
  /**
   * Kin-owned schedules brought in line with the owner's freeze, one change at a time. Each reads the freeze when
   * its turn comes, not when it was asked: a thaw that follows a freeze closely is what holds.
   */
  const align = (ids: () => readonly string[]) => (resting = resting.then(async () => {
    const schedule = host.ctx.get('schedule')
    if (!schedule) return
    const frozen = host.heartbeat.frozen
    const catalog = await schedule.catalog().catch(() => null)
    const byId = catalog ? new Map(catalog.map((task) => [String(task.id), task])) : null
    for (const id of [...new Set(ids())]) {
      const existing = byId?.get(id)
      if (byId && (!existing || existing.status === 'ended')) continue
      await schedule.edit({ id: id as ScheduleCatalogEntry['id'], action: 'update', patch: { active: !frozen } })
        .catch((error: Error) => host.log(`calendar: a schedule was not ${frozen ? 'rested' : 'resumed'}: ${error.message}`))
    }
  }))
  const managedScheduleIds = () => [
    ...book.routines,
    ...book.daily.flatMap((entry) => (!entry.done && entry.scheduleId ? [entry.scheduleId] : [])),
    ...book.reminders.flatMap((entry) => {
      if (!entry.scheduleId) return []
      const recipient = entry.recipient ?? (entry.target === 'owner' ? OWNER_ID : 'own')
      return recipient !== OWNER_ID || entry.by === 'kin' ? [entry.scheduleId] : []
    }),
  ]
  const ours = (id: string) => book.routines.includes(id)

  // A one-time `at` into her desktop conversation is one the owner set by hand: her own tools only write RRULE.
  const byHand = (task: ScheduleCatalogEntry) => task.kind === 'at' && task.target.kind === 'session'
    && task.target.sessionId === host.conversations()['app']?.sessionId

  const scheduler = () => {
    const schedule = host.ctx.get('schedule')
    if (!schedule) throw new Error('这个 DSH 没有开定时提醒')
    return schedule
  }

  const deleteScheduleSilently = async (scheduleId: string | undefined, what: string) => {
    if (!scheduleId) return
    await host.ctx.get('schedule')?.edit({ id: scheduleId as ScheduleCatalogEntry['id'], action: 'delete' })
      .catch((error: Error) => host.log(`calendar: ${what} schedule not deleted: ${error.message}`))
  }

  /**
   * What the owner writes on her calendar is the owner telling her: it joins her memory as the owner's words now,
   * so she can think ahead of the day (a word the evening before, asking how it went) instead of first hearing of
   * it when the time comes.
   */
  async function remember(text: string) {
    const { sessionId } = await host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })
    const scope = host.ctx.get('kin')!.scopeOf(sessionId)
    await mind.call('ingest', {
      id: 'calendar:' + crypto.randomUUID(), text, at: new Date().toISOString(),
      session: sessionId, speaker_person_id: scope.recipient_person_id, ...scope,
    }).then(() => host.heartbeat.nudge(), (error: Error) => host.log('calendar: saved but not remembered: ' + error.message))
  }

  function mark({ from, to = from, text, by }: Pick<Mark, 'from' | 'text' | 'by'> & { to?: string }): Mark {
    if (![from, to].every((day) => isValidCalendarDate(day))) throw new Error('日期写成 2026-01-31 这样')
    if (to < from) throw new Error('结束的那天要在开始那天之后')
    if (!text.trim()) throw new Error('写一句这段日子是什么')
    const added: Mark = { id: crypto.randomUUID().slice(0, 8), from, to, text: text.trim(), by, at: new Date().toISOString() }
    book.marks.push(added)
    keep()
    invalidateCalendar()
    return added
  }

  function unmark(id: string) {
    const index = book.marks.findIndex((mark) => mark.id === id)
    if (index < 0) return false
    book.marks.splice(index, 1)
    keep()
    invalidateCalendar()
    return true
  }

  async function armDailySchedule(entry: DailyPlan): Promise<void> {
    if (!entry.time || entry.done) return
    const schedule = host.ctx.get('schedule')
    if (!schedule) return
    const eventDate = new Date(`${entry.day}T${entry.time}:00`)
    const now = Date.now()
    if (eventDate.getTime() <= now + 1_000) return
    const desiredFire = eventDate.getTime() - (entry.remindBeforeMinutes ?? 0) * 60_000
    const fireMs = desiredFire > now + 1_000 ? desiredFire : Math.min(eventDate.getTime(), now + 5_000)
    const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
    const recipient = entry.recipient ?? 'own'
    const leadNote = entry.remindBeforeMinutes
      ? `（提前 ${entry.remindBeforeMinutes} 分钟提醒，原定 ${entry.day} ${entry.time}）`
      : `（${entry.day} ${entry.time}）`
    const whoNote = recipient === 'own'
      ? '这是你自己的对话，不是谁发来的消息；在这里说的话不会发给任何人，想告诉谁用 kin_tell。'
      : `这件事的对象是「${labelOf(recipient, true)}」（${recipient}）。这是你自己的对话，在这里直接说话不会发给任何人；需要联系或提醒对方时，请核对对象后用 kin_tell（to 填 "${recipient}"），切勿发给其他人。`
    const prompt = `你日程上的今日打算快到时间了${leadNote}：「${entry.text}」（编号 ${entry.id}）。${whoNote}做完后可以用 kin_daily_plan 把它勾选完成（action: "done", id: "${entry.id}"）。`
    const task = await schedule.create({
      title: entry.text.slice(0, 120),
      prompt,
      timing: { kind: 'at', at: new Date(fireMs).toISOString() },
      target: { kind: 'session', sessionId: own.sessionId as SessionId },
    })
    entry.scheduleId = task.id
    if (host.heartbeat.frozen) await align(() => [task.id])
  }

  function daily(day?: string): DailyPlan[] {
    const targetDay = day?.trim() || dayKey(new Date())
    if (!isValidCalendarDate(targetDay)) throw new Error('日期写成 2026-01-31 这样')
    return book.daily.filter((entry) => entry.day === targetDay).sort(compareDaily)
  }

  async function addDaily(input: {
    day?: string
    text: string
    time?: string
    remindBeforeMinutes?: number
    recipient?: string
    by: 'kin' | 'owner'
  }): Promise<DailyPlan> {
    const targetDay = input.day?.trim() || dayKey(new Date())
    if (!isValidCalendarDate(targetDay)) throw new Error('日期写成 2026-01-31 这样')
    const text = input.text?.trim() ?? ''
    if (!text) throw new Error('写一句打算做什么')
    const time = input.time?.trim() ? normalizeTime(input.time) : undefined
    const lead = time ? normalizeLeadMinutes(input.remindBeforeMinutes) : undefined
    const recipient = resolveRecipient({ recipient: input.recipient }, 'own')
    const entry: DailyPlan = {
      id: crypto.randomUUID().slice(0, 8),
      day: targetDay,
      ...(time ? { time } : {}),
      text,
      done: false,
      ...(lead ? { remindBeforeMinutes: lead } : {}),
      recipient,
      by: input.by,
      at: new Date().toISOString(),
    }
    await armDailySchedule(entry)
    book.daily.push(entry)
    keep()
    invalidateCalendar()
    return entry
  }

  async function toggleDaily(id: string, done?: boolean): Promise<DailyPlan | null> {
    const entry = book.daily.find((item) => item.id === id)
    if (!entry) return null
    const nextDone = done === undefined ? !entry.done : Boolean(done)
    entry.done = nextDone
    entry.doneAt = nextDone ? new Date().toISOString() : undefined
    if (nextDone && entry.scheduleId) {
      const oldId = entry.scheduleId
      entry.scheduleId = undefined
      await deleteScheduleSilently(oldId, 'daily')
    } else if (!nextDone && entry.time && !entry.scheduleId) {
      await armDailySchedule(entry)
    }
    keep()
    invalidateCalendar()
    return entry
  }

  async function removeDaily(id: string): Promise<boolean> {
    const index = book.daily.findIndex((item) => item.id === id)
    if (index < 0) return false
    const [removed] = book.daily.splice(index, 1)
    if (removed?.scheduleId) await deleteScheduleSilently(removed.scheduleId, 'daily')
    keep()
    invalidateCalendar()
    return true
  }

  async function remind(input: {
    at: string
    text: string
    target?: 'own' | 'owner'
    recipient?: string
    remindBeforeMinutes?: number
    by: 'kin' | 'owner'
  }): Promise<CalendarReminder> {
    const text = input.text?.trim() ?? ''
    if (!text) throw new Error('写一句要提醒什么，再选个时间')
    const eventDate = parseAt(input.at)
    const now = Date.now()
    if (eventDate.getTime() <= now + 1_000) throw new Error('选一个还没到的时间')
    const lead = normalizeLeadMinutes(input.remindBeforeMinutes)
    const recipient = resolveRecipient({ recipient: input.recipient, target: input.target }, 'own')
    const target: 'own' | 'owner' = recipient === OWNER_ID ? 'owner' : 'own'
    const desiredFire = eventDate.getTime() - (lead ?? 0) * 60_000
    const fireMs = desiredFire > now + 1_000 ? desiredFire : Math.min(eventDate.getTime(), now + 5_000)
    const leadNote = lead ? `（提前 ${lead} 分钟提醒，原定 ${stamp(eventDate.toISOString())}）` : ''

    let sessionId: string
    let prompt: string
    if (recipient === OWNER_ID) {
      const app = await host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })
      sessionId = app.sessionId
      const ownerLabel = labelOf(OWNER_ID, true)
      prompt = input.by === 'owner'
        ? `${ownerLabel}在你的日程页上给这个时间留了一句提醒${leadNote}：「${text}」。时间到了，去告诉${ownerLabel}（如果对方最近在微信或飞书且没开桌面页，顺手用 kin_tell，to 填 "${OWNER_ID}" 发过去）。`
        : `你给${ownerLabel}（${OWNER_ID}）定下的提醒到时候了${leadNote}：「${text}」。时间到了，去告诉${ownerLabel}（如果对方最近在微信或飞书且没开桌面页，顺手用 kin_tell，to 填 "${OWNER_ID}" 发过去）。`
    } else if (recipient === 'own') {
      const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
      sessionId = own.sessionId
      prompt = `你给自己定的提醒到时候了${leadNote}：「${text}」。这是你自己的对话，不是谁发来的消息；在这里说的话不会发给任何人，想告诉谁用 kin_tell。`
    } else {
      const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
      sessionId = own.sessionId
      const who = labelOf(recipient, true)
      prompt = `你定下的一条给「${who}」（${recipient}）的提醒到时候了${leadNote}：「${text}」。这是你自己的对话，在这里直接说话不会发给任何人；请核对对象是「${who}」（${recipient}），用 kin_tell（to 填 "${recipient}"）提醒对方，切勿发给其他人。`
    }

    const task = await scheduler().create({
      title: text.slice(0, 120),
      prompt,
      timing: { kind: 'at', at: new Date(fireMs).toISOString() },
      target: { kind: 'session', sessionId: sessionId as SessionId },
    })
    const entry: CalendarReminder = {
      id: crypto.randomUUID().slice(0, 8),
      at: eventDate.toISOString(),
      fireAt: new Date(fireMs).toISOString(),
      text,
      target,
      recipient,
      ...(lead ? { remindBeforeMinutes: lead } : {}),
      scheduleId: task.id,
      by: input.by,
      createdAt: new Date().toISOString(),
    }
    book.reminders.push(entry)
    keep()
    invalidateCalendar()
    if ((recipient !== OWNER_ID || input.by === 'kin') && host.heartbeat.frozen) {
      await align(() => [task.id])
    }
    return entry
  }

  async function unremind(id: string): Promise<boolean> {
    const index = book.reminders.findIndex((item) => item.id === id || item.scheduleId === id)
    if (index < 0) return false
    const [removed] = book.reminders.splice(index, 1)
    if (removed?.scheduleId) await deleteScheduleSilently(removed.scheduleId, 'reminder')
    keep()
    invalidateCalendar()
    return true
  }

  async function routine(what: string, time: string, weekdays?: number[]): Promise<ScheduleCatalogEntry> {
    if (!what.trim()) throw new Error('写一句到时候想做什么')
    const normalized = normalizeTime(time)
    const cleanWeekdays = weekdays?.length
      ? [...new Set(weekdays.map(Number))].sort((a, b) => a - b)
      : undefined
    if (cleanWeekdays?.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
      throw new Error('星期填 1 到 7（1 是周一，7 是周日）')
    }
    const clock = normalized + ':00'
    const time_zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
    const when = (cleanWeekdays?.length ? weekly(cleanWeekdays) : '每天') + ' ' + normalized
    const task = await scheduler().create({
      title: what.trim().slice(0, 120),
      // Model-facing: 你 is Kin. DSH frames it as a scheduled message; this says whose it is.
      prompt: `你给自己定下的打算到时候了（${when}）：「${what.trim()}」。这是你自己的对话，不是谁发来的消息；这一轮是你自己的，`
        + '在这里说的话不会发给任何人，想告诉谁，用 kin_tell。这个打算不想要了，可以用 kin_routine 去掉。',
      timing: cleanWeekdays?.length ? { kind: 'weekly', weekly: { time: clock, time_zone, weekdays: cleanWeekdays } } : { kind: 'daily', daily: { time: clock, time_zone } },
      target: { kind: 'session', sessionId: own.sessionId as SessionId },
    })
    book.routines.push(task.id)
    keep()
    invalidateCalendar()
    // One made while she is frozen waits for the thaw like the others.
    if (host.heartbeat.frozen) await align(() => [task.id])
    return task
  }

  async function unroutine(id: string): Promise<boolean> {
    if (!ours(id)) return false
    await scheduler().edit({ id: id as ScheduleCatalogEntry['id'], action: 'delete' })
    book.routines = book.routines.filter((routineId) => routineId !== id)
    keep()
    invalidateCalendar()
    return true
  }

  async function applyChanges(eventId: string, changes: CalendarChange[]): Promise<{ applied: number; skipped: number; errors: string[] }> {
    if (!eventId || !Array.isArray(changes) || !changes.length) return { applied: 0, skipped: 0, errors: [] }
    if (book.appliedEvents.includes(eventId) || applyingEvents.has(eventId)) {
      return { applied: 0, skipped: changes.length, errors: [] }
    }
    applyingEvents.add(eventId)
    let applied = 0
    const errors: string[] = []
    try {
      for (const change of changes) {
        try {
          if (!change || typeof change !== 'object') throw new Error('invalid calendar change')
          if (change.kind === 'daily_plan') {
            if (change.action === 'add') {
              const recipient = resolveRecipient({ recipient_person_id: change.recipient_person_id, target: change.target }, 'own')
              await addDaily({
                day: change.day,
                text: change.text ?? '',
                time: change.time,
                remindBeforeMinutes: change.remind_before_minutes,
                recipient,
                by: 'kin',
              })
            } else if (change.action === 'complete') {
              if (!change.id) throw new Error('daily_plan complete missing id')
              const updated = await toggleDaily(change.id, true)
              if (!updated) throw new Error(`daily_plan not found: ${change.id}`)
            } else if (change.action === 'remove') {
              if (!change.id) throw new Error('daily_plan remove missing id')
              if (!(await removeDaily(change.id))) throw new Error(`daily_plan not found: ${change.id}`)
            } else {
              throw new Error(`unsupported daily_plan action: ${String(change.action)}`)
            }
          } else if (change.kind === 'mark') {
            if (change.action === 'add') {
              const from = change.from_day ?? change.day ?? ''
              mark({ from, to: change.to_day ?? from, text: change.text ?? '', by: 'kin' })
            } else if (change.action === 'remove') {
              if (!change.id) throw new Error('mark remove missing id')
              if (!unmark(change.id)) throw new Error(`mark not found: ${change.id}`)
            } else {
              throw new Error(`unsupported mark action: ${String(change.action)}`)
            }
          } else if (change.kind === 'reminder') {
            if (change.action === 'add') {
              const recipient = resolveRecipient({ recipient_person_id: change.recipient_person_id, target: change.target }, 'own')
              await remind({
                at: change.at ?? '',
                text: change.text ?? '',
                target: recipient === OWNER_ID ? 'owner' : 'own',
                recipient,
                remindBeforeMinutes: change.remind_before_minutes,
                by: 'kin',
              })
            } else if (change.action === 'remove') {
              if (!change.id) throw new Error('reminder remove missing id')
              if (!(await unremind(change.id))) throw new Error(`reminder not found: ${change.id}`)
            } else {
              throw new Error(`unsupported reminder action: ${String(change.action)}`)
            }
          } else if (change.kind === 'routine') {
            if (change.action === 'add') {
              await routine(change.text ?? '', change.time ?? '', change.weekdays)
            } else if (change.action === 'remove') {
              if (!change.id) throw new Error('routine remove missing id')
              if (!(await unroutine(change.id))) throw new Error(`routine not found: ${change.id}`)
            } else {
              throw new Error(`unsupported routine action: ${String(change.action)}`)
            }
          } else {
            throw new Error(`unsupported calendar change kind: ${String((change as { kind?: unknown }).kind)}`)
          }
          applied++
        } catch (error) {
          const message = (error as Error).message || String(error)
          errors.push(`${change?.kind ?? 'unknown'}.${change?.action ?? 'unknown'}: ${message}`)
          host.log(`calendar: applyChanges(${eventId}) item failed: ${message}`)
        }
      }
      book.appliedEvents = [...book.appliedEvents, eventId].slice(-MAX_APPLIED_EVENTS)
      keep()
      invalidateCalendar()
      return { applied, skipped: 0, errors }
    } finally {
      applyingEvents.delete(eventId)
    }
  }

  /** Everything between `from` and `to`, and what is open now; `ahead` leaves out what is behind. One source failing leaves the rest. */
  async function gather(from: number, to: number, ahead = false) {
    let partial = false
    const now = Date.now()
    const today = dayKey(new Date(now))
    const read = (what: string, source: () => Item[] | Promise<Item[]>) => Promise.resolve().then(source).catch((error: Error) => {
      host.log(`calendar: ${what} not read: ${error.message}`)
      partial = true
      return [] as Item[]
    })
    const behind = !ahead && from < now

    /** Her pages of one kind, which Core gives newest first, back to `from`. */
    const back = async <T extends { at: string }>(action: string, key: string) => {
      const found: T[] = []
      for (let cursor: number | null | undefined = 0; cursor != null;) {
        const page: { cursor?: number | null } & Record<string, any> = await mind.call(action, { limit: 50, cursor })
        found.push(...page[key])
        cursor = Date.parse(page[key].at(-1)?.at) >= from ? page.cursor : null
      }
      return found
    }

    const dailyScheduleIds = new Set(book.daily.flatMap((entry) => (entry.scheduleId ? [entry.scheduleId] : [])))
    const trackedBySchedule = new Map(book.reminders.flatMap((entry) => (entry.scheduleId ? [[entry.scheduleId, entry] as const] : [])))

    const reminderItem = (rem: CalendarReminder, status: 'active' | 'paused' | 'ended', preReminded = false): Item => {
      const recipient = rem.recipient ?? (rem.target === 'owner' ? OWNER_ID : 'own')
      const eventPast = Date.parse(rem.at) <= now
      const note = status === 'paused' ? '已暂停' : (preReminded && !eventPast ? '已提前提醒' : undefined)
      return {
        id: 'reminder:' + rem.id,
        kind: 'reminder',
        at: rem.at,
        title: rem.text,
        note,
        done: (status === 'ended' && eventPast) ? true : undefined,
        schedule: status !== 'ended' ? rem.scheduleId : undefined,
        reminderId: rem.id,
        remindBeforeMinutes: rem.remindBeforeMinutes,
        target: rem.target,
        recipient,
        recipientName: labelOf(recipient),
        by: rem.by,
      }
    }

    const found = await Promise.all([
      // Reminders & routines: DSH schedules that involve one of her conversations, merged with tracked reminders
      // (skipping daily-plan schedules, which are emitted as `daily` items below).
      read('reminders', async () => {
        const scheduleService = host.ctx.get('schedule')
        if (!scheduleService) {
          return book.reminders.map((rem) => {
            const fired = Date.parse(rem.fireAt) <= now
            return reminderItem(rem, fired ? 'ended' : 'active', fired)
          })
        }
        const hers = new Set<string>(Object.values(host.conversations()).map((entry) => entry.sessionId))
        const tasks = await scheduleService.catalog()
        const seenScheduleIds = new Set<string>()
        const fromSchedules = tasks.filter((task) => task.involvedSessionIds.some((id) => hers.has(id))).flatMap((task): Item[] => {
          seenScheduleIds.add(task.id)
          if (dailyScheduleIds.has(task.id)) return []
          const tracked = trackedBySchedule.get(task.id)
          if (tracked) {
            const preReminded = Boolean(task.lastDelivery) || task.status === 'ended'
            return [reminderItem(tracked, task.status, preReminded)]
          }
          const repeat = repeatOf(task)
          const isRoutine = ours(task.id)
          const ownerDirect = !isRoutine && byHand(task)
          const item: Omit<Item, 'id'> = {
            kind: isRoutine ? 'routine' : 'reminder',
            title: task.title,
            note: repeat?.words,
            ...(ownerDirect ? { recipient: OWNER_ID, recipientName: labelOf(OWNER_ID), target: 'owner' as const } : {}),
          }
          return [
            ...(task.lastDelivery ? [{ ...item, id: `${task.id}@${task.lastDelivery.scheduledAt}`, at: task.lastDelivery.scheduledAt, done: true as const }] : []),
            ...(task.status === 'active' ? times(task, repeat, to).map((at) => ({ ...item, id: `${task.id}@${at}`, at, schedule: ownerDirect ? task.id : undefined })) : []),
          ]
        })
        // Include tracked reminders whose one-shot DSH task already fired and was pruned from catalog.
        const pruned = book.reminders
          .filter((rem) => (!rem.scheduleId || !seenScheduleIds.has(rem.scheduleId)) && Date.parse(rem.fireAt) <= now)
          .map((rem) => reminderItem(rem, 'ended', true))
        return [...fromSchedules, ...pruned]
      }),
      // Checkable daily plan items.
      book.daily.map((entry): Item => {
        const recipient = entry.recipient ?? 'own'
        const checked = Boolean(entry.done)
        return {
          id: 'daily:' + entry.id,
          kind: 'daily',
          at: entry.time ? `${entry.day}T${entry.time}:00` : entry.day,
          title: entry.text,
          note: checked && entry.doneAt ? `完成于 ${stamp(entry.doneAt)}` : undefined,
          done: checked ? true : undefined,
          daily: entry.id,
          checked,
          remindBeforeMinutes: entry.remindBeforeMinutes,
          recipient,
          recipientName: labelOf(recipient),
          by: entry.by,
        }
      }),
      read('held replies', () => host.load<Held[]>('replies.json', []).map((reply) => (
        { id: 'held:' + reply.inputId, kind: 'held', at: reply.due, title: `「${line(reply.text)}」`, note: reply.reason }))),
      // What waits for quiet hours to end, and what she sent on her own.
      read('deliveries', () => Object.values(host.load<Record<string, Delivery>>('deliveries.json', {})).flatMap((delivery): Item[] =>
        delivery.state === 'pending' && delivery.notBefore
          ? [{ id: 'waiting:' + delivery.id, kind: 'waiting', at: delivery.notBefore, title: delivery.excerpt ?? '', note: '等安静的时段过了再发' }]
          : delivery.state === 'accepted' && SENT[delivery.kind]
            ? [{ id: 'sent:' + delivery.id, kind: 'sent', at: delivery.acceptedAt ?? delivery.at, title: delivery.excerpt ?? '', note: SENT[delivery.kind], done: true }]
            : [])),
      read('work', () => Object.values(host.load<Record<string, Work>>('work.json', {})).map((item): Item => (item.state === 'running'
        ? { id: 'work:' + item.id, kind: 'work', at: item.started, title: item.label, note: ENDED.running, folder: item.folder, open: true }
        : { id: 'work:' + item.id, kind: 'work', at: item.ended, title: item.label, note: [ENDED[item.state], item.result && line(item.result, 160)].filter(Boolean).join('：'), folder: item.folder, done: true }))),
      // A letter or a darkroom page shows its day, never its words.
      read('letters', async () => ((await mind.call('letters')).items as { id: string; kind: string; state: string; unlock_at: string }[]).map((entry): Item => {
        const opened = entry.state === 'opened'
        return {
          id: 'letter:' + entry.id, kind: entry.kind === 'letter' ? 'letter' : 'darkroom', at: entry.unlock_at, done: opened || undefined,
          title: entry.kind === 'letter' ? (opened ? '这天拆开了一封信' : '一封这天才能拆的信') : (opened ? '暗房里的一篇日记，这天打开了' : '暗房里的一篇日记，这天才打开'),
        }
      })),
      read('plans', async () => ((await mind.call('autonomous-plans', { status: 'active' })).plans as Plan[]).flatMap(planItems)),
      book.marks.map((mark): Item => ({
        id: 'mark:' + mark.id, kind: 'period', at: mark.from, until: mark.to, title: mark.text, mark: mark.id, by: mark.by,
        note: mark.to === mark.from ? undefined : `到 ${dayWords(mark.to)}`, done: mark.to < today || undefined,
      })),
      // The owner's anniversaries that fall on these days (none while the owner has them off). Core's `to` is the day after.
      read('anniversaries', async () => ((await mind.call('anniversaries', { from: dayKey(new Date(from)), to: dayAfter(dayKey(new Date(to - 1))) }))
        .items as { date: string; title: string; years: number | null }[]).map((entry): Item => (
        { id: `anniversary:${entry.date}:${entry.title}`, kind: 'anniversary', at: entry.date, title: entry.title, note: entry.years ? `${entry.years} 周年` : undefined, done: entry.date < today || undefined }))),
      // When she means to think again, what she wants, and what the two of them agreed on.
      read('her state', async () => {
        const { state, memory } = await mind.call('read', { projection: 'page' })
        return [
          ...(memory?.review ? [{ id: 'review', kind: 'review' as const, at: memory.review as string, title: '静下来再想一想' }] : []),
          ...(state.desires as { id: string; status: string; content?: string; topic?: string; expired?: boolean }[])
            .filter((wish) => ['wanted', 'waiting', 'in_progress'].includes(wish.status) && !wish.expired)
            .map((wish): Item => ({ id: 'wish:' + wish.id, kind: 'wish', title: wish.content ?? wish.topic ?? '', note: WAITING[wish.status], open: true })),
          ...((state.concerns ?? []) as { id: string; status?: string; kind?: string; content?: string; topic?: string; surface_after?: string | null }[])
            .filter((concern) => concern.kind === 'shared_plan' && !['resolved', 'archived'].includes(concern.status ?? ''))
            .map((concern): Item => ({ id: 'promise:' + concern.id, kind: 'promise', at: concern.surface_after ?? undefined, title: concern.content ?? concern.topic ?? '', open: true })),
        ]
      }),
      ...(behind ? [
        // Her finished plans. Core pages them oldest first, so reading the recent ones reads them all.
        read('finished plans', async () => {
          if (finished && Date.now() - finished.at < 5 * 60_000) return finished.items
          const plans: Plan[] = []
          for (let cursor: number | null | undefined = 0; cursor != null;) {
            const page: { plans: Plan[]; next_cursor?: number | null } = await mind.call('autonomous-plans', { status: 'completed', limit: 100, cursor })
            plans.push(...page.plans)
            cursor = page.next_cursor
          }
          finished = { at: Date.now(), items: plans.flatMap(planItems) }
          return finished.items
        }),
        read('diary', async () => (await back<{ source_id: string; at: string; topic?: string | null; text: string }>('diary', 'entries')).map((entry) => (
          { id: 'diary:' + entry.source_id, kind: 'diary', at: entry.at, title: line(entry.text), note: entry.topic ?? undefined, done: true }))),
        // A dream belongs to the night it came in, counted noon to noon as Core counts: its day is the one that night began on.
        read('dreams', async () => (await back<{ source_id: string; at: string; text: string }>('dreams', 'dreams')).map((dream) => {
          return { id: 'dream:' + dream.source_id, kind: 'dream', at: dayKey(new Date(Date.parse(dream.at) - 12 * HOUR)), title: line(dream.text), done: true }
        })),
        read('outings', async () => (await back<{ source_id: string; at: string; text?: string; title?: string; state?: string }>('explorations', 'activities')).map((outing) => (
          { id: 'outing:' + outing.source_id, kind: 'outing', at: outing.at, title: line(outing.title ?? outing.text ?? ''), note: OUTING[outing.state ?? ''], done: outing.state !== 'running' || undefined }))),
      ] : []),
    ])
    // What is open stays whatever the days asked: it is still to do. A whole day (a stretch of them) counts while any of it is in the days asked.
    return { items: found.flat().filter((item) => item.open || (item.at && timeOf(item) < to && (item.at.length === 10 ? over(item) : timeOf(item) + 1) > from)), partial }
  }

  async function reviewContext(now = new Date()): Promise<string> {
    const today = dayKey(now)
    const tomorrow = dayAfter(today)
    const nowMs = now.getTime()
    const horizonMs = nowMs + 2 * DAY
    const sections: string[] = []

    const dailyItems = book.daily
      .filter((entry) => entry.day >= today && entry.day <= tomorrow)
      .sort(compareDaily)
    if (dailyItems.length) {
      sections.push(
        '今日与明日打算（daily_plan）：\n' + dailyItems.map((entry) => {
          const recipient = entry.recipient ?? 'own'
          const who = `${recipient}(${labelOf(recipient, true)})`
          const lead = entry.remindBeforeMinutes ? `（提前 ${entry.remindBeforeMinutes} 分钟提醒）` : ''
          return `- [${entry.done ? '已完成' : '未完成'}] id=${entry.id} ${entry.day} ${entry.time ?? '全天'}「${entry.text}」[对象=${who}]${lead}`
        }).join('\n'),
      )
    }

    const upcomingReminders = book.reminders
      .filter((entry) => Date.parse(entry.at) >= nowMs)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(0, 20)
    if (upcomingReminders.length) {
      sections.push(
        '待触发的提醒（reminder）：\n' + upcomingReminders.map((entry) => {
          const recipient = entry.recipient ?? (entry.target === 'owner' ? OWNER_ID : 'own')
          const who = `${recipient}(${labelOf(recipient, true)})`
          const lead = entry.remindBeforeMinutes ? `（提前 ${entry.remindBeforeMinutes} 分钟提醒）` : ''
          return `- id=${entry.id} ${stamp(entry.at)}「${entry.text}」[对象=${who}]${lead}`
        }).join('\n'),
      )
    }

    const activeMarks = book.marks
      .filter((entry) => entry.to >= today)
      .sort((a, b) => a.from.localeCompare(b.from))
      .slice(0, 15)
    if (activeMarks.length) {
      sections.push(
        '记着的日子（mark）：\n' + activeMarks.map((entry) => (
          `- id=${entry.id} ${entry.from}${entry.to !== entry.from ? '~' + entry.to : ''}「${entry.text}」${entry.by === 'owner' ? '（小光记的）' : ''}`
        )).join('\n'),
      )
    }

    const activeRoutines = await host.ctx.get('schedule')?.catalog()
      .then((tasks) => tasks.filter((task) => ours(task.id)))
      .catch(() => [] as ScheduleCatalogEntry[]) ?? []
    if (activeRoutines.length) {
      sections.push(
        '常做的打算（routine）：\n' + activeRoutines.map((task) => (
          `- id=${task.id} ${repeatOf(task)?.words ?? '重复'}「${task.title}」（${task.status === 'active' ? '下一次 ' + stamp(task.scheduledAt) : '停着'}）`
        )).join('\n'),
      )
    }

    const gathered = await gather(nowMs, horizonMs, true)
      .catch((error: Error) => (host.log('calendar: reviewContext gather skipped: ' + error.message), { items: [] as Item[], partial: true }))
    const otherUpcoming = gathered.items.filter((item) => (
      item.at && !item.done && item.kind !== 'review' && item.kind !== 'daily' && item.kind !== 'period'
      && item.kind !== 'routine' && !item.reminderId
      && (item.at.length === 10 || timeOf(item) >= nowMs)
    ))
    if (otherUpcoming.length) {
      sections.push('接下来两天的其他日程：\n' + agenda(otherUpcoming))
    }

    if (!sections.length) return ''
    return `当前日程与今日打算（今天 ${today}；如需增改、勾选完成或移除，可在 calendar_changes 里引用下列 id；涉及具体对象时 recipient_person_id 必须写准确编号，自己写 "own"）：\n`
      + sections.join('\n\n')
  }

  host.ctx.provide('kinCalendar', {
    items: async (from, to, ahead) => (await gather(from.getTime(), to.getTime(), ahead)).items,
    // Model-facing: 你 is Kin. What the owner marked is named as the owner's words.
    current() {
      const today = dayKey(new Date())
      const under = book.marks.filter((mark) => mark.from <= today && today <= mark.to).map((mark) => {
        const what = mark.by === 'owner' ? `小光在日程上记着「${mark.text}」` : mark.text
        return what + (mark.to !== today ? `，到 ${dayWords(mark.to)}` : mark.from === today ? '，就在今天' : '，今天是最后一天')
      })
      return under.length ? `（这段日子：${under.join('；')}）` : ''
    },
    marks: () => book.marks.filter((mark) => mark.to >= dayKey(new Date())).sort((a, b) => a.from.localeCompare(b.from)),
    mark,
    unmark,
    routines: async () => (await scheduler().catalog()).filter((task) => ours(task.id)),
    routine,
    unroutine,
    daily,
    addDaily,
    toggleDaily,
    removeDaily,
    reminders: () => [...book.reminders].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    remind,
    unremind,
    applyChanges,
    reviewContext,
    recipientLabel: (recipient?: string) => labelOf(recipient, true),
    rest: () => align(managedScheduleIds),
  } satisfies KinCalendar)

  host.route('/api/kin/calendar', {
    GET: async (request) => {
      const query = new URL(request.url).searchParams
      const from = Date.parse(query.get('from')!)
      const to = Date.parse(query.get('to')!)
      const ahead = query.has('ahead')
      const key = `${from}:${to}:${ahead}`
      const hit = gatheredCache.get(key)
      const result = hit && Date.now() - hit.at < 5_000
        ? await hit.value
        : await (() => {
            const pending = gather(from, to, ahead).catch((err) => { gatheredCache.delete(key); throw err })
            gatheredCache.set(key, { at: Date.now(), value: pending })
            return pending
          })()
      return { ...result, recipients: recipientOptions() }
    },
    // The owner creates/toggles/removes daily plans, creates/removes reminders (with optional pre-due lead time and
    // recipient), or marks/unmarks stretches of days.
    POST: async (request) => {
      invalidateCalendar()
      const payload = await host.body<{
        at: string
        text: string
        remove: string
        removeReminder: string
        from: string
        to: string
        unmark: string
        remindBeforeMinutes: number
        recipient: string
        daily: { day?: string; text?: string; time?: string; remindBeforeMinutes?: number; recipient?: string } | boolean
        day: string
        time: string
        toggleDaily: string
        done: boolean
        removeDaily: string
      }>(request)
      if (payload.unmark) return { removed: unmark(payload.unmark) }
      if (payload.removeDaily) return { removed: await removeDaily(payload.removeDaily) }
      if (payload.toggleDaily) {
        const updated = await toggleDaily(payload.toggleDaily, payload.done)
        if (!updated) throw new Error('没有这个今日打算')
        return { updated }
      }
      if (payload.removeReminder) return { removed: await unremind(payload.removeReminder) }
      if (payload.daily) {
        const spec = typeof payload.daily === 'object'
          ? payload.daily
          : { day: payload.day, text: payload.text, time: payload.time, remindBeforeMinutes: payload.remindBeforeMinutes, recipient: payload.recipient }
        const added = await addDaily({
          day: spec.day,
          text: spec.text ?? '',
          time: spec.time,
          remindBeforeMinutes: spec.remindBeforeMinutes,
          recipient: spec.recipient,
          by: 'owner',
        })
        const whoPart = added.recipient && added.recipient !== 'own' ? `（给${labelOf(added.recipient, true)}）` : ''
        await remember(`我在你的日程页上记了一条今日打算${whoPart}：${added.day}${added.time ? ' ' + added.time : ''}「${added.text}」`)
        return { saved: true, daily: added }
      }
      if (payload.from) {
        const added = mark({ from: payload.from, to: payload.to, text: payload.text ?? '', by: 'owner' })
        await remember(`我在你的日程页上记了一段日子：${daysOf(added)}「${added.text}」`)
        return { saved: true, mark: added }
      }
      if (payload.remove) {
        if (await unremind(payload.remove)) return { removed: true }
        const schedule = scheduler()
        const task = await schedule.view({ id: payload.remove as ScheduleCatalogEntry['id'] })
        if ('code' in task || !byHand(task)) throw new Error('这个提醒不是在日程页上定的')
        await schedule.edit({ id: task.id, action: 'delete' })
        return { removed: true }
      }
      if (!payload.at || !payload.text?.trim()) throw new Error('写一句要提醒什么，再选个时间')
      const recipient = resolveRecipient({ recipient: payload.recipient }, OWNER_ID)
      const added = await remind({
        at: payload.at,
        text: payload.text,
        target: recipient === OWNER_ID ? 'owner' : 'own',
        recipient,
        remindBeforeMinutes: payload.remindBeforeMinutes,
        by: 'owner',
      })
      const whoPart = recipient !== OWNER_ID ? `（给${labelOf(recipient, true)}）` : ''
      const leadPart = added.remindBeforeMinutes ? `（提前 ${added.remindBeforeMinutes} 分钟提醒）` : ''
      await remember(`我在你的日程页上记了一条提醒${whoPart}：${stamp(added.at)}${leadPart}「${added.text}」`)
      return { saved: true, reminder: added }
    },
  })
}
