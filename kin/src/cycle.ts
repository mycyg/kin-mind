/**
 * Pure deterministic adaptive cycle prediction & calibration engine (no Node dependencies so
 * both the host calendar module and client UI can import it).
 *
 * Designed for any recurring personal or care cycle (health/period cycles, periodic checkups,
 * pet deworming, filter replacements, etc.):
 * - Cold start (0–1 observations): uses the stated prior interval with a bounded uncertainty window.
 * - Adaptive calibration (>=2 observations): filters out missed-cycle multi-period gaps and
 *   short-gap duplicates/outliers, then applies EWMA recency weights shrunk toward the prior
 *   (Bayesian shrinkage) to estimate both mean cycle length and personal variability (std dev).
 * - Overdue confirmation state: once `today >= nextPredicted + overdueGraceDays` without a
 *   newly logged actual start date, enters `due_unconfirmed` instead of silently rolling forward.
 */

export type CycleState = 'predicted' | 'due_unconfirmed' | 'paused'

export interface CycleTracker {
  id: string
  /** Human-readable name, e.g. "生理期"、"定期复查"、"猫驱虫". */
  title: string
  /** Target recipient (`'own'` or a bound `person:*` / `group:*`). */
  recipient: string
  /** Prior expected cycle interval in days (7..365, default 28). */
  priorDays: number
  /** Optional expected event duration in days (e.g. 5–7). */
  durationDays?: number
  /** Confirmed actual start dates, sorted ascending unique YYYY-MM-DD. */
  history: string[]
  /** Calibrated cycle length in days (rounded to 0.1d). */
  estimatedDays: number
  /** Calibrated standard deviation in days (rounded to 0.1d). */
  stdDays: number
  /** Advance reminder lead time in days before `nextPredicted`. */
  leadDays: number
  /** Optional pinned lead-time override; omitted uses auto `stdDays`-based leadDays. */
  pinnedLeadDays?: number
  /** Local wall-clock HH:MM for linked reminders (default "09:30"). */
  remindTime: string
  /** Predicted next start date YYYY-MM-DD (absent only when history is empty). */
  nextPredicted?: string
  /** Earliest / latest dates of the expected window YYYY-MM-DD. */
  windowStart?: string
  windowEnd?: string
  /** Lifecycle state: active prediction, overdue awaiting confirmation, or paused. */
  state: CycleState
  /** Linked tracked reminder id in `calendar.json`, if armed. */
  reminderId?: string
  /** Role of the linked reminder: advance pre-reminder or overdue confirmation follow-up. */
  reminderKind?: 'advance' | 'followup'
  /** Optional short reminder note (e.g. "提前准备物资、注意保暖"). */
  note?: string
  /** Number of valid single-cycle intervals used for calibration. */
  validIntervals?: number
  /** Number of skipped missed-cycle or outlier gaps ignored to prevent mean distortion. */
  skippedGaps?: number
  by: 'kin' | 'owner'
  createdAt: string
  updatedAt: string
}

export interface CycleEstimate {
  history: string[]
  lastStart?: string
  estimatedDays: number
  stdDays: number
  leadDays: number
  nextPredicted?: string
  windowStart?: string
  windowEnd?: string
  validIntervals: number
  skippedGaps: number
}

const DAY_MS = 86_400_000
const PRIOR_WEIGHT = 1.0
const EWMA_ALPHA = 0.25
const MIN_PRIOR_DAYS = 7
const MAX_PRIOR_DAYS = 365
const MAX_HISTORY = 36
const OVERDUE_GRACE_DAYS = 2

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const round1 = (value: number) => Math.round(value * 10) / 10
const pad = (n: number) => String(n).padStart(2, '0')

export function isValidCycleDay(day: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!match) return false
  const year = Number(match[1]), month = Number(match[2]), date = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, date))
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date
}

function toUtcMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number)
  return Date.UTC(y!, m! - 1, d!)
}

export function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((toUtcMs(toDay) - toUtcMs(fromDay)) / DAY_MS)
}

export function addDays(day: string, delta: number): string {
  const date = new Date(toUtcMs(day) + Math.round(delta) * DAY_MS)
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

export function normalizePriorDays(raw?: number): number {
  if (raw === undefined || raw === null) return 28
  const n = Math.round(Number(raw))
  if (!Number.isFinite(n) || n < MIN_PRIOR_DAYS || n > MAX_PRIOR_DAYS) {
    throw new Error(`周期天数需在 ${MIN_PRIOR_DAYS} 到 ${MAX_PRIOR_DAYS} 天之间`)
  }
  return n
}

export function normalizeHistory(raw: readonly string[]): string[] {
  const valid: string[] = []
  for (const item of raw) {
    const clean = String(item ?? '').trim()
    if (!isValidCycleDay(clean)) continue
    if (!valid.includes(clean)) valid.push(clean)
  }
  valid.sort((a, b) => a.localeCompare(b))
  return valid.slice(-MAX_HISTORY)
}

/**
 * Calibrate cycle mean, personal variability, advance lead time, and next predicted window
 * from confirmed start dates + prior interval.
 */
export function estimateCycle(input: {
  history: readonly string[]
  priorDays: number
  pinnedLeadDays?: number
}): CycleEstimate {
  const priorDays = normalizePriorDays(input.priorDays)
  const history = normalizeHistory(input.history)
  const minGap = Math.max(MIN_PRIOR_DAYS, Math.round(priorDays * 0.6))
  const maxGap = Math.min(400, Math.round(priorDays * 1.65))

  const validGaps: number[] = []
  let skippedGaps = 0
  for (let i = 1; i < history.length; i++) {
    const gap = daysBetween(history[i - 1]!, history[i]!)
    if (gap >= minGap && gap <= maxGap) {
      validGaps.push(gap)
    } else {
      // Missed cycle (e.g. ~2x priorDays) or accidental short-gap duplicate: exclude from mean/std
      // so one missed log never drags the estimated cycle length out of range.
      skippedGaps++
    }
  }

  // Bayesian shrinkage + EWMA (recent observations carry more weight than older ones).
  const priorStd = clamp(priorDays * 0.1, 1.5, 4.0)
  let weightSum = PRIOR_WEIGHT
  let weightedSum = PRIOR_WEIGHT * priorDays
  const weights: number[] = []
  const n = validGaps.length
  for (let i = 0; i < n; i++) {
    const w = Math.pow(1 - EWMA_ALPHA, n - 1 - i)
    weights.push(w)
    weightSum += w
    weightedSum += w * validGaps[i]!
  }
  const mean = weightedSum / weightSum

  let varNum = PRIOR_WEIGHT * priorStd * priorStd
  for (let i = 0; i < n; i++) {
    const diff = validGaps[i]! - mean
    varNum += weights[i]! * diff * diff
  }
  const std = Math.sqrt(varNum / weightSum)

  const estimatedDays = round1(clamp(mean, MIN_PRIOR_DAYS, MAX_PRIOR_DAYS))
  const stdDays = round1(clamp(std, 0.5, Math.max(4.0, priorDays * 0.25)))
  const maxAutoLead = Math.max(1, Math.min(5, Math.floor(estimatedDays / 4)))
  const leadDays = input.pinnedLeadDays !== undefined && Number.isFinite(input.pinnedLeadDays)
    ? clamp(Math.round(input.pinnedLeadDays), 0, Math.min(30, Math.floor(estimatedDays / 2)))
    : clamp(Math.ceil(stdDays), Math.min(2, maxAutoLead), maxAutoLead)

  const lastStart = history.length ? history[history.length - 1] : undefined
  if (!lastStart) {
    return {
      history,
      estimatedDays,
      stdDays,
      leadDays,
      validIntervals: validGaps.length,
      skippedGaps,
    }
  }

  const nextPredicted = addDays(lastStart, Math.round(estimatedDays))
  const halfWindow = clamp(Math.round(stdDays), 1, Math.max(1, Math.min(5, Math.floor(estimatedDays / 5))))
  return {
    history,
    lastStart,
    estimatedDays,
    stdDays,
    leadDays,
    nextPredicted,
    windowStart: addDays(nextPredicted, -halfWindow),
    windowEnd: addDays(nextPredicted, halfWindow),
    validIntervals: validGaps.length,
    skippedGaps,
  }
}

export function evaluateCycleState(
  cycle: Pick<CycleTracker, 'state' | 'nextPredicted'>,
  today: string,
  overdueGraceDays = OVERDUE_GRACE_DAYS,
): CycleState {
  if (cycle.state === 'paused') return 'paused'
  if (!cycle.nextPredicted || !isValidCycleDay(today)) return 'predicted'
  return daysBetween(cycle.nextPredicted, today) >= overdueGraceDays ? 'due_unconfirmed' : 'predicted'
}

export function formatCycleLine(cycle: CycleTracker, recipientLabel: string, today?: string): string {
  const last = cycle.history.at(-1)
  const stateLabel = cycle.state === 'paused'
    ? '已暂停'
    : cycle.state === 'due_unconfirmed'
      ? `已过推算日待确认${today && cycle.nextPredicted ? `（已超 ${Math.max(0, daysBetween(cycle.nextPredicted, today))} 天）` : ''}`
      : '推算中'
  const predPart = cycle.nextPredicted
    ? `下次推算 ${cycle.nextPredicted}${cycle.windowStart && cycle.windowEnd ? `（窗口 ${cycle.windowStart}~${cycle.windowEnd}）` : ''}`
    : '暂无历史起点'
  const calPart = `周期约 ${cycle.estimatedDays} 天（±${cycle.stdDays} 天，提前 ${cycle.leadDays} 天提醒${cycle.validIntervals ? `，已用 ${cycle.validIntervals} 次间隔校准` : '，初设先验'}）`
  const lastPart = last ? `上次实际 ${last}` : '尚未记录实际日期'
  return `id=${cycle.id}「${cycle.title}」[对象=${cycle.recipient}(${recipientLabel})] · ${stateLabel} · ${lastPart} · ${predPart} · ${calPart}${cycle.note ? ` · 备注：${cycle.note}` : ''}`
}
