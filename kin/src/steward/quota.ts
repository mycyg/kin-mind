import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, globSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { SpecialistProfile } from './orchestrator-config.js'
import type { QuotaSource, QuotaWindow, QuotaWindowKind, SpecialistQuota, SpecialistQuotaState } from './swarm-contracts.js'

export const LOW_QUOTA_THRESHOLD = 20
export const ACTIVE_PROBE_TTL_MS = 30 * 60_000
export const LOCAL_ROLLOUT_TTL_MS = 3 * 60_000
export const PASSIVE_FRESH_TTL_MS = 30 * 60_000
export const MAX_STALE_AGE_MS = 90 * 60_000
export const MANUAL_DEBOUNCE_MS = 2_000
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 2 * 60_000
const BACKOFF_MS = [60_000, 120_000, 5 * 60_000, 15 * 60_000]
const PROBE_TIMEOUT_MS = 30_000
const ROLLOUT_TAIL_BYTES = 64 * 1024
const MAX_LATEST_ROLLOUT_FILES = 8
const MAX_ROLLOUT_DATE_DIRS_SCANNED = 60
const MAX_ROLLOUT_NONEMPTY_DAYS = 14
const QUOTA_CACHE_VERSION = 1
const MAX_QUOTA_CACHE_BYTES = 1024 * 1024
const SAFE_BUCKET_KEY_RE = /^(?:agy-cli|codex-cli|claude-cli)::[^/\\]{1,100}$/
const VALID_WINDOWS = new Set<QuotaWindowKind>(['5h', 'weekly', 'other'])
const VALID_SOURCES = new Set<QuotaSource>(['live-probe', 'stream-passive', 'local-session', 'rate-limit-fallback'])
const VALID_LIMIT_REASONS = new Set<'rate-limit' | 'quota-exhausted'>(['rate-limit', 'quota-exhausted'])

export type QuotaObservation = {
  windows: Array<Omit<QuotaWindow, 'stale'>>
  group?: string
  warning?: boolean
  limitedUntil?: string
  limitReason?: 'rate-limit' | 'quota-exhausted'
}

export interface QuotaProbes {
  probeAgy?: (profile: SpecialistProfile, signal: AbortSignal) => Promise<Map<string, QuotaObservation> | undefined>
  probeCodexLocal?: (profile: SpecialistProfile, signal: AbortSignal) => QuotaObservation | undefined | Promise<QuotaObservation | undefined>
  cachePath?: string
  isExternalExecDisabled?: () => boolean
  resolveBinary?: (profile: SpecialistProfile) => string | undefined
  log?: (message: string) => void
  now?: () => number
}

function clampPercent(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

function toIso(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Unix seconds (< 1e12) vs milliseconds (>= 1e12)
    const ms = value < 1e12 ? value * 1000 : value
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  return undefined
}

function windowFromMinutes(minutes: unknown): { window: QuotaWindowKind; windowMinutes?: number } {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return { window: 'other' }
  const mins = Math.round(minutes)
  if (mins >= 240 && mins <= 360) return { window: '5h', windowMinutes: mins }
  if (mins >= 9600 && mins <= 10800) return { window: 'weekly', windowMinutes: mins }
  return { window: 'other', windowMinutes: mins }
}

/** Map an AGY model identifier to its official quota group name without guessing unknown aliases. */
export function agyGroupForModel(model: string): string | undefined {
  const m = model.trim().toLowerCase()
  if (!m) return undefined
  if (/^(?:gemini|models\/gemini|orchestrator)/.test(m) || /\b(?:neon|carbon|helium|hydrogen)\b/.test(m)) {
    return 'Gemini Models'
  }
  if (/^(?:claude|gpt|o[134])/.test(m) || /\b(?:opus|sonnet|haiku|astra|codex)\b/.test(m)) {
    return 'Claude and GPT models'
  }
  return undefined
}

/** Parse `agy usage --json` stdout into per-group QuotaObservations. */
export function parseAgyUsageJson(stdout: string, observedAt: string): Map<string, QuotaObservation> {
  const groups = new Map<string, QuotaObservation>()
  const text = stdout.trim()
  if (!text) return groups
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // Some CLI builds emit trailing/leading lines around JSON; try last JSON object line.
    const line = text.split(/\r?\n/).findLast(l => l.trimStart().startsWith('{'))
    if (!line) return groups
    try { parsed = JSON.parse(line) } catch { return groups }
  }
  const root = parsed as { command?: { name?: string; data?: { groups?: unknown[] } }; data?: { groups?: unknown[] } }
  const rawGroups = root?.command?.data?.groups ?? root?.data?.groups
  if (!Array.isArray(rawGroups)) return groups
  for (const item of rawGroups) {
    const g = item as { name?: unknown; buckets?: unknown[] }
    if (typeof g?.name !== 'string' || !g.name.trim() || !Array.isArray(g.buckets)) continue
    const windows: Array<Omit<QuotaWindow, 'stale'>> = []
    for (const bucket of g.buckets) {
      const b = bucket as { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown }
      if (typeof b?.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue
      const remainingPercent = clampPercent(b.remaining_fraction * 100)
      if (remainingPercent === undefined) continue
      const wRaw = typeof b.window === 'string' ? b.window.toLowerCase() : ''
      const window: QuotaWindowKind = wRaw === '5h' ? '5h' : wRaw === 'weekly' ? 'weekly' : 'other'
      windows.push({
        window,
        ...(window === '5h' ? { windowMinutes: 300 } : window === 'weekly' ? { windowMinutes: 10080 } : {}),
        remainingPercent,
        resetAt: toIso(b.reset_time),
        observedAt,
        source: 'live-probe',
      })
    }
    if (windows.length) {
      groups.set(g.name.trim(), { group: g.name.trim(), windows })
    }
  }
  return groups
}

function parseCodexLimitObject(obj: unknown, observedAt: string, source: QuotaSource): QuotaObservation | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const rl = obj as Record<string, unknown>
  const windows: Array<Omit<QuotaWindow, 'stale'>> = []
  for (const slot of ['primary', 'secondary'] as const) {
    const raw = rl[slot]
    if (!raw || typeof raw !== 'object') continue
    const w = raw as Record<string, unknown>
    const used = typeof w.usedPercent === 'number' ? w.usedPercent
      : typeof w.used_percent === 'number' ? w.used_percent : undefined
    if (used === undefined || !Number.isFinite(used)) continue
    const remainingPercent = clampPercent(100 - used)
    if (remainingPercent === undefined) continue
    const mins = w.windowDurationMins ?? w.window_minutes
    const { window, windowMinutes } = windowFromMinutes(mins)
    const resetAt = toIso(w.resetsAt ?? w.resets_at)
    windows.push({ window, windowMinutes, remainingPercent, resetAt, observedAt, source })
  }
  if (!windows.length) return undefined
  const reached = rl.rateLimitReachedType ?? rl.rate_limit_reached_type
  const exhausted = windows.some(w => w.remainingPercent === 0) || (typeof reached === 'string' && reached.trim().length > 0)
  const earliestReset = windows.filter(w => w.remainingPercent === 0 && w.resetAt).map(w => w.resetAt!).sort()[0]
  return {
    group: typeof rl.limitId === 'string' ? rl.limitId : typeof rl.limit_id === 'string' ? rl.limit_id : 'codex',
    windows,
    ...(exhausted ? { limitedUntil: earliestReset, limitReason: 'quota-exhausted' as const } : {}),
  }
}

/** Parse a Codex rollout JSONL chunk (tail) for the newest `token_count` `rate_limits` record. */
export function parseCodexRolloutTail(chunk: string, fallbackObservedAt: string): QuotaObservation | undefined {
  const lines = chunk.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim()
    if (!line || !line.startsWith('{') || !line.includes('rate_limits')) continue
    try {
      const rec = JSON.parse(line) as { timestamp?: unknown; payload?: { type?: unknown; rate_limits?: unknown } }
      if (rec?.payload?.type !== 'token_count' || !rec.payload.rate_limits) continue
      const observedAt = toIso(rec.timestamp) ?? fallbackObservedAt
      const parsed = parseCodexLimitObject(rec.payload.rate_limits, observedAt, 'local-session')
      if (parsed) return parsed
    } catch { /* ignore partial first line from tail slice */ }
  }
  return undefined
}

/**
 * Parse a passive Claude Code `stream-json` `rate_limit_event`.
 * Note: Claude SDK `rate_limit_info.utilization` is documented as a 0..1 fraction (handles >1 defensively).
 */
export function parseClaudeRateLimitEvent(event: Record<string, unknown>, observedAt: string): QuotaObservation | undefined {
  if (event.type !== 'rate_limit_event') return undefined
  const info = (event.rate_limit_info ?? event.rateLimitInfo) as Record<string, unknown> | undefined
  if (!info || typeof info !== 'object') return undefined
  const rawType = String(info.rateLimitType ?? info.rate_limit_type ?? '').toLowerCase()
  const window: QuotaWindowKind = rawType.includes('five_hour') || rawType === '5h' ? '5h'
    : rawType.includes('seven_day') || rawType.includes('weekly') ? 'weekly' : 'other'
  const windowMinutes = window === '5h' ? 300 : window === 'weekly' ? 10080 : undefined
  const resetAt = toIso(info.resetsAt ?? info.resets_at)
  const status = String(info.status ?? '').toLowerCase()
  const rawUtil = typeof info.utilization === 'number' && Number.isFinite(info.utilization) ? info.utilization : undefined
  const remainingPercent = rawUtil !== undefined
    ? clampPercent(rawUtil <= 1 ? (1 - rawUtil) * 100 : 100 - rawUtil)
    : status === 'rejected' ? 0 : undefined

  const windows: Array<Omit<QuotaWindow, 'stale'>> = []
  if (remainingPercent !== undefined || resetAt) {
    windows.push({ window, windowMinutes, remainingPercent, resetAt, observedAt, source: 'stream-passive' })
  }
  return {
    group: rawType.includes('opus') ? 'claude-opus' : rawType.includes('sonnet') ? 'claude-sonnet' : 'claude',
    windows,
    ...(status === 'allowed_warning' ? { warning: true } : {}),
    ...(status === 'rejected' ? { limitedUntil: resetAt, limitReason: 'quota-exhausted' as const } : {}),
  }
}

export function claudeBucketKeyForModel(model: string): 'opus' | 'sonnet' | 'default' {
  const m = model.trim().toLowerCase()
  if (m.includes('opus')) return 'opus'
  if (m.includes('sonnet')) return 'sonnet'
  return 'default'
}

function readRolloutFileTail(path: string): QuotaObservation | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0) return undefined
    const buf = Buffer.alloc(Math.min(st.size, ROLLOUT_TAIL_BYTES))
    const n = readSync(fd, buf, 0, buf.length, st.size - buf.length)
    return parseCodexRolloutTail(buf.toString('utf8', 0, n), st.mtime.toISOString())
  } finally { closeSync(fd) }
}

function listSubdirsDesc(dir: string, pattern: RegExp): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.isSymbolicLink() && pattern.test(d.name))
      .map(d => d.name)
      .sort((a, b) => b.localeCompare(a))
  } catch {
    return []
  }
}

function observationTimeMs(obs: QuotaObservation): number {
  let max = -Infinity
  for (const w of obs.windows) {
    const ms = Date.parse(w.observedAt)
    if (Number.isFinite(ms) && ms > max) max = ms
  }
  return max
}

// Called before cleanup, only for the thread emitted by this isolated CLI invocation.
export function readCodexRollout(home: string, thread: string): QuotaObservation | undefined {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(thread)) return
  const root = join(home, 'sessions')
  try {
    if (realpathSync(root) !== root) return
    const files = globSync('????/??/??/rollout-*-' + thread + '.jsonl', { cwd: root })
    if (files.length !== 1) return
    const path = join(root, files[0]!)
    if (realpathSync(path) !== path) return
    return readRolloutFileTail(path)
  } catch { return undefined } // Absent or unreadable history provides no quota evidence.
}

/**
 * Pure read-only scan of `${CODEX_HOME || ~/.codex}/sessions/YYYY/MM/DD/rollout-*.jsonl`
 * returning the freshest valid `token_count.rate_limits` observation without subprocesses or network I/O.
 */
export function readLatestCodexRollout(
  codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'),
  maxFiles = MAX_LATEST_ROLLOUT_FILES,
): QuotaObservation | undefined {
  if (!codexHome) return undefined
  const limit = Math.max(1, Math.floor(maxFiles))
  const root = join(codexHome, 'sessions')
  let realRoot: string
  try {
    if (!lstatSync(root).isDirectory()) return undefined
    realRoot = realpathSync(root)
  } catch {
    return undefined
  }
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep

  type Candidate = { full: string; rel: string; dateKey: string; name: string; mtimeMs: number }
  const candidates: Candidate[] = []
  let dirsScanned = 0
  let nonEmptyDays = 0

  outer: for (const yyyy of listSubdirsDesc(realRoot, /^\d{4}$/)) {
    const yearDir = join(realRoot, yyyy)
    for (const mm of listSubdirsDesc(yearDir, /^\d{2}$/)) {
      const monthDir = join(yearDir, mm)
      for (const dd of listSubdirsDesc(monthDir, /^\d{2}$/)) {
        if (dirsScanned++ >= MAX_ROLLOUT_DATE_DIRS_SCANNED) break outer
        const dayDir = join(monthDir, dd)
        let entries
        try { entries = readdirSync(dayDir, { withFileTypes: true }) } catch { continue }
        const dateKey = `${yyyy}/${mm}/${dd}`
        let foundInDay = 0
        for (const entry of entries) {
          if (entry.isSymbolicLink() || !entry.isFile()) continue
          if (!entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) continue
          const full = join(dayDir, entry.name)
          try {
            const st = lstatSync(full)
            if (!st.isFile() || st.nlink !== 1 || st.size <= 0) continue
            candidates.push({ full, rel: join(yyyy, mm, dd, entry.name), dateKey, name: entry.name, mtimeMs: st.mtimeMs })
            foundInDay++
          } catch { /* skip unreadable entry */ }
        }
        if (foundInDay > 0) {
          nonEmptyDays++
          if (nonEmptyDays >= MAX_ROLLOUT_NONEMPTY_DAYS || (nonEmptyDays >= 3 && candidates.length >= limit * 4)) {
            break outer
          }
        }
      }
    }
  }

  candidates.sort((a, b) =>
    b.mtimeMs - a.mtimeMs
    || b.dateKey.localeCompare(a.dateKey)
    || b.name.localeCompare(a.name),
  )

  let best: { obs: QuotaObservation; obsMs: number } | undefined
  for (const cand of candidates.slice(0, limit)) {
    try {
      const realFile = realpathSync(cand.full)
      const expected = join(realRoot, cand.rel)
      if (realFile !== expected || !realFile.startsWith(rootPrefix)) continue
      const obs = readRolloutFileTail(realFile)
      if (!obs?.windows.length) continue
      const obsMs = observationTimeMs(obs)
      if (!best || obsMs > best.obsMs) {
        best = { obs, obsMs }
      }
    } catch { /* skip unreadable or raced file */ }
  }
  return best?.obs
}

interface StoredBucket {
  group?: string
  windows: Map<string, Omit<QuotaWindow, 'stale'>>
  warning?: boolean
  limitedUntil?: string
  limitReason?: 'rate-limit' | 'quota-exhausted'
  lastObservedMs?: number
}

interface ProbeMeta {
  lastSuccessMs?: number
  lastAttemptMs?: number
  failures: number
  nextRetryMs: number
  inFlight?: Promise<void>
}

export interface QuotaTracker {
  snapshot(profiles: readonly SpecialistProfile[]): SpecialistQuota[]
  refresh(profiles: readonly SpecialistProfile[], opts?: { force?: boolean; specialistId?: string; signal?: AbortSignal }): Promise<boolean>
  isRefreshing(): boolean
  observe(profile: SpecialistProfile, event: Record<string, unknown>): void
  observeRollout(profile: SpecialistProfile, observation: QuotaObservation): void
  observeCompleted(profile: SpecialistProfile): void
  markLimited(profile: SpecialistProfile, evidence: { stderr?: string; retryAfterMs?: number; limitedUntil?: string; reason?: 'rate-limit' | 'quota-exhausted' }): void
  invalidate(): void
  dispose(): void
}

function windowKey(w: Pick<QuotaWindow, 'window' | 'windowMinutes'>): string {
  return w.window === 'other' && w.windowMinutes ? `other:${w.windowMinutes}` : w.window
}

function ttlFor(source: QuotaSource): number {
  if (source === 'live-probe') return ACTIVE_PROBE_TTL_MS
  if (source === 'local-session') return LOCAL_ROLLOUT_TTL_MS
  return PASSIVE_FRESH_TTL_MS
}

function parseRetryAfterMs(stderr: string): number | undefined {
  const sec = /retry[-_ ]?after[:\s=]+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)?/i.exec(stderr)
  if (sec) {
    const n = Number(sec[1])
    if (Number.isFinite(n) && n > 0 && n <= 3600) return Math.round(n * 1000)
  }
  const min = /try again in\s+(\d+)\s*(?:m|min|minutes)/i.exec(stderr)
  if (min) {
    const n = Number(min[1])
    if (Number.isFinite(n) && n > 0 && n <= 180) return n * 60_000
  }
  return undefined
}

function sameWindow(a: Omit<QuotaWindow, 'stale'>, b: Omit<QuotaWindow, 'stale'>): boolean {
  return a.window === b.window
    && a.windowMinutes === b.windowMinutes
    && a.remainingPercent === b.remainingPercent
    && a.resetAt === b.resetAt
    && a.observedAt === b.observedAt
    && a.source === b.source
}

function sanitizeGroup(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 80 || /[/\\]/.test(trimmed)) return undefined
  return trimmed
}

function sanitizeWindow(raw: unknown): Omit<QuotaWindow, 'stale'> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const w = raw as Record<string, unknown>
  if (typeof w.window !== 'string' || !VALID_WINDOWS.has(w.window as QuotaWindowKind)) return undefined
  if (typeof w.source !== 'string' || !VALID_SOURCES.has(w.source as QuotaSource)) return undefined
  const observedAt = toIso(w.observedAt)
  if (!observedAt) return undefined
  const resetAt = toIso(w.resetAt)
  const remainingPercent = typeof w.remainingPercent === 'number' ? clampPercent(w.remainingPercent) : undefined
  const windowMinutes = typeof w.windowMinutes === 'number' && Number.isFinite(w.windowMinutes) && w.windowMinutes > 0
    ? Math.round(w.windowMinutes) : undefined
  if (remainingPercent === undefined && !resetAt) return undefined
  return {
    window: w.window as QuotaWindowKind,
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(resetAt ? { resetAt } : {}),
    observedAt,
    source: w.source as QuotaSource,
  }
}

function loadQuotaCache(cachePath: string, currentMs: number): Map<string, StoredBucket> {
  const out = new Map<string, StoredBucket>()
  let rawText: string
  try {
    const fd = openSync(cachePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = fstatSync(fd)
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_QUOTA_CACHE_BYTES) return out
      const buf = Buffer.alloc(st.size)
      const n = readSync(fd, buf, 0, buf.length, 0)
      rawText = buf.toString('utf8', 0, n)
    } finally { closeSync(fd) }
  } catch {
    return out
  }

  let parsed: unknown
  try { parsed = JSON.parse(rawText) } catch { return out }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
  const doc = parsed as { version?: unknown; buckets?: unknown }
  if (doc.version !== QUOTA_CACHE_VERSION || !doc.buckets || typeof doc.buckets !== 'object' || Array.isArray(doc.buckets)) {
    return out
  }

  for (const [key, rawBucket] of Object.entries(doc.buckets as Record<string, unknown>)) {
    if (!SAFE_BUCKET_KEY_RE.test(key) || !rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
    const rb = rawBucket as Record<string, unknown>
    const windows = new Map<string, Omit<QuotaWindow, 'stale'>>()
    let maxObsMs = 0
    if (Array.isArray(rb.windows)) {
      for (const item of rb.windows) {
        const w = sanitizeWindow(item)
        if (!w) continue
        const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN
        if (Number.isFinite(resetMs) && currentMs >= resetMs) continue
        const obsMs = Date.parse(w.observedAt)
        const k = windowKey(w)
        const prev = windows.get(k)
        if (prev && Date.parse(prev.observedAt) > obsMs) continue
        windows.set(k, w)
        if (Number.isFinite(obsMs) && obsMs > maxObsMs) maxObsMs = obsMs
      }
    }
    const rawReason = typeof rb.limitReason === 'string' && VALID_LIMIT_REASONS.has(rb.limitReason as 'rate-limit' | 'quota-exhausted')
      ? rb.limitReason as 'rate-limit' | 'quota-exhausted' : undefined
    const rawUntil = toIso(rb.limitedUntil)
    const untilMs = rawUntil ? Date.parse(rawUntil) : NaN
    const activeLimit = !!rawReason && Number.isFinite(untilMs) && currentMs < untilMs
    const group = sanitizeGroup(rb.group)
    const warning = rb.warning === true ? true : undefined
    const storedLastObs = typeof rb.lastObservedMs === 'number' && Number.isFinite(rb.lastObservedMs) && rb.lastObservedMs > 0
      ? rb.lastObservedMs : undefined
    const lastObservedMs = maxObsMs > 0 ? maxObsMs : (activeLimit ? storedLastObs : undefined)

    if (windows.size === 0 && !activeLimit) continue
    out.set(key, {
      ...(group ? { group } : {}),
      windows,
      ...(warning && windows.size > 0 ? { warning } : {}),
      ...(activeLimit ? { limitReason: rawReason, limitedUntil: rawUntil } : {}),
      ...(lastObservedMs !== undefined ? { lastObservedMs } : {}),
    })
  }
  return out
}

function saveQuotaCache(
  cachePath: string,
  buckets: ReadonlyMap<string, StoredBucket>,
  currentMs: number,
  log?: (message: string) => void,
): void {
  const serialized: Record<string, {
    group?: string
    windows: Array<Omit<QuotaWindow, 'stale'>>
    warning?: boolean
    limitedUntil?: string
    limitReason?: 'rate-limit' | 'quota-exhausted'
    lastObservedMs?: number
  }> = {}

  for (const [key, b] of buckets) {
    if (!SAFE_BUCKET_KEY_RE.test(key)) continue
    const windows: Array<Omit<QuotaWindow, 'stale'>> = []
    for (const raw of b.windows.values()) {
      const w = sanitizeWindow(raw)
      if (!w) continue
      const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN
      if (Number.isFinite(resetMs) && currentMs >= resetMs) continue
      windows.push(w)
    }
    const rawReason = b.limitReason && VALID_LIMIT_REASONS.has(b.limitReason) ? b.limitReason : undefined
    const rawUntil = toIso(b.limitedUntil)
    const untilMs = rawUntil ? Date.parse(rawUntil) : NaN
    const activeLimit = !!rawReason && Number.isFinite(untilMs) && currentMs < untilMs
    if (windows.length === 0 && !activeLimit) continue
    const group = sanitizeGroup(b.group)
    const lastObservedMs = typeof b.lastObservedMs === 'number' && Number.isFinite(b.lastObservedMs) && b.lastObservedMs > 0
      ? Math.round(b.lastObservedMs) : undefined
    serialized[key] = {
      ...(group ? { group } : {}),
      windows,
      ...(b.warning === true && windows.length > 0 ? { warning: true } : {}),
      ...(activeLimit ? { limitReason: rawReason, limitedUntil: rawUntil } : {}),
      ...(lastObservedMs !== undefined ? { lastObservedMs } : {}),
    }
  }

  const tmp = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify({ version: QUOTA_CACHE_VERSION, buckets: serialized }, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    chmodSync(tmp, 0o600)
    renameSync(tmp, cachePath)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    log?.(`swarm quota cache save: ${(error as Error).message}`)
  }
}

export function createQuotaTracker(probes: QuotaProbes = {}): QuotaTracker {
  const now = () => probes.now?.() ?? Date.now()
  const buckets = probes.cachePath ? loadQuotaCache(probes.cachePath, now()) : new Map<string, StoredBucket>()
  const meta = new Map<string, ProbeMeta>()
  const abortController = new AbortController()
  let disposed = false

  const persistCache = () => {
    if (disposed || !probes.cachePath) return
    saveQuotaCache(probes.cachePath, buckets, now(), probes.log)
  }

  const binKey = (p: SpecialistProfile) => probes.resolveBinary?.(p) ?? p.binaryPath ?? p.backend
  const sourceKey = (p: SpecialistProfile) => `${p.backend}::${binKey(p)}`

  const bucketKeysFor = (p: SpecialistProfile): string[] => {
    if (p.backend === 'agy-cli') {
      const group = agyGroupForModel(p.model)
      return group ? [`${p.backend}::${group}`] : []
    }
    if (p.backend === 'claude-cli') {
      const bk = claudeBucketKeyForModel(p.model)
      return bk === 'default' ? [`${p.backend}::default`] : [`${p.backend}::${bk}`, `${p.backend}::default`]
    }
    if (p.backend === 'codex-cli') return [`${p.backend}::codex`]
    return []
  }

  const getOrCreateBucket = (key: string): StoredBucket => {
    let b = buckets.get(key)
    if (!b) {
      b = { windows: new Map() }
      buckets.set(key, b)
    }
    return b
  }

  const getOrCreateMeta = (key: string): ProbeMeta => {
    let m = meta.get(key)
    if (!m) {
      m = { failures: 0, nextRetryMs: 0 }
      meta.set(key, m)
    }
    return m
  }

  const mergeObservation = (key: string, obs: QuotaObservation) => {
    const existing = buckets.get(key)
    if (existing && obs.windows.length && obs.windows.every(w => Date.parse(w.observedAt) < (existing.lastObservedMs ?? 0))) return
    const b = existing ?? getOrCreateBucket(key)
    let changed = !existing
    if (obs.group && b.group !== obs.group) {
      b.group = obs.group
      changed = true
    }
    let maxMs = b.lastObservedMs ?? 0
    for (const w of obs.windows) {
      const k = windowKey(w)
      const prev = b.windows.get(k)
      const nextMs = Date.parse(w.observedAt)
      const prevMs = prev ? Date.parse(prev.observedAt) : 0
      // Never let an older delayed probe overwrite a fresher execution observation.
      if (prev && Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs < prevMs) continue
      if (!prev || !sameWindow(prev, w)) {
        b.windows.set(k, { ...w })
        changed = true
      }
      if (Number.isFinite(nextMs) && nextMs > maxMs) maxMs = nextMs
    }
    if (maxMs > 0 && b.lastObservedMs !== maxMs) {
      b.lastObservedMs = maxMs
      changed = true
    }
    if (obs.warning !== undefined) {
      if (b.warning !== obs.warning) {
        b.warning = obs.warning
        changed = true
      }
      if (!obs.windows.length) {
        const ts = now()
        if (b.lastObservedMs !== ts) {
          b.lastObservedMs = ts
          changed = true
        }
      }
    }
    if (obs.limitReason) {
      if (!obs.windows.length) {
        const ts = now()
        if (b.lastObservedMs !== ts) {
          b.lastObservedMs = ts
          changed = true
        }
      }
      const nextUntil = obs.limitedUntil ?? new Date((b.lastObservedMs ?? now()) + MAX_STALE_AGE_MS).toISOString()
      if (b.limitReason !== obs.limitReason || b.limitedUntil !== nextUntil) {
        b.limitReason = obs.limitReason
        b.limitedUntil = nextUntil
        changed = true
      }
    } else if (obs.windows.length && obs.windows.every(w => w.remainingPercent === undefined || w.remainingPercent > 0)) {
      if (b.limitReason === 'quota-exhausted') {
        delete b.limitReason
        delete b.limitedUntil
        changed = true
      }
    }
    if (changed) persistCache()
  }

  const evaluateBucket = (p: SpecialistProfile, b: StoredBucket | undefined, currentMs: number): SpecialistQuota => {
    if (p.backend === 'dsh-route' || p.backend === 'kin-ephemeral') {
      return { specialistId: p.id, backend: p.backend, state: 'not-applicable', windows: [], stale: false }
    }
    if (!b) {
      return { specialistId: p.id, backend: p.backend, state: 'unknown', windows: [], stale: false }
    }

    const windows: QuotaWindow[] = []
    for (const w of b.windows.values()) {
      const obsMs = Date.parse(w.observedAt)
      const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN
      const hasValidReset = Number.isFinite(resetMs)
      const stale = hasValidReset
        ? currentMs >= resetMs
        : (!Number.isFinite(obsMs) || currentMs - obsMs > MAX_STALE_AGE_MS)
      windows.push({ ...w, stale })
    }
    windows.sort((a, c) => (a.window === '5h' ? -1 : c.window === '5h' ? 1 : a.window.localeCompare(c.window)))

    const activeWindows = windows.filter(w => !w.stale)
    const percents = activeWindows.map(w => w.remainingPercent).filter((v): v is number => v !== undefined)
    const remainingPercent = percents.length ? Math.min(...percents) : undefined

    const limMs = b.limitedUntil ? Date.parse(b.limitedUntil) : undefined
    const activeLimit = !!b.limitReason && (limMs === undefined || !Number.isFinite(limMs) || currentMs < limMs)

    let state: SpecialistQuotaState = 'unknown'
    if (activeLimit || remainingPercent === 0) state = 'limited'
    else if (remainingPercent !== undefined) state = remainingPercent < LOW_QUOTA_THRESHOLD ? 'low' : 'available'
    else if (b.warning && activeWindows.length) state = 'low'

    const allStale = windows.length > 0 && activeWindows.length === 0 && !activeLimit
    const observedAt = b.lastObservedMs ? new Date(b.lastObservedMs).toISOString() : undefined
    return {
      specialistId: p.id,
      backend: p.backend,
      state: allStale ? 'unknown' : state,
      group: b.group,
      windows,
      remainingPercent,
      observedAt,
      stale: allStale,
      ...(activeLimit ? { limitedUntil: b.limitedUntil, limitReason: b.limitReason } : {}),
    }
  }

  const runProbeForSource = (p: SpecialistProfile, force: boolean, parentSignal?: AbortSignal): Promise<void> | undefined => {
    if (disposed || probes.isExternalExecDisabled?.()) return undefined
    const isAgy = p.backend === 'agy-cli' && !!probes.probeAgy
    const isCodexLocal = p.backend === 'codex-cli' && !!probes.probeCodexLocal
    if (!isAgy && !isCodexLocal) return undefined
    const sKey = sourceKey(p)
    const m = getOrCreateMeta(sKey)
    if (m.inFlight) return m.inFlight

    const currentMs = now()
    const probeTtl = isCodexLocal ? LOCAL_ROLLOUT_TTL_MS : ACTIVE_PROBE_TTL_MS
    if (force) {
      if (m.lastAttemptMs && currentMs - m.lastAttemptMs < MANUAL_DEBOUNCE_MS) return undefined
    } else {
      if (m.lastSuccessMs && currentMs - m.lastSuccessMs < probeTtl) return undefined
      if (m.nextRetryMs && currentMs < m.nextRetryMs) return undefined
    }

    m.lastAttemptMs = currentMs
    let task!: Promise<void>
    let finished = false
    task = (async () => {
      const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
      const signal = parentSignal
        ? AbortSignal.any([abortController.signal, parentSignal, timeout])
        : AbortSignal.any([abortController.signal, timeout])
      let succeeded = false
      try {
        if (isAgy) {
          const result = await probes.probeAgy?.(p, signal)
          if (!disposed && result && result.size > 0) {
            for (const [group, obs] of result) mergeObservation(`${p.backend}::${group}`, obs)
            succeeded = true
          }
        } else if (isCodexLocal) {
          const maybe = probes.probeCodexLocal?.(p, signal)
          const local = maybe && typeof (maybe as PromiseLike<QuotaObservation | undefined>).then === 'function'
            ? await maybe : maybe as QuotaObservation | undefined
          if (!disposed && local && local.windows.length > 0) {
            mergeObservation(`${p.backend}::codex`, local)
            succeeded = true
          }
        }
      } catch (error) {
        probes.log?.(`swarm quota probe (${p.backend}): ${(error as Error).message}`)
      } finally {
        const doneMs = now()
        if (succeeded) {
          m.lastSuccessMs = doneMs
          m.failures = 0
          m.nextRetryMs = 0
        } else if (!disposed) {
          const backoff = BACKOFF_MS[Math.min(m.failures, BACKOFF_MS.length - 1)]!
          m.failures++
          m.nextRetryMs = doneMs + backoff
        }
        finished = true
        if (m.inFlight === task) m.inFlight = undefined
      }
    })()
    if (!finished) m.inFlight = task
    return task
  }

  return {
    snapshot(profiles) {
      const currentMs = now()
      return profiles.map(p => {
        if (p.backend === 'dsh-route' || p.backend === 'kin-ephemeral') {
          return { specialistId: p.id, backend: p.backend, state: 'not-applicable', windows: [], stale: false }
        }
        const keys = bucketKeysFor(p)
        const [model, shared] = keys.map(k => buckets.get(k))
        if (!model || !shared) return evaluateBucket(p, model ?? shared, currentMs)
        // A model-specific weekly allowance and the shared account limit both apply.
        const limit = [model, shared].filter(b => b.limitReason)
          .sort((a, b) => Date.parse(b.limitedUntil!) - Date.parse(a.limitedUntil!))[0]
        return evaluateBucket(p, {
          group: model.group ?? shared.group,
          windows: new Map([...model.windows, ...Array.from(shared.windows, ([k, v]) => ['shared-' + k, v] as const)]),
          lastObservedMs: Math.max(model.lastObservedMs ?? 0, shared.lastObservedMs ?? 0),
          warning: model.warning || shared.warning, limitReason: limit?.limitReason, limitedUntil: limit?.limitedUntil,
        }, currentMs)
      })
    },
    async refresh(profiles, opts = {}) {
      if (disposed || probes.isExternalExecDisabled?.()) return false
      const targets = profiles.filter(p => p.enabled && (!opts.specialistId || p.id === opts.specialistId))
      const seenSources = new Set<string>()
      const tasks: Promise<void>[] = []
      for (const p of targets) {
        const sKey = sourceKey(p)
        if (seenSources.has(sKey)) continue
        seenSources.add(sKey)
        const task = runProbeForSource(p, !!opts.force, opts.signal)
        if (task) tasks.push(task)
      }
      if (!tasks.length) return false
      await Promise.allSettled(tasks)
      return true
    },
    isRefreshing() {
      for (const m of meta.values()) if (m.inFlight) return true
      return false
    },
    observe(profile, event) {
      if (disposed) return
      const observedAt = new Date(now()).toISOString()
      if (profile.backend === 'claude-cli') {
        const obs = parseClaudeRateLimitEvent(event, observedAt)
        if (!obs) return
        const target = obs.group === 'claude-opus' ? 'opus' : obs.group === 'claude-sonnet' ? 'sonnet' : 'default'
        mergeObservation(`${profile.backend}::${target}`, obs)
      } else if (profile.backend === 'codex-cli') {
        const payload = event.payload as Record<string, unknown> | undefined
        const rl = payload?.rate_limits ?? event.rate_limits ?? event.rateLimits
        if (!rl) return
        const obs = parseCodexLimitObject(rl, observedAt, 'stream-passive')
        if (obs) mergeObservation(`${profile.backend}::codex`, obs)
      }
    },
    observeRollout(profile, observation) {
      if (!disposed && profile.backend === 'codex-cli') mergeObservation(`${profile.backend}::codex`, observation)
    },
    observeCompleted(profile) {
      if (disposed) return
      let changed = false
      for (const k of bucketKeysFor(profile)) {
        const b = buckets.get(k)
        if (b && b.limitReason === 'rate-limit') {
          delete b.limitReason
          delete b.limitedUntil
          changed = true
        }
      }
      if (changed) persistCache()
    },
    markLimited(profile, evidence) {
      if (disposed) return
      const keys = bucketKeysFor(profile)
      if (!keys.length) return
      const currentMs = now()
      const delayMs = evidence.retryAfterMs ?? (evidence.stderr ? parseRetryAfterMs(evidence.stderr) : undefined) ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
      const until = evidence.limitedUntil ?? new Date(currentMs + delayMs).toISOString()
      const reason = evidence.reason ?? 'rate-limit'
      mergeObservation(keys[0]!, { windows: [], limitedUntil: until, limitReason: reason })
    },
    invalidate() {
      for (const m of meta.values()) {
        m.lastSuccessMs = undefined
        m.nextRetryMs = 0
      }
    },
    dispose() {
      disposed = true
      abortController.abort(new Error('disposed'))
    },
  }
}

/** Format a UTC reset timestamp into stable local phrasing so prompt context doesn't churn every minute. */
export function formatResetClock(resetAt: string | undefined, nowMs = Date.now()): string {
  if (!resetAt) return ''
  const ms = Date.parse(resetAt)
  if (!Number.isFinite(ms) || ms <= nowMs) return ''
  const target = new Date(ms)
  const cur = new Date(nowMs)
  const hh = String(target.getHours()).padStart(2, '0')
  const mm = String(target.getMinutes()).padStart(2, '0')
  const sameDay = target.getFullYear() === cur.getFullYear() && target.getMonth() === cur.getMonth() && target.getDate() === cur.getDate()
  if (sameDay) return `${hh}:${mm}`
  const tomorrow = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1)
  if (target.getFullYear() === tomorrow.getFullYear() && target.getMonth() === tomorrow.getMonth() && target.getDate() === tomorrow.getDate()) {
    return `明天 ${hh}:${mm}`
  }
  const daysDiff = Math.floor((new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime() - new Date(cur.getFullYear(), cur.getMonth(), cur.getDate()).getTime()) / 86_400_000)
  if (daysDiff > 0 && daysDiff < 7) {
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    return `${weekdays[target.getDay()]} ${hh}:${mm}`
  }
  return `${target.getMonth() + 1}月${target.getDate()}日 ${hh}:${mm}`
}

const RESET_BUCKET_MS = 30 * 60_000

function resetBucket(resetAt: string | undefined, nowMs: number): string {
  if (!resetAt) return ''
  const ms = Date.parse(resetAt)
  if (!Number.isFinite(ms) || ms <= nowMs) return ''
  return String(Math.round(ms / RESET_BUCKET_MS))
}

/**
 * Coarse stability key for prompt-context caching: groups remaining % into 10% bands
 * and rounds reset clocks to 30m buckets so 1% ticks do not churn `<system-reminder>`.
 */
export function quotaBandKey(quotas: readonly SpecialistQuota[], nowMs = Date.now()): string {
  const parts: string[] = []
  for (const q of quotas) {
    if (q.state === 'not-applicable' || q.state === 'unknown' || q.stale) continue
    const winKeys: string[] = []
    for (const w of q.windows) {
      if (w.stale || w.remainingPercent === undefined) continue
      const label = w.window === 'other' && w.windowMinutes ? `other:${w.windowMinutes}` : w.window
      const band = w.remainingPercent === 0 ? '0' : String(Math.floor(w.remainingPercent / 10))
      winKeys.push(`${label}:${band}:${resetBucket(w.resetAt, nowMs)}`)
    }
    const lim = q.state === 'limited' ? `lim:${q.limitReason ?? ''}:${resetBucket(q.limitedUntil, nowMs)}` : ''
    if (winKeys.length || lim) {
      parts.push(`${q.specialistId}|${q.state}|${winKeys.join(',')}|${lim}`)
    }
  }
  return parts.join(';')
}

/** Concise dynamic context block injected into Kin's Swarm commander prompt before each model step. */
export function formatQuotaForKin(quotas: readonly SpecialistQuota[], nowMs = Date.now()): string {
  const lines: string[] = []
  for (const q of quotas) {
    if (q.state === 'not-applicable' || q.state === 'unknown' || q.stale) continue
    const parts: string[] = []
    for (const w of q.windows) {
      if (w.stale || w.remainingPercent === undefined) continue
      const label = w.window === '5h' ? '5 小时' : w.window === 'weekly' ? '本周' : w.windowMinutes ? `${Math.round(w.windowMinutes / 60)} 小时` : '当前窗口'
      const reset = formatResetClock(w.resetAt, nowMs)
      parts.push(`${label}剩 ${w.remainingPercent}%${reset ? `（${reset} 恢复）` : ''}`)
    }
    if (q.state === 'limited') {
      const reset = formatResetClock(q.limitedUntil, nowMs)
      const tag = q.limitReason === 'quota-exhausted' ? '额度已用尽' : '暂时限流'
      parts.push(`${tag}${reset ? `（预计 ${reset} 恢复）` : ''}`)
    }
    if (parts.length) lines.push(`${q.specialistId}：${parts.join('；')}。`)
  }
  if (!lines.length) return ''
  return '当前订阅余量（本地时间）：\n' + lines.join('\n')
}

export function shouldWarmBackend(m: ProbeMeta | undefined, nowMs: number, source: QuotaSource = 'live-probe'): boolean {
  if (!m?.lastSuccessMs) return true
  return nowMs - m.lastSuccessMs >= ttlFor(source)
}
