/** The page's side of KIN's host routes (src/index.ts), and the shapes Core answers with. */
import { isOperationRoute } from '../operations.js'
import type { AmbientSnapshot } from '../ambient.js'
import type { AppearanceConfig } from '../appearance.js'
import type { Weather35, SavedWeatherConfig } from '../weather-qweather.js'
import type { CycleTracker, Item, RoutineView } from '../calendar.js'
import type { Reply } from '../timeline.js'
import type { RearviewEntry, RearviewStats } from '../health/rearview.js'
import type { RoomEvent } from '../steward/room.js'
import type { TaskAllowRule } from '../steward/work.js'
export type { AmbientSnapshot } from '../ambient.js'
import type { OpenWait, OwnerQuestion, RunState, SeatState } from '../steward/swarm-contracts.js'
export type { SeatState, OwnerReply } from '../steward/swarm-contracts.js'
import { useCallback, useEffect, useRef, useState } from 'react'

/** While the page is being left, what is still sent has to outlive it. A browser keeps no more than 64 KB for that. */
let leaving = false
if (typeof window !== 'undefined') {
  // Deferred edits flush on the first event. A cancelled navigation may never reach pagehide.
  window.addEventListener('beforeunload', () => {
    leaving = true
    setTimeout(() => { leaving = false }, 0)
  }, true)
  window.addEventListener('pagehide', () => { leaving = true }, true)
  window.addEventListener('pageshow', () => { leaving = false })
}
const OUTLIVES = 20_000

// Browser-relative routes: the page's carrier resolves them against its own base.
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message) }
}
const pendingReads = new Map<string, Promise<unknown>>()
function readKey(route: string) {
  const url = new URL(route, typeof document === 'undefined' || !document.baseURI ? 'http://localhost/' : document.baseURI)
  url.searchParams.sort()
  url.hash = ''
  return url.href
}
export function api<T>(route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  // A new folder selection must probe Git again even if an obsolete selection is still pending.
  if (signal || body !== undefined || route.startsWith('api/kin/fs/list?')) return request<T>(route, body, signal)
  const key = readKey(route)
  const reading = pendingReads.get(key)
  if (reading) return reading as Promise<T>
  const next = request<T>(route).finally(() => {
    if (pendingReads.get(key) === next) pendingReads.delete(key)
  })
  pendingReads.set(key, next)
  return next
}
async function request<T>(route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  if (body && typeof body === 'object' && isOperationRoute('/' + route.replace(/^\//, ''))) {
    body = { async: true, requestId: crypto.randomUUID(), ...body }
  }
  const text = JSON.stringify(body)
  const response = await fetch(route, body === undefined
    ? { signal, headers: { accept: 'application/json' } }
    : { signal, method: 'POST', keepalive: leaving && text.length < OUTLIVES, headers: { accept: 'application/json', 'content-type': 'application/json' }, body: text })
  let value
  try {
    if (response.text) {
      const raw = await response.text()
      value = raw.length ? JSON.parse(raw) : {}
    } else value = await response.json()
  } catch (cause) {
    signal?.throwIfAborted()
    if (response.ok) throw new Error('服务器响应不完整，请重试。', { cause })
  }
  if (!response.ok) throw new ApiError(value?.error ?? `${response.status} ${response.statusText}`, response.status, value?.code)
  const id = value?.operationId ?? value?.id
  if (body !== undefined && response.status === 202 && typeof id === 'string' && id) {
    const kind = route.replace(/^\/?api\/kin\//, '').split('?')[0]!
    const operation: KinOperation = { id, kind, startedAt: Date.now() }
    if (kind === 'impressions/refresh') {
      const person = (body as { personId?: string }).personId
      operation.personId = person || null
    }
    saveOperations([...listKinOperations().filter(entry => entry.id !== id), operation])
    value = await resumeKinOperation<T>(operation, signal)
  }
  if (route === 'api/kin/wechat-archive/purge' ||
    ((route === 'api/kin/chat/message-memory' || route === 'api/kin/memories/action') && value?.deleted)) {
    refEvents.dispatchEvent(new Event('purge'))
  }
  return value as T
}

export interface KinOperation { id: string; kind: string; startedAt: number; personId?: string | null }
export interface OperationProgress {
  done?: number; total?: number; batches?: number; remainingDirty?: boolean | number
  processedPeople?: number; remainingPeople?: number; doneBatches?: number
}
const operationKey = 'kin.pendingOperations'
function saveOperations(entries: KinOperation[]) {
  try {
    if (entries.length) sessionStorage.setItem(operationKey, JSON.stringify(entries))
    else sessionStorage.removeItem(operationKey)
  } catch { /* Private browsing can disable storage. Polling still works. */ }
}
export function listKinOperations(): KinOperation[] {
  try {
    const rows = JSON.parse(sessionStorage.getItem(operationKey) ?? '[]')
    if (!Array.isArray(rows)) return []
    const valid = rows.filter(row => typeof row?.id === 'string' && typeof row.kind === 'string' && Number.isFinite(row.startedAt))
    if (valid.length !== rows.length) saveOperations(valid)
    return valid
  } catch { return [] }
}

type ProgressListener = (progress: OperationProgress) => void
const polling = new Map<string, Promise<unknown>>()
const watching = new Map<string, Set<(value?: OperationProgress) => void>>()
export function resumeKinOperation<T>(entry: KinOperation, signal?: AbortSignal): Promise<T> {
  const { id, kind } = entry
  const existing = polling.get(id)
  if (existing) return existing as Promise<T>
  const notify = (progress?: OperationProgress) => watching.get(kind)?.forEach(listener => listener(progress))
  notify({})
  const poll = awaitKinOperation<T>(id, signal, notify).finally(() => { polling.delete(id); notify(undefined) })
  polling.set(id, poll)
  return poll
}

/** A remounted view follows the existing request, without submitting it again. */
export function useKinOperation<T>(kind: string, finished: (value: T, entry: KinOperation) => void, failed: (reason: unknown, entry: KinOperation) => void) {
  const [progress, setProgress] = useState<OperationProgress>()
  const handlers = useRef({ finished, failed })
  handlers.current = { finished, failed }
  useEffect(() => {
    let here = true
    const listeners = watching.get(kind) ?? new Set<(value?: OperationProgress) => void>()
    watching.set(kind, listeners)
    listeners.add(setProgress)
    const pending = listKinOperations().filter(entry => entry.kind === kind)
    if (pending.length) {
      setProgress({})
      void Promise.allSettled(pending.map(entry => resumeKinOperation<T>(entry))).then(results => {
        if (!here) return
        setProgress(undefined)
        for (const [index, result] of results.entries()) {
          if (result.status === 'fulfilled') handlers.current.finished(result.value, pending[index]!)
          else handlers.current.failed(result.reason, pending[index]!)
        }
      })
    }
    return () => { here = false; listeners.delete(setProgress) }
  }, [kind])
  return progress
}

export function operationWords(progress?: OperationProgress) {
  if (!progress) return ''
  const { done, total, processedPeople, remainingPeople, remainingDirty } = progress
  const batches = progress.doneBatches ?? progress.batches
  return [
    done && (total ? '已整理 ' + done + ' / ' + total : '已整理 ' + done + ' 项'),
    processedPeople && '想过了 ' + processedPeople + ' 位',
    batches && '理完了 ' + batches + ' 批',
    remainingPeople ? '还有 ' + remainingPeople + ' 位' : typeof remainingDirty === 'number' && remainingDirty ? '还有 ' + remainingDirty + ' 项' : remainingDirty && '还有些没理完',
  ].filter(Boolean).join('，')
}

export async function awaitKinOperation<T>(operationId: string, signal?: AbortSignal, onProgress?: ProgressListener): Promise<T> {
  const route = 'api/kin/operations/' + encodeURIComponent(operationId)
  const clear = () => saveOperations(listKinOperations().filter(entry => entry.id !== operationId))
  for (let delay = 500; ; delay = Math.min(delay * 2, 4000)) {
    signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal?.reason) }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', cancel)
        resolve()
      }, delay)
      signal?.addEventListener('abort', cancel, { once: true })
    })
    signal?.throwIfAborted()
    const op = await request<{ id?: string; operationId?: string; progress?: OperationProgress; status?: string; state?: string; result: T; error?: string }>(route, undefined, signal)
      .catch(error => {
        if (error instanceof ApiError && [404, 410].includes(error.status)) clear()
        throw error
      })
    const id = op.operationId ?? op.id
    if (id !== undefined && id !== operationId) { clear(); throw new Error('操作编号不匹配。') }
    if (op.progress) onProgress?.(op.progress)
    switch (op.state ?? op.status) {
      case 'done':
      case 'completed':
      case 'partial': clear(); return op.result
      case 'expired':
      case 'error':
      case 'failed': clear(); throw new Error(op.error || '这次没能完成，请再试一次。')
      case 'cancelled': clear(); throw new Error(op.error || '操作已取消。')
      case 'queued':
      case 'pending':
      case 'running': break
      default: clear(); throw new Error('没有读到任务进度，请稍后再试。')
    }
  }
}

export interface PhonePairing { url: string; code: string; expiresIn: number; tlsPinSha256?: string }

export async function pairPhoneRelay(signal?: AbortSignal): Promise<PhonePairing> {
  const { url, code, expiresIn, tlsPinSha256 } = await api<PhonePairing>('api/kin/phone-relay/pair', {}, signal)
  if (!url || !code || !(expiresIn > 0)) throw new Error('配对码没能生成，请再试一次。')
  return { url, code, expiresIn, ...(tlsPinSha256 ? { tlsPinSha256 } : {}) }
}

export function phonePairingJson({ url, code, tlsPinSha256 }: PhonePairing): string {
  return JSON.stringify({ url, code, ...(tlsPinSha256 ? { tlsPinSha256 } : {}) })
}

// In-memory bounded SWR cache across tab switches so returning to a section renders immediately with zero flash.
const CACHE_MAX = 128
const cache = new Map<string, unknown>()
function setCache(key: string, value: unknown) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}
export function invalidateApi(prefix?: string) {
  for (const key of pendingReads.keys()) {
    if (!prefix || (prefix.includes('?') && !prefix.endsWith('?') ? key === readKey(prefix) : key.includes(prefix))) pendingReads.delete(key)
  }
  if (!prefix) return cache.clear()
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key)
}

const stale = new Set<(prefix: string) => void>()
/** Whoever shows something from there on another page reads it again now. It is called once one's own reading is under way, which is then not asked for twice. */
export function tellOthers(prefix: string) {
  for (const notify of stale) notify(prefix)
}

export function useDebouncedQuery(search: string) {
  const [query, setQuery] = useState(search.trim())
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300)
    return () => clearTimeout(timer)
  }, [search])
  return query
}

/** Tick every second while `active` is true (paused when tab is hidden, stopped immediately when idle). */
export function useNowTick(active: boolean, everyMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) setNow(Date.now())
    }, everyMs)
    return () => clearInterval(id)
  }, [active, everyMs])
  return now
}

/** One route's latest answer, cached across unmounts, reloaded on demand and, when asked, every `everyMs` (static or derived from current data). */
export function useApi<T>(route: string | undefined, everyMs?: number | ((data: T | undefined) => number | undefined)) {
  const cached = () => ({ route, data: route ? cache.get(route) as T | undefined : undefined, error: undefined as string | undefined, errorStatus: undefined as number | undefined })
  const [result, setResult] = useState(cached)
  const routeRef = useRef(route)
  const latest = useRef(0)
  const inFlight = useRef<{ route: string; asked: number } | undefined>(undefined)
  routeRef.current = route
  useEffect(() => {
    latest.current++
    inFlight.current = undefined
    setResult(cached())
  }, [route])
  const reload = useCallback((overrideRoute?: unknown) => {
    const target = routeRef.current
    if (!target) return Promise.resolve()
    if (inFlight.current?.route === target) invalidateApi(target)
    const asked = ++latest.current
    inFlight.current = { route: target, asked }
    return api<T>(typeof overrideRoute === 'string' ? overrideRoute : target)
      .then((value) => {
        if (target === routeRef.current && asked === latest.current) {
          setCache(target, value)
          setResult({ route: target, data: value, error: undefined, errorStatus: undefined })
        }
      })
      .catch((reason: unknown) => {
        if (target === routeRef.current && asked === latest.current) {
          const error = reason instanceof Error ? reason.message : String(reason)
          setResult(previous => previous.route === target ? { ...previous, error, errorStatus: (reason as { status?: number })?.status } : previous)
        }
      })
      .finally(() => {
        if (inFlight.current?.asked === asked) inFlight.current = undefined
      })
  }, [])
  // During a filter change, the previous result is still in state until effects run.
  const { data, error, errorStatus } = result.route === route ? result : cached()
  const intervalMs = typeof everyMs === 'function' ? everyMs(data) : everyMs
  const rested = useRef(false)
  useEffect(() => {
    if (!route) return
    void reload()
    return () => {
      latest.current++
      inFlight.current = undefined
    }
  }, [route, reload])
  useEffect(() => {
    if (!route || !intervalMs) {
      rested.current = true
      return
    }
    // Gate polling on visibility (!document.hidden), not focus, so side-by-side desktop usage stays live.
    // Keep auto-refresh single-flight per route so slow responses (> intervalMs) are never dropped forever.
    const refresh = () => {
      if (!document.hidden && inFlight.current?.route !== routeRef.current) void reload()
    }
    if (rested.current) refresh() // after a rest it looks at once
    rested.current = false
    const timer = setInterval(refresh, intervalMs)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [route, reload, intervalMs])
  useEffect(() => {
    if (!route) return
    const onStale = (prefix: string) => {
      if (!route.startsWith(prefix)) return
      if (inFlight.current?.route === route && pendingReads.has(readKey(route))) return
      void reload()
    }
    stale.add(onStale)
    return () => { stale.delete(onStale) }
  }, [route, reload])
  return { data, error, errorStatus, reload }
}

export function notifyVoiceConfigChanged() {
  invalidateApi('api/kin/hear')
  window.dispatchEvent(new Event('kin-voice-config'))
}

export type ApprovalMode = 'yolo' | 'auto' | 'kin-approve' | 'human-approve'

export interface SpecialistProfile {
  id: string
  enabled: boolean
  backend: 'claude-cli' | 'codex-cli' | 'agy-cli' | 'dsh-route' | 'kin-ephemeral'
  binaryPath?: string
  approvalMode?: ApprovalMode
  model: string
  reasoningEffort?: string
  strengths: string
  weaknesses: string
  notes: string
}
export interface OrchestratorConfigData {
  configVersion?: number
  kinHostReadAccess?: 'off' | 'workspace-watch' | 'full-home'
  wechatBrokerMode?: 'strict' | 'brokered'
  kinApprovalPolicy?: 'off' | 'safe-auto' | 'commander-full'
  kinMasterMemoryRecall?: boolean
  specialistMcp?: boolean
  specialistPeerAsk?: 'off' | 'via-kin'
  swarmSentinel?: boolean
  swarmEnabled: boolean
  enableGitWorktrees: boolean
  maxWorktreesPerWork: number
  externalWorkRoot: string
  applyToCreation: boolean
  quotaAwareDispatch?: boolean
  showSpecialistQuota?: boolean
  claudeCnDesensitize?: boolean
  claudeSensitiveTerms?: string[]
  claudeDesensitizeModel?: string
  maxGlobalSlots: number
  maxSlotsPerWork: number
  backendSlots: Record<SpecialistProfile['backend'], number>
  workTotalBudgetSec: number
  maxBackendLaunchesPerWork: number
  roomRelayLimit: number
  maxRelayDepth: number
  orchestrationPrinciple: string
  specialists: SpecialistProfile[]
  masterRoute: Route[]
}
export interface OrchestratorStatusData {
  swarmEnabled: boolean
  externalExecDisabled: boolean
  recoveryState: 'pending' | 'ready' | 'conflict'
  recoveryError?: string
  activeProcs: number
  activeWorktrees: number
  specialists: Pick<SpecialistProfile, 'id' | 'backend' | 'model' | 'enabled' | 'reasoningEffort' | 'approvalMode'>[]
}
export interface SpecialistTestResult {
  ok: boolean
  id: string
  backend: SpecialistProfile['backend']
  health: string
  detail?: string
}
export type QuotaSource = 'live-probe' | 'stream-passive' | 'local-session' | 'rate-limit-fallback'
export interface QuotaWindow {
  window: '5h' | 'weekly' | 'other'
  windowMinutes?: number
  remainingPercent?: number
  resetAt?: string
  observedAt: string
  source: QuotaSource
  stale: boolean
}
export interface SpecialistQuota {
  specialistId: string
  backend: SpecialistProfile['backend']
  state: 'available' | 'low' | 'limited' | 'unknown' | 'not-applicable'
  group?: string
  windows: QuotaWindow[]
  remainingPercent?: number
  observedAt?: string
  stale: boolean
  limitedUntil?: string
  limitReason?: 'rate-limit' | 'quota-exhausted'
}
export interface QuotaResponse {
  configVersion: number
  refreshing: boolean
  quotas: SpecialistQuota[]
}
export interface WorkRoomApprovalMeta {
  reviewer: 'kin-approver' | 'human'
  decision: 'allow' | 'deny' | 'escalate'
  action?: string
  targetSpecialistId?: string
  reason?: string
}
export interface WorkRoomMessage {
  agrees?: string[]
  weave?: RoomEvent['weave']
  seq: number
  generation: number
  batchId?: string
  seatIndex?: number
  seatTotal?: number
  runId: string
  specialistId: string
  kind: 'speech' | 'relay' | 'status'
  message: string
  target?: string
  source_seq?: number
  chain: string[]
  artifact_ids: string[]
  timestamp?: string
  retracted?: boolean
  seatOutcome?: 'ok' | 'failed' | 'timeout' | 'aborted'
  approval?: WorkRoomApprovalMeta
}
export interface WorkRoomResponse { workId: string; generation: number; oldestSeq?: number | null; newestSeq?: number | null; hasMore?: boolean; messages: WorkRoomMessage[] }

export interface ActiveSpecialistRun {
  runId: string
  specialistId: string
  generation: number
  role: 'work' | 'polish' | 'audit'
  auditMode?: 'cross-specialist' | 'independent-session'
  startedAt: string
  state?: RunState
  lastActivityAt?: string
  progress?: { text: string; count: number; at: number }
}
export interface WorkFile { name: string; path: string; size?: number; mtimeMs?: number; url?: string }
export interface WorkApproval { id: string; question: string; detail?: string; fullDetail?: string; askedAt: number }
export interface WaitingApproval { canAlwaysAllow?: boolean; specialistId?: string; plain?: string; means?: string; id: string; tool: string; summary: string; detail?: string }

export type WorkAsk = ({ kind: 'approval' } & WaitingApproval) | ({ kind: 'question'; choices?: string[] } & OwnerQuestion)
export interface WorkNotice {
  id: string
  expectedGeneration: number
  eventId: string
  kind: 'approval' | 'question' | 'completion' | 'stalled'
  preview?: string
}
export interface WorkOutput { runId: string; text: string; codePoints: number; nextOffset?: number }

export type WorkLaunch = ({ scratch: true; folder?: never } | { folder: string; scratch?: never }) & {
  task: string; label?: string; requestId?: string; sourceMessageId?: string
  wechatQuery?: string; allowedSpecialists?: string[]; enableWorktrees?: boolean; seedFiles?: string[]
  seatModes?: Record<string, ApprovalMode>; defaultSeatMode?: ApprovalMode
  round: 'apart' | 'together'; expectedConfigVersion: number
}
export const resumeWork = (input: { id: string; expectedGeneration: number; requestId: string }) =>
  api<{ ok: boolean }>('api/kin/work/resume', input)
export const lastSleep = () => api<{ run: { started_at: string; archived: number; synthesized: number } | null }>('api/kin/memory/sleep/last')
export const sleepArchive = (offset = 0) => api<{ items: { archive_id: string; content: string; archived_at: string; restorable: boolean }[]; total: number }>('api/kin/memory/sleep/archive?limit=50&offset=' + offset)

export interface Work {
  artifacts?: { path: string; bytes?: number }[]
  progressPct?: number
  round?: WorkLaunch['round']
  mergeStatus?: string
  mergeConflicts?: string[]
  archivedAt?: string
  blindBatches?: Array<{ batchId: string; generation: number; seatTotal: number; okCount: number; sealed: boolean; unsealedAt?: string }>
  allowRules?: TaskAllowRule[]
  configVersion?: number
  doing?: Array<{
    runId: string
    specialistId: string
    state: RunState
    role?: 'work' | 'polish' | 'audit'
    auditMode?: 'cross-specialist' | 'independent-session'
    startedAt?: string
    lastActivityAt?: string
    waits: OpenWait[]
    progress?: { text: string; count: number; at: number }
  }>
  recent?: { seq: number; runId: string; message: string }
  still?: { running: boolean; since: string; lastActivityAt?: string; leadActive?: boolean }
  blind?: { total: number; completed: number }
  seatStates?: SeatState[]
  asks?: WorkAsk[]
  gateRejections?: number
  adjustment?: { approvalId: string; revision: number; reminded?: boolean; scope?: string }
  awaitingAdjustment?: boolean
  auditRunId?: string
  id: string
  label: string
  generation?: number
  recipeRevision?: number
  swarm?: boolean
  team?: boolean
  scratch?: boolean
  creation?: boolean
  allowedSpecialists?: string[]
  activeRuns?: ActiveSpecialistRun[]
  spokenSpecialists?: string[]
  enableWorktrees?: boolean
  auditMode?: 'cross-specialist' | 'independent-session'
  pendingApprovalCount?: number
  tainted?: 'wechat-sensitive' | false
  labelRef?: string
  resultRef?: string
  gateVerdict?: string
  gateReason?: string
  failureCode?: string
  failureReason?: string
  roomCount?: number
  folder: string
  state: 'running' | 'done' | 'stopped' | 'failed' | 'interrupted'
  started: string
  ended?: string
  result?: string
  progress?: string
  files?: WorkFile[]
  stagedInputs?: Array<{ name: string; bytes: number; note?: string; stagedAt?: string }>
  waiting?: WaitingApproval[]
  pendingApproval?: WorkApproval | null
  crew?: {
    members: { name: string; status: 'running' | 'inactive' | 'provisioning' | 'failed'; job?: string }[]
    tasks: { title: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted'; owner?: string }[]
  }
}

export interface WorkSummary {
  work: Work[]
  total?: number
  hasMore?: boolean
  summary?: WorkSummaryCounts
  notices?: WorkNotice[]
}
export interface WorkSummaryCounts {
  priorityWorkId?: string | null
  running: number
  waiting: number
  issue: number
  attention: number
  total: number
}
export interface SpecialistModelOption {
  id: string
  name: string
  provider?: string
  group?: string
  efforts?: string[]
  defaultEffort?: string
  embeddedEffort?: boolean
  effortCapability?: 'model-declared' | 'cli-hint' | 'embedded' | 'kin-channel' | 'unsupported' | string
}
export interface CliCandidateOption {
  path: string
  label: string
  isDefault?: boolean
}
export interface OrchestratorModelsData {
  models: Record<SpecialistProfile['backend'], SpecialistModelOption[]>
  claudeReference: SpecialistModelOption[]
  cliCandidates: Record<'codex-cli' | 'claude-cli' | 'agy-cli', CliCandidateOption[]>
  dshProviders?: {
    id: string
    name: string
    models: { id: string; name: string; efforts: string[]; defaultEffort?: string }[]
  }[]
  ok?: boolean
  warnings?: string[]
}

export type ThemePresetId = 'sakura' | 'glacier' | 'sage' | 'terracotta' | 'aurora' | 'graphite' | 'custom'
export type ColorMode = 'system' | 'light' | 'dark'
export type SurfaceMode = 'glass' | 'frosted' | 'solid'
export type DefaultSection = 'now' | 'swarm' | 'chat'
export type LocationSource = 'phone_fallback_manual' | 'phone' | 'manual'
export type LivingGlassAppearance = NonNullable<AppearanceConfig['livingGlass']>
export interface AppearanceData {
  locationSource?: LocationSource
  uiShell?: 'classic' | 'living-glass'
  livingGlass?: LivingGlassAppearance | null
  preset: ThemePresetId
  colorMode: ColorMode
  surface: SurfaceMode
  defaultSection: DefaultSection
  customColors?: { accent: string; secondary: string; sky: string } | null
  wallpaperDisplay: { blur: number; scrim: number; position: string }
  wallpaper: { version: string; mime: string } | null
}
export type FsPurpose = 'browse-dir' | 'project-folder' | 'wechat-db' | 'audio' | 'binary'
export interface FsEntry { name: string; path: string; kind: 'directory' | 'file'; isGit?: boolean }
export interface FsListData {
  current: string
  parent: string | null
  home: string
  hostLabel: string
  shortcuts: { label: string; path: string; isGit?: boolean }[]
  entries: FsEntry[]
}
export interface FsPickResult {
  unsupported?: boolean
  cancelled?: boolean
  mode: 'native' | 'browse'
  path?: string
  isGitRepo?: boolean
  overlapsDataDir?: boolean
  error?: string
}
export interface DetectedToolsData {
  python: CliCandidateOption[]
  ffmpeg: CliCandidateOption[]
}

export const KIN_REF_RE = /@kin-ref:[A-Za-z0-9_-]+/g
export function extractClientKinRefs(text: string): string[] {
  return [...new Set(text.match(KIN_REF_RE))]
}
export async function resolveSensitiveRefs(refs: string[]): Promise<Record<string, string>> {
  if (!refs.length) return {}
  const { resolved } = await api<{ resolved: Record<string, string> }>('api/kin/sensitive-ref', { refs })
  return resolved
}
export function replaceSensitiveRefs(text: string, resolved: Readonly<Record<string, string>>, fallback = '（内容已撤回）'): string {
  return text.replace(KIN_REF_RE, ref => resolved[ref] ?? fallback)
}

// Only the purge signal is shared. Each mounted view owns its plaintext and drops unused entries.
const refEvents = new EventTarget()
export function useSensitiveRefs(texts: readonly (string | undefined)[]) {
  const key = [...new Set(texts.flatMap(text => text ? extractClientKinRefs(text) : []))].sort().join(' ')
  const [resolved, setResolved] = useState<Record<string, string>>({})
  useEffect(() => {
    const refs = key ? key.split(' ') : []
    const active = new Set(refs)
    if (Object.keys(resolved).some(ref => !active.has(ref))) {
      setResolved(Object.fromEntries(refs.filter(ref => ref in resolved).map(ref => [ref, resolved[ref]])))
    }
    if (!refs.length) return
    let latest = 0
    const load = async (requested: string[]) => {
      if (!requested.length) return
      const asked = ++latest
      let result: Record<string, string>
      try {
        result = await resolveSensitiveRefs(requested)
      } catch {
        result = Object.fromEntries(requested.map(ref => [ref, '（内容暂时无法读取）']))
      }
      if (asked !== latest) return
      const updates = Object.fromEntries(requested.map(ref => [ref, result[ref] ?? '（内容已撤回）']))
      setResolved(previous => ({ ...previous, ...updates }))
    }
    void load(refs.filter(ref => !(ref in resolved)))
    const refresh = () => { if (!document.hidden) void load(refs) }
    const purge = () => { setResolved({}); void load(refs) }
    refEvents.addEventListener('purge', purge)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    const timer = setInterval(refresh, 30_000)
    return () => {
      latest++
      clearInterval(timer)
      refEvents.removeEventListener('purge', purge)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [key])
  const resolve = useCallback((text: string) => replaceSensitiveRefs(text, resolved, '…'), [resolved])
  return { resolved, resolve }
}

export interface Dimension { label: string; group: string; value: number; baseline: number; reason?: string }
export interface Group { id: string; label: string; members: string[] }
export interface Wish {
  id: string; status: string; kind?: 'contact' | 'explore' | 'create'
  topic?: string; content?: string; strength?: number; expired?: boolean
}
export interface Concern { id: string; status?: string; kind?: string; content?: string; topic?: string; intensity?: number }
export interface Plan { id: string; title?: string; goal?: string; status: string; updated_at?: string; steps?: { id: string; goal: string; state: string; not_before?: string | null; execution?: { host_gate?: { state: string; reason: string | null; max_per_day: number; sent_today: number } | null } }[] }

export interface HomeDrives {
  intimacy?: { value: number; threshold?: number; high?: boolean }
  enabled?: boolean
  mode?: string
  boredom?: { value: number; threshold?: number; bored?: boolean; last_engaging_at?: string | null }
}

export interface Home {
  overview: { affect_layers?: { feeling?: string; undertone?: { text?: string } } }
  state: {
    dimensions: Record<string, Dimension>
    dimension_groups: Group[]
    desires: Wish[]
    concerns: Concern[]
    easing_omitted?: number
    rhythm?: { status?: string; phase?: string }
    affect_layers?: { feeling?: { text?: string }; undertone?: { text?: string }; vitals?: { heart_rate_bpm?: number; status?: string } }
    /** Her latest review: what she made of things, in her words, and when. */
    appraisal_summary?: { at?: string; reason?: string } | null
  }
  drives?: HomeDrives
  liveness: {
    last?: { contact_sent_at?: string | null; wish_created_at?: string | null; exploration_at?: string | null }
    contact_funnel?: { idle_decisions_24h?: Record<string, number> }
  }
  plans: Plan[]
  /** Her background lanes' latest rounds (heartbeat.ts); a lane that never ran is absent. */
  heartbeat: Partial<Record<'review' | 'daily' | 'enrichment' | 'preparation', Beat>>
  /** When she means to think things over again, as she set it herself. */
  nextReview: string | null
  chat: { sessionId: string } | null
}

export interface WorldSummary {
  diary?: { count: number; latest?: string }
  dreams?: { count: number; latest?: string }
  letters?: { pending: number; ready: number; opened: number }
  wander?: { count: number; latest?: string }
  creations?: { count: number; fresh: boolean }
  windowNotes?: { count: number; enabled: boolean }
  memes?: { count: number }
  impressions?: { count: number; peopleCount: number; enabled: boolean }
}

export type ImpressionBucket = 'fact' | 'preference' | 'dated_cue' | 'recent'
export interface ImpressionSuggestion {
  suggestedText: string
  suggestedBucket?: ImpressionBucket | null
  action: 'update' | 'retire'
  reason?: string | null
  createdAt?: string | null
}
export interface ImpressionItem {
  id: string
  personId: string
  bucket: ImpressionBucket
  text: string
  asOf?: string | null
  expiresAt?: string | null
  recallHint?: string | null
  basis: string
  updatedAt: string
  pendingSuggestion?: ImpressionSuggestion | null
}
export interface PersonImpressionCard {
  personId: string
  name: string
  revision: number
  refreshedAt: string | null
  dirty: boolean
  charCount: number
  budget: number
  rendered: string
  items: ImpressionItem[]
}
export interface ImpressionsResponse {
  enabled: boolean
  budget: number
  people: PersonImpressionCard[]
}

const impressionReasons: Record<string, string> = {
  'inferred-conflict': '她猜到的和原来记的不一样',
  'owner-edited-conflict': '和你亲手改过的内容不一样',
  'owner-edited-suggested': '这句你改过，等你看过再改',
  'owner-edited-retire-suggested': '这句你改过，等你点头再拿掉',
  'targeted-retirement': '新消息说这件事已经过去了',
  'stale-evidence': '原来的依据有些旧了',
  duplicate: '这件事已经记过了',
  'low-confidence': '她还拿不准',
  'invalid-text': '这句话没说清楚',
  'invalid-evidence': '没找到能印证这句话的记录',
  'unrelated-shared-fact': '还看不出这件事和这个人有关',
  'invalid-as-of': '事情发生的日期不清楚',
  'invalid-expires-at': '还不清楚该记到哪天',
  'dated-cue-missing-date': '还没说是哪一天',
  'dated-cue-relative-time': '还得确认具体日期',
  'recent-already-expired': '这件事的期限已经过了',
  'expired-retired': '到期的印象已经收起来了',
  'no-delta': '没有新的线索',
  'no-change': '这次没有变化',
  'evidence-erased-during-run': '整理时，相关记录被删掉了',
}
export function impressionReason(reason?: string | null): string {
  const text = reason?.trim() ?? ''
  const fallback = '还需要再确认一下'
  if (Object.hasOwn(impressionReasons, text)) return impressionReasons[text]!
  const translated = text.replace(/\b(?:[a-z]+(?:[-_][a-z0-9]+)+|duplicate)\b/gi, code => impressionReasons[code] ?? fallback)
  return /[\u3400-\u9fff]/.test(translated) ? translated : fallback
}

interface ImpressionChanges {
  updatedOwnerEdited?: { previous_text?: string; previousText?: string; text: string }[]
  retiredOwnerEdited?: { previous_text?: string; previousText?: string }[]
  rejectedUpserts?: { text?: string; reason?: string }[]
}
export interface ImpressionRefreshDetail {
  personId: string
  outcome?: string
  error?: string | null
  batchesRun?: number
  hasMore?: boolean
  remainingDirty?: boolean
  acceptedUpserts?: number
  retired?: number
  suggestionsAdded?: number
}
export interface ImpressionRefreshResponse extends ImpressionChanges {
  ok: boolean
  refreshed: string[]
  skipped: string[]
  failed: string[]
  hasMore: boolean
  batchesRun: number
  remainingDirty?: boolean
  error?: string | null
  details: (ImpressionRefreshDetail & ImpressionChanges & { reason?: string })[]
}

export function impressionRefreshMessage(
  result: ImpressionRefreshResponse, people: PersonImpressionCard[], all: boolean,
): { note: string; error?: string } {
  const { refreshed = [], skipped = [], failed = [], details = [] } = result
  const name = (id: string) => people.find(p => p.personId === id)?.name || '这位联系人'
  const batches = result.batchesRun > 0 ? `已连续整理 ${result.batchesRun} 批，` : ''
  const progress = result.hasMore || result.remainingDirty ? batches + '仍有剩余记忆待继续整理' : ''
  if (failed.length || result.ok === false || result.error) {
    const reasons = details.filter(d => d.error).map(d => `${name(d.personId)}：${impressionReason(d.error)}`)
    if (result.error && !details.some(d => d.error === result.error)) reasons.unshift(impressionReason(result.error))
    const withoutReason = failed.filter(id => !details.some(d => d.personId === id && d.error))
    if (withoutReason.length) reasons.push(withoutReason.map(name).join('、'))
    const error = reasons.length ? '整理失败：' + reasons.join('；') : '整理失败'
    const updated = refreshed.length ? '已整理 ' + refreshed.map(name).join('、') : ''
    return { error, note: [updated, progress].filter(Boolean).join('。') }
  }
  if (progress) return { note: progress }
  if (!all) return { note: refreshed.length ? '已重新整理' : skipped.length ? '已是最新，暂无新变化' : '整理完成' }
  if (refreshed.length && skipped.length) return { note: `已整理 ${refreshed.length} 位，${skipped.length} 位已是最新` }
  if (refreshed.length) return { note: `已整理 ${refreshed.length} 位联系人的印象` }
  return { note: skipped.length ? '所有联系人的印象都已是最新' : '全部整理完成' }
}

export interface MemeItem {
  id: string
  file: string
  url: string
  description: string
  tags?: string[]
  useCount: number
  width?: number
  height?: number
  animated?: boolean
  addedAt?: string
}

export interface WindowNote {
  id: string
  summary: string
  created_at: string
  conversation_id?: string
  exchanges?: number
}
export interface WindowNotes { enabled: boolean; notes: WindowNote[] }

export interface MemoryTopic {
  id: string
  title: string
  count?: number
  updated_at?: string
  kind?: string
}

export interface MainMemoryEvent {
  id: string
  title: string
  text?: string
  revision: number
  occurred_at: string
  updated_at?: string
  aliases?: string[]
}

export interface MainMemoryEventDetail extends MainMemoryEvent {
  summaryState?: string | null
  summaryText?: string
  narrative: { text: string; basis?: string }[]
  conclusions: { text: string }[]
  pending: { text: string }[]
  corrections: { text: string }[]
  unresolved: string[]
  memberCount?: number
}

export interface ExploreControls {
  paused: boolean
  directions: string[]
  frequency: string
  minIntervalMinutes: number
  interests: { tag: string; kind: string; strength: number }[]
}

export interface CreationArtifact { path: string; name: string; bytes: number }
export interface CreationItem {
  id: string
  plan_id: string
  title: string
  step_goal?: string
  summary?: string
  finished_at: string
  artifacts: CreationArtifact[]
}
export interface TraitItem {
  id: string
  category: string
  text: string
  revision: number
  status: 'candidate' | 'established' | 'revoked' | 'needs_review' | string
  reason?: string
  updated_at?: string
}
export interface ElsewhereTurn {
  id: string
  role: string
  text: string
  at: string
  channel: string
  kind?: string
  state?: string
}

export interface Beat {
  state: string
  reason?: string
  at: string
  /** When a round of this lane last completed. */
  done?: string
}

export interface DiaryEntry {
  source_id: string; at: string; topic?: string | null; text: string
  replies: { source_id: string; at: string; text: string }[]
}
export interface Diary { entries: DiaryEntry[]; replies: 'enabled' | 'disabled'; cursor: number | null; total: number }
/** Diary pages stay visible on a later failure and share the SWR cache with Collection. */
export function useDiary() {
  const cached = cache.get('api/kin/diary') as Diary | undefined
  const [data, setData] = useState<Diary | undefined>(() => cached)
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const current = useRef<Diary | undefined>(cached)
  const pages = useRef(1)
  const moreBusy = useRef(false)
  const lastOp = useRef<'reload' | 'more'>('reload')
  const generation = useRef(0)
  const read = useCallback(async (more = false) => {
    if (more && (moreBusy.current || current.current?.cursor == null)) return
    lastOp.current = more ? 'more' : 'reload'
    if (more) moreBusy.current = true
    if (more || !current.current) setLoading(true)
    const version = ++generation.current
    try {
      let next: Diary
      if (more) {
        const page = await api<Diary>('api/kin/diary?cursor=' + current.current!.cursor)
        const entries = new Map(current.current!.entries.map((entry) => [entry.source_id, entry]))
        for (const entry of page.entries) entries.set(entry.source_id, entry)
        next = { ...page, entries: [...entries.values()] }
      } else {
        next = await api<Diary>('api/kin/diary')
        for (let i = 1; i < pages.current && next.cursor != null; i++) {
          const page = await api<Diary>('api/kin/diary?cursor=' + next.cursor)
          const entries = new Map(next.entries.map((entry) => [entry.source_id, entry]))
          for (const entry of page.entries) entries.set(entry.source_id, entry)
          next = { ...page, entries: [...entries.values()] }
        }
      }
      if (version !== generation.current) return
      if (more) pages.current++
      current.current = next
      setCache('api/kin/diary', next)
      setData(next)
      setError(undefined)
    } catch (reason) {
      if (version === generation.current) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (more) moreBusy.current = false
      if (version === generation.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    moreBusy.current = false
    void read()
    return () => { generation.current++; moreBusy.current = false }
  }, [read])
  return {
    data, error, loading,
    reload: () => { invalidateApi('api/kin/diary'); void read(false) },
    more: () => { void read(true) },
    retry: () => { void read(lastOp.current === 'more') },
  }
}

export interface Dreams { generation_enabled: boolean; dreams: { source_id: string; at: string; text: string }[] }
export interface Letter {
  id: string; kind: 'letter' | 'diary'; state: 'sealed' | 'opened'
  unlock_at: string; created_at: string; opened_at: string | null
}
export interface Letters { items: Letter[]; enabled: boolean }
export interface Explore {
  wishes: Wish[]
  explorations: { source_id: string; at: string; text?: string; title?: string; state?: string }[]
  findings: { id?: string; result?: { summary?: string } | null }[]
  plans: Plan[]
  controls?: ExploreControls
}
/** One memory of hers as the page lists it; `who` is who said it to whom ("小美私下跟她说"). */
export interface Memory {
  id: string | null
  text: string
  at: string | null
  who: string
  basis: string | null
  kind?: string
  quiet?: boolean
  memorable?: boolean
}

export interface Route { provider: string; model: string; effort?: string; toolInputLimit?: number; longInputWaitMs?: number }
/** One of KIN's two model lanes: chat (her replies) and task (everything she does). */
export interface LaneState {
  routes: Route[]
  /** DSH's default model, which an empty lane uses. */
  fallback: Route | null
  last: { at: string; answered: Route | null; failed: { route: Route; reason: string }[] } | null
}
export interface Settings {
  persona: string
  features: Partial<Record<Feature, boolean>>
  models: {
    budget?: { inputWindow: number; compactAt: number; idleCompactAt?: number; idleCompactMs?: number; outputBudget: number; headroom: number }
    lanes: { chat: LaneState; task: LaneState }
    catalog: { id: string; name: string; models: { id: string; name: string; reasoning?: { efforts: { id: string; name: string }[] } }[] }[]
  }
  dataDir: string
}
export type Feature = 'dreams' | 'diary_replies' | 'sealed_entries' | 'anniversaries' | 'window_notes' | 'recall_admission' | 'person_impressions'

export interface MemoryCleanupStatus {
  cleanup: 'pending' | 'complete'
  job_ids: string[]
  source_ids?: string[]
  record_ids?: string[]
  history_ids?: number
  files?: number
  archives?: number
  cleanup_error?: string
}

export interface McpBridgeEdit {
  id: string
  enabled?: boolean
  urlAction: 'keep' | 'replace' | 'clear'
  url?: string
  headers?: Record<string, string>
  clearHeaders?: boolean
}

export interface McpBridgeStatus {
  needsScopeReview?: boolean
  id: string
  url: string
  hasUrl: boolean
  enabled: boolean
  connected: boolean
  toolCount: number
  toolNames: string[]
  lastError?: string
  hasHeaders: boolean
  pinnedTls: boolean
  backgroundEnabled: boolean
}

export interface WeChatArchivePublicConfig {
  credentialError?: string
  enabled: boolean
  adapter: 'wx4_sqlcipher' | 'wxr_sqlite' | 'wx4_dir' | 'moect_sqlite'
  dbDir: string
  dbPath: string
  mediaDir: string
  hasKey: boolean
  pollMinutes: number
  eventizeMinutes: number
  backfillDays: number
  eventizeEnabled: boolean
  multimodal: {
    voiceAsr: boolean
    imageVision: boolean
    imageDailyLimit: number
    fileExcerpt: boolean
  }
}

export interface WeChatArchiveStatus {
  enabled: boolean
  adapter: string
  ready: boolean
  syncing?: boolean
  key_configured: boolean
  last_sync_at: string | null
  last_eventize_at?: string | null
  last_consolidate_at?: string | null
  last_error: string | null
  warnings?: string[]
  stats: {
    conversations_total: number
    conversations_query: number
    conversations_memory: number
    messages_indexed: number
    episodes_total: number
    pending_episodes?: number
    events_visible?: number
    events_total: number
    events_ongoing: number
    file_links_total: number
  }
}

export interface WeChatArchiveConversation {
  conv_id: string
  display_name: string
  kind: 'p2p' | 'group'
  tier: 'off' | 'query' | 'memory'
  linked_person_id?: string | null
  last_message_at?: string | null
  message_count: number
}

export interface WeChatArchiveTimelineEntry {
  at: string
  note: string
  conv_name?: string | null
  episode_ids?: string[]
  source?: 'auto' | 'manual' | 'merge'
}

export interface WeChatArchiveEvent {
  event_id: string
  title: string
  status: 'ongoing' | 'pending' | 'resolved' | 'archived' | string
  summary: string
  key_decisions?: string[]
  open_items: string[]
  related_files: string[]
  participants?: string[]
  conv_ids?: string[]
  conv_names?: string[]
  first_at?: string
  last_at: string
  revision: number
  timeline?: WeChatArchiveTimelineEntry[]
}

export interface WeChatArchiveEventDetail extends WeChatArchiveEvent {
  revisions?: { revision: number; change_note: string; occurred_at: string }[]
  episodes?: { episode_id: string; conv_name?: string; start_at: string; end_at: string; summary: string; relation?: string }[]
}

export interface WorkspaceWatchStatus {
  enabled: boolean
  roots: string[]
  windowHours: number
  allowWrite?: boolean
  rootStatus?: { path: string; exists: boolean; readable: boolean }[]
}

/** Concerns and wishes that are still with her. */
export const openConcern = (concern: Concern) => !['resolved', 'archived'].includes(concern.status ?? '')
export const activeWish = (wish: Wish) => ['wanted', 'waiting', 'in_progress'].includes(wish.status) && !wish.expired

export function fetchAmbient(force = false): Promise<AmbientSnapshot> {
  return api('api/kin/ambient' + (force ? '?force=1' : ''))
}

export interface DayTimelineSnapshot {
  at: string
  localHour: number
  kind: string
  feeling: string
  undertone: string
  lingering: string | null
  valence: number
  arousal: number
  energy: number | null
  rhythmPhase: string
  vitals: { heartRate: number | null; breathRate: number | null } | null
}
export interface DayTimelineMoment {
  id: string
  at: string
  localHour: number | null
  kind: string
  title: string
  preview?: string | null
  sourceId?: string | null
  done?: boolean
  until?: string
}
export interface DayTimelineData {
  date: string
  tz: string
  isToday: boolean
  asOf: string
  snapshots: DayTimelineSnapshot[]
  moments: DayTimelineMoment[]
  astronomy: AmbientSnapshot['astronomy']
  hourlyWeather: AmbientSnapshot['hourly24']
}
export function fetchDayTimeline(date: string): Promise<DayTimelineData> {
  return api('api/kin/day-timeline?date=' + encodeURIComponent(date))
}

export type OwnerAxis = 'energy' | 'company' | 'load'
export type OwnerAxisBand = 'low' | 'steady' | 'high'
export interface OwnerAxisReading {
  value: number | null
  band: OwnerAxisBand | null
  confidence: 'none' | 'low' | 'medium' | 'high'
  baselineDelta: number | null
  overriddenByOwner: boolean
  signals: { key: string; label: string }[]
}
export interface OwnerStateData {
  date: string
  status: 'opted-out' | 'insufficient' | 'partial' | 'ready'
  doNotReadToday: boolean
  baselineDays: number
  baselineReady: boolean
  telemetryFresh: boolean
  telemetryAgeSec: number | null
  axes: Record<OwnerAxis, OwnerAxisReading>
  reasoning: string | null
  updatedAt: string
}
export type OwnerStateAction =
  | { action: 'opt-out-today'; enabled: boolean }
  | { action: 'correct'; axis: OwnerAxis; band: OwnerAxisBand; note?: string }
  | { action: 'clear-correction'; axis?: OwnerAxis }

export const fetchOwnerState = () => api<OwnerStateData>('api/kin/owner-state')
export const postOwnerState = (action: OwnerStateAction) => api<OwnerStateData>('api/kin/owner-state', action)

export interface EphemeralTurn { role: 'user' | 'assistant'; text: string }
export interface EphemeralChatRequest { text: string; history?: EphemeralTurn[]; includeMood?: boolean }
export interface EphemeralChatHandlers {
  onMeta?: (meta: { ephemeral: true; route: string }) => void
  onDelta: (text: string) => void
  onDone?: (result: { finishReason: string; route: string }) => void
  onError?: (error: { code: string; message: string }) => void
}

/** Only the caller owns this conversation. Decode bytes before looking for SSE event boundaries. */
export async function streamEphemeralChat(req: EphemeralChatRequest, handlers: EphemeralChatHandlers, signal?: AbortSignal): Promise<void> {
  const response = await fetch('api/kin/chat/ephemeral', {
    method: 'POST', cache: 'no-store', signal, body: JSON.stringify(req),
    headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
  })
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    throw Object.assign(new Error(detail?.error || '暂时无法回复悄悄话'), { status: response.status })
  }
  if (!response.body) throw new Error('没有收到悄悄话')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  let buffer = ''
  try {
    signal?.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      buffer += decoder.decode(value, { stream: !done })
      const frames = buffer.split(/(?:\r\n|\r(?!\n)|\n){2}/)
      buffer = done ? '' : frames.pop()!
      for (const frame of frames) {
        signal?.throwIfAborted()
        const lines = frame.split(/\r\n?|\n/)
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data || !event) continue
        const payload = JSON.parse(data)
        switch (event) {
          case 'meta': handlers.onMeta?.(payload); break
          case 'delta': handlers.onDelta(payload.text); break
          case 'done': handlers.onDone?.(payload); return
          case 'error':
            if (!handlers.onError) throw Object.assign(new Error(payload.message), { code: payload.code })
            handlers.onError(payload)
            return
        }
      }
      if (done) throw new Error('悄悄话连接中断了')
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

export interface ProvenanceItem {
  id: string
  kind: string
  tier: 'direct' | 'window'
  text: string
  who: string
  at: string | null
  basis: string | null
  quiet: boolean
  memorable: boolean
  excludedInSession: boolean
  actions: { canCorrect: boolean; canQuiet: boolean; canDelete: boolean; canExcludeInSession: boolean }
}
export interface ProvenanceSpan {
  start: number
  end: number
  memoryId: string
  confidence: 'high' | 'medium'
  method: 'lexical' | 'semantic'
}
export interface ProvenanceResponse {
  sessionId: string
  messageId: string
  replyTextLength: number
  redactedCount: number
  items: ProvenanceItem[]
  spans: ProvenanceSpan[]
  alignmentState: 'none' | 'lexical' | 'semantic'
}
export function fetchChatProvenance(sessionId: string, messageId: string, align: ProvenanceResponse['alignmentState'] = 'lexical') {
  return api<ProvenanceResponse>('api/kin/chat/provenance?' + new URLSearchParams({ sessionId, messageId, align }))
}
export function excludeChatProvenance(sessionId: string, memoryId: string, exclude: boolean) {
  return api<{ ok: true; sessionId: string; memoryId: string; excluded: boolean; excludedIds: string[] }>(
    'api/kin/chat/provenance/exclude', { sessionId, memoryId, exclude })
}
export type MessageMemoryAction = 'memorable' | 'quiet' | 'unquiet' | 'delete' | 'correct'
export interface MessageMemoryRequest {
  sessionId: string
  messageId: string
  action: MessageMemoryAction
  reason?: string
  correction?: string
}
export function postChatMessageMemory(req: MessageMemoryRequest) {
  return api<{ ok: boolean; action?: MessageMemoryAction; id?: string; corrected?: boolean; quiet?: boolean
    deleted?: boolean; cleanup?: 'pending' | 'complete'; job_ids?: string[]; cleanup_error?: string }>(
    'api/kin/chat/message-memory', req)
}

export type DesireArchiveRequest = { id: string; reason?: string }
  | { mode: 'retention'; apply?: boolean; days?: number; keep?: number; limit?: number }
export interface DesireArchiveResponse {
  ok: true
  state: 'archived' | 'deferred' | 'dry-run'
  moved: string[]
  movedCount: number
  holding: Record<string, string[]>
  archivedTotal: number
}
export const archiveDesire = (req: DesireArchiveRequest) => api<DesireArchiveResponse>('api/kin/desires/archive', req)

type QWeatherFields = Pick<NonNullable<SavedWeatherConfig['qweather']>, 'apiHost' | 'authMode' | 'kid' | 'sub' | 'iss'>
export interface WeatherConfigView {
  provider: SavedWeatherConfig['provider']
  dailyBudget: number
  qweather: QWeatherFields & { hasApiKey: boolean; hasPrivateKey: boolean; keySource: 'none' | 'keychain' | 'env' }
  usageToday: { qweatherCalls: number; openMeteoCalls: number; fallbackActive: boolean; lastError?: string }
}
export interface WeatherConfigPatch {
  provider?: WeatherConfigView['provider']
  dailyBudget?: number
  qweather?: (Partial<QWeatherFields> & { apiKey?: string; privateKeyPem?: string; clearSecret?: boolean }) | null
}
export interface WeatherTestResult {
  ok: boolean
  provider: WeatherConfigView['provider']
  ms: number
  weather35: Weather35 | null
  rawText: string
  tempC: number | null
  alertApiSupported: boolean
  error?: string
}
export const fetchWeatherConfig = () => api<WeatherConfigView>('api/kin/weather/config')
export const saveWeatherConfig = (patch: WeatherConfigPatch) => api<WeatherConfigView>('api/kin/weather/config', patch)
export const testWeatherConfig = (patch: WeatherConfigPatch = {}) => api<WeatherTestResult>('api/kin/weather/test', patch)

export interface PhoneRelayConfigView { enabled: boolean; baseUrl: string; tlsPinSha256: string; hasToken: boolean }
export interface PhoneRelayConfigPatch extends Omit<PhoneRelayConfigView, 'hasToken'> { token?: string }
export interface PhoneRelayStatusView {
  state: 'stopped' | 'configuration-error' | 'connecting' | 'reconnecting' | 'wss' | 'poll'
  enabled: boolean
}
export const fetchPhoneRelayConfig = () => api<PhoneRelayConfigView>('api/kin/phone-relay/config')
export const savePhoneRelayConfig = (patch: PhoneRelayConfigPatch) => api<PhoneRelayConfigView>('api/kin/phone-relay/config', patch)
export const fetchPhoneRelayStatus = () => api<PhoneRelayStatusView>('api/kin/phone-relay/status')

export function unsealWorkBatch(id: string, expectedGeneration: number, batchId: string) {
  return api<{ ok: true; batchId: string; unsealedAt: string }>('api/kin/work/unseal', { id, expectedGeneration, batchId })
}
export function archiveWork(id: string, expectedGeneration: number, archived: boolean) {
  return api<{ ok: true; work: Work }>('api/kin/work/archive', { id, expectedGeneration, archived })
}
export function renameWork(id: string, expectedGeneration: number, label: string) {
  return api<{ ok: true; work: Work }>('api/kin/work/rename', { id, expectedGeneration, label })
}
export function cancelWorkRun(id: string, expectedGeneration: number, runId: string) {
  return api<{ ok: true; cancelled: true; runId: string; specialistId: string }>('api/kin/work/cancel-run', { id, expectedGeneration, runId })
}
export function clearWorkAllowRules(id: string, expectedGeneration?: number) {
  return api<{ ok: true }>('api/kin/work/allow-rules/clear', { id, expectedGeneration })
}
export interface ChannelTestResult {
  id: 'wechat' | 'feishu'
  ok: boolean
  ms: number
  state?: 'connected' | 'reachable' | 'login-required' | 'failed'
  reachable?: boolean
  socketState?: string
  botName?: string
  userId?: string
  openId?: string
  error?: string
}
export const testChannel = (id: ChannelTestResult['id']) => api<ChannelTestResult>('api/kin/channels/test', { id })

interface RhythmTiming {
  interactionSettleSeconds: number
  idleMinMinutes: number
  idleMaxMinutes: number
  idleQuietMinutes: number
  coalesceDelivery: boolean
  enrichmentSettleMinutes: number
  concernStaleDays: number | null
}
export interface RhythmStatusData extends RhythmTiming {
  preset: 'active' | 'balanced' | 'saver' | 'custom'
  presets: Record<'active' | 'balanced' | 'saver', RhythmTiming>
}
export interface HealthStatusData {
  rearview?: { recent: RearviewEntry[]; stats: RearviewStats }
  frozen: { since: string; until?: string } | null
  problems: { key: string; level: 'error' | 'warn'; title: string; detail?: string; todo?: string; since: string }[]
  resolved: { title: string; since: string; until: string }[]
  checked: Partial<Record<'watch' | 'self' | 'daily', string>>
  days: { at: string; ok: boolean; problems: string[]; reviews: Record<string, number> }[]
  now: { replying: boolean; delivering: boolean; rounds: { lane: string; name: string; since: string }[]; lastMinute: string | null }
  worker: { pid?: number; since?: string; ends: { at: string; how: string }[] }
  replies: Reply[]
}
export interface CalendarPreviewData {
  items: Item[]
  partial: boolean
  recipients?: { id: string; name: string; group?: boolean }[]
  routines?: RoutineView[]
  cycles?: CycleTracker[]
}
export const fetchRhythmStatus = () => api<RhythmStatusData>('api/kin/rhythm')
export const fetchHealthStatus = () => api<HealthStatusData>('api/kin/health')
export function fetchCalendarPreview(from: string, to: string, ahead = true) {
  return api<CalendarPreviewData>('api/kin/calendar?' + new URLSearchParams({ from, to }) + (ahead ? '&ahead' : ''))
}
