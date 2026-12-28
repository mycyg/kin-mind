/** The page's side of KIN's host routes (src/index.ts), and the shapes Core answers with. */
import type { OpenWait, OwnerQuestion, RunState, SeatState } from '../steward/swarm-contracts.js'
export type { SeatState, OwnerReply } from '../steward/swarm-contracts.js'
import { useCallback, useEffect, useRef, useState } from 'react'

// Browser-relative routes: the page's carrier resolves them against its own base.
export async function api<T>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(route, body === undefined
    ? { headers: { accept: 'application/json' } }
    : { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) })
  let value
  try {
    if (response.text) {
      const raw = await response.text()
      value = raw.length ? JSON.parse(raw) : {}
    } else value = await response.json()
  } catch (cause) {
    if (response.ok) throw new Error('服务器响应不完整，请重试。', { cause })
  }
  if (!response.ok) throw Object.assign(new Error(value?.error ?? `${response.status} ${response.statusText}`), { status: response.status })
  if (route === 'api/kin/wechat-archive/purge') refEvents.dispatchEvent(new Event('purge'))
  return value as T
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
  if (!prefix) return cache.clear()
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key)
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
  const inFlight = useRef<{ route: string; asked: number }>()
  routeRef.current = route
  useEffect(() => {
    latest.current++
    inFlight.current = undefined
    setResult(cached())
  }, [route])
  const reload = useCallback((overrideRoute?: unknown) => {
    const target = routeRef.current
    if (!target) return Promise.resolve()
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
  useEffect(() => {
    if (!route) return
    void reload()
    return () => {
      latest.current++
      inFlight.current = undefined
    }
  }, [route, reload])
  useEffect(() => {
    if (!route || !intervalMs) return
    // Gate polling on visibility (!document.hidden), not focus, so side-by-side desktop usage stays live.
    // Keep auto-refresh single-flight per route so slow responses (> intervalMs) are never dropped forever.
    const refresh = () => {
      if (!document.hidden && inFlight.current?.route !== routeRef.current) void reload()
    }
    const timer = setInterval(refresh, intervalMs)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [route, reload, intervalMs])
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
export interface WorkRoomResponse { workId: string; generation: number; messages: WorkRoomMessage[] }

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
export interface WaitingApproval { id: string; tool: string; summary: string; detail?: string }

export type WorkAsk = ({ kind: 'approval' } & WaitingApproval) | ({ kind: 'question' } & OwnerQuestion)
export interface WorkNotice {
  id: string
  expectedGeneration: number
  eventId: string
  kind: 'approval' | 'question' | 'completion' | 'stalled'
  preview?: string
}
export interface WorkOutput { runId: string; text: string; codePoints: number; nextOffset?: number }

export interface Work {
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
export interface AppearanceData {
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
