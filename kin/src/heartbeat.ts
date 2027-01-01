/**
 * KIN's heartbeat: the minute that keeps her inner life going while nobody is talking to her,
 * as the old host's clock did (legacy/host/mind-host.mjs, core/adapters/owner-host.mjs).
 *
 * - Each minute Core does its own bookkeeping in `review-due` (wishes falling due, plans, the idle
 *   review she set herself, boredom, letters whose day has come) and says whether an appraisal is
 *   waiting. Only then does a review process start; rounds go on while they complete, at most 8.
 * - A completed appraisal leaves the day's review and the memory warm-up due.
 * - The enrichment lane (this stretch's note, memories of archived wishes, memory jobs) has its own minute.
 * - Her conversation comes first: nothing new starts while she is in the middle of a reply, and the
 *   end of a reply looks again at once. A lane that only keeps what she already sent (its receipts and
 *   retries) says so and runs all the same.
 * - Frozen by the owner (her health controls), no lane starts a round and the memory worker rests;
 *   rounds already going finish. Thawed, the next minute starts at once.
 */
import type { CalendarChange } from './calendar.js'
import type { Mind } from './mind.js'

const MINUTE = 60_000
const ROUNDS = 8
/** Quiet window after a chat turn settles before starting background review, avoiding foreground priority thrashing. */
const NUDGE_DEBOUNCE_MS = 20_000
/** A day's review that waits on anything else is asked again after this. */
const DAILY_RETRY_MS = 15 * MINUTE
/** Waits of the day's review that only a newly completed appraisal can end. */
const APPRAISAL_WAITS = new Set([
  'need-personality-proposal', 'proposal-incompatible', 'need-user-interaction',
])

/** review, daily, enrichment, preparation, and whatever lanes her other modules add with `every`. */
export type Lane = string

/** How a lane's latest round went, for her page, and when one last completed. */
export interface Beat {
  state: string
  reason?: string
  at: string
  done?: string
  /** Rounds in a row that failed. */
  failures?: number
}

/** What a round reports, for her page. */
export interface Answer {
  id?: string
  state?: string
  reason?: string
  /** Why an appraisal is still waiting, or what failed it. */
  waiting_reason?: string
  error?: string
  code?: string
  result?: {
    already_integrated?: boolean
    event_id?: string
    calendar_changes?: CalendarChange[]
  }
}

interface Due {
  state?: string
  reason?: string
  action?: boolean
  enrichment?: boolean
  daily?: boolean
}

export class Heartbeat {
  readonly beats: Partial<Record<Lane, Beat>> = {}
  /** Rounds under way, and since when. */
  readonly rounds = new Map<Lane, string>()
  /** When the minute last started its rounds. */
  lastMinute?: string
  private readonly lanes = new Map<Lane, { round: () => Promise<Answer | void>; whileReplying: boolean; everyMinutes: number }>()
  private timer?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  private nudgeTimer?: NodeJS.Timeout
  private closed = false
  private paused = false
  private nudgeDebounceMs = NUDGE_DEBOUNCE_MS
  private tickCount = 0
  private preparationDue = false
  private dailyDue = false
  private dailyRetryAt = 0
  private dailyWaitingForAppraisal = false
  private startFailures = 0
  private starting?: Promise<void>
  /** Partial or failed calendar batches queued for bounded retry on subsequent minutes (P1-12). */
  private readonly pendingCalendar = new Map<string, { changes: CalendarChange[]; tries: number }>()

  constructor(
    private readonly mind: Mind,
    /** Whether she is in the middle of a reply. */
    private readonly replying: () => boolean,
    private readonly log: (message: string) => void,
    /** Dev pace (index.ts `pace`): the minute passes this many times as long. */
    private readonly pace: number,
    /** Bound destinations and shared-memory agendas for the main review only. */
    private readonly reviewTargets: () => Promise<Record<string, unknown>> = async () => ({}),
    /** Apply structured `calendar_changes` returned by Core's background review idempotently. */
    private readonly onCalendarChanges?: (eventId: string, changes: CalendarChange[]) => Promise<{ applied?: number; skipped?: number; errors?: string[] } | void>,
    /** Optional read-only local workspace activity snapshot for idle-review awareness. */
    private readonly workspaceSnapshot?: () => Record<string, unknown> | null,
    /** Optional cached read-only external bridge snapshot for idle-review awareness. */
    private readonly externalSnapshot?: () => Promise<Record<string, unknown> | null>,
    private readonly wechatPulseSnapshot?: () => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
    private readonly beforeRecover?: () => Promise<void>,
    private readonly wechatArchiveEnabled?: () => boolean,
    /** Pending creation review manifests so startup `plan-recover` never drops `review-existing-artifacts`. */
    private readonly pendingReviewRuns?: () => unknown[],
    /** Retry persisted partial calendar batches across primary and secondary/group reviews. */
    private readonly onRetryPendingCalendar?: () => Promise<void>,
    /** Optional cached read-only authorized WeChat recent conversations index for review awareness. */
    private readonly wechatRecentChatsSnapshot?: () => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
    /** Whether at least one background-enabled read-only external status bridge is active. */
    private readonly externalToolsEnabled?: () => boolean,
  ) {}

  /**
   * After start-up recovery: what a previous run left half done is settled before anything new runs. A recovery
   * that fails is tried again, a minute later and then up to ten apart: her minute must not stay stopped for it.
   */
  start(beforeMinute?: () => Promise<void>): Promise<void> {
    return this.starting ??= this.recover(beforeMinute).finally(() => { this.starting = undefined })
  }

  private async recover(beforeMinute?: () => Promise<void>) {
    if (this.closed || this.timer) return
    clearTimeout(this.retry)
    this.retry = undefined
    try {
      await this.beforeRecover?.()
      if (this.closed) return
      await this.mind.run('recover')
      const pendingReviewRuns = this.pendingReviewRuns?.()
      await this.mind.run('plan-recover', {
        workers_stopped: true,
        ...(pendingReviewRuns?.length ? { pending_review_runs: pendingReviewRuns } : {}),
      })
      if (this.closed || this.timer) return
      await beforeMinute?.()
    } catch (error) {
      this.note('review', { state: 'failed', reason: 'start-up recovery: ' + (error as Error).message })
      const wait = Math.min(2 ** this.startFailures++, 10) * MINUTE * this.pace
      if (!this.closed) (this.retry = setTimeout(() => void this.start(beforeMinute).catch((again: Error) => this.log(`heartbeat did not start: ${again.message}`)), wait)).unref()
      throw error
    }
    if (this.closed || this.timer) return
    this.startFailures = 0
    if (!this.paused) this.mind.keepWorker()
    this.timer = setInterval(() => this.minute(), MINUTE * this.pace)
    this.timer.unref()
    this.minute()
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    clearTimeout(this.retry)
    clearTimeout(this.nudgeTimer)
    this.nudgeTimer = undefined
  }

  get frozen() {
    return this.paused
  }

  /** Whether the minute timer has been armed by `start()`. */
  get running() {
    return Boolean(this.timer)
  }

  /** Frozen, nothing of her background life starts (her own lanes and every module's) and the memory worker rests. */
  freeze(on: boolean) {
    if (on === this.paused) return
    this.paused = on
    if (on) {
      clearTimeout(this.nudgeTimer)
      this.nudgeTimer = undefined
    }
    if (!this.timer) return
    if (on) {
      this.mind.restWorker()
    } else {
      this.mind.keepWorker()
      this.minute()
    }
  }

  /** Ensure the worker and minute beat are active after a thaw once startup finishes. */
  async ensureBeating() {
    if (this.closed || this.paused) return
    if (!this.timer) {
      if (!this.retry) await this.start().catch((error: Error) => this.log('heartbeat did not start: ' + error.message))
      return
    }
    if (!this.lastMinute) {
      this.mind.keepWorker()
      this.minute()
    }
  }

  /** Configure post-turn quiet debounce before triggering background review (10..600s). */
  setDebounceSeconds(seconds: number) {
    if (!Number.isFinite(seconds)) return
    const clamped = Math.max(10, Math.min(600, Math.round(seconds)))
    this.nudgeDebounceMs = clamped * 1000
  }

  getDebounceSeconds(): number {
    return Math.round(this.nudgeDebounceMs / 1000)
  }

  /** Something happened (she was spoken to, she answered): look again after a short quiet debounce window. */
  nudge(delayMs?: number) {
    if (!this.timer || this.closed || this.paused) return
    clearTimeout(this.nudgeTimer)
    const baseMs = delayMs ?? this.nudgeDebounceMs
    const wait = Math.max(0, Math.round(baseMs * this.pace))
    if (wait === 0) {
      this.nudgeTimer = undefined
      void this.review()
      return
    }
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = undefined
      if (!this.closed && !this.paused && !this.replying()) void this.review()
    }, wait)
    this.nudgeTimer.unref()
  }

  /**
   * Another minute lane of hers (exploring, creating, reaching out…), kept like the others: one round at a
   * time, none while she is replying (unless it thinks nothing new: `whileReplying`), a failure noted rather
   * than thrown. What the round returns is noted.
   */
  every(lane: Lane, round: () => Promise<Answer | void>, { whileReplying = false, everyMinutes = 1 } = {}) {
    this.lanes.set(lane, { round, whileReplying, everyMinutes: Math.max(1, Math.floor(everyMinutes)) })
  }

  private async applyCalendarBatch(eventId: string, changes: CalendarChange[], tries = 0) {
    if (!this.onCalendarChanges || !changes.length) return
    try {
      const res = await this.onCalendarChanges(eventId, changes)
      if (res && Array.isArray(res.errors) && res.errors.length) {
        this.log(`heartbeat calendar_changes partial errors (${eventId}): ${res.errors.join('; ')}`)
        if (tries + 1 < 5) {
          this.pendingCalendar.set(eventId, { changes, tries: tries + 1 })
          if (this.pendingCalendar.size > 32) {
            const oldest = this.pendingCalendar.keys().next().value
            if (oldest) this.pendingCalendar.delete(oldest)
          }
        } else {
          this.pendingCalendar.delete(eventId)
        }
      } else {
        this.pendingCalendar.delete(eventId)
      }
    } catch (error) {
      this.log(`heartbeat calendar_changes: ${(error as Error).message}`)
      if (tries + 1 < 5) this.pendingCalendar.set(eventId, { changes, tries: tries + 1 })
      else this.pendingCalendar.delete(eventId)
    }
  }

  private async retryPendingCalendar() {
    if (!this.pendingCalendar.size) return
    for (const [eventId, entry] of [...this.pendingCalendar.entries()]) {
      await this.applyCalendarBatch(eventId, entry.changes, entry.tries)
    }
  }

  private minute() {
    if (this.paused) return
    const tick = this.tickCount++
    this.lastMinute = new Date().toISOString()
    if (this.pendingCalendar.size) void this.retryPendingCalendar()
    if (this.onRetryPendingCalendar) void this.onRetryPendingCalendar().catch((error: Error) => this.log(`heartbeat retryPendingCalendar: ${error.message}`))
    // When `review` is idle it performs the single `review-due` tick and directly kicks `enrich`
    // if enrichment work is due; only poll `enrich` independently when `review` is already busy.
    const reviewBusy = this.rounds.has('review')
    void this.review()
    if (reviewBusy || this.pace < 1) void this.enrich()
    for (const [lane, { round, whileReplying, everyMinutes }] of this.lanes) {
      if (everyMinutes > 1 && this.pace >= 1 && tick % everyMinutes !== 0) continue
      void this.lane(lane, async () => {
        const answer = await round()
        if (answer) this.note(lane, answer)
        else if (this.beats[lane]?.state === 'failed') this.note(lane, { state: 'idle' })
      }, whileReplying)
    }
  }

  /** How a lane is doing, for her page. */
  note(lane: Lane, answer: Answer) {
    const at = new Date().toISOString()
    const previous = this.beats[lane]
    const failed = answer.state === 'failed' || (lane === 'daily' && answer.state === 'needs-review')
    const reason = lane === 'daily' && failed ? answer.code ?? answer.error ?? answer.reason
      : answer.reason ?? answer.waiting_reason ?? answer.error ?? (answer.state === 'running' ? previous?.reason : undefined)
    const done = answer.state === 'complete' ? at : previous?.done
    const failures = failed ? (previous?.failures ?? 0) + 1 : answer.state === 'running' ? previous?.failures : 0
    this.beats[lane] = {
      state: answer.state ?? 'unknown', ...(reason ? { reason } : {}), at, ...(done ? { done } : {}), ...(failures ? { failures } : {}),
    }
  }

  /** Nothing to run: a pause is worth saying, an idle minute is not (the last round that ran stays on show). */
  private quiet(lane: Lane, due: Due) {
    if (due.state === 'paused') this.note(lane, due)
    else if (this.beats[lane]?.state === 'failed') this.note(lane, { state: 'idle' })
  }

  /** One lane's round, never two at once and none while she is replying or frozen. */
  private async lane(lane: Lane, round: () => Promise<void>, whileReplying = false) {
    if (this.closed || this.paused || this.rounds.has(lane) || (!whileReplying && this.replying())) return
    this.rounds.set(lane, new Date().toISOString())
    try {
      await round()
    } catch (error) {
      this.note(lane, { state: 'failed', reason: (error as Error).message })
      this.log(`heartbeat ${lane}: ${(error as Error).message}`)
    } finally {
      this.rounds.delete(lane)
    }
  }

  private review() {
    let integrated = false
    return this.lane('review', async () => {
      // Her conversation comes first between rounds too: one that began meanwhile is not kept waiting on the next.
      for (let round = 0; round < ROUNDS && !this.closed && !this.paused && !(round && this.replying()); round++) {
        // The minute's bookkeeping happens in this call; the answer says whether a review is waiting.
        const due = await this.mind.call<Due>('review-due', {})
        if (due.enrichment === true) void this.enrich(true)
        else if (due.state === 'paused' || this.beats.enrichment?.state === 'failed') this.quiet('enrichment', due)
        if (due.daily && !this.dailyWaitingForAppraisal && (!this.dailyRetryAt || Date.now() >= this.dailyRetryAt)) {
          this.dailyDue = true
        }
        if (due.action !== true) return this.quiet('review', due)
        this.note('review', { state: 'running' })
        const workspace = this.workspaceSnapshot?.()
        const external = await this.externalSnapshot?.()
          .catch((error: Error) => (this.log(`heartbeat external_context: ${error.message}`), null)) ?? null
        const externalTools = this.externalToolsEnabled?.() === true
        const targets = await this.reviewTargets()
        const wechat = await this.wechatPulseSnapshot?.()
        const wechatEnabled = this.wechatArchiveEnabled?.() === true
        const rawRecentChats = await Promise.resolve()
          .then(() => this.wechatRecentChatsSnapshot?.() ?? null)
          .catch((error: Error) => (this.log(`heartbeat wechat_recent_chats: ${error.message}`), null))
        const recentChats = rawRecentChats
          && Array.isArray((rawRecentChats as { conversations?: unknown[] }).conversations)
          && (rawRecentChats as { conversations: unknown[] }).conversations.length > 0
          ? rawRecentChats
          : null
        const answer = await this.mind.run<Answer>('review', {
          unified_targets: targets,
          ...(workspace ? { workspace_activity: workspace } : {}),
          ...(external ? { external_context: external } : {}),
          ...(externalTools ? { external_tools_enabled: true } : {}),
          ...(wechat ? { wechat_events_pulse: wechat } : {}),
          ...(recentChats ? { wechat_recent_chats: recentChats } : {}),
          ...(wechatEnabled ? { wechat_archive_enabled: true } : {}),
        })
        this.note('review', answer)
        if (answer.state !== 'complete') break
        const changes = answer.result?.calendar_changes
        if (Array.isArray(changes) && changes.length && this.onCalendarChanges) {
          const eventId = answer.result?.event_id ?? answer.id ?? `review:${new Date().toISOString()}`
          await this.applyCalendarBatch(eventId, changes)
        }
        if (!answer.result?.already_integrated) {
          integrated = true
          this.dailyWaitingForAppraisal = false
          this.dailyRetryAt = 0
          this.dailyDue = true
          this.preparationDue = true
        }
      }
    }).then(() => {
      void this.prepare()
      void this.daily()
      if (integrated) {
        const contact = this.lanes.get('contact')
        if (contact) {
          void this.lane('contact', async () => {
            const answer = await contact.round()
            if (answer) this.note('contact', answer)
          }, contact.whileReplying)
        }
      }
    })
  }

  /** Deep recall for the conversation, pressed ahead of time from what was just taken in. */
  private prepare() {
    if (!this.preparationDue) return
    return this.lane('preparation', async () => {
      this.preparationDue = false
      this.note('preparation', { state: 'running' })
      this.note('preparation', await this.mind.run<Answer>('prepare-memory'))
    })
  }

  /** The day's review: who she is becoming, from what the appraisals found. */
  private daily() {
    if (!this.dailyDue && !this.dailyWaitingForAppraisal && this.dailyRetryAt && Date.now() >= this.dailyRetryAt) {
      this.dailyDue = true
      this.dailyRetryAt = 0
    }
    if (!this.dailyDue) return
    return this.lane('daily', async () => {
      this.dailyDue = false
      // A round that fails is asked again after the retry window; each known outcome below sets its own state.
      this.dailyRetryAt = Date.now() + DAILY_RETRY_MS * this.pace
      const due = await this.mind.call<Due>('review-due', { tick: false })
      if (due.daily !== true && (due.state === 'paused' || typeof due.daily === 'boolean')) {
        this.dailyRetryAt = 0
        return this.quiet('daily', due)
      }
      this.note('daily', { state: 'running' })
      const answer = await this.mind.run<Answer>('daily')
      this.note('daily', answer)
      const waitReason = answer.reason ?? answer.waiting_reason ?? ''
      if (answer.state === 'waiting' && APPRAISAL_WAITS.has(waitReason)) {
        this.dailyWaitingForAppraisal = true
        this.dailyRetryAt = 0
      } else if (answer.state === 'waiting' || answer.state === 'failed') {
        this.dailyWaitingForAppraisal = false
        this.dailyRetryAt = Date.now() + DAILY_RETRY_MS * this.pace
      } else {
        this.dailyWaitingForAppraisal = false
        this.dailyRetryAt = 0
      }
    })
  }

  /** The enrichment lane: this stretch's note, memories of archived wishes, and memory jobs. */
  private enrich(knownDue = false) {
    return this.lane('enrichment', async () => {
      if (!knownDue) {
        const due = await this.mind.call<Due>('review-due', { tick: false })
        if (due.enrichment !== true) return this.quiet('enrichment', due)
      }
      this.note('enrichment', { state: 'running' })
      this.note('enrichment', await this.mind.run<Answer>('review-enrichment'))
    })
  }
}
