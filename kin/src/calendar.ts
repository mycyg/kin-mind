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
import type { ScheduleCatalogEntry, ScheduleCreateRequest, SchedulePatch, ScheduleTiming } from '@deepseek-ai/dsh-schedule'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RRule } from '@deepseek-ai/dsh-util-time'
import type { Delivery } from './contact/deliveries.js'
import { DEFAULT_OWNER_NAME, ownersPhraseOf, type People } from './contact/people.js'
import {
  addDays,
  daysBetween,
  estimateCycle,
  evaluateCycleState,
  formatCycleLine,
  isValidCycleDay,
  normalizeHistory,
  normalizePriorDays,
  type CycleTracker as BaseCycleTracker,
} from './cycle.js'
import type { Host } from './index.js'

export type CyclePurpose = 'period' | 'other'
export type CycleNoteCode = 'cycle_predicted' | 'cycle_overdue' | 'cycle_advance' | 'cycle_followup'
export type CycleTracker = BaseCycleTracker & {
  purpose: CyclePurpose
}
import { KINDS, inOrder, timeOf, type Kind } from './calendar-display.js'
export { KINDS, inOrder, timeOf, type Kind }
import { stamp } from './render.js'
import type { Work } from './steward/work.js'
import type {} from './talk/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinCalendar: KinCalendar
  }
}

const OWNER_ID = 'person:person_a'
const MAX_APPLIED_EVENTS = 200
const MAX_REMIND_BEFORE_MINUTES = 1440
const GATHER_CACHE_TTL_MS = 5_000
const GATHER_CACHE_MAX = 32
const MAX_CALENDAR_RANGE_DAYS = 366
const HISTORY_KEEP_DAYS = 90
const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 })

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
    until?: string
    at: string
    text: string
    target?: 'own' | 'owner'
    recipient?: string
    remindBeforeMinutes?: number
    by: 'kin' | 'owner'
  }): Promise<CalendarReminder>
  /** Removes a tracked reminder and deletes its DSH schedule. */
  unremind(id: string): Promise<boolean>
  /** Tracked recurring cycles with adaptive calibration and auto-relay calendar reminders. */
  cycles(): CycleTracker[]
  /** Creates a recurring cycle tracker and arms its advance or confirmation follow-up reminder. */
  addCycle(input: {
    title: string
    purpose?: CyclePurpose
    recipient?: string
    lastStart?: string
    history?: string[]
    priorDays?: number
    durationDays?: number
    leadDays?: number
    remindTime?: string
    note?: string
    by: 'kin' | 'owner'
  }): Promise<CycleTracker>
  /** Logs a confirmed actual start date, recalibrates cycle mean/std, and auto-schedules the next reminder. */
  logCycle(idOrTitle: string, date: string, recipientHint?: string): Promise<{
    cycle: CycleTracker
    previousEstimatedDays: number
    previousNextPredicted?: string
  }>
  /** Removes a previously logged start date, recalibrates cycle mean/std/window, and updates linked reminders. */
  unlogCycle(idOrTitle: string, date: string, recipientHint?: string): Promise<{
    reminderUpdated: boolean
    warning?: string
    cycle: CycleTracker
    previousEstimatedDays: number
    previousNextPredicted?: string
  }>
  /** Updates cycle parameters or pauses/resumes tracking. */
  updateCycle(id: string, patch: {
    title?: string
    purpose?: CyclePurpose
    recipient?: string
    priorDays?: number
    durationDays?: number | null
    leadDays?: number | null
    remindTime?: string
    note?: string
    paused?: boolean
  }): Promise<CycleTracker | null>
  /** Removes a cycle tracker and cancels its linked reminder. */
  removeCycle(id: string): Promise<boolean>
  /** Reconciles overdue confirmation transitions and linked reminders for all cycles. */
  syncCycles(now?: Date): Promise<void>
  /** Idempotently applies Core background review `calendar_changes` keyed by `eventId`, persisting incomplete batches. */
  applyChanges(eventId: string, changes: CalendarChange[]): Promise<{ applied: number; skipped: number; errors: string[] }>
  /** Retries any persisted incomplete `calendar_changes` batches across primary and secondary/group reviews. */
  retryPendingChanges?(): Promise<void>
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
  remindBeforeMinutes?: number
  recipient?: string
  scheduleId?: string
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
  until?: string
  id: string
  /** Target event time, ISO-8601 UTC. */
  at: string
  /** Actual DSH schedule fire time (`at - remindBeforeMinutes`), ISO-8601 UTC. */
  fireAt: string
  text: string
  /** Coarse backward-compatible target (`'owner'` for primary owner, `'own'` otherwise). */
  target: 'own' | 'owner'
  /** Exact recipient (`'own'`, `'person:person_a'`, or another bound `person:*` / `group:*`). */
  recipient?: string
  remindBeforeMinutes?: number
  scheduleId?: string
  /** Optional cycle tracker id that owns this auto-relayed reminder. */
  cycleId?: string
  cycleRole?: 'advance' | 'followup'
  purpose?: CyclePurpose
  predictedFor?: string
  noteCode?: CycleNoteCode
  by: 'kin' | 'owner'
  createdAt: string
}

/** Structured change returned by Core background reviews (`answer.result.calendar_changes`). */
export interface CalendarChange {
  kind: 'daily_plan' | 'mark' | 'reminder' | 'routine' | 'cycle'
  action: 'add' | 'complete' | 'remove' | 'log' | 'unlog'
  id?: string
  text?: string
  purpose?: CyclePurpose
  day?: string
  from_day?: string
  to_day?: string
  time?: string
  weekdays?: number[]
  at?: string
  prior_days?: number
  target?: 'own' | 'owner'
  recipient_person_id?: string | null
  remind_before_minutes?: number
}

export interface RoutineView {
  id: string
  title: string
  rule: string
  label?: string
  active: boolean
  desiredActive: boolean
  frozen: boolean
  recipient?: string
  recipientLabel?: string
  skippedAt?: number
  effectiveNextAt?: number
  nextAt?: number
}

interface CalendarBook {
  marks: Mark[]
  routines: string[]
  routineMeta?: Record<string, { recipient?: string; rule?: string; pausedByFreeze?: boolean; skipOccurrenceAt?: string }>
  daily: DailyPlan[]
  reminders: CalendarReminder[]
  cycles: CycleTracker[]
  appliedEvents: string[]
  partialEvents?: Record<string, number[]>
  pendingBatches?: Record<string, { changes: CalendarChange[]; tries: number; lastError?: string }>
}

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
  /** Linked cycle tracker id, state, and structured privacy/projection fields. */
  cycleId?: string
  cycleState?: CycleTracker['state']
  purpose?: CyclePurpose
  predictedFor?: string
  noteCode?: CycleNoteCode
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = '一二三四五六日'
const RRULE_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
const pad = (n: number) => String(n).padStart(2, '0')
/** YYYY-MM-DD of a date, in local time. */
export const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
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

/** The last day of a date range is inclusive, as is the end instant of a timed reminder. */
function over(item: Item) {
  const end = item.until ?? item.at!
  return end.length === 10 ? midnight(dayAfter(end)).getTime() : Date.parse(end) + 1
}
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

const PERIOD_TITLE_HINT = /生理期|经期|姨妈|大姨妈|例假|月经|\bperiod\b|menstrua/i

/** Resolve structured cycle purpose (`"period" | "other"`), falling back to legacy title hint only when omitted. */
export function inferCyclePurpose(rawPurpose?: unknown, title?: string): CyclePurpose {
  if (rawPurpose === 'period' || rawPurpose === 'other') return rawPurpose
  if (rawPurpose !== undefined && rawPurpose !== null && rawPurpose !== '') {
    throw badRequest('周期类型只能是 period 或 other')
  }
  return PERIOD_TITLE_HINT.test(title ?? '') ? 'period' : 'other'
}

/** Strip legacy internal LLM tool directives (e.g. `kin_cycle(...)`) so they never appear in user-facing titles. */
export function stripInternalDirectives(text: string): string {
  const cleaned = text
    .replace(/[；;，,。]?\s*(?:实际日期确认后|合适时顺嘴确认一下[，,]?\s*确认后)?\s*用\s*kin_cycle\([^)]*\)[^；;。]*/gi, '')
    .replace(/\s*kin_cycle\([^)]*\)\s*/gi, '')
    .replace(/[；;，,\s]+$/, '')
    .trim()
  return cleaned || text.trim()
}

const WEEK_MAP: Record<string, number> = {
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7,
  MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7,
  MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6, SUN: 7,
}

export interface ParsedRoutineRule {
  time: string
  weekdays?: number[]
  freq?: 'DAILY' | 'WEEKLY' | 'MONTHLY'
  interval?: number
  monthDays?: number[]
  timeZone?: string
  dtstart?: string
  rule: string
}

function parseMonthDays(raw: string): number[] {
  const tokens = raw.split(/[\s,，、/]+/).map((t) => t.trim()).filter(Boolean)
  if (!tokens.length) throw badRequest('每月重复缺少日期（BYMONTHDAY）')
  const days: number[] = []
  for (const token of tokens) {
    if (/^(?:月末|最后一天|last)$/i.test(token)) {
      days.push(-1)
      continue
    }
    const clean = token.replace(/[日号]$/, '')
    if (!/^-?\d+$/.test(clean)) throw badRequest(`看不懂这个每月日期：「${token}」`)
    const n = Number(clean)
    if (!Number.isInteger(n) || n === 0 || n < -31 || n > 31) {
      throw badRequest(`不支持的每月日期：「${token}」`)
    }
    days.push(n)
  }
  return [...new Set(days)].sort((a, b) => a - b)
}

/**
 * Parse a routine recurrence rule — supports iCalendar RRULE strings
 * (`FREQ=DAILY`, `FREQ=WEEKLY`, `FREQ=MONTHLY`, `INTERVAL=N`, `BYDAY`, `BYMONTHDAY`, `BYHOUR`, `BYMINUTE`,
 * with optional `DTSTART;TZID=...`) and human-friendly forms (`daily 09:00`, `weekly 1,3,5 21:30`,
 * `every 2 days 09:00`, `every 2 weeks 1,5 09:00`, `monthly 15 09:00`, `每天 09:00`, `每周一、三 20:00`,
 * `每2天 09:00`, `每月15日 09:00`).
 */
export function parseRoutineRule(raw: string): ParsedRoutineRule {
  const text = (raw ?? '').trim()
  if (!text) throw badRequest('写上重复规则和时间（如 daily 09:00、weekly 1,3,5 21:00 或 monthly 15 09:00）')
  if (/\bFREQ=/i.test(text)) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const dtstartLine = lines.find((l) => /^DTSTART(?:;TZID=[^:;]+)?:/i.test(l))
    let timeZone: string | undefined
    if (dtstartLine) {
      if (!/:\d{8}T\d{6}Z?$/i.test(dtstartLine)) throw badRequest('DTSTART 需要完整日期和时间')
      const tzMatch = /^DTSTART;TZID=([^:;]+):/i.exec(dtstartLine)
      if (tzMatch) timeZone = tzMatch[1]!.trim()
      else if (/Z$/i.test(dtstartLine)) timeZone = 'UTC'
      if (timeZone) {
        try { new Intl.DateTimeFormat('en', { timeZone }) }
        catch { throw badRequest('无法识别时区：' + timeZone) }
      }
    }
    const rruleLine = lines.find((l) => /\bFREQ=/i.test(l)) ?? text
    const parts: Record<string, string> = {}
    for (const segment of rruleLine.replace(/^RRULE:/i, '').split(';')) {
      const eq = segment.indexOf('=')
      if (!segment.trim()) continue
      const key = segment.slice(0, eq).trim().toUpperCase()
      const value = segment.slice(eq + 1).trim()
      if (eq <= 0 || !['FREQ', 'BYHOUR', 'BYMINUTE', 'BYDAY', 'BYMONTHDAY', 'INTERVAL'].includes(key) ||
          !value || key in parts) {
        throw badRequest('不支持的重复规则参数：' + segment)
      }
      parts[key] = value
    }
    if (parts.BYMINUTE && !parts.BYHOUR) throw badRequest('指定 BYMINUTE 时请同时指定 BYHOUR')
    const freq = (parts.FREQ ?? '').toUpperCase()
    if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY') {
      throw badRequest(`不支持的重复频率：「${text}」`)
    }
    let interval = 1
    if (parts.INTERVAL !== undefined) {
      if (!/^\d+$/.test(parts.INTERVAL)) throw badRequest('不支持的重复规则参数：INTERVAL=' + parts.INTERVAL)
      interval = Number(parts.INTERVAL)
      const maxInterval = freq === 'DAILY' ? 365 : freq === 'WEEKLY' ? 52 : 12
      if (!Number.isInteger(interval) || interval < 1 || interval > maxInterval) {
        throw badRequest('不支持的重复规则参数：INTERVAL=' + parts.INTERVAL)
      }
    }
    let time: string
    if (parts.BYHOUR !== undefined) {
      if (!/^\d{1,2}$/.test(parts.BYHOUR)) throw badRequest('BYHOUR 需要是 0 到 23 的整数')
      const hour = Number(parts.BYHOUR)
      const minuteRaw = parts.BYMINUTE ?? '0'
      if (!/^\d{1,2}$/.test(minuteRaw)) throw badRequest('BYMINUTE 需要是 0 到 59 的整数')
      const minute = Number(minuteRaw)
      if (hour > 23 || minute > 59) throw badRequest('时间写成 0 到 23 点、0 到 59 分')
      time = `${pad(hour)}:${pad(minute)}`
    } else if (dtstartLine) {
      const dtTime = /T(\d{2})(\d{2})\d{2}Z?$/i.exec(dtstartLine)
      if (!dtTime) throw badRequest('规则里缺少时间（如 BYHOUR=9;BYMINUTE=0 或 09:00）')
      time = normalizeTime(`${dtTime[1]}:${dtTime[2]}`)
    } else {
      const fallback = /(\d{1,2}:\d{2}(?::\d{2})?)/.exec(text)
      if (!fallback) throw badRequest('规则里缺少时间（如 BYHOUR=9;BYMINUTE=0 或 09:00）')
      time = normalizeTime(fallback[1]!)
    }
    const [hh, mm] = time.split(':').map(Number)
    if (freq === 'MONTHLY') {
      if (parts.BYDAY) throw badRequest('不支持的重复规则参数：BYDAY=' + parts.BYDAY)
      let monthDays: number[]
      if (parts.BYMONTHDAY) {
        monthDays = parseMonthDays(parts.BYMONTHDAY)
      } else if (dtstartLine) {
        const dtDay = /:(\d{4})(\d{2})(\d{2})T/i.exec(dtstartLine)
        if (!dtDay) throw badRequest('每月重复缺少日期（BYMONTHDAY）')
        monthDays = [Number(dtDay[3])]
      } else {
        throw badRequest('每月重复缺少日期（BYMONTHDAY）')
      }
      const rruleParts = [
        'FREQ=MONTHLY',
        ...(interval > 1 ? [`INTERVAL=${interval}`] : []),
        `BYMONTHDAY=${monthDays.join(',')}`,
        `BYHOUR=${hh}`,
        `BYMINUTE=${mm}`,
      ]
      return {
        time, freq: 'MONTHLY', interval, monthDays,
        ...(timeZone ? { timeZone } : {}),
        ...(dtstartLine ? { dtstart: dtstartLine } : {}),
        rule: rruleParts.join(';'),
      }
    }
    if (parts.BYMONTHDAY) throw badRequest('不支持的重复规则参数：BYMONTHDAY=' + parts.BYMONTHDAY)
    if (freq === 'DAILY' && !parts.BYDAY) {
      if (interval === 1) {
        return {
          time, freq: 'DAILY', interval: 1,
          ...(timeZone ? { timeZone } : {}),
          ...(dtstartLine ? { dtstart: dtstartLine } : {}),
          rule: `daily ${time}`,
        }
      }
      return {
        time, freq: 'DAILY', interval,
        ...(timeZone ? { timeZone } : {}),
        ...(dtstartLine ? { dtstart: dtstartLine } : {}),
        rule: `FREQ=DAILY;INTERVAL=${interval};BYHOUR=${hh};BYMINUTE=${mm}`,
      }
    }
    const byday = (parts.BYDAY ?? '').split(/[\s,，、/]+/).map((t) => t.trim().toUpperCase()).filter(Boolean)
    if (!byday.length) {
      if (freq === 'WEEKLY' && (interval > 1 || dtstartLine)) {
        return {
          time, freq: 'WEEKLY', interval,
          ...(timeZone ? { timeZone } : {}),
          ...(dtstartLine ? { dtstart: dtstartLine } : {}),
          rule: `FREQ=WEEKLY;INTERVAL=${interval};BYHOUR=${hh};BYMINUTE=${mm}`,
        }
      }
      throw badRequest(`每周重复缺少星期（BYDAY）：「${text}」`)
    }
    const nums: number[] = []
    for (const token of byday) {
      if (token in WEEK_MAP) nums.push(WEEK_MAP[token]!)
      else throw badRequest(`看不懂这个重复星期：「${token}」`)
    }
    const weekdays = [...new Set(nums)].sort((a, b) => a - b)
    if (interval > 1) {
      const rruleDays = weekdays.map((d) => RRULE_DAYS[d - 1]).join(',')
      return {
        time, freq, interval, weekdays,
        ...(timeZone ? { timeZone } : {}),
        ...(dtstartLine ? { dtstart: dtstartLine } : {}),
        rule: `FREQ=${freq};INTERVAL=${interval};BYDAY=${rruleDays};BYHOUR=${hh};BYMINUTE=${mm}`,
      }
    }
    const start = { ...(timeZone ? { timeZone } : {}), ...(dtstartLine ? { dtstart: dtstartLine } : {}) }
    if (weekdays.length === 7) return { time, freq: 'DAILY', interval: 1, ...start, rule: `daily ${time}` }
    return { time, freq: 'WEEKLY', interval: 1, weekdays, ...start, rule: `weekly ${weekdays.join(',')} ${time}` }
  }
  const timeMatch = /(\d{1,2}:\d{2}(?::\d{2})?)/.exec(text)
  if (!timeMatch) throw badRequest('规则里缺少时间（如 09:00）')
  const time = normalizeTime(timeMatch[1]!)
  const [hh, mm] = time.split(':').map(Number)
  const head = text.slice(0, timeMatch.index).trim()
  const tail = text.slice(timeMatch.index + timeMatch[0].length).trim()
  const spec = [head, tail].filter(Boolean).join(' ').trim()
  if (!spec || /^(?:daily|everyday|每天|每日)$/i.test(spec)) {
    return { time, freq: 'DAILY', interval: 1, rule: `daily ${time}` }
  }
  const everyDays = /^(?:every\s+(\d+)\s*days?|每\s*(\d+)\s*天)$/i.exec(spec)
  if (everyDays) {
    const interval = Number(everyDays[1] ?? everyDays[2])
    if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
      throw badRequest(`不支持的间隔天数：「${text}」`)
    }
    if (interval === 1) return { time, freq: 'DAILY', interval: 1, rule: `daily ${time}` }
    return { time, freq: 'DAILY', interval, rule: `FREQ=DAILY;INTERVAL=${interval};BYHOUR=${hh};BYMINUTE=${mm}` }
  }
  const everyWeeks = /^(?:every\s+(\d+)\s*weeks?|每\s*(\d+)\s*周)(?:\s+(.+))?$/i.exec(spec)
  if (everyWeeks) {
    const interval = Number(everyWeeks[1] ?? everyWeeks[2])
    if (!Number.isInteger(interval) || interval < 1 || interval > 52) {
      throw badRequest(`不支持的间隔周数：「${text}」`)
    }
    const restDays = (everyWeeks[3] ?? '').trim()
    let weekdays: number[] | undefined
    if (restDays) {
      const cleaned = restDays.replace(/^(?:on|周)\s*/i, '').replace(/周/g, '')
      const tokens = cleaned.split(/[\s,，、/]+/).map((t) => t.trim().toUpperCase()).filter(Boolean)
      const nums: number[] = []
      for (const token of tokens) {
        if (token in WEEK_MAP) nums.push(WEEK_MAP[token]!)
        else if (/^[一二三四五六日天]+$/.test(token)) {
          for (const ch of token) nums.push(WEEK_MAP[ch]!)
        } else {
          throw badRequest(`看不懂这个重复星期：「${token}」`)
        }
      }
      weekdays = [...new Set(nums)].sort((a, b) => a - b)
    }
    if (interval === 1 && weekdays?.length) {
      if (weekdays.length === 7) return { time, freq: 'DAILY', interval: 1, rule: `daily ${time}` }
      return { time, freq: 'WEEKLY', interval: 1, weekdays, rule: `weekly ${weekdays.join(',')} ${time}` }
    }
    const bydayPart = weekdays?.length ? `;BYDAY=${weekdays.map((d) => RRULE_DAYS[d - 1]).join(',')}` : ''
    return {
      time, freq: 'WEEKLY', interval, ...(weekdays?.length ? { weekdays } : {}),
      rule: `FREQ=WEEKLY;INTERVAL=${interval}${bydayPart};BYHOUR=${hh};BYMINUTE=${mm}`,
    }
  }
  const monthlySpec = /^(?:(?:every\s+(\d+)\s*months?|每\s*(\d+)\s*个?月)|(?:monthly|每月))\s*(.+)$/i.exec(spec)
  if (monthlySpec) {
    const interval = monthlySpec[1] || monthlySpec[2] ? Number(monthlySpec[1] ?? monthlySpec[2]) : 1
    if (!Number.isInteger(interval) || interval < 1 || interval > 12) {
      throw badRequest(`不支持的间隔月数：「${text}」`)
    }
    const monthDays = parseMonthDays(monthlySpec[3]!)
    const rruleParts = [
      'FREQ=MONTHLY',
      ...(interval > 1 ? [`INTERVAL=${interval}`] : []),
      `BYMONTHDAY=${monthDays.join(',')}`,
      `BYHOUR=${hh}`,
      `BYMINUTE=${mm}`,
    ]
    return { time, freq: 'MONTHLY', interval, monthDays, rule: rruleParts.join(';') }
  }
  if (/^(?:weekdays?|工作日|周一[到至-]周五)$/i.test(spec)) {
    return { time, freq: 'WEEKLY', interval: 1, weekdays: [1, 2, 3, 4, 5], rule: `weekly 1,2,3,4,5 ${time}` }
  }
  if (/^(?:weekends?|周末)$/i.test(spec)) {
    return { time, freq: 'WEEKLY', interval: 1, weekdays: [6, 7], rule: `weekly 6,7 ${time}` }
  }
  const byday = /BYDAY=([A-Z,]+)/i.exec(spec)
  const daySource = byday
    ? byday[1]!
    : spec.replace(/^(?:weekly|每周|周)\s*/i, '').replace(/周/g, '')
  const tokens = daySource.split(/[\s,，、/]+/).map((t) => t.trim().toUpperCase()).filter(Boolean)
  const nums: number[] = []
  for (const token of tokens) {
    if (token in WEEK_MAP) {
      nums.push(WEEK_MAP[token]!)
    } else if (/^[一二三四五六日天]+$/.test(token)) {
      for (const ch of token) nums.push(WEEK_MAP[ch]!)
    } else {
      throw badRequest(`看不懂这个重复规则：「${text}」`)
    }
  }
  const weekdays = [...new Set(nums)].sort((a, b) => a - b)
  if (!weekdays.length) throw badRequest(`看不懂这个重复规则：「${text}」`)
  if (weekdays.length === 7) return { time, freq: 'DAILY', interval: 1, rule: `daily ${time}` }
  return { time, freq: 'WEEKLY', interval: 1, weekdays, rule: `weekly ${weekdays.join(',')} ${time}` }
}

function calendarRule(weekdays?: number[]) {
  return weekdays?.length ? 'FREQ=WEEKLY;BYDAY=' + weekdays.map(d => RRULE_DAYS[d - 1]).join(',') : 'FREQ=DAILY'
}

function buildRoutineTiming(parsed: ParsedRoutineRule, timeZone: string, now = new Date()): ScheduleTiming {
  const tz = parsed.timeZone || timeZone
  const clock = parsed.time + ':00'
  const interval = parsed.interval ?? 1
  const anchorDay = now.toLocaleDateString('sv-SE', { timeZone: tz }).replace(/-/g, '')
  // Native daily/weekly schedules have no start date and would fire before a future DTSTART.
  if (parsed.dtstart && /^(daily|weekly) /.test(parsed.rule) && parsed.dtstart.split(':').at(-1)!.slice(0, 8) > anchorDay) {
    const [hour, minute] = parsed.time.split(':').map(Number)
    return { kind: 'rrule', rrule: `${parsed.dtstart}\nRRULE:${calendarRule(parsed.weekdays)};BYHOUR=${hour};BYMINUTE=${minute}` }
  }
  if ((!parsed.freq || parsed.freq === 'DAILY') && interval === 1 && !parsed.weekdays?.length && !parsed.monthDays?.length) {
    return { kind: 'daily', daily: { time: clock, time_zone: tz } }
  }
  if ((!parsed.freq || parsed.freq === 'WEEKLY') && interval === 1 && parsed.weekdays?.length && !parsed.monthDays?.length) {
    return { kind: 'weekly', weekly: { time: clock, time_zone: tz, weekdays: parsed.weekdays } }
  }
  const [hh, mm] = parsed.time.split(':')
  const dtstart = parsed.dtstart ?? (tz === 'UTC' ? `DTSTART:${anchorDay}T${hh}${mm}00Z` : `DTSTART;TZID=${tz}:${anchorDay}T${hh}${mm}00`)
  const rruleLine = parsed.rule.startsWith('RRULE:') ? parsed.rule : `RRULE:${parsed.rule}`
  return { kind: 'rrule', rrule: `${dtstart}\n${rruleLine}` }
}

function taskTimeZoneOf(task: ScheduleCatalogEntry, fallback: string): string {
  if ((task.kind === 'daily' || task.kind === 'weekly' || task.kind === 'cron') && task.timeZone) {
    return task.timeZone
  }
  if (task.kind === 'rrule') {
    const m = /^DTSTART;TZID=([^:;]+):/im.exec(task.rrule)
    if (m) return m[1]!.trim()
    if (/^DTSTART:\d{8}T\d{6}Z$/im.test(task.rrule)) return 'UTC'
  }
  return fallback
}

function updateRRuleTime(rawRRule: string, newTime: string): string {
  const [hhStr, mmStr] = newTime.split(':')
  const hh = Number(hhStr), mm = Number(mmStr)
  const lines = rawRRule.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let updatedDtstart = false
  let updatedRRule = false
  const out = lines.map((l) => {
    if (/^DTSTART/i.test(l)) {
      updatedDtstart = true
      return l.replace(/T\d{6}(Z?)$/i, `T${hhStr}${mmStr}00$1`)
    }
    if (/^(?:RRULE:)?.*FREQ=/i.test(l)) {
      updatedRRule = true
      const prefix = /^RRULE:/i.test(l) ? 'RRULE:' : ''
      const segments = l.replace(/^RRULE:/i, '').split(';').filter(Boolean)
      let hasHour = false, hasMinute = false
      const mapped = segments.map((seg) => {
        const eq = seg.indexOf('=')
        if (eq <= 0) return seg
        const key = seg.slice(0, eq).trim().toUpperCase()
        if (key === 'BYHOUR') { hasHour = true; return `BYHOUR=${hh}` }
        if (key === 'BYMINUTE') { hasMinute = true; return `BYMINUTE=${mm}` }
        return seg
      })
      if (hasHour && !hasMinute) mapped.push(`BYMINUTE=${mm}`)
      return prefix + mapped.join(';')
    }
    return l
  })
  if (!updatedDtstart && !updatedRRule) throw badRequest('无法在该规则上单独修改时间，请提交完整 rule')
  return out.join('\n')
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
      // Her own tools write RRULE, a one-time reminder as COUNT=1. Support both multi-line
      // (`DTSTART:...\nRRULE:...`) and single-line (`RRULE:...` / `FREQ=...`) inputs safely.
      const rawLines = (task.rrule ?? '').split(/\r?\n/).map((part) => part.trim()).filter(Boolean)
      const rruleLine = rawLines.find((part) => /^RRULE:/i.test(part)) ?? rawLines.find((part) => /FREQ=/i.test(part))
      if (!rruleLine) return { words: '重复' }
      const parts: Record<string, string> = {}
      for (const segment of rruleLine.replace(/^RRULE:/i, '').split(';')) {
        const eq = segment.indexOf('=')
        if (eq <= 0) continue
        parts[segment.slice(0, eq).trim().toUpperCase()] = segment.slice(eq + 1).trim()
      }
      const { FREQ, INTERVAL = '1', BYDAY, BYMONTHDAY, BYHOUR: _h, BYMINUTE: _m, BYSECOND: _s, ...more } = parts
      const n = Number(INTERVAL)
      if (more.COUNT === '1') return undefined
      if (!Number.isInteger(n) || n <= 0) return { words: '重复' }
      if (Object.keys(more).length) return { words: '重复' }
      if (FREQ === 'DAILY' && !BYDAY && !BYMONTHDAY) return { words: each(n, '天'), days: n }
      if (FREQ === 'WEEKLY' && !BYDAY && !BYMONTHDAY) return { words: each(n, '周'), days: 7 * n }
      if (FREQ === 'WEEKLY' && BYDAY && !BYMONTHDAY) {
        const tokens = BYDAY.split(',').map((token) => token.trim().toUpperCase()).filter(Boolean)
        if (!tokens.length || tokens.some((token) => !RRULE_DAYS.includes(token))) return { words: '重复' }
        const weekdays = tokens.map((day) => RRULE_DAYS.indexOf(day) + 1)
        if (n === 1) return { words: weekly(weekdays), days: 1, weekdays }
        return { words: `${each(n, '周')}（${weekly(weekdays)}）` }
      }
      if (FREQ === 'MONTHLY' && BYMONTHDAY && !BYDAY) {
        const days = BYMONTHDAY.split(',').map((t) => Number(t.trim())).filter((d) => Number.isInteger(d) && d !== 0 && d >= -31 && d <= 31)
        if (!days.length) return { words: '重复' }
        const labels = days.map((d) => (d === -1 ? '月末' : d > 0 ? `${d}日` : `倒数第${-d}天`)).join('、')
        return { words: `${each(n, '月')} ${labels}` }
      }
      return { words: '重复' }
    }
  }
}

/** A schedule's weekday and wall clock belong to its own time zone, including across DST. */
function times(task: ScheduleCatalogEntry, repeat: Repeat | undefined, to: number): string[] {
  const found: string[] = []
  let parsed = task.kind === 'rrule' && repeat ? RRule.parse(task.rrule) : undefined
  if ((task.kind === 'weekly' || task.kind === 'daily') && task.timeZone && task.time) {
    const day = new Date(task.scheduledAt).toLocaleDateString('sv-SE', { timeZone: task.timeZone }).replace(/-/g, '')
    const clock = task.time.replace(/:/g, '').padEnd(6, '0')
    parsed = RRule.parse(`DTSTART;TZID=${task.timeZone}:${day}T${clock}\nRRULE:${calendarRule(repeat?.weekdays)}`)
  }
  for (let at = new Date(task.scheduledAt); Number.isFinite(at.getTime()) && at.getTime() < to && found.length < 400;) {
    if (parsed?.kind === 'accepted') {
      found.push(at.toISOString())
      const next = parsed.rule.next(at.getTime())
      if (!next) break
      at = new Date(next)
      continue
    }
    if (!repeat?.weekdays || repeat.weekdays.includes((at.getDay() + 6) % 7 + 1)) found.push(at.toISOString())
    const prev = at.getTime()
    if (repeat?.ms && repeat.ms > 0) {
      // The first of them on or after the next midnight.
      const wait = new Date(at).setHours(24, 0, 0, 0) - prev
      at = new Date(prev + Math.max(1, Math.ceil(wait / repeat.ms)) * repeat.ms)
    } else if (repeat?.days && repeat.days > 0) {
      at = new Date(at)
      at.setDate(at.getDate() + repeat.days)
    } else break
    if (at.getTime() <= prev) break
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
  const invalidateCalendar = () => {
    gatheredCache.clear()
    host.invalidateLiving?.()
  }
  // Backward-compatible calendar.json: marks, routine ids, daily plans, tracked reminders, and applied background events.
  const rawBook = host.load<Partial<CalendarBook>>('calendar.json', {})
  const book: CalendarBook = {
    marks: Array.isArray(rawBook.marks) ? rawBook.marks : [],
    routines: Array.isArray(rawBook.routines) ? rawBook.routines : [],
    routineMeta: rawBook.routineMeta && typeof rawBook.routineMeta === 'object' ? { ...rawBook.routineMeta } : {},
    daily: Array.isArray(rawBook.daily) ? rawBook.daily : [],
    reminders: Array.isArray(rawBook.reminders) ? rawBook.reminders : [],
    cycles: Array.isArray(rawBook.cycles)
      ? rawBook.cycles.map((entry) => ({
          ...entry,
          purpose: inferCyclePurpose((entry as Partial<CycleTracker>).purpose, entry.title),
        }))
      : [],
    appliedEvents: Array.isArray(rawBook.appliedEvents) ? rawBook.appliedEvents : [],
    ...(rawBook.partialEvents && typeof rawBook.partialEvents === 'object' ? { partialEvents: { ...rawBook.partialEvents } } : {}),
    ...(rawBook.pendingBatches && typeof rawBook.pendingBatches === 'object' ? { pendingBatches: { ...rawBook.pendingBatches } } : {}),
  }
  const cycleByIdInit = new Map(book.cycles.map((c) => [c.id, c]))
  for (const rem of book.reminders) {
    const linked = rem.cycleId
      ? cycleByIdInit.get(rem.cycleId)
      : book.cycles.find((c) => c.reminderId === rem.id)
    if (!linked) continue
    if (!rem.cycleId) rem.cycleId = linked.id
    if (!rem.purpose) rem.purpose = linked.purpose
    if (!rem.predictedFor && linked.reminderId === rem.id && linked.nextPredicted) rem.predictedFor = linked.nextPredicted
    if (!rem.noteCode) rem.noteCode = rem.cycleRole === 'followup' ? 'cycle_followup' : 'cycle_advance'
  }
  const pruneHistory = () => {
    const cutoffMs = Date.now() - HISTORY_KEEP_DAYS * DAY
    const cutoffDay = dayKey(new Date(cutoffMs))
    book.daily = book.daily.filter((entry) => !entry.done || entry.day >= cutoffDay)
    book.reminders = book.reminders.filter((entry) => {
      const atMs = Date.parse(entry.until ?? entry.at)
      const fireMs = Date.parse(entry.fireAt)
      return !Number.isFinite(atMs) || atMs >= cutoffMs || (Number.isFinite(fireMs) && fireMs >= cutoffMs)
    })
  }
  const keep = () => {
    pruneHistory()
    host.save('calendar.json', book)
  }
  const applyingEvents = new Set<string>()

  const directory = (): People => host.load<People>('people.json', {
    people: [{ id: OWNER_ID, name: '', proactive: true, accounts: {} }],
    groups: [],
  })
  const ownerNameOf = (dir: People) => (
    dir.people.find((p) => p.id === OWNER_ID)?.name.trim()
    || host.ctx.get?.('kin')?.nameOf?.(OWNER_ID)?.trim()
    || DEFAULT_OWNER_NAME
  )
  const labelOf = (recipient?: string, forModel = false, dir?: People): string => {
    if (!recipient || recipient === 'own') return forModel ? '自己' : 'Kin'
    const peopleDir = dir ?? directory()
    if (recipient === OWNER_ID) return ownerNameOf(peopleDir)
    const found = [...peopleDir.people, ...peopleDir.groups].find((entry) => entry.id === recipient)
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
    if (lower === 'owner' || raw === OWNER_ID) return OWNER_ID
    const dir = directory()
    const all = [...dir.people, ...dir.groups]
    const byId = all.find((entry) => entry.id === raw)
    if (byId) return byId.id
    const byName = all.find((entry) => entry.name.trim() && entry.name.trim() === raw)
    if (byName) return byName.id
    const byNick = dir.people.find((person) => person.nicknames?.some((nick) => nick.trim() === raw))
    if (byNick) return byNick.id
    throw new Error(`找不到提醒对象「${raw}」`)
  }

  const skips = new Map<string, NodeJS.Timeout>()
  host.ctx.effect?.(() => () => { for (const timer of skips.values()) clearTimeout(timer) }, 'calendar skips')
  function armSkip(id: string) {
    clearTimeout(skips.get(id))
    skips.delete(id)
    const at = book.routineMeta?.[id]?.skipOccurrenceAt
    if (!at) return
    const wait = Date.parse(at) + 65_000 - Date.now()
    skips.set(id, setTimeout(() => {
      void align(() => [id]).catch(error => host.log('calendar: resume skipped routine: ' + String(error)))
    }, Math.min(Math.max(wait, 1), 2_147_483_647)).unref())
  }

  let resting: Promise<void> = Promise.resolve()
  /**
   * Kin-owned schedules brought in line with the owner's freeze, one change at a time. Each reads the freeze when
   * its turn comes, not when it was asked: a thaw that follows a freeze closely is what holds.
   */
  const align = (ids: () => readonly string[]) => (resting = resting.catch(() => {}).then(async () => {
    const schedule = host.ctx.get('schedule')
    if (!schedule) return
    const frozen = host.heartbeat.frozen
    const catalog = await schedule.catalog().catch(() => null)
    const byId = catalog ? new Map(catalog.map((task) => [String(task.id), task])) : null
    let changed = false
    const retirePastDue = async (id: string) => {
      try { await deleteSchedule(id) }
      catch (error) {
        host.log('calendar: past-due schedule not deleted on thaw: ' + (error as Error).message)
        return
      }
      for (const entry of [...book.daily, ...book.marks]) {
        if (entry.scheduleId === id) {
          entry.scheduleId = undefined
          changed = true
        }
      }
      for (const entry of book.reminders) {
        if (entry.scheduleId === id) {
          entry.scheduleId = undefined
          changed = true
        }
      }
    }
    for (const id of [...new Set(ids())]) {
      const existing = byId?.get(id)
      if (byId && (!existing || existing.status === 'ended')) continue
      if (!frozen && existing?.kind === 'at' && Date.parse(existing.scheduledAt) <= Date.now()) {
        await retirePastDue(id)
        continue
      }
      const routine = ours(id)
      if (routine) {
        const meta = book.routineMeta?.[id]
        if (meta?.skipOccurrenceAt) {
          if (Date.parse(meta.skipOccurrenceAt) + 65_000 > Date.now()) {
            armSkip(id)
            if (existing?.status === 'active') {
              const paused = await schedule.edit({ id: existing.id, action: 'update', patch: { active: false } })
              if ('code' in paused) throw Error(paused.code)
            }
            continue
          }
          delete meta.skipOccurrenceAt
          armSkip(id)
          meta.pausedByFreeze = true
          changed = true
        }
        // Only thaw routines we actually paused. A pre-existing pause belongs to the user.
        if (frozen ? existing?.status !== 'active' : !book.routineMeta?.[id]?.pausedByFreeze) continue
      }
      try {
        const result = await schedule.edit({ id: id as ScheduleCatalogEntry['id'], action: 'update', patch: { active: !frozen } })
        if (result && 'code' in result) throw new Error(result.code)
        if (routine) {
          const meta = (book.routineMeta ??= {})[id] ??= {}
          meta.pausedByFreeze = frozen
          changed = true
        }
      } catch (error) {
        const err = error as Error & { code?: string }
        if (!frozen && (err.code === 'not_future' || /not_future|in the past|must be in the future/i.test(err.message))) {
          await retirePastDue(id)
        } else {
          host.log(`calendar: a schedule was not ${frozen ? 'rested' : 'resumed'}: ${err.message}`)
        }
      }
    }
    if (changed) {
      keep()
      invalidateCalendar()
    }
  }))
  const managedScheduleIds = () => [
    ...book.routines,
    ...book.marks.flatMap(m => m.scheduleId ? [m.scheduleId] : []),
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

  async function deleteSchedule(id?: string) {
    if (!id) return
    try {
      const schedule = scheduler()
      const result = await schedule.edit({ id: id as ScheduleCatalogEntry['id'], action: 'delete' })
      if (result && 'code' in result) {
        if (result.code === 'schedule_not_found') return
        throw new Error(result.code)
      }
      if (result && 'deleted' in result && result.deleted) return
      if ((await schedule.catalog()).some(task => task.id === id)) throw new Error('未确认删除')
    } catch (error) {
      if ((error as { code?: string }).code === 'schedule_not_found') return
      throw new Error('取消原定时提醒失败：' + (error as Error).message)
    }
  }

  async function saveTimedTask(id: string | undefined, patch: ScheduleCreateRequest, active?: boolean) {
    const schedule = scheduler()
    if (id) {
      const updatePatch = active === undefined ? patch : { ...patch, active }
      const result = await schedule.edit({ id: id as ScheduleCatalogEntry['id'], action: 'update', patch: updatePatch })
      if ('deleted' in result) throw new Error('原定时提醒已删除')
      if (!('code' in result)) return result
      if (result.code !== 'schedule_not_found') throw new Error('更新定时提醒失败：' + result.code)
    }
    return schedule.create(patch)
  }

  async function disarm(entry: DailyPlan | CalendarReminder) {
    if (!entry.scheduleId) return
    await deleteSchedule(entry.scheduleId)
    delete entry.scheduleId
    keep()
    invalidateCalendar()
  }

  /**
   * What the owner writes on her calendar is the owner telling her: it joins her memory as the owner's words now,
   * so she can think ahead of the day (a word the evening before, asking how it went) instead of first hearing of
   * it when the time comes.
   */
  async function remember(text: string) {
    try {
      const { sessionId } = await host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })
      const scope = host.ctx.get('kin')!.scopeOf(sessionId)
      await mind.call('ingest', {
        id: 'calendar:' + crypto.randomUUID(), text, at: new Date().toISOString(),
        session: sessionId, speaker_person_id: scope.recipient_person_id, ...scope,
      })
    } catch (error) {
      host.log('calendar: saved but not remembered: ' + (error as Error).message)
      return false
    }
    host.heartbeat.nudge()
    return true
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
    const [removed] = book.marks.splice(index, 1)
    if (removed.scheduleId) void deleteSchedule(removed.scheduleId).catch(error => host.log('calendar: unmark: ' + String(error)))
    keep()
    invalidateCalendar()
    return true
  }

  async function armMark(entry: Mark, minutes?: number | null, recipient?: string) {
    const lead = minutes === undefined ? entry.remindBeforeMinutes : normalizeLeadMinutes(minutes ?? undefined)
    const who = recipient === undefined ? entry.recipient : resolveRecipient({ recipient }, OWNER_ID)
    if (lead && Date.parse(entry.from + 'T09:00:00') > Date.now()) {
      const plan: DailyPlan = { ...entry, day: entry.from, time: '09:00', recipient: who ?? OWNER_ID, remindBeforeMinutes: lead }
      await armDailySchedule(plan, true)
      entry.scheduleId = plan.scheduleId
    } else if (entry.scheduleId) {
      await deleteSchedule(entry.scheduleId)
      delete entry.scheduleId
    }
    entry.remindBeforeMinutes = lead
    entry.recipient = who
  }

  async function armDailySchedule(entry: DailyPlan, mark = false): Promise<void> {
    if (!entry.time || entry.done) return
    const schedule = host.ctx.get('schedule')
    if (!schedule && !entry.scheduleId) return
    const eventDate = new Date(`${entry.day}T${entry.time}:00`)
    const now = Date.now()
    if (eventDate.getTime() <= now + 1_000) {
      if (entry.scheduleId) throw new Error('提醒时间要在未来')
      return
    }
    const desiredFire = eventDate.getTime() - (entry.remindBeforeMinutes ?? 0) * 60_000
    const fireMs = desiredFire > now + 1_000 ? desiredFire : Math.min(eventDate.getTime(), now + 5_000)
    const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
    const recipient = entry.recipient ?? 'own'
    const leadNote = entry.remindBeforeMinutes
      ? `（提前 ${entry.remindBeforeMinutes} 分钟提醒，原定 ${entry.day} ${entry.time}）`
      : `（${entry.day} ${entry.time}）`
    const whoNote = recipient === 'own'
      ? '这是你自己的对话，不是谁发来的消息；在这里说的话不会发给任何人，想告诉谁用 kin_tell。'
      : `这件事的对象是「${labelOf(recipient, true)}」（${recipient}）。这是你自己的对话，在这里直接说话不会发给任何人；需要联系或提醒对方时，请核对对象后用 kin_tell（to 填 "${recipient}"），别发错人。`
    const prompt = mark ? `日程上记着的日子快到了${leadNote}：「${entry.text}」。${whoNote}`
      : `你日程上的今日打算快到时间了${leadNote}：「${entry.text}」（编号 ${entry.id}）。${whoNote}做完后可以用 kin_daily_plan 把它勾选完成（action: "done", id: "${entry.id}"）。`
    const task = await saveTimedTask(entry.scheduleId, {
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
    if (nextDone) {
      await deleteSchedule(entry.scheduleId)
      entry.scheduleId = undefined
      entry.done = true
      entry.doneAt = new Date().toISOString()
    } else {
      const staged: DailyPlan = { ...entry, done: false, doneAt: undefined }
      if (staged.time && !staged.scheduleId) await armDailySchedule(staged)
      entry.done = false
      entry.doneAt = undefined
      entry.scheduleId = staged.scheduleId
    }
    keep()
    invalidateCalendar()
    return entry
  }

  async function removeDaily(id: string): Promise<boolean> {
    const index = book.daily.findIndex((item) => item.id === id)
    if (index < 0) return false
    const entry = book.daily[index]!
    await deleteSchedule(entry.scheduleId)
    book.daily = book.daily.filter(item => item !== entry)
    keep()
    invalidateCalendar()
    return true
  }

  async function remind(input: {
    until?: string
    at: string
    text: string
    modelInstruction?: string
    target?: 'own' | 'owner'
    recipient?: string
    remindBeforeMinutes?: number
    cycleId?: string
    cycleRole?: 'advance' | 'followup'
    purpose?: CyclePurpose
    predictedFor?: string
    noteCode?: CycleNoteCode
    by: 'kin' | 'owner'
  }, replacing?: CalendarReminder): Promise<CalendarReminder> {
    const text = input.text?.trim() ?? ''
    if (!text) throw new Error('写一句要提醒什么，再选个时间')
    const eventDate = parseAt(input.at)
    if (input.until !== undefined) {
      const until = input.until
      if (typeof until !== 'string' || !isValidCalendarDate(until.slice(0, 10)) ||
          (until.length === 10 ? until < dayKey(eventDate)
            : !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d/.test(until) || parseAt(until) < eventDate))
        throw badRequest('结束时间不能早于提醒时间')
    }
    const now = Date.now()
    if (eventDate.getTime() <= now + 1_000) throw new Error('选一个还没到的时间')
    const lead = normalizeLeadMinutes(input.remindBeforeMinutes)
    const recipient = resolveRecipient({ recipient: input.recipient, target: input.target }, 'own')
    const target: 'own' | 'owner' = recipient === OWNER_ID ? 'owner' : 'own'
    const desiredFire = eventDate.getTime() - (lead ?? 0) * 60_000
    const fireMs = desiredFire > now + 1_000 ? desiredFire : Math.min(eventDate.getTime(), now + 5_000)
    const leadNote = lead ? `（提前 ${lead} 分钟提醒，原定 ${stamp(eventDate.toISOString())}）` : ''
    const extraInstruction = input.modelInstruction?.trim() ? ` ${input.modelInstruction.trim()}` : ''

    let sessionId: string
    let prompt: string
    if (recipient === OWNER_ID) {
      const app = await host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })
      sessionId = app.sessionId
      const ownerLabel = labelOf(OWNER_ID, true)
      prompt = (input.by === 'owner'
        ? `${ownerLabel}在你的日程页上给这个时间留了一句提醒${leadNote}：「${text}」。时间到了，去告诉${ownerLabel}（如果对方最近在微信或飞书且没开桌面页，顺手用 kin_tell，to 填 "${OWNER_ID}" 发过去）。`
        : `你给${ownerLabel}（${OWNER_ID}）定下的提醒到时候了${leadNote}：「${text}」。时间到了，去告诉${ownerLabel}（如果对方最近在微信或飞书且没开桌面页，顺手用 kin_tell，to 填 "${OWNER_ID}" 发过去）。`) + extraInstruction
    } else if (recipient === 'own') {
      const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
      sessionId = own.sessionId
      prompt = `你给自己定的提醒到时候了${leadNote}：「${text}」。这是你自己的对话，不是谁发来的消息；在这里说的话不会发给任何人，想告诉谁用 kin_tell。` + extraInstruction
    } else {
      const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
      sessionId = own.sessionId
      const who = labelOf(recipient, true)
      prompt = `你定下的一条给「${who}」（${recipient}）的提醒到时候了${leadNote}：「${text}」。这是你自己的对话，在这里直接说话不会发给任何人；请核对对象是「${who}」（${recipient}），用 kin_tell（to 填 "${recipient}"）提醒对方，别发错人。` + extraInstruction
    }

    const shouldRest = (recipient !== OWNER_ID || input.by === 'kin') && host.heartbeat.frozen
    const task = await saveTimedTask(replacing?.scheduleId, {
      title: text.slice(0, 120),
      prompt,
      timing: { kind: 'at', at: new Date(fireMs).toISOString() },
      target: { kind: 'session', sessionId: sessionId as SessionId },
    }, !shouldRest)
    const entry: CalendarReminder = {
      id: crypto.randomUUID().slice(0, 8),
      at: eventDate.toISOString(),
      until: input.until,
      fireAt: new Date(fireMs).toISOString(),
      text,
      target,
      recipient,
      ...(lead ? { remindBeforeMinutes: lead } : {}),
      scheduleId: task.id,
      ...(input.cycleId ? { cycleId: input.cycleId } : {}),
      ...(input.cycleRole ? { cycleRole: input.cycleRole } : {}),
      ...(input.purpose ? { purpose: input.purpose } : {}),
      ...(input.predictedFor ? { predictedFor: input.predictedFor } : {}),
      ...(input.noteCode ? { noteCode: input.noteCode } : {}),
      by: input.by,
      createdAt: new Date().toISOString(),
    }
    if (replacing) {
      Object.assign(replacing, entry, { id: replacing.id, createdAt: replacing.createdAt })
      if (!lead) delete replacing.remindBeforeMinutes
    } else book.reminders.push(entry)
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
    const entry = book.reminders[index]!
    await deleteSchedule(entry.scheduleId)
    book.reminders = book.reminders.filter(item => item !== entry)
    keep()
    invalidateCalendar()
    return true
  }

  function applyEstimate(cycle: CycleTracker, today: string): void {
    const est = estimateCycle({
      history: cycle.history,
      priorDays: cycle.priorDays,
      pinnedLeadDays: cycle.pinnedLeadDays,
    })
    cycle.history = est.history
    cycle.estimatedDays = est.estimatedDays
    cycle.stdDays = est.stdDays
    cycle.leadDays = est.leadDays
    cycle.validIntervals = est.validIntervals
    cycle.skippedGaps = est.skippedGaps
    if (est.nextPredicted) {
      cycle.nextPredicted = est.nextPredicted
      cycle.windowStart = est.windowStart
      cycle.windowEnd = est.windowEnd
    } else {
      delete cycle.nextPredicted
      delete cycle.windowStart
      delete cycle.windowEnd
    }
    cycle.state = evaluateCycleState(cycle, today)
  }

  async function syncOneCycle(cycle: CycleTracker, now = new Date()): Promise<boolean> {
    const today = dayKey(now)
    const prevState = cycle.state
    const prevPredicted = cycle.nextPredicted
    applyEstimate(cycle, today)
    let dirty = cycle.state !== prevState || cycle.nextPredicted !== prevPredicted

    const existingRem = cycle.reminderId
      ? book.reminders.find((item) => item.id === cycle.reminderId)
      : undefined

    if (cycle.state === 'paused' || !cycle.nextPredicted) {
      if (existingRem) {
        await unremind(existingRem.id)
        delete cycle.reminderId
        delete cycle.reminderKind
        dirty = true
      }
      return dirty
    }

    const scheduleAvailable = Boolean(host.ctx.get('schedule'))
    const who = labelOf(cycle.recipient, true)
    const nowMs = now.getTime()

    if (cycle.state === 'predicted') {
      const fireDay = addDays(cycle.nextPredicted, -cycle.leadDays)
      const fireAtRaw = `${fireDay}T${cycle.remindTime}`
      const fireDate = parseAt(fireAtRaw)
      const desiredIso = fireDate.toISOString()

      // Keep existing advance reminder if it already targets this exact predicted cycle fire time,
      // carries current structured cycle metadata, and has no leaked internal tool directive.
      const existingClean = Boolean(
        existingRem
        && cycle.reminderKind === 'advance'
        && existingRem.at === desiredIso
        && existingRem.purpose === cycle.purpose
        && existingRem.predictedFor === cycle.nextPredicted
        && existingRem.noteCode === 'cycle_advance'
        && !/kin_cycle\s*\(/i.test(existingRem.text),
      )
      if (existingClean) {
        return dirty
      }
      // If a stale or legacy reminder from a prior state/date exists, cancel it cleanly before re-arming.
      if (existingRem) {
        await unremind(existingRem.id)
        delete cycle.reminderId
        delete cycle.reminderKind
        dirty = true
      }
      // Only arm when the advance reminder time is still in the future (avoid re-firing past pre-reminders).
      if (scheduleAvailable && fireDate.getTime() > nowMs + 1_000) {
        const win = cycle.windowStart && cycle.windowEnd ? `（窗口 ${cycle.windowStart}~${cycle.windowEnd}，约 ${cycle.estimatedDays}±${cycle.stdDays} 天）` : ''
        const noteSuffix = cycle.note ? `。${cycle.note}` : ''
        const text = `周期预告：${cycle.title}预计 ${cycle.nextPredicted} 前后${win}${noteSuffix}`
        const modelInstruction = `实际日期确认后用 kin_cycle(action="log", id="${cycle.id}", date="YYYY-MM-DD") 校准下轮。`
        const created = await remind({
          at: fireAtRaw,
          text,
          modelInstruction,
          recipient: cycle.recipient,
          cycleId: cycle.id,
          cycleRole: 'advance',
          purpose: cycle.purpose,
          predictedFor: cycle.nextPredicted,
          noteCode: 'cycle_advance',
          by: cycle.by,
        })
        cycle.reminderId = created.id
        cycle.reminderKind = 'advance'
        dirty = true
      }
      return dirty
    }

    // state === 'due_unconfirmed': overdue past predicted + grace days with no newly confirmed log.
    // Arm ONE lightweight confirmation follow-up reminder so the cycle never silently drops off,
    // without spamming every day once the follow-up for this overdue cycle has already been scheduled.
    if (
      cycle.reminderKind === 'followup'
      && existingRem
      && existingRem.purpose === cycle.purpose
      && existingRem.predictedFor === cycle.nextPredicted
      && existingRem.noteCode === 'cycle_followup'
      && !/kin_cycle\s*\(/i.test(existingRem.text)
    ) {
      return dirty
    }
    if (existingRem) {
      await unremind(existingRem.id)
      delete cycle.reminderId
      delete cycle.reminderKind
      dirty = true
    }
    if (scheduleAvailable) {
      const todayCandidate = parseAt(`${today}T${cycle.remindTime}`)
      const followupAtRaw = todayCandidate.getTime() > nowMs + 60_000
        ? `${today}T${cycle.remindTime}`
        : `${dayAfter(today)}T${cycle.remindTime}`
      const overdue = Math.max(0, daysBetween(cycle.nextPredicted, today))
      const text = `周期待确认：${cycle.title}原预计 ${cycle.nextPredicted}（已过 ${overdue} 天）尚未确认`
      const modelInstruction = `合适时顺嘴向${who}确认「${cycle.title}」的实际开始日期，确认后用 kin_cycle(action="log", id="${cycle.id}", date="YYYY-MM-DD") 自动校准并排上下轮提醒。`
      const created = await remind({
        at: followupAtRaw,
        text,
        modelInstruction,
        recipient: 'own',
        cycleId: cycle.id,
        cycleRole: 'followup',
        purpose: cycle.purpose,
        predictedFor: cycle.nextPredicted,
        noteCode: 'cycle_followup',
        by: 'kin',
      })
      cycle.reminderId = created.id
      cycle.reminderKind = 'followup'
      dirty = true
    }
    return dirty
  }

  async function syncCycles(now = new Date()): Promise<void> {
    if (!book.cycles.length) return
    let changed = false
    for (const entry of book.cycles) {
      try {
        if (await syncOneCycle(entry, now)) changed = true
      } catch (error) {
        host.log(`calendar: syncCycle(${entry.id}) skipped: ${(error as Error).message}`)
      }
    }
    if (changed) {
      keep()
      invalidateCalendar()
    }
  }

  async function addCycle(input: {
    title: string
    purpose?: CyclePurpose
    recipient?: string
    lastStart?: string
    history?: string[]
    priorDays?: number
    durationDays?: number
    leadDays?: number
    remindTime?: string
    note?: string
    by: 'kin' | 'owner'
  }): Promise<CycleTracker> {
    const title = input.title?.trim() ?? ''
    if (!title) throw new Error('写一句周期事项名称，比如「生理期」「猫驱虫」')
    const purpose = inferCyclePurpose(input.purpose, title)
    const recipient = resolveRecipient({ recipient: input.recipient }, 'own')
    const priorDays = normalizePriorDays(input.priorDays)
    const remindTime = input.remindTime?.trim() ? normalizeTime(input.remindTime) : '09:30'
    const rawDates = [...(input.history ?? []), ...(input.lastStart?.trim() ? [input.lastStart.trim()] : [])]
    for (const d of rawDates) {
      if (!isValidCycleDay(d)) throw new Error(`日期格式不对（${d}），请写成 YYYY-MM-DD`)
    }
    const history = normalizeHistory(rawDates)
    const durationDays = input.durationDays !== undefined && input.durationDays !== null
      ? Math.max(1, Math.min(30, Math.round(Number(input.durationDays))))
      : undefined
    const pinnedLeadDays = input.leadDays !== undefined && input.leadDays !== null
      ? Math.max(0, Math.min(30, Math.round(Number(input.leadDays))))
      : undefined
    const now = new Date()
    const nowIso = now.toISOString()
    const est = estimateCycle({ history, priorDays, pinnedLeadDays })
    const entry: CycleTracker = {
      id: crypto.randomUUID().slice(0, 8),
      title: title.slice(0, 80),
      purpose,
      recipient,
      priorDays,
      ...(durationDays ? { durationDays } : {}),
      history: est.history,
      estimatedDays: est.estimatedDays,
      stdDays: est.stdDays,
      leadDays: est.leadDays,
      ...(pinnedLeadDays !== undefined ? { pinnedLeadDays } : {}),
      remindTime,
      ...(est.nextPredicted ? { nextPredicted: est.nextPredicted, windowStart: est.windowStart, windowEnd: est.windowEnd } : {}),
      state: evaluateCycleState({ state: 'predicted', nextPredicted: est.nextPredicted }, dayKey(now)),
      validIntervals: est.validIntervals,
      skippedGaps: est.skippedGaps,
      ...(input.note?.trim() ? { note: input.note.trim().slice(0, 160) } : {}),
      by: input.by,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    book.cycles.push(entry)
    await syncOneCycle(entry, now).catch((error: Error) => host.log(`calendar: cycle reminder not armed: ${error.message}`))
    keep()
    invalidateCalendar()
    return entry
  }

  function findCycle(idOrTitle: string, recipientHint?: string): CycleTracker | undefined {
    const q = idOrTitle.trim().replace(/^cycle:/, '')
    if (!q) return undefined
    let pool = book.cycles
    if (recipientHint?.trim()) {
      let resolvedRec: string | undefined
      try { resolvedRec = resolveRecipient({ recipient: recipientHint }, 'own') } catch {}
      if (!resolvedRec) return undefined
      pool = book.cycles.filter((c) => c.recipient === resolvedRec)
    }
    const byId = pool.find((c) => c.id === q)
    if (byId) return byId
    return pool.find((c) => c.title === q || c.title.includes(q))
  }

  async function logCycle(idOrTitle: string, date: string, recipientHint?: string): Promise<{
    cycle: CycleTracker
    previousEstimatedDays: number
    previousNextPredicted?: string
  }> {
    const cleanDate = date?.trim() ?? ''
    if (!isValidCycleDay(cleanDate)) throw new Error('日期写成 2026-12-06 这样')
    const entry = findCycle(idOrTitle, recipientHint)
    if (!entry) throw new Error(`找不到周期事项「${idOrTitle}」`)
    const previousEstimatedDays = entry.estimatedDays
    const previousNextPredicted = entry.nextPredicted
    entry.history = normalizeHistory([...entry.history, cleanDate])
    if (entry.state === 'due_unconfirmed') entry.state = 'predicted'
    // Clear any prior advance/followup reminder before recalibrating and arming the next cycle.
    if (entry.reminderId) {
      await unremind(entry.reminderId)
      delete entry.reminderId
      delete entry.reminderKind
    }
    const now = new Date()
    entry.updatedAt = now.toISOString()
    await syncOneCycle(entry, now).catch((error: Error) => host.log(`calendar: cycle log reminder not armed: ${error.message}`))
    keep()
    invalidateCalendar()
    return { cycle: entry, previousEstimatedDays, previousNextPredicted }
  }

  async function unlogCycle(idOrTitle: string, date: string, recipientHint?: string): Promise<{
    reminderUpdated: boolean
    warning?: string
    cycle: CycleTracker
    previousEstimatedDays: number
    previousNextPredicted?: string
  }> {
    const cleanDate = date?.trim() ?? ''
    if (!isValidCycleDay(cleanDate)) throw badRequest('日期写成 2026-12-06 这样')
    const entry = findCycle(idOrTitle, recipientHint)
    if (!entry) throw badRequest(`找不到周期事项「${idOrTitle}」`)
    if (!entry.history.includes(cleanDate)) {
      throw badRequest(`周期「${entry.title}」里没有 ${cleanDate} 这条记录`)
    }
    const previousEstimatedDays = entry.estimatedDays
    const previousNextPredicted = entry.nextPredicted
    if (entry.reminderId) {
      await unremind(entry.reminderId)
      delete entry.reminderId
      delete entry.reminderKind
    }
    entry.history = entry.history.filter((d) => d !== cleanDate)
    if (entry.state === 'due_unconfirmed') entry.state = 'predicted'
    const now = new Date()
    entry.updatedAt = now.toISOString()
    let warning: string | undefined
    try {
      await syncOneCycle(entry, now)
      if (entry.nextPredicted && entry.state !== 'paused' && !host.ctx.get('schedule')) {
        warning = '提醒服务不可用，周期记录已撤销。'
      }
    } catch (error) {
      warning = '周期记录已撤销，提醒同步失败。'
      host.log('calendar: cycle unlog reminder sync failed: ' + (error as Error).message)
    }
    keep()
    invalidateCalendar()
    return { cycle: entry, previousEstimatedDays, previousNextPredicted, reminderUpdated: !warning, warning }
  }

  async function updateCycle(id: string, patch: {
    title?: string
    purpose?: CyclePurpose
    recipient?: string
    priorDays?: number
    durationDays?: number | null
    leadDays?: number | null
    remindTime?: string
    note?: string
    paused?: boolean
  }): Promise<CycleTracker | null> {
    const entry = findCycle(id)
    if (!entry) return null
    if (patch.title !== undefined) {
      const next = patch.title.trim()
      if (!next) throw new Error('周期事项名称不能为空')
      entry.title = next.slice(0, 80)
    }
    if (patch.purpose !== undefined) {
      entry.purpose = inferCyclePurpose(patch.purpose, entry.title)
    }
    if (patch.recipient !== undefined) {
      entry.recipient = resolveRecipient({ recipient: patch.recipient }, entry.recipient)
    }
    if (patch.priorDays !== undefined) entry.priorDays = normalizePriorDays(patch.priorDays)
    if (patch.durationDays !== undefined) {
      if (patch.durationDays === null) delete entry.durationDays
      else entry.durationDays = Math.max(1, Math.min(30, Math.round(Number(patch.durationDays))))
    }
    if (patch.leadDays !== undefined) {
      if (patch.leadDays === null) delete entry.pinnedLeadDays
      else entry.pinnedLeadDays = Math.max(0, Math.min(30, Math.round(Number(patch.leadDays))))
    }
    if (patch.remindTime !== undefined) entry.remindTime = normalizeTime(patch.remindTime)
    if (patch.note !== undefined) {
      const clean = patch.note.trim()
      if (clean) entry.note = clean.slice(0, 160)
      else delete entry.note
    }
    if (patch.paused !== undefined) {
      entry.state = patch.paused ? 'paused' : 'predicted'
    }
    const now = new Date()
    entry.updatedAt = now.toISOString()
    if (entry.reminderId) {
      await unremind(entry.reminderId)
      delete entry.reminderId
      delete entry.reminderKind
    }
    await syncOneCycle(entry, now).catch((error: Error) => host.log(`calendar: cycle update reminder not armed: ${error.message}`))
    keep()
    invalidateCalendar()
    return entry
  }

  async function removeCycle(id: string): Promise<boolean> {
    const cleanId = id.trim().replace(/^cycle:/, '')
    const index = book.cycles.findIndex((item) => item.id === cleanId)
    if (index < 0) return false
    const [removed] = book.cycles.splice(index, 1)
    if (removed?.reminderId) await unremind(removed.reminderId)
    keep()
    invalidateCalendar()
    return true
  }

  function routinePrompt(what: string, when: string, recipient: string): string {
    const clean = what.trim()
    if (recipient === 'own') {
      return `你给自己定下的打算到时候了（${when}）：「${clean}」。这是你自己的对话，不是谁发来的消息；这一轮是你自己的，`
        + '在这里说的话不会发给任何人，想告诉谁，用 kin_tell。这个打算不想要了，可以用 kin_routine 去掉。'
    }
    const who = labelOf(recipient, true)
    return `一项给「${who}」（${recipient}）的例行提醒到时候了（${when}）：「${clean}」。这是你自己的对话，在这里直接说话不会发给任何人；`
      + `需要提醒对方时请核对对象后用 kin_tell（to 填 "${recipient}"），别发错人。`
  }

  function routineTimeOf(task: ScheduleCatalogEntry): string {
    if ((task.kind === 'daily' || task.kind === 'weekly') && typeof task.time === 'string') {
      const m = /^(\d{2}:\d{2})/.exec(task.time)
      if (m) return m[1]!
    }
    const d = new Date(task.scheduledAt)
    if (task.kind === 'rrule' && Number.isFinite(d.getTime())) {
      return d.toLocaleTimeString('en-GB', { timeZone: taskTimeZoneOf(task, Intl.DateTimeFormat().resolvedOptions().timeZone),
        hour: '2-digit', minute: '2-digit' })
    }
    return Number.isFinite(d.getTime()) ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '09:00'
  }

  function formatRoutine(task: ScheduleCatalogEntry, peopleDir: People): RoutineView {
    const hhmm = routineTimeOf(task)
    const meta = book.routineMeta?.[task.id]
    const repeat = repeatOf(task)
    const rule = meta?.rule ?? (
      task.kind === 'daily' ? `daily ${hhmm}`
        : task.kind === 'weekly' ? `weekly ${task.weekdays.join(',')} ${hhmm}`
          : task.kind === 'rrule' ? task.rrule
            : task.kind === 'cron' ? task.expression
              : task.kind === 'every' ? `every ${task.everySeconds}s`
                : `daily ${hhmm}`
    )
    const recipient = meta?.recipient ?? 'own'
    const nextMs = Date.parse(task.scheduledAt)
    const skippedAt = meta?.skipOccurrenceAt ? Date.parse(meta.skipOccurrenceAt) : undefined
    const ruleTiming = task.kind === 'rrule' && skippedAt !== undefined ? RRule.parse(task.rrule) : undefined
    const effectiveNextAt = skippedAt === undefined ? nextMs
      : ruleTiming?.kind === 'accepted' ? Date.parse(ruleTiming.rule.next(skippedAt) ?? '')
      : Date.parse(times(task, repeat, skippedAt + 9 * DAY).find(at => Date.parse(at) > skippedAt) ?? '')
    const label = task.kind === 'every'
      ? (repeat?.words ?? `每 ${Math.round(task.everySeconds / 60)} 分钟`)
      : `${repeat?.words ?? '重复'} ${hhmm}`
    return {
      id: task.id,
      title: task.title,
      rule,
      label,
      active: task.status === 'active',
      desiredActive: task.status === 'active' || !!meta?.pausedByFreeze || !!skippedAt,
      skippedAt, ...(Number.isFinite(effectiveNextAt) && { effectiveNextAt }),
      frozen: !!host.heartbeat.frozen,
      recipient,
      recipientLabel: labelOf(recipient, false, peopleDir),
      ...(Number.isFinite(nextMs) ? { nextAt: nextMs } : {}),
    }
  }

  async function listRoutines(): Promise<RoutineView[]> {
    const schedule = host.ctx.get('schedule')
    if (!schedule) return []
    const tasks = await schedule.catalog().catch(() => [] as ScheduleCatalogEntry[])
    const peopleDir = directory()
    return tasks
      .filter((task) => ours(task.id) && task.status !== 'ended')
      .map((task) => formatRoutine(task, peopleDir))
  }

  async function routine(what: string, time: string, weekdays?: number[], recipientInput?: string, timeZoneInput?: string): Promise<ScheduleCatalogEntry> {
    if (!what.trim()) throw new Error('写一句到时候想做什么')
    const normalized = normalizeTime(time)
    const cleanWeekdays = weekdays?.length
      ? [...new Set(weekdays.map(Number))].sort((a, b) => a - b)
      : undefined
    if (cleanWeekdays?.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
      throw new Error('星期填 1 到 7（1 是周一，7 是周日）')
    }
    const recipient = resolveRecipient({ recipient: recipientInput }, 'own')
    const clock = normalized + ':00'
    const time_zone = timeZoneInput || Intl.DateTimeFormat().resolvedOptions().timeZone
    const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
    const when = (cleanWeekdays?.length ? weekly(cleanWeekdays) : '每天') + ' ' + normalized
    const task = await scheduler().create({
      title: what.trim().slice(0, 120),
      // Model-facing: 你 is Kin. DSH frames it as a scheduled message; this says whose it is.
      prompt: routinePrompt(what, when, recipient),
      timing: cleanWeekdays?.length ? { kind: 'weekly', weekly: { time: clock, time_zone, weekdays: cleanWeekdays } } : { kind: 'daily', daily: { time: clock, time_zone } },
      target: { kind: 'session', sessionId: own.sessionId as SessionId },
    })
    book.routines.push(task.id)
    book.routineMeta ??= {}
    book.routineMeta[task.id] = {
      recipient,
      rule: cleanWeekdays?.length ? `weekly ${cleanWeekdays.join(',')} ${normalized}` : `daily ${normalized}`,
    }
    keep()
    invalidateCalendar()
    // One made while she is frozen waits for the thaw like the others.
    if (host.heartbeat.frozen) await align(() => [task.id])
    return task
  }

  async function unroutine(id: string): Promise<boolean> {
    if (!ours(id)) return false
    await deleteSchedule(id)
    book.routines = book.routines.filter((routineId) => routineId !== id)
    if (book.routineMeta) delete book.routineMeta[id]
    armSkip(id)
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
    let skipped = 0
    const errors: string[] = []
    const prevDone = new Set<number>(Array.isArray(book.partialEvents?.[eventId]) ? book.partialEvents![eventId]! : [])
    const doneIndices = new Set<number>(prevDone)
    try {
      for (let index = 0; index < changes.length; index++) {
        if (prevDone.has(index)) {
          skipped++
          continue
        }
        const change = changes[index]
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
              const recipient = resolveRecipient({ recipient_person_id: change.recipient_person_id, target: change.target }, 'own')
              await routine(change.text ?? '', change.time ?? '', change.weekdays, recipient)
            } else if (change.action === 'remove') {
              if (!change.id) throw new Error('routine remove missing id')
              if (!(await unroutine(change.id))) throw new Error(`routine not found: ${change.id}`)
            } else {
              throw new Error(`unsupported routine action: ${String(change.action)}`)
            }
          } else if (change.kind === 'cycle') {
            if (change.action === 'add') {
              const recipient = resolveRecipient({ recipient_person_id: change.recipient_person_id, target: change.target }, 'own')
              await addCycle({
                title: change.text ?? '',
                purpose: change.purpose,
                recipient,
                lastStart: change.day ?? change.from_day,
                priorDays: change.prior_days,
                remindTime: change.time,
                by: 'kin',
              })
            } else if (change.action === 'log') {
              const target = change.id || change.text || ''
              const actualDay = change.day ?? change.from_day ?? ''
              if (!target || !actualDay) throw new Error('cycle log requires id/text and day')
              await logCycle(target, actualDay, change.recipient_person_id ?? undefined)
            } else if (change.action === 'unlog') {
              const target = change.id || change.text || ''
              const actualDay = change.day ?? change.from_day ?? ''
              if (!target || !actualDay) throw new Error('cycle unlog requires id/text and day')
              await unlogCycle(target, actualDay, change.recipient_person_id ?? undefined)
            } else if (change.action === 'remove') {
              if (!change.id) throw new Error('cycle remove missing id')
              if (!(await removeCycle(change.id))) throw new Error(`cycle not found: ${change.id}`)
            } else {
              throw new Error(`unsupported cycle action: ${String(change.action)}`)
            }
          } else {
            throw new Error(`unsupported calendar change kind: ${String((change as { kind?: unknown }).kind)}`)
          }
          applied++
          doneIndices.add(index)
        } catch (error) {
          const message = (error as Error).message || String(error)
          errors.push(`${change?.kind ?? 'unknown'}.${change?.action ?? 'unknown'}: ${message}`)
          host.log(`calendar: applyChanges(${eventId}) item failed: ${message}`)
        }
      }
      if (errors.length === 0) {
        book.appliedEvents = [...book.appliedEvents, eventId].slice(-MAX_APPLIED_EVENTS)
        if (book.partialEvents) {
          delete book.partialEvents[eventId]
          if (!Object.keys(book.partialEvents).length) delete book.partialEvents
        }
        if (book.pendingBatches) {
          delete book.pendingBatches[eventId]
          if (!Object.keys(book.pendingBatches).length) delete book.pendingBatches
        }
        keep()
      } else {
        if (applied > 0) {
          const nextPartial = { ...(book.partialEvents ?? {}), [eventId]: [...doneIndices].sort((a, b) => a - b) }
          const keys = Object.keys(nextPartial)
          if (keys.length > 64) {
            for (const drop of keys.slice(0, keys.length - 64)) delete nextPartial[drop]
          }
          book.partialEvents = nextPartial
        }
        // P1-12: Persist incomplete batches for all callers (primary, co-owner, contact, group) across restarts.
        const prevTries = book.pendingBatches?.[eventId]?.tries ?? 0
        if (prevTries + 1 < 10) {
          const nextBatches = {
            ...(book.pendingBatches ?? {}),
            [eventId]: { changes, tries: prevTries + 1, lastError: errors[0] },
          }
          const batchKeys = Object.keys(nextBatches)
          if (batchKeys.length > 32) {
            for (const drop of batchKeys.slice(0, batchKeys.length - 32)) delete nextBatches[drop]
          }
          book.pendingBatches = nextBatches
        } else if (book.pendingBatches) {
          delete book.pendingBatches[eventId]
          if (!Object.keys(book.pendingBatches).length) delete book.pendingBatches
        }
        keep()
      }
      invalidateCalendar()
      return { applied, skipped, errors }
    } finally {
      applyingEvents.delete(eventId)
    }
  }

  async function retryPendingChanges(): Promise<void> {
    if (!book.pendingBatches) return
    for (const [eventId, entry] of Object.entries({ ...book.pendingBatches })) {
      if (!entry?.changes?.length) {
        delete book.pendingBatches?.[eventId]
        keep()
        continue
      }
      await applyChanges(eventId, entry.changes).catch((error: Error) => {
        host.log(`calendar: retryPendingChanges(${eventId}): ${error.message}`)
      })
    }
  }

  // Only cache the slower calendar reads. A reply can be withdrawn or handed back at any time.
  function heldItems(from: number, to: number): Item[] {
    return (host.ctx.get('kinTalk')?.held() ?? [])
      .filter(reply => Date.parse(reply.due) >= from && Date.parse(reply.due) < to)
      .map(reply => ({ id: 'held:' + reply.inputId, kind: 'held', at: reply.due, title: `「${line(reply.text)}」`, note: reply.reason }))
  }

  /** Everything between `from` and `to`, and what is open now; `ahead` leaves out what is behind. One source failing leaves the rest. */
  async function gather(from: number, to: number, ahead = false) {
    await host.ready
    await host.swarmRecoveryReady?.()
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

    const dailyScheduleIds = new Set([...book.daily, ...book.marks].flatMap((entry) => (entry.scheduleId ? [entry.scheduleId] : [])))
    const trackedBySchedule = new Map(book.reminders.flatMap((entry) => (entry.scheduleId ? [[entry.scheduleId, entry] as const] : [])))
    const cycleById = new Map(book.cycles.map((c) => [c.id, c]))
    const peopleDir = directory()

    const reminderItem = (rem: CalendarReminder, status: 'active' | 'paused' | 'ended', preReminded = false): Item => {
      const recipient = rem.recipient ?? (rem.target === 'owner' ? OWNER_ID : 'own')
      const eventPast = Date.parse(rem.at) <= now
      const note = status === 'paused' ? '已暂停' : (preReminded && !eventPast ? '已提前提醒' : undefined)
      const linkedCycle = rem.cycleId ? cycleById.get(rem.cycleId) : undefined
      const cycleId = rem.cycleId ?? linkedCycle?.id
      const purpose = rem.purpose ?? linkedCycle?.purpose
      const predictedFor = rem.predictedFor ?? (linkedCycle?.reminderId === rem.id ? linkedCycle.nextPredicted : undefined)
      const noteCode: CycleNoteCode | undefined = rem.noteCode
        ?? (rem.cycleRole === 'followup' ? 'cycle_followup' : cycleId ? 'cycle_advance' : undefined)
      const title = cycleId || /kin_cycle\s*\(/i.test(rem.text) ? stripInternalDirectives(rem.text) : rem.text
      return {
        id: 'reminder:' + rem.id,
        kind: 'reminder',
        at: rem.at, until: rem.until,
        title,
        note,
        done: (status === 'ended' && eventPast) ? true : undefined,
        schedule: status !== 'ended' ? rem.scheduleId : undefined,
        reminderId: rem.id,
        remindBeforeMinutes: rem.remindBeforeMinutes,
        target: rem.target,
        recipient,
        recipientName: labelOf(recipient, false, peopleDir),
        ...(cycleId ? { cycleId } : {}),
        ...(purpose ? { purpose } : {}),
        ...(predictedFor ? { predictedFor } : {}),
        ...(noteCode ? { noteCode } : {}),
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
          const skipped = book.routineMeta?.[task.id]?.skipOccurrenceAt
          const ownerDirect = !isRoutine && byHand(task)
          const item: Omit<Item, 'id'> = {
            kind: isRoutine ? 'routine' : 'reminder',
            title: task.title,
            note: repeat?.words,
            ...(ownerDirect ? { recipient: OWNER_ID, recipientName: labelOf(OWNER_ID, false, peopleDir), target: 'owner' as const } : {}),
          }
          return [
            ...(task.lastDelivery ? [{ ...item, id: `${task.id}@${task.lastDelivery.scheduledAt}`, at: task.lastDelivery.scheduledAt, done: true as const }] : []),
            ...(task.status === 'active' || skipped ? times(task, repeat, to).map((at) => ({ ...item,
              ...(skipped && Date.parse(at) === Date.parse(skipped) && { note: '已跳过本次' }), id: `${task.id}@${at}`, at, schedule: ownerDirect ? task.id : undefined })) : []),
          ]
        })
        // Include tracked reminders missing from catalog: past ones as ended, future ones flagged clearly rather than dropped.
        const absent = book.reminders
          .filter((rem) => !rem.scheduleId || !seenScheduleIds.has(rem.scheduleId))
          .map((rem) => {
            if (Date.parse(rem.fireAt) <= now) return reminderItem(rem, 'ended', Boolean(rem.scheduleId))
            return { ...reminderItem(rem, 'paused', false), note: '提醒任务已失效' }
          })
        return [...fromSchedules, ...absent]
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
          recipientName: labelOf(recipient, false, peopleDir),
          by: entry.by,
        }
      }),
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
        remindBeforeMinutes: mark.remindBeforeMinutes, recipient: mark.recipient, schedule: mark.scheduleId,
        note: mark.to === mark.from ? undefined : `到 ${dayWords(mark.to)}`, done: mark.to < today || undefined,
      })),
      book.cycles.filter((cycle) => cycle.state !== 'paused' && cycle.nextPredicted).map((cycle): Item => {
        const currentState = evaluateCycleState(cycle, today)
        const win = cycle.windowStart && cycle.windowEnd ? `${cycle.windowStart.slice(5)}~${cycle.windowEnd.slice(5)}` : ''
        const note = currentState === 'due_unconfirmed'
          ? `已过推算日待确认（原预计 ${cycle.nextPredicted} · 周期约 ${cycle.estimatedDays}±${cycle.stdDays} 天）`
          : `推算周期约 ${cycle.estimatedDays}±${cycle.stdDays} 天${win ? ` · 窗口 ${win}` : ''}`
        return {
          id: 'cycle:' + cycle.id,
          kind: 'cycle',
          at: cycle.nextPredicted!,
          title: cycle.title,
          note,
          open: currentState === 'due_unconfirmed' ? true : undefined,
          recipient: cycle.recipient,
          recipientName: labelOf(cycle.recipient, false, peopleDir),
          cycleId: cycle.id,
          cycleState: currentState,
          purpose: cycle.purpose,
          predictedFor: cycle.nextPredicted!,
          noteCode: currentState === 'due_unconfirmed' ? 'cycle_overdue' : 'cycle_predicted',
          by: cycle.by,
        }
      }),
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
    return { items: found.flat().filter((item) => item.open || (item.at && timeOf(item) < to && over(item) > from)), partial }
  }

  async function reviewContext(now = new Date()): Promise<string> {
    await syncCycles(now).catch((error: Error) => host.log(`calendar: reviewContext syncCycles skipped: ${error.message}`))
    const today = dayKey(now)
    const tomorrow = dayAfter(today)
    const nowMs = now.getTime()
    const horizonMs = nowMs + 2 * DAY
    const sections: string[] = []
    const peopleDir = directory()

    if (book.cycles.length) {
      sections.push(
        '周期事项与自动校准（cycle；收到新实际开始日期时可用 calendar_changes {kind:"cycle", action:"log", id, day:"YYYY-MM-DD"} 自动校准并续排下轮提醒）：\n'
        + book.cycles.map((entry) => '- ' + formatCycleLine(entry, labelOf(entry.recipient, true, peopleDir), today)).join('\n'),
      )
    }

    const dailyItems = book.daily
      .filter((entry) => entry.day >= today && entry.day <= tomorrow)
      .sort(compareDaily)
    if (dailyItems.length) {
      sections.push(
        '今日与明日打算（daily_plan）：\n' + dailyItems.map((entry) => {
          const recipient = entry.recipient ?? 'own'
          const who = `${recipient}(${labelOf(recipient, true, peopleDir)})`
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
          const who = `${recipient}(${labelOf(recipient, true, peopleDir)})`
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
      const ownerNoteLabel = ownersPhraseOf(peopleDir)
      sections.push(
        '记着的日子（mark）：\n' + activeMarks.map((entry) => (
          `- id=${entry.id} ${entry.from}${entry.to !== entry.from ? '~' + entry.to : ''}「${entry.text}」${entry.by === 'owner' ? `（${ownerNoteLabel}记的）` : ''}`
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
      .catch((error: Error) => host.log('calendar: reviewContext gather skipped: ' + error.message))
    const otherUpcoming = (gathered ? [...gathered.items, ...heldItems(nowMs, horizonMs)] : []).filter((item) => (
      item.at && !item.done && item.kind !== 'review' && item.kind !== 'daily' && item.kind !== 'period'
      && item.kind !== 'routine' && !item.reminderId
      && (item.at.length === 10 || timeOf(item) >= nowMs)
    ))
    if (otherUpcoming.length) {
      sections.push('接下来两天的其他日程：\n' + agenda(otherUpcoming))
    }

    if (!sections.length) {
      return `当前日程与今日打算（今天 ${today}）：眼下还没有待办、提醒或记着的日子；如需安排或续接周期性提醒，可在 calendar_changes 里新增，涉及具体对象时 recipient_person_id 必须写准确编号（自己写 "own"）。`
    }
    return `当前日程与今日打算（今天 ${today}；如需增改、勾选完成或移除，可在 calendar_changes 里引用下列 id；涉及具体对象时 recipient_person_id 必须写准确编号，自己写 "own"）：\n`
      + sections.join('\n\n')
  }

  host.ctx.provide('kinCalendar', {
    items: async (from, to, ahead) => [
      ...(await gather(from.getTime(), to.getTime(), ahead)).items, ...heldItems(from.getTime(), to.getTime()),
    ],
    // Model-facing: 你 is Kin. What the owner marked is named as the owner's words.
    current() {
      const today = dayKey(new Date())
      const ownerNoteLabel = ownersPhraseOf(directory())
      const under = book.marks.filter((mark) => mark.from <= today && today <= mark.to).map((mark) => {
        const what = mark.by === 'owner' ? `${ownerNoteLabel}在日程上记着「${mark.text}」` : mark.text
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
    cycles: () => [...book.cycles],
    addCycle,
    logCycle,
    unlogCycle,
    updateCycle,
    removeCycle,
    syncCycles,
    applyChanges,
    retryPendingChanges,
    reviewContext,
    recipientLabel: (recipient?: string) => labelOf(recipient, true),
    rest: () => align(managedScheduleIds),
  } satisfies KinCalendar)

  // Reconcile freeze state, cycle reminder relays, and persisted partial calendar retries on startup.
  void host.ready?.then?.(async () => {
    await align(managedScheduleIds).catch((error: Error) => host.log('calendar: startup freeze: ' + error.message))
    await syncCycles()
    await retryPendingChanges()
  }).catch((error: Error) => host.log('calendar: startup: ' + error.message))

  host.route('/api/kin/calendar', {
    GET: async (request) => {
      const query = new URL(request.url).searchParams
      const today = !query.has('from') && !query.has('to') ? dayKey(new Date()) : undefined
      const from = today ? +midnight(today) : Date.parse(query.get('from') ?? '')
      const to = today ? +midnight(dayAfter(today)) : Date.parse(query.get('to') ?? '')
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_CALENDAR_RANGE_DAYS * DAY) {
        throw badRequest('日程查询的日期范围无效')
      }
      const ahead = query.has('ahead')
      const key = `${from}:${to}:${ahead}`
      const nowMs = Date.now()
      const hit = gatheredCache.get(key)
      const result = hit && nowMs - hit.at < GATHER_CACHE_TTL_MS
        ? await hit.value
        : await (() => {
            for (const [k, entry] of gatheredCache) {
              if (nowMs - entry.at >= GATHER_CACHE_TTL_MS) gatheredCache.delete(k)
            }
            while (gatheredCache.size >= GATHER_CACHE_MAX) {
              const oldest = gatheredCache.keys().next().value
              if (oldest === undefined) break
              gatheredCache.delete(oldest)
            }
            const pending = gather(from, to, ahead).catch((err) => { gatheredCache.delete(key); throw err })
            gatheredCache.set(key, { at: nowMs, value: pending })
            return pending
          })()
      const routines = await listRoutines()
      const compact = query.has('compact') ? query.get('compact') === '1' : to - from > 14 * DAY
      const items = [...result.items, ...heldItems(from, to)]
      const short = (text: string) => text.length > 64 ? text.slice(0, 63).replace(/[\uD800-\uDBFF]$/, '') + '…' : text
      return { ...result, items: compact ? items.map(item => ({
        ...item, ...(item.title && { title: short(item.title) }),
        ...('note' in item && typeof item.note === 'string' && { note: short(item.note) }),
      })) : items, recipients: recipientOptions(), routines, cycles: book.cycles }
    },
    // The owner creates/toggles/edits/removes daily plans, reminders, routines, cycles, and stretches of days.
    POST: async (request) => {
      const payload = await host.body<{
        kind: 'routine' | 'edit' | 'cycle'
        action: 'create' | 'update' | 'toggle' | 'delete' | 'log' | 'unlog' | 'skip-next' | 'unskip-next'
        until: string | null
        id: string
        entryKind: 'daily' | 'reminder' | 'mark'
        title: string
        purpose: CyclePurpose
        rule: string
        active: boolean
        date: string
        lastStart: string
        history: string[]
        priorDays: number
        durationDays: number | null
        leadDays: number | null
        remindTime: string
        note: string
        paused: boolean
        at: string
        text: string
        remove: string
        removeReminder: string
        from: string
        to: string
        unmark: string
        remindBeforeMinutes: number | null
        recipient: string
        daily: { day?: string; text?: string; time?: string; remindBeforeMinutes?: number; recipient?: string } | boolean
        day: string
        time: string
        toggleDaily: string
        done: boolean
        removeDaily: string
      }>(request)
      try {
        if (payload.kind === 'cycle') {
          const action = payload.action
          if (action === 'create') {
            const added = await addCycle({
              title: payload.title ?? payload.text ?? '',
              purpose: payload.purpose,
              recipient: payload.recipient,
              lastStart: payload.lastStart ?? payload.date ?? payload.day,
              history: Array.isArray(payload.history) ? payload.history : undefined,
              priorDays: payload.priorDays,
              durationDays: payload.durationDays ?? undefined,
              leadDays: payload.leadDays ?? undefined,
              remindTime: payload.remindTime ?? payload.time,
              note: payload.note,
              by: 'owner',
            })
            return { saved: true, cycle: added }
          }
          if (action === 'log') {
            const target = payload.id || payload.title || ''
            const dayStr = payload.date || payload.day || ''
            if (!target || !dayStr) throw badRequest('缺少周期编号和实际日期（YYYY-MM-DD）')
            const res = await logCycle(target, dayStr, payload.recipient)
            const who = res.cycle.recipient !== 'own' ? `${labelOf(res.cycle.recipient, true)}的` : ''
            await remember(`我在你的日程上记录了${who}「${res.cycle.title}」在 ${dayStr} 开始，系统已自动校准周期为约 ${res.cycle.estimatedDays} 天并排好下轮提醒。`)
            return { saved: true, ...res }
          }
          if (action === 'unlog') {
            const target = payload.id || payload.title || ''
            const dayStr = payload.date || payload.day || ''
            if (!target || !dayStr) throw badRequest('缺少周期编号和要撤销的日期（YYYY-MM-DD）')
            const res = await unlogCycle(target, dayStr, payload.recipient)
            const who = res.cycle.recipient !== 'own' ? `${labelOf(res.cycle.recipient, true)}的` : ''
            const predNote = res.cycle.nextPredicted
              ? `当前重新推算周期约 ${res.cycle.estimatedDays} 天，下次预计 ${res.cycle.nextPredicted}。`
              : '目前没有剩余的历史记录日期。'
            const memoryUpdated = await remember(`我在你的日程上撤销了${who}「${res.cycle.title}」在 ${dayStr} 的开始记录。${predNote}`)
            return { saved: true, removedDate: dayStr, memoryUpdated, ...res }
          }
          if (action === 'update') {
            if (!payload.id) throw badRequest('缺少周期编号')
            const updated = await updateCycle(payload.id, {
              title: payload.title,
              purpose: payload.purpose,
              recipient: payload.recipient,
              priorDays: payload.priorDays,
              durationDays: payload.durationDays,
              leadDays: payload.leadDays,
              remindTime: payload.remindTime ?? payload.time,
              note: payload.note,
              paused: payload.paused,
            })
            if (!updated) throw badRequest('没有这个周期事项')
            return { saved: true, cycle: updated }
          }
          if (action === 'delete') {
            if (!payload.id) throw badRequest('缺少周期编号')
            if (!(await removeCycle(payload.id))) throw badRequest('没有这个周期事项')
            return { removed: true }
          }
          throw badRequest('不支持的周期操作')
        }
        if (payload.kind === 'routine') {
          const action = payload.action
          if (action === 'create') {
            const title = typeof payload.title === 'string' ? payload.title.trim() : ''
            if (!title) throw badRequest('写一句例行要做什么')
            const parsed = parseRoutineRule(typeof payload.rule === 'string' ? payload.rule : '')
            const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone
            const timing = buildRoutineTiming(parsed, localTz)
            let task: ScheduleCatalogEntry
            if (timing.kind === 'daily' || timing.kind === 'weekly') {
              task = await routine(title, parsed.time, parsed.weekdays, payload.recipient, parsed.timeZone)
            } else {
              const recipient = resolveRecipient({ recipient: payload.recipient }, 'own')
              const own = await host.conversation('own', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
              const whenWords = (parsed.freq === 'MONTHLY' && parsed.monthDays?.length
                ? `${each(parsed.interval ?? 1, '月')} ${parsed.monthDays.map((d) => (d === -1 ? '月末' : `${d}日`)).join('、')}`
                : parsed.freq === 'DAILY'
                  ? each(parsed.interval ?? 1, '天')
                  : parsed.weekdays?.length
                    ? `${each(parsed.interval ?? 1, '周')}（${weekly(parsed.weekdays)}）`
                    : each(parsed.interval ?? 1, '周')) + ' ' + parsed.time
              task = await scheduler().create({
                title: title.slice(0, 120),
                prompt: routinePrompt(title, whenWords, recipient),
                timing,
                target: { kind: 'session', sessionId: own.sessionId as SessionId },
              })
              book.routines.push(task.id)
              book.routineMeta ??= {}
              book.routineMeta[task.id] = { recipient, rule: timing.kind === 'rrule' && parsed.dtstart ? timing.rrule : parsed.rule }
              keep()
              invalidateCalendar()
              if (host.heartbeat.frozen) await align(() => [task.id])
            }
            if (payload.active === false) {
              const updated = await scheduler().edit({ id: task.id, action: 'update', patch: { active: false } })
              if ('code' in updated) throw badRequest('暂停例行失败：' + updated.code)
              book.routineMeta![task.id]!.pausedByFreeze = false
              keep()
            }
            const refreshed = await scheduler().view({ id: task.id }).catch(() => task)
            const entry = 'code' in refreshed ? task : refreshed
            return { saved: true, routine: formatRoutine(entry, directory()) }
          }
          if (action === 'delete') {
            if (!payload.id) throw badRequest('缺少例行编号')
            if (!(await unroutine(payload.id))) throw badRequest('没有这个例行安排')
            return { removed: true }
          }
          if (action === 'skip-next' || action === 'unskip-next') {
            if (!payload.id || !ours(payload.id)) throw badRequest('没有这个例行安排')
            await resting
            const schedule = scheduler()
            const current = await schedule.view({ id: payload.id as ScheduleCatalogEntry['id'] })
            if ('code' in current) throw badRequest('没有这个例行安排')
            const meta = (book.routineMeta ??= {})[current.id] ??= {}
            const skip = action === 'skip-next'
            if (skip && current.status !== 'active') throw badRequest('只能跳过正在生效的例行')
            if (!skip && !meta.skipOccurrenceAt) return { saved: true, routine: formatRoutine(current, directory()) }
            const updated = await schedule.edit({ id: current.id, action: 'update', patch: { active: !skip && !host.heartbeat.frozen } })
            if ('code' in updated || 'deleted' in updated) throw badRequest('例行更新失败')
            meta.skipOccurrenceAt = skip ? current.scheduledAt : undefined
            meta.pausedByFreeze = !skip && host.heartbeat.frozen
            keep()
            invalidateCalendar()
            armSkip(current.id)
            return { saved: true, routine: formatRoutine(updated, directory()) }
          }
          if (action === 'toggle') {
            if (!payload.id || !ours(payload.id)) throw badRequest('没有这个例行安排')
            const schedule = scheduler()
            const current = await schedule.view({ id: payload.id as ScheduleCatalogEntry['id'] })
            if ('code' in current) throw badRequest('没有这个例行安排')
            const nextActive = typeof payload.active === 'boolean' ? payload.active : !formatRoutine(current, directory()).desiredActive
            const active = nextActive && !host.heartbeat.frozen
            const entry = await schedule.edit({ id: current.id, action: 'update', patch: { active } })
            if ('code' in entry) throw badRequest('更新例行失败：' + entry.code)
            if ('deleted' in entry) throw badRequest('例行已被删除')
            const meta = (book.routineMeta ??= {})[current.id] ??= {}
            delete meta.skipOccurrenceAt
            armSkip(current.id)
            meta.pausedByFreeze = nextActive && host.heartbeat.frozen
            keep()
            invalidateCalendar()
            return { saved: true, routine: formatRoutine(entry, directory()) }
          }
          if (action === 'update') {
            if (!payload.id || !ours(payload.id)) throw badRequest('没有这个例行安排')
            const schedule = scheduler()
            const current = await schedule.view({ id: payload.id as ScheduleCatalogEntry['id'] })
            if ('code' in current) throw badRequest('没有这个例行安排')
            const nextTitle = payload.title !== undefined ? payload.title.trim() : current.title
            if (!nextTitle) throw badRequest('例行内容不能为空')
            const existingMeta = book.routineMeta?.[current.id]
            const nextRecipient = payload.recipient !== undefined
              ? resolveRecipient({ recipient: payload.recipient }, 'own')
              : (existingMeta?.recipient ?? 'own')
            const peopleDir = directory()
            const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone
            const currentTz = taskTimeZoneOf(current, localTz)
            // Both calendar editors send the displayed rule even on a title-only save.
            const rawRule = payload.rule?.trim() === formatRoutine(current, peopleDir).rule.trim() ? undefined : payload.rule
            const rawTime = payload.time
            const hasRule = rawRule !== undefined
            const hasTime = !hasRule && rawTime !== undefined
            const timingChanged = hasRule || hasTime
            const keepSkip = Boolean(existingMeta?.skipOccurrenceAt && !timingChanged && payload.active === undefined)

            let nextTiming: ScheduleTiming | undefined
            let nextRule: string | undefined = existingMeta?.rule
            let when: string
            if (rawRule !== undefined) {
              const parsed = parseRoutineRule(rawRule)
              nextTiming = buildRoutineTiming(parsed, currentTz)
              nextRule = nextTiming.kind === 'rrule' && parsed.dtstart ? nextTiming.rrule : parsed.rule
              when = (parsed.freq === 'MONTHLY' && parsed.monthDays?.length
                ? `${each(parsed.interval ?? 1, '月')} ${parsed.monthDays.map((d) => (d === -1 ? '月末' : `${d}日`)).join('、')}`
                : parsed.freq === 'DAILY' && (parsed.interval ?? 1) > 1
                  ? each(parsed.interval!, '天')
                  : parsed.weekdays?.length
                    ? ((parsed.interval ?? 1) > 1 ? `${each(parsed.interval!, '周')}（${weekly(parsed.weekdays)}）` : weekly(parsed.weekdays))
                    : parsed.freq === 'WEEKLY' && (parsed.interval ?? 1) > 1
                      ? each(parsed.interval!, '周')
                      : '每天') + ' ' + parsed.time
            } else if (rawTime !== undefined) {
              const newTime = normalizeTime(rawTime)
              const clock = newTime + ':00'
              if (current.kind === 'daily') {
                nextTiming = { kind: 'daily', daily: { time: clock, time_zone: currentTz } }
                nextRule = `daily ${newTime}`
                when = `每天 ${newTime}`
              } else if (current.kind === 'weekly') {
                nextTiming = { kind: 'weekly', weekly: { time: clock, time_zone: currentTz, weekdays: current.weekdays } }
                nextRule = `weekly ${current.weekdays.join(',')} ${newTime}`
                when = `${weekly(current.weekdays)} ${newTime}`
              } else if (current.kind === 'rrule') {
                const updatedRRule = updateRRuleTime(current.rrule, newTime)
                nextTiming = { kind: 'rrule', rrule: updatedRRule }
                nextRule = existingMeta?.rule ? updateRRuleTime(existingMeta.rule, newTime) : updatedRRule
                when = `${repeatOf({ ...current, rrule: updatedRRule })?.words ?? '重复'} ${newTime}`
              } else {
                throw badRequest('当前调度类型不支持只改时间，请提交完整 rule')
              }
            } else {
              // Metadata-only edit (title / recipient / active): preserve original timing, timezone,
              // rule (including opaque complex rules), and skip/pause/freeze state completely untouched!
              when = formatRoutine(current, peopleDir).label ?? `${repeatOf(current)?.words ?? '重复'} ${routineTimeOf(current)}`
            }

            const patch: SchedulePatch = {
              title: nextTitle.slice(0, 120),
              prompt: routinePrompt(nextTitle, when, nextRecipient),
              ...(nextTiming ? { timing: nextTiming } : {}),
              ...(typeof payload.active === 'boolean' || (existingMeta?.skipOccurrenceAt && !keepSkip)
                ? { active: payload.active !== false && !host.heartbeat.frozen } : {}),
            }
            const updated = await schedule.edit({ id: current.id, action: 'update', patch })
            if ('code' in updated) throw badRequest('更新例行失败：' + updated.code)
            if ('deleted' in updated) throw badRequest('例行已被删除')
            book.routineMeta ??= {}
            book.routineMeta[current.id] = {
              recipient: nextRecipient,
              ...(nextRule !== undefined ? { rule: nextRule } : {}),
              ...(keepSkip && existingMeta?.skipOccurrenceAt ? { skipOccurrenceAt: existingMeta.skipOccurrenceAt } : {}),
              pausedByFreeze: typeof payload.active === 'boolean'
                ? payload.active && host.heartbeat.frozen
                : existingMeta?.pausedByFreeze,
            }
            keep()
            invalidateCalendar()
            armSkip(current.id)
            return { saved: true, routine: formatRoutine(updated, directory()) }
          }
          throw badRequest('不支持的例行操作')
        }
        if (payload.kind === 'edit') {
          const rawId = typeof payload.id === 'string' ? payload.id.trim() : ''
          const entryKind = payload.entryKind
          if (!rawId || !entryKind) throw badRequest('缺少要编辑的条目编号或类型')
          if (entryKind === 'daily') {
            const cleanId = rawId.replace(/^daily:/, '')
            const entry = book.daily.find((item) => item.id === cleanId)
            if (!entry) throw badRequest('没有这个今日打算')
            const nextText = payload.title !== undefined ? payload.title.trim() : entry.text
            if (!nextText) throw badRequest('打算内容不能为空')
            let nextDay = entry.day
            let nextTime = entry.time
            if (payload.date !== undefined) {
              const d = payload.date.trim()
              if (!isValidCalendarDate(d)) throw badRequest('日期写成 2026-01-31 这样')
              nextDay = d
            }
            if (payload.at !== undefined) {
              const rawAt = payload.at.trim()
              if (!rawAt) {
                nextTime = undefined
              } else {
                const dt = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2}(?::\d{2})?)$/.exec(rawAt)
                if (dt) {
                  if (!isValidCalendarDate(dt[1]!)) throw badRequest('日期写成 2026-01-31 这样')
                  if (payload.date === undefined) nextDay = dt[1]!
                  nextTime = normalizeTime(dt[2]!)
                } else {
                  nextTime = normalizeTime(rawAt)
                }
              }
            }
            const nextLead = nextTime
              ? (payload.remindBeforeMinutes !== undefined
                  ? normalizeLeadMinutes(payload.remindBeforeMinutes ?? undefined)
                  : entry.remindBeforeMinutes)
              : undefined
            const nextRecipient = payload.recipient !== undefined
              ? resolveRecipient({ recipient: payload.recipient }, 'own')
              : (entry.recipient ?? 'own')
            const staged: DailyPlan = {
              ...entry,
              day: nextDay,
              text: nextText,
              recipient: nextRecipient,
            }
            if (nextTime) staged.time = nextTime
            else delete staged.time
            if (nextLead) staged.remindBeforeMinutes = nextLead
            else delete staged.remindBeforeMinutes
            if (!staged.done && staged.time) await armDailySchedule(staged)
            else {
              await disarm(entry)
              delete staged.scheduleId
            }
            Object.assign(entry, staged)
            if (!staged.time) delete entry.time
            if (!staged.remindBeforeMinutes) delete entry.remindBeforeMinutes
            if (!staged.scheduleId) delete entry.scheduleId
            keep()
            return { saved: true, daily: entry }
          }
          if (entryKind === 'reminder') {
            const cleanId = rawId.replace(/^reminder:/, '')
            const index = book.reminders.findIndex((item) => item.id === cleanId || item.scheduleId === cleanId)
            if (index < 0) throw badRequest('没有这个提醒')
            const existing = book.reminders[index]!
            const nextText = payload.title !== undefined ? payload.title.trim() : existing.text
            if (!nextText) throw badRequest('提醒内容不能为空')
            const nextAtRaw = payload.at?.trim() || (payload.date ? `${payload.date.trim()}T${pad(new Date(existing.at).getHours())}:${pad(new Date(existing.at).getMinutes())}` : existing.at)
            const nextRecipient = payload.recipient !== undefined
              ? resolveRecipient({ recipient: payload.recipient }, existing.recipient ?? (existing.target === 'owner' ? OWNER_ID : 'own'))
              : (existing.recipient ?? (existing.target === 'owner' ? OWNER_ID : 'own'))
            const nextLead = payload.remindBeforeMinutes !== undefined
              ? normalizeLeadMinutes(payload.remindBeforeMinutes ?? undefined)
              : existing.remindBeforeMinutes
            await remind({
              at: nextAtRaw, until: payload.until === undefined ? existing.until : payload.until ?? undefined,
              text: nextText,
              target: nextRecipient === OWNER_ID ? 'owner' : 'own',
              recipient: nextRecipient,
              remindBeforeMinutes: nextLead,
              by: existing.by,
            }, existing)
            return { saved: true, reminder: existing }
          }
          if (entryKind === 'mark') {
            const cleanId = rawId.replace(/^mark:/, '')
            const entry = book.marks.find((item) => item.id === cleanId)
            if (!entry) throw badRequest('没有这段记着的日子')
            const nextText = payload.title !== undefined ? payload.title.trim() : entry.text
            if (!nextText) throw badRequest('写一句这段日子是什么')
            const nextFrom = payload.date !== undefined ? payload.date.trim() : entry.from
            let nextTo = payload.to !== undefined ? payload.to.trim() : entry.to
            if (payload.date !== undefined && payload.to === undefined && entry.from === entry.to) nextTo = nextFrom
            if (![nextFrom, nextTo].every((day) => isValidCalendarDate(day))) throw badRequest('日期写成 2026-01-31 这样')
            if (nextTo < nextFrom) throw badRequest('结束的那天要在开始那天之后')
            const staged = { ...entry, text: nextText, from: nextFrom, to: nextTo }
            await armMark(staged, payload.remindBeforeMinutes, payload.recipient)
            Object.assign(entry, staged, { scheduleId: staged.scheduleId })
            keep()
            return { saved: true, mark: entry }
          }
          throw badRequest('不支持的编辑类型')
        }
        if (payload.unmark) {
          const entry = book.marks.find(m => m.id === payload.unmark)
          if (entry?.scheduleId) { await deleteSchedule(entry.scheduleId); delete entry.scheduleId }
          return { removed: unmark(payload.unmark) }
        }
        if (payload.removeDaily) return { removed: await removeDaily(payload.removeDaily) }
        if (payload.toggleDaily) {
          const updated = await toggleDaily(payload.toggleDaily, payload.done)
          if (!updated) throw badRequest('没有这个今日打算')
          return { updated }
        }
        if (payload.removeReminder) return { removed: await unremind(payload.removeReminder) }
        if (payload.daily) {
          const spec = typeof payload.daily === 'object'
            ? payload.daily
            : { day: payload.day, text: payload.text, time: payload.time, remindBeforeMinutes: payload.remindBeforeMinutes ?? undefined, recipient: payload.recipient }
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
          if (payload.remindBeforeMinutes != null || payload.recipient) {
            try { await armMark(added, payload.remindBeforeMinutes, payload.recipient); keep() }
            catch (error) { unmark(added.id); throw error }
          }
          await remember(`我在你的日程页上记了一段日子：${daysOf(added)}「${added.text}」`)
          return { saved: true, mark: added }
        }
        if (payload.remove) {
          if (await unremind(payload.remove)) return { removed: true }
          const schedule = scheduler()
          const task = await schedule.view({ id: payload.remove as ScheduleCatalogEntry['id'] })
          if ('code' in task || !byHand(task)) throw badRequest('这个提醒不是在日程页上定的')
          await deleteSchedule(task.id)
          return { removed: true }
        }
        if (!payload.at || !payload.text?.trim()) throw badRequest('写一句要提醒什么，再选个时间')
        const recipient = resolveRecipient({ recipient: payload.recipient }, OWNER_ID)
        const added = await remind({
          at: payload.at, until: payload.until ?? undefined,
          text: payload.text,
          target: recipient === OWNER_ID ? 'owner' : 'own',
          recipient,
          remindBeforeMinutes: payload.remindBeforeMinutes ?? undefined,
          by: 'owner',
        })
        const whoPart = recipient !== OWNER_ID ? `（给${labelOf(recipient, true)}）` : ''
        const leadPart = added.remindBeforeMinutes ? `（提前 ${added.remindBeforeMinutes} 分钟提醒）` : ''
        await remember(`我在你的日程页上记了一条提醒${whoPart}：${stamp(added.at)}${leadPart}「${added.text}」`)
        return { saved: true, reminder: added }
      } finally {
        invalidateCalendar()
      }
    },
  })
}
