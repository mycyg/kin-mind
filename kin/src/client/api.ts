/** The page's side of KIN's host routes (src/index.ts), and the shapes Core answers with. */
import { useCallback, useEffect, useRef, useState } from 'react'

// Browser-relative routes: the page's carrier resolves them against its own base.
export async function api<T>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(route, body === undefined
    ? { headers: { accept: 'application/json' } }
    : { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(value.error ?? `${response.status} ${response.statusText}`)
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

/** One route's latest answer, cached across unmounts, reloaded on demand and, when asked, every `everyMs`. */
export function useApi<T>(route: string | undefined, everyMs?: number) {
  const [data, setData] = useState<T | undefined>(() => (route ? (cache.get(route) as T | undefined) : undefined))
  const [error, setError] = useState<string>()
  // Only the latest request lands: a slower earlier one (last month's page, an older poll) is dropped.
  const latest = useRef(0)
  useEffect(() => {
    latest.current++
    setData(route ? (cache.get(route) as T | undefined) : undefined)
    setError(undefined)
  }, [route])
  const reload = useCallback((overrideRoute?: unknown) => {
    const target = typeof overrideRoute === 'string' ? overrideRoute : route
    if (!target) return Promise.resolve()
    const asked = ++latest.current
    return api<T>(target)
      .then((value) => {
        setCache(target, value)
        if (asked === latest.current) {
          if (route && target !== route) setCache(route, value)
          setData(value)
          setError(undefined)
        }
      })
      .catch((reason: unknown) => {
        if (asked === latest.current) setError(reason instanceof Error ? reason.message : String(reason))
      })
  }, [route])
  useEffect(() => {
    if (!route) return
    void reload()
    if (!everyMs) return () => { latest.current++ }
    // Gate polling on visibility (!document.hidden), not focus, so side-by-side desktop usage stays live.
    const refresh = () => { if (!document.hidden) void reload() }
    const timer = setInterval(refresh, everyMs)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      latest.current++
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [route, reload, everyMs])
  return { data, error, reload }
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
    budget?: { inputWindow: number; compactAt: number; idleCompactAt?: number; outputBudget: number; headroom: number }
    lanes: { chat: LaneState; task: LaneState }
    catalog: { id: string; name: string; models: { id: string; name: string; reasoning?: { efforts: { id: string; name: string }[] } }[] }[]
  }
  dataDir: string
}
export type Feature = 'dreams' | 'diary_replies' | 'sealed_entries' | 'anniversaries' | 'window_notes' | 'recall_admission' | 'person_impressions'

export interface McpBridgeStatus {
  id: string
  url: string
  scope: 'all' | 'owner-private'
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
  key_configured: boolean
  last_sync_at: string | null
  last_eventize_at?: string | null
  last_consolidate_at?: string | null
  last_error: string | null
  stats: {
    conversations_total: number
    conversations_query: number
    conversations_memory: number
    messages_indexed: number
    episodes_total: number
    pending_episodes?: number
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
