/** dsh-kin host plugin: KIN's mind, persona, model routes and page routes. The KIN preset (cordis.patch.yml) does the per-session work. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { z as schema } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ambientExternalSnapshot, registerAmbientService, timelineWeather } from './ambient.js'
import { registerSceneRoutes } from './scenes.js'
import { registerAppearanceRoutes } from './appearance.js'
import { startBridge, writeModelFile, type Bridge } from './bridge.js'
import { ephemeralChat } from './ephemeral-chat.js'
import { ChatExclusionStore, provenance, type ResolvedMemory } from './provenance.js'
import { operations, type Progress } from './operations.js'
import { phoneRelay } from './phone-relay/index.js'
import { calendar, dayKey, timeOf } from './calendar.js'
import type { ImpressionBucket, ImpressionRefreshDetail, ImpressionSuggestion, OwnerStateData } from './client/api.js'
import { channels } from './channels/index.js'
import { CompactionArchiveStore } from './compaction-archive.js'
import type { Address } from './channels/transport.js'
import { contact } from './contact/index.js'
import { callOf, EMPTY, isOwner, nameOf as personNameOf, OWNER, ownerAliasesOf, ownerIdsOf, ownersPhraseOf, peopleAliasesOf, peopleNamesOf, primaryOwnerNameOf, rosterOf, type People } from './contact/people.js'
import { registerFsPickerRoutes, sanitizeExploreRoots, validateExploreWorkspaceRoot } from './fs-picker.js'
import { health } from './health/index.js'
import { RearviewLedger } from './health/rearview.js'
import { SensitiveRefStore, isKinRef } from './sensitive-refs.js'
import { Heartbeat } from './heartbeat.js'
import { createRotatingLog } from './log.js'
import { mcpBridges } from './mcp-bridges/index.js'
import { Mind, MindError } from './mind.js'
import { CONTEXT_WINDOW, IDLE_COMPACT_MS, IDLE_COMPACT_TOKENS, PRESSURE_RATIO, HEADROOM_TOKENS, OUTPUT_BUDGET } from './model-budget.js'
import { KinModel, registerKinTitles, LANES, PROVIDER, type Lane, type MessageLink, type Route } from './models.js'
import { KIN, memoriesOf, RECALL, type Dimension, type Names } from './render.js'
import { describeSleepNoise, isNoiseMemoryText } from './recall-clean.js'
import { DEFAULT_PERSONA, personaText } from './persona.js'
import { steward } from './steward/index.js'
import { canonicalPath } from './steward/workspace.js'
import { DEFAULT_WORKSPACE_WATCH, normalizeWorkspaceConfig, rootStatus, scanWorkspaceActivity, WORKSPACE_WATCH_FILE, type WorkspaceWatchConfig } from './steward/workspace-watch.js'
import { talk } from './talk/index.js'
import { setOwnerIds } from './turn.js'
import { Timeline } from './timeline.js'
import { wechatArchive } from './wechat-archive/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kin: Kin
  }
}

/** What the KIN preset's per-session plugin uses. */
export interface Kin extends CompactionServices {
  excludedSourcesOf(sessionId: string): string[]
  readonly replyTargets: KinModel['replyTargets']
  readonly messageLinks?: ReadonlyMap<string, MessageLink>
  messageSources: KinModel['messageSources']
  linkMessage: ReturnType<typeof sourceIndex>['linkMessage']
  observed: ReturnType<typeof sourceIndex>['observed']
  verifySources: ReturnType<typeof sourceIndex>['verify']
  readonly mind: Mind
  /** Her persona and who she knows, as her models read it. */
  persona(): string
  /** What she calls whoever an id in her memories names (contact/people.ts `callOf`); herself is 你. */
  nameOf(id: string): string
  /** Display phrase joining all configured owners (1..3, e.g. `林星、周扬`), or primary owner / `用户`. */
  ownersLabel?(): string
  /** Configured owner IDs (1..3, always starting with `person:person_a`). */
  ownerIds?(): string[]
  /** Whether `id` is a configured owner (primary or co-owner). */
  isOwner?(id: string): boolean
  dimensions(): Record<string, Dimension>
  /** Which channel a session speaks on; sessions KIN did not open are desktop chats. */
  channelOf(sessionId: string): string
  /**
   * Whose conversation a session is, as Core takes it with each call (`recipient_person_id`, `conversation_key`):
   * its channel, its person or group, and its key. Sessions KIN did not open are the owner's desktop chats.
   */
  scopeOf(sessionId: string): Scope
  phoneHealth?(): string
  ownerPrivate?(sessionId: string): boolean
  /** First session log position not yet written to memory. */
  recorded(sessionId: string): number
  markRecorded(sessionId: string, seq: number): void
  /** A conversation of hers started or finished a reply; background work waits while one is under way. */
  replying(sessionId: string, running: boolean): void
  /** Something new was said: the heartbeat looks again now rather than at its next minute. */
  nudge(): void
  /** Where the time of her replies goes, for her health page. */
  readonly timeline: Timeline
  /** When the owner last had her page open and in front (it asks for her state only then); 0 when not yet in this run. */
  seen(): number
  /** Memories and sources found deleted since she was shown them, and when: her lanes leave out the context blocks that rest on them. */
  readonly erased: ReadonlyMap<string, number>
  /** Core says these are deleted: kept with the moment it was learned, across restarts. */
  forgot(ids: readonly string[]): Promise<void>
  readonly sensitiveRefs: SensitiveRefStore
  readonly sensitiveSourceIds: Map<string, Set<string>>
  onForgot: Host['onForgot']
  /** Source and memory ids this session's context blocks rest on (also keeps `summaries` indexed). */
  restsOf(session: Session): ReadonlySet<string>
  /** Ask Core which of this session's resting memories/sources were deleted and record them in `erased`. */
  forget(session: Session): Promise<void>
  /** What each summary of a conversation rests on and when its writing began (models.ts `summaries`). */
  readonly summaries: Map<string, { at: number; rests: Set<string> }>
  readonly lastSources: Map<string, string>
  /** Whether a completed chat step saved a non-empty private_note (`undefined` on cold/restarted sessions -> fail-closed). */
  readonly stepNotes?: ReadonlyMap<string, boolean>
  /** Latest private_note text from an accepted silent step per session, cleared after the turn settles. */
  readonly lastSilentNote?: Map<string, string>
}

/**
 * What KIN's feature modules (steward, contact, channels, health…) work with. Each module is a
 * `(host: Host) => void` listed in MODULES below; preset-side code that needs one provides its own service.
 */
export interface CatalogModel {
  id: string
  name: string
  description?: string
  reasoning?: {
    efforts: { id: string; name: string; description?: string }[]
    defaultEffort?: string
  }
  badge?: unknown
}
export interface CatalogGroup {
  id: string
  name: string
  models: CatalogModel[]
}
export interface ModelCatalog {
  default: { provider: string; model: string; reasoningEffort?: string } | null
  groups: CatalogGroup[]
}

interface CatalogRefresh { ok: boolean; catalog: ModelCatalog | null; failedProviders: string[] }

interface CompactionServices {
  readonly compactionArchives?: CompactionArchiveStore
  readonly rearview?: RearviewLedger
  readonly pendingCompactionResume?: Map<string, string>
}

export interface Host extends CompactionServices {
  taskCompleted?(id: string, tainted: boolean, label: string): void
  dispatchRoute(request: Request): Promise<Response>
  excludedSourcesOf(sessionId: string): string[]
  readonly sensitiveRefs: SensitiveRefStore
  forgot(ids: readonly string[]): Promise<void>
  onSessionDeleted?(handler: (sessionIds: readonly string[]) => Promise<void> | void): () => void
  onForgot(handler: (ids: string[]) => Promise<void> | void): () => void
  setSwarmRecoveryReady(recovery: Promise<void> | (() => Promise<void>)): void
  swarmRecoveryReady(): Promise<void>
  /** Register a provider returning pending creation review manifests for startup `plan-recover`. */
  setPendingReviewRuns?(provider: () => unknown[]): void
  pendingReviewRuns?(): unknown[]
  readonly ctx: Context
  readonly config: Config
  readonly mind: Mind
  readonly heartbeat: Heartbeat
  /** Her two model lanes; `last` says how each lane's latest call went. */
  readonly model: KinModel
  /** The loopback relay Core reaches the plugin through; `serve` adds a route beside its model calls. */
  readonly bridge: Bridge
  /** Settles once her mind is up; routes already wait for it. */
  readonly ready: Promise<void>
  /** Whether one of her conversations is in the middle of a reply. */
  replying(): boolean
  /** Where the time of her replies goes, for her health page. */
  readonly timeline: Timeline
  /** The DSH session of one of her conversations ('app', 'wechat:<chat>', …), opened on first use. */
  conversation(key: string, options: Omit<Conversation, 'sessionId'> & { title: string }): Promise<Conversation>
  /** Her conversations so far, by key. */
  conversations(): Readonly<Record<string, Conversation>>
  /**
   * A platform chat that is no longer whose it was (the owner changed that account or chat): it keeps its
   * session and what was said, and is a place to reach no one until someone the directory knows speaks there again.
   */
  leave(key: string): void
  /** Her persona as the model reads it; saving one applies from her next reply, Core's copy included. */
  persona(): string
  savePersona(text: string): Promise<void>
  /** The people and groups the owner set up (contact/): her persona names them, Core's copy included. */
  introduce(people: People): void
  /** Live primary host owner display name (`person:person_a`), falling back to `用户`. */
  ownerName?(): string
  /** Live all-owners display phrase (1..3 owners joined with `、`). */
  ownersLabel?(): string
  /** Live owner IDs (1..3, primary first). */
  ownerIds?(): string[]
  /** Whether `id` is a configured owner (primary or co-owner). */
  isOwner?(id: string): boolean
  route(path: string, handlers: Partial<Record<'GET' | 'POST', Handler>>, options?: { allowBeforeReady?: boolean; requestBody?: 'buffered' | 'streaming' }): void
  /** Read-only snapshot of the DSH model catalog cache (never triggers upstream probes). */
  getCachedCatalog?(): ModelCatalog | null
  /** Explicit refresh of the DSH model catalog from registered upstream providers. */
  refreshCatalog?(signal?: AbortSignal): Promise<CatalogRefresh>
  body<T>(request: Request): Promise<Partial<T>>
  /** A path in her data directory. */
  file(name: string): string
  load<T>(name: string, empty: T): T
  save(name: string, value: unknown): void
  invalidateLiving?(): void
  log(message: string): void
  /** One of the host's waits, in milliseconds, at the dev pace (Config `pace`, 1 in use). */
  ms(duration: number): number
}

export interface Conversation {
  sessionId: string
  /** `app`, or the platform it is on. */
  channel: string
  /** Core's name for the person or group it is with; the owner when unset. */
  recipient?: string
  /** The chat on that platform. */
  address?: Address
}

export function ownerPrivateConversation(entry: Conversation | undefined) {
  return !!entry && entry.address?.kind !== 'group' && entry.channel !== 'own' &&
    (entry.recipient === OWNER || (entry.recipient == null && entry.channel === 'app'))
}

export function ownerAppSession(entry: Conversation | undefined) {
  return entry?.channel === 'app' && ownerPrivateConversation(entry) ? entry.sessionId : undefined
}

/** The conversation a mind call belongs to (Core's RECIPIENT_ACTIONS). */
export interface Scope {
  channel: string
  recipient_person_id: string
  conversation_key: string
}

type Handler = (request: Request, progress?: Progress) => Promise<unknown>

/** Her feature modules, each applied once with the host. */
const MODULES = [channels, health, talk, wechatArchive, steward, contact, calendar, mcpBridges, registerFsPickerRoutes, registerAppearanceRoutes,
  registerSceneRoutes, registerAmbientService]

export interface Config {
  dataDir: string
  python: string
  coreSource: string
  tokenizerCache?: string
  /** Dev only: every wait of the host's and Core's foreground lease pass this many times as long (1 in use). */
  pace: number
}

// Installed from this repository, the mind sits next to the plugin.
const repo = (path: string) => fileURLToPath(new URL('../../' + path, import.meta.url))

export const Config: z<Config> = z.object({
  dataDir: z.string().default(join(homedir(), '.kin')).description('KIN 的心智数据目录（记忆库、人设、会话表）'),
  python: z.string().default(repo('core/.venv/bin/python')).description('装好 kin-mind 的 Python 3.13'),
  coreSource: z.string().default(repo('core/src')).description('KIN 心智源码目录（core/src）'),
  tokenizerCache: z.string().description('tiktoken 的 cl100k_base 缓存目录；不填则按字节估算 token'),
  pace: z.number().default(1).description('开发用：宿主的各种等待按这个倍数过（1 为正常）'),
})

export const name = 'kin'
export const inject = ['connection', 'llm', 'workspaceRegistry']

/** The inner-life switches the settings page offers; each is a Core memory setting. */
const FEATURES = ['dreams', 'diary_replies', 'sealed_entries', 'anniversaries', 'window_notes', 'recall_admission', 'person_impressions'] as const
/** Diagnostic and emergency-control routes that must stay reachable even when startup fails. */
const READY_EXEMPT_ROUTES = new Set(['/api/kin/health', '/api/kin/health/freeze'])

export function registerSessionDeletion(ctx: Context, state: {
  sessions: Record<string, Conversation>
  recorded: Record<string, number>
  opening: Map<string, Promise<Conversation>>
  replying: Set<string>
  pendingCompactionResume: Map<string, string>
  model: KinModel
  rearview: RearviewLedger
  compactionArchives: CompactionArchiveStore
  exclusions: ChatExclusionStore
  save: Host['save']
  logWarn: (message: string) => void
}): NonNullable<Host['onSessionDeleted']> {
  const sessionDeletedHandlers = new Set<(sessionIds: readonly string[]) => Promise<void> | void>()
  ctx.on('workspace/session-deleted', async ({ sessionIds }) => {
    const gone = [...new Set(sessionIds.map(String).filter(Boolean))]
    if (!gone.length) return
    const goneSet = new Set(gone)
    const { sessions, recorded, exclusions } = state
    let changed = false
    for (const [key, conversation] of Object.entries(sessions)) {
      if (!goneSet.has(conversation.sessionId)) continue
      delete sessions[key]
      state.opening.delete(key)
      changed = true
    }
    if (changed) state.save('sessions.json', sessions)
    let recordedChanged = false
    for (const id of gone) {
      if (Object.hasOwn(recorded, id)) {
        delete recorded[id]
        recordedChanged = true
      }
      state.replying.delete(id)
      state.pendingCompactionResume.delete(id)
      for (const source of exclusions.excludedSourcesOf(id)) exclusions.update(id, source, false)
    }
    if (recordedChanged) state.save('recorded.json', recorded)
    state.model.forgetSessions(gone)
    state.rearview.redactLocalRefs(gone)
    state.compactionArchives.purgeBySessions(gone)
    const results = await Promise.allSettled([...sessionDeletedHandlers].map(async handler => handler(gone)))
    for (const result of results) if (result.status === 'rejected') state.logWarn('会话删除通知失败：' + String(result.reason))
  })
  return handler => {
    sessionDeletedHandlers.add(handler)
    return () => sessionDeletedHandlers.delete(handler)
  }
}

/** Parse a JSON state file defensively: back up non-empty corrupt content and return `empty` instead of crashing boot. */
export function loadJsonFile<T>(path: string, empty: T, onError?: (message: string) => void): T {
  if (!existsSync(path)) return empty
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    onError?.(`failed to read ${path}: ${(error as Error).message}`)
    return empty
  }
  try {
    return JSON.parse(raw) as T
  } catch (error) {
    let backupNote = ''
    if (raw.trim().length > 0) {
      const base = `${path}.corrupt.${Date.now()}`
      const backup = existsSync(base) ? `${base}.${randomUUID().slice(0, 6)}` : base
      try {
        writeFileSync(backup, raw)
        backupNote = ` (backed up to ${backup})`
      } catch (backupError) {
        backupNote = ` (backup failed: ${(backupError as Error).message})`
      }
    }
    onError?.(`corrupt JSON in ${path}: ${(error as Error).message}${backupNote}; using fallback default`)
    return empty
  }
}

/** Single-flight initialization that clears its cached promise on failure so the next caller retries cleanly. */
export function createRetryable(init: () => Promise<void>, onError?: (error: Error) => void): () => Promise<void> {
  let current: Promise<void> | undefined
  let done = false
  return () => {
    if (done) return Promise.resolve()
    if (!current) {
      current = init().then(
        () => { done = true },
        (error: unknown) => {
          current = undefined
          onError?.(error instanceof Error ? error : new Error(String(error)))
          throw error
        },
      )
    }
    return current
  }
}

/** Client-side input or request error that should be returned as HTTP 400 rather than 500. */
export class BadRequestError extends Error {
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'BadRequestError'
  }
}

type ErasureReceipt = {
  ok?: boolean
  record_ids?: string[]
  source_ids?: string[]
  job_ids?: string[]
  cleanup?: 'pending' | 'complete'
  cleanup_error?: string
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && !!id) : []
}

function sameLink(a: MessageLink, b: MessageLink): boolean {
  if (a.owner !== b.owner || a.observation !== b.observation || a.sourceId !== b.sourceId) return false
  const ar = a.rests, br = b.rests
  if (ar === br) return true
  if (!ar || !br || ar.length !== br.length) return false
  return ar.every((id, index) => id === br[index])
}

/** Message identities stay usable before Core acknowledges the observation, including across restarts. */
export function sourceIndex({ model, mind, load, save, sensitiveRefs, ctx }: Pick<Host, 'model' | 'mind' | 'load' | 'save' | 'sensitiveRefs'> & { ctx?: Context },
  business: () => { sources: string[]; inputs: string[] }) {
  const links = model.messageLinks
  for (const [id, link] of load<[string, MessageLink][]>('message-sources.json', [])) links.set(id, link)
  const persist = () => save('message-sources.json', [...links])
  const linkMessage = (id: string, link: MessageLink) => {
    if (model.erased.has(id)) return
    const prev = links.get(id)
    const mergedRests = prev?.rests && link.rests
      ? [...new Set([...prev.rests, ...link.rests])]
      : link.rests ? [...new Set(link.rests)] : prev?.rests
    const next: MessageLink = {
      ...prev,
      ...link,
      ...(mergedRests !== undefined ? { rests: mergedRests } : {}),
    }
    if (prev && sameLink(prev, next)) return
    links.set(id, next)
    persist()
    const observation = links.get(id)?.observation
    if (observation && link.sourceId) ctx?.get('kinContact')?.observed(id, observation, link.sourceId)
  }
  const handlers = new Set<Parameters<Host['onForgot']>[0]>()
  const onForgot: Host['onForgot'] = handler => {
    handlers.add(handler)
    return () => { handlers.delete(handler) }
  }
  const pending = new Map<string, string>()
  async function forgot(request: readonly string[]) {
    const erased = new Set(request)
    if (!erased.size) return
    // Follow dependencies toward derived messages only. Removing a reply never removes its input.
    const derived = new Map<string, string[]>()
    for (const [id, link] of links) {
      for (const key of [link.observation, link.sourceId, ...link.rests ?? []]) {
        if (!key) continue
        if (!derived.has(key)) derived.set(key, [])
        derived.get(key)!.push(id)
      }
    }
    for (const key of erased) for (const id of derived.get(key) ?? []) erased.add(id)
    const ids = [...erased]
    const at = Date.now()
    for (const id of ids) if (!model.erased.has(id)) model.erased.set(id, at)
    sensitiveRefs.markErased(ids)
    const errors: unknown[] = []
    const attempt = (fn: () => void) => { try { fn() } catch (e) { errors.push(e) } }
    attempt(() => save('erased.json', Object.fromEntries(model.erased)))
    const completed = await Promise.allSettled([...handlers].map(async handler => handler([...ids])))
    for (const result of completed) if (result.status === 'rejected') errors.push(result.reason)
    attempt(() => sensitiveRefs.purgeBySources(ids))
    attempt(() => model.forgetSources(ids))
    if (errors.length) {
      const reason = errors.map(e => e instanceof Error ? e.message : String(e)).join('、')
      for (const id of ids) pending.set(id, reason)
      throw new AggregateError(errors, '部分来源清理失败，' + reason)
    }
    for (const id of ids) pending.delete(id)
  }
  const tracked = () => {
    const { sources, inputs } = business()
    const ids = new Set([...sources, ...sensitiveRefs.trackedSources()])
    for (const [id, link] of links) {
      if (model.erased.has(id)) continue
      ids.add(id)
      if (link.sourceId) ids.add(link.sourceId)
      if (link.owner) inputs.push(id)
      for (const key of link.rests ?? []) ids.add(key)
    }
    return { ids: [...ids], inputs }
  }
  async function checkSources(ids: readonly string[], inputs: readonly string[] = []) {
    const sources = new Set(ids)
    const owners = new Set(inputs)
    const observations = new Map<string, string>()
    for (const id of sources) {
      const link = links.get(id)
      if (link?.owner) owners.add(id)
      if (link?.sourceId) sources.add(link.sourceId)
      if (link?.observation && !link.sourceId) observations.set(link.observation, id)
      for (const parent of link?.rests ?? []) if (parent) sources.add(parent)
    }
    if (!sources.size && !owners.size) return []
    const result = await mind.call<{ deleted: string[]; assistant_source_ids?: Record<string, string> }>('deleted-sources', {
      source_ids: [...sources], owner_input_ids: [...owners], assistant_output_ids: [...observations.keys()],
    })
    const deleted = new Set(result.deleted)
    for (const id of sources) if (model.erased.has(id)) deleted.add(id)
    let changed = false
    for (const [key, id] of observations) {
      const link = links.get(id)
      const source = result.assistant_source_ids?.[key]
      if (deleted.has(key) || (source && (deleted.has(source) || model.erased.has(source)))) deleted.add(id)
      else if (source && link && !link.sourceId && !model.erased.has(id)) {
        link.sourceId = source
        ctx?.get('kinContact')?.observed(id, key, source)
        changed = true
      }
    }
    if (changed) persist()
    return [...deleted]
  }
  const verify = async (ids: readonly string[], inputs?: readonly string[]) => {
    const deleted = await checkSources(ids, inputs)
    if (deleted.length) await forgot(deleted)
    return deleted
  }
  const observed = async (id: string, key: string, sourceId: string) => {
    if (links.get(id)?.observation !== key || model.erased.has(id)) return
    await verify([id, key, sourceId])
    if (links.get(id)?.observation !== key || model.erased.has(id)) return
    if (model.erased.has(sourceId) || model.erased.has(key)) return forgot([id])
    if (links.get(id)?.sourceId !== sourceId) linkMessage(id, { sourceId })
  }
  const recover = async (replay = false) => {
    const { ids, inputs } = tracked()
    const gone = await checkSources(ids, inputs)
    try { await forgot([...(replay ? model.erased.keys() : pending.keys()), ...gone]) }
    catch (error) {
      // Known withdrawals are already hidden. Keep cleanup-status reachable while handlers retry.
      if (!replay || !pending.size) throw error
    }
  }
  const receipts = new Map<string, string[]>()
  const cleanup = async (request: { job_id?: string; job_ids?: string[]; ids?: string[]; record_ids?: string[]; source_ids?: string[] }) => {
    const jobs = [...(request.job_id ? [request.job_id] : []), ...request.job_ids ?? []]
    const ids = new Set([...request.ids ?? [], ...request.record_ids ?? [], ...request.source_ids ?? [],
      ...jobs.flatMap(job => receipts.get(job) ?? [])])
    const failures = new Set<string>()
    if (pending.size) {
      try { await forgot([...pending.keys()]) }
      catch (error) {
        for (const [id, reason] of pending) if (!ids.size || ids.has(id)) failures.add(reason)
        if (!pending.size) failures.add(String(error))
      }
    }
    const result = await mind.call<ErasureReceipt>('cleanup-status', {
      ...jobs.length ? { job_ids: jobs } : {}, ...ids.size ? { ids: [...ids] } : {},
    })
    if (result.cleanup_error) failures.add(result.cleanup_error)
    const complete = result.cleanup === 'complete' && !failures.size
    if (complete) for (const job of jobs) receipts.delete(job)
    return { ...result, cleanup: complete ? 'complete' as const : 'pending' as const, job_ids: strings(result.job_ids),
      ...(failures.size && { cleanup_error: [...failures].join('、') }) }
  }
  async function deleted(id: string, result: ErasureReceipt = {}) {
    const ids = [...new Set([...(result.ok === false ? [] : [id]), ...strings(result.record_ids), ...strings(result.source_ids)])]
    const job_ids = strings(result.job_ids)
    for (const job of job_ids) receipts.set(job, ids)
    const errors = result.cleanup_error ? [result.cleanup_error] : []
    try { await forgot(ids) } catch (e) { errors.push(String(e)) }
    let progress: ErasureReceipt = result
    if (!result.cleanup || result.ok === false) {
      try {
        await recover()
        progress = await cleanup({ job_ids, ids })
      } catch (e) { errors.push(String(e)) }
    }
    return { ...result, ok: result.ok !== false, action: 'delete', id, deleted: result.ok !== false,
      cleanup: errors.length || progress.cleanup !== 'complete' ? 'pending' : 'complete',
      job_ids: strings(progress.job_ids), ...(errors.length && { cleanup_error: errors.join('、') }) }
  }
  return { linkMessage, onForgot, forgot, verify, observed, recover, cleanup, deleted }
}

const cleanupQuery = schema.object({
  job_id: schema.string().min(1).optional(), job_ids: schema.array(schema.string().min(1)).optional(),
  ids: schema.array(schema.string().min(1)).optional(), record_ids: schema.array(schema.string().min(1)).optional(),
  source_ids: schema.array(schema.string().min(1)).optional(),
})
export function memoryAction(body: Host['body'], sources: ReturnType<typeof sourceIndex>,
  apply: (params: { action: 'delete' | 'quiet' | 'unquiet' | 'memorable'; id: string; kind?: string; reason?: string }) => Promise<unknown>) {
  return async (request: Request) => {
    const params = await body<{ action: 'delete' | 'quiet' | 'unquiet' | 'memorable' | 'cleanup-status'
      id: string; reason: string; kind: string }>(request)
    const { action, id, kind, reason } = params
    if (action === 'cleanup-status') {
      const query = cleanupQuery.safeParse(params)
      if (!query.success) throw new BadRequestError('清理作业编号无效')
      return sources.cleanup(query.data)
    }
    if (typeof id !== 'string' || !id.trim()) throw new BadRequestError('缺少记忆编号')
    if (!action || !['quiet', 'unquiet', 'memorable', 'delete'].includes(action)) throw new BadRequestError('不支持的记忆操作')
    return apply({ action, id: id.trim(), kind, reason })
  }
}

function pageNumber(value: string | null, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value?.trim() || fallback)
  return Number.isSafeInteger(n) ? Math.max(min, Math.min(max, n)) : fallback
}

function clipped(text: string, size: number) {
  return text.length <= size ? text : text.slice(0, size - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}

type PreviewEntry = { content?: string; source_ids?: string[]; member_ids?: string[]; truncated?: boolean }
type SleepPreview = {
  archive_proposed?: PreviewEntry[]; synthesis_proposed?: PreviewEntry[]; kept_ids?: string[]
  examined?: number; archive_total?: number; synthesis_total?: number; kept_count?: number; offset?: number
}

function topicTitle(raw: string): string {
  const clean = raw.trim().replace(/^(?:(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}·\d{1,2})\s*)?(?:\d{1,2}:\d{2}|凌晨|清晨|早上?|上午|中午|下午|傍晚|晚上?)?\s*(?:飞书|微信|桌面端|探索笔记)?[：:\s]+/u, '').trim()
  if (!/[\p{L}\p{N}]/u.test(clean) || /^(?:~|\.{1,2})?[/\\]|(?:^|[\s：:])[A-Za-z]:[\\/]\S+$|\[(?:图片|文件|语音|视频)\]\s*(?:[/\\]|$)|^\{/u.test(clean)) return ''
  return isNoiseMemoryText(clean) ? '' : clean
}

function sleepCard(item: PreviewEntry) {
  const label = describeSleepNoise(item.content ?? '')
  return label ? { ...item, content: label } : item
}

export function sleepPage(raw: SleepPreview, offset: number, limit: number, size: number) {
  const archive = raw.archive_proposed ?? []
  const synthesis = raw.synthesis_proposed ?? []
  const start = raw.offset === offset && raw.archive_total != null ? 0 : offset
  const result = {
    examined: raw.examined ?? 0, archive_total: raw.archive_total ?? archive.length,
    synthesis_total: raw.synthesis_total ?? synthesis.length,
    kept_count: raw.kept_count ?? raw.kept_ids?.length ?? 0, kept_ids: [],
    archive_proposed: [] as PreviewEntry[], synthesis_proposed: [] as PreviewEntry[], offset, limit, has_more: false,
  }
  let remaining = 39_000
  function fill(items: PreviewEntry[], page: PreviewEntry[]) {
    for (const item of items) {
      const content = clipped(item.content ?? '', size)
      const row = { ...item, content }
      if (content !== item.content) row.truncated = true
      const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
      // Never discard source ids. A single oversized entry must still advance the cursor.
      if (bytes > remaining && remaining < 39_000) break
      remaining -= bytes
      page.push(row)
    }
  }
  fill(archive.slice(start, start + limit), result.archive_proposed)
  fill(synthesis.slice(0, limit), result.synthesis_proposed)
  result.has_more = offset + result.archive_proposed.length < result.archive_total
  return result
}

interface MemoryEventNode {
  operation?: unknown
  id: string
  kind: string
  state?: string
  title: string
  text?: string
  revision: number
  occurred_at: string
  updated_at?: string
  aliases?: string[]
  merge_sources?: string[]
}

const activeEvent = (node: MemoryEventNode) => node?.kind === 'event'
  && node.state !== 'merged' && node.state !== 'deleted' && node.state !== 'retracted'
const eventItem = ({ id, title, text, revision, occurred_at, updated_at, aliases }: MemoryEventNode) => ({
  id, title, text: text ?? '', revision, occurred_at, updated_at,
  aliases: Array.isArray(aliases) ? aliases.filter((alias) => typeof alias === 'string') : [],
})

function eventSummary(id: string, raw: unknown) {
  const parse = (text: string): Record<string, unknown> | undefined => {
    if (!text.trimStart().startsWith('{')) return
    try { return JSON.parse(text) } catch { return undefined }
  }
  // Core packs one JSON object per line. Only the requested event's text holds its digest.
  const text = typeof raw === 'string' ? raw.trim() : ''
  const single = parse(text)
  const lines = single ? [single] : text.split('\n').map(parse).filter((row) => row !== undefined)
  const entry = lines.find((row) => row.id === id) ?? lines.find((row) => !row.id)
  const content = entry?.text ?? entry?.summary
  const nested = typeof content === 'string' ? parse(content) : undefined
  const digest = nested ?? entry
  // A pending digest returns the current records, sometimes followed by a stale digest.
  const records = lines.filter((row) => typeof row.id === 'string' && row.id.startsWith('mem_'))
    .map((row) => row.text).filter((line) => typeof line === 'string').join('\n')
  const plain = typeof content === 'string' && !nested ? content.trim() : lines.length ? records : text
  const units = (value: unknown) => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).flatMap((unit) => {
    const line = typeof unit === 'string' ? unit : unit?.text
    if (typeof line !== 'string' || !line.trim()) return []
    return [{ text: line.trim(), ...(typeof unit?.basis === 'string' ? { basis: unit.basis } : {}) }]
  })
  const narrative = units(digest?.narrative)
  return {
    summaryText: narrative.map((item) => item.text).join('\n') || plain,
    narrative, conclusions: units(digest?.conclusions), pending: units(digest?.pending),
    corrections: units(digest?.corrections), unresolved: units(digest?.unresolved).map((item) => item.text),
  }
}

/** Write UTF-8 text atomically via a unique temp file + rename. */
export function writeAtomic(target: string, content: string, mode?: number) {
  const tmp = `${target}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
  writeFileSync(tmp, content, mode !== undefined ? { mode } : undefined)
  if (mode !== undefined) chmodSync(tmp, mode)
  renameSync(tmp, target)
}

export function createModelCatalog(ctx: Context) {
  const buildModelCatalog = async (signal: AbortSignal): Promise<CatalogRefresh> => {
    const failedProviders: string[] = []
    const defaultSelection = ctx.get('agentDefaultModel')?.currentSelection() ?? null
    const providers = ctx.llm.listProviders().filter((provider) => provider.id !== PROVIDER)
    const settled = await Promise.all(providers.map(async (provider): Promise<CatalogGroup | null> => {
      try {
        const models = await ctx.llm.listModels(provider.id)
        signal.throwIfAborted()
        const previous = cache?.groups.find(group => group.id === provider.id)
        if (!models.length) {
          failedProviders.push(provider.id)
          return previous?.models.length ? previous : null
        }
        const entries = await Promise.all(models.map(async (entry): Promise<CatalogModel> => {
          const resolved = await ctx.llm.resolveModelInfo(provider.id, entry.id, signal)
          const reasoning = resolved.reasoning === undefined ? undefined : {
            efforts: resolved.reasoning.efforts.map((effort) => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
          return {
            id: entry.id,
            name: entry.name,
            ...(entry.description === undefined ? {} : { description: entry.description }),
            ...(reasoning === undefined ? {} : { reasoning }),
            ...(entry.badge === undefined ? {} : { badge: entry.badge }),
          }
        }))
        return entries.length ? { id: provider.id, name: provider.name, models: entries } : null
      } catch {
        signal.throwIfAborted()
        failedProviders.push(provider.id)
        return cache?.groups.find(group => group.id === provider.id) ?? null
      }
    }))
    const catalog = {
      default: defaultSelection ? { ...defaultSelection } : null,
      groups: settled.filter((group): group is CatalogGroup => group !== null),
    }
    return { ok: !failedProviders.length, catalog, failedProviders }
  }

  let cache: ModelCatalog | null = null
  let updated = 0
  let pending: Promise<CatalogRefresh> | undefined
  function refreshCatalog(parent?: AbortSignal) {
    const timeout = AbortSignal.timeout(30_000)
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
    signal.throwIfAborted()
    let abort: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    const job: Promise<CatalogRefresh> = Promise.race([buildModelCatalog(signal), cancelled])
      .then(result => {
        if (pending === job && !signal.aborted) {
          cache = result.catalog
          updated = Date.now()
        }
        return result
      })
      .catch(() => ({ ok: false, catalog: cache, failedProviders: [] }))
      .finally(() => {
        signal.removeEventListener('abort', abort)
        if (pending === job) pending = undefined
      })
    pending = job
    return job
  }
  async function getCatalog(refresh = false) {
    if (refresh) return (await refreshCatalog()).catalog
    if (cache && Date.now() - updated < 5 * 60_000) return cache
    const job = pending ?? refreshCatalog()
    return cache ?? (await job).catalog
  }
  return { getCatalog, refreshCatalog, getCachedCatalog: () => cache }
}

export function validateExploreRoots(entries: unknown, existing: string[], dataDir: string, preserveRedirected = false) {
  if (!Array.isArray(entries)) throw new BadRequestError('探索目录列表格式不正确。')
  const existingSet = new Set(existing.map(path => resolve(path)))
  return entries.map(entry => {
    if (typeof entry !== 'string') throw new BadRequestError('探索目录必须是路径字符串。')
    const normalized = resolve(entry)
    const saved = existingSet.has(normalized)
    const valid = validateExploreWorkspaceRoot(entry, dataDir, saved)
    // Never silently re-authorize a previously saved root (online or offline under a redirected parent) via symlink.
    if (saved && valid !== normalized) {
      if (preserveRedirected) return normalized
      throw new BadRequestError('探索目录已被重定向，请重新选择真实目录。')
    }
    return valid
  })
}

function exploreWorkspace(watch: WorkspaceWatchConfig, dataDir: string) {
  const config = { ...watch, roots: sanitizeExploreRoots(watch.roots, dataDir) }
  const activity = scanWorkspaceActivity(config, { blockedDirs: [canonicalPath(dataDir)] })
  return { config, activity }
}

export function scanExploreWorkspace(watch: WorkspaceWatchConfig, dataDir: string) {
  return exploreWorkspace(watch, dataDir).activity
}

type RefreshRequest = { personId?: string; mode?: 'dirty' | 'all'; all?: boolean }

function impressionChanges(data: Record<string, unknown>) {
  return {
    updatedOwnerEdited: data.updated_owner_edited ?? data.updatedOwnerEdited,
    retiredOwnerEdited: data.retired_owner_edited ?? data.retiredOwnerEdited,
    rejectedUpserts: data.rejected_upserts ?? data.rejectedUpserts,
  }
}

export async function refreshImpressions(mind: Pick<Mind, 'run'>, people: object[], personId: string | undefined,
  payload: RefreshRequest, progress?: Progress) {
  const all = payload.all === true || payload.mode === 'all'
  const processed = new Set<string>()
  const deadline = Date.now() + 240_000
  let doneBatches = 0
  let answer: Record<string, unknown> = {}
  for (let round = 0; round < 4; round++) {
    const budget_ms = round ? deadline - Date.now() : 240_000
    if (budget_ms < 30_000) break
    const batch = await mind.run<Record<string, unknown>>('person-impressions-refresh', {
      ...(personId ? { person_id: personId } : { dirty_only: !all || round > 0 }),
      people, force: true, budget_ms, live_progress: !!progress,
    }, budget_ms + 60_000, undefined, progress && ((id, count, remainingPeople) => {
      processed.add(id)
      progress({ doneBatches: doneBatches + count, processedPeople: processed.size,
        remainingPeople, remainingDirty: remainingPeople > 0 })
    }))
    const count = Number(batch.processed_batches ?? batch.batches_run ?? 0)
    doneBatches += count
    if (Array.isArray(batch.details)) for (const d of batch.details) processed.add(d.person_id)
    progress?.({ doneBatches, processedPeople: processed.size, remainingDirty: !!batch.remaining_dirty,
      remainingPeople: Number(batch.remaining_people ?? 0) })
    if (round > 0) {
      const changes = ['updated_owner_edited', 'retired_owner_edited', 'rejected_upserts']
      for (const key of ['refreshed', 'skipped', 'failed', ...changes]) {
        const previous = answer[key]
        const current = batch[key]
        if (Array.isArray(previous)) batch[key] = [...new Set([...previous, ...(Array.isArray(current) ? current : [])])]
      }
      if (Array.isArray(answer.details) && Array.isArray(batch.details)) {
        const details = new Map(answer.details.map(d => [d.person_id, d]))
        for (const d of batch.details) {
          const prior = details.get(d.person_id)
          if (prior) {
            for (const key of ['batches_run', 'accepted_upserts', 'retired', 'suggestions_added', 'model_calls', 'expired_retired'])
              d[key] = (prior[key] ?? 0) + (d[key] ?? 0)
            for (const key of changes) d[key] = [...(prior[key] ?? []), ...(d[key] ?? [])]
            if (prior.outcome === 'refreshed' && d.outcome === 'skipped') d.outcome = 'refreshed'
          }
          details.set(d.person_id, d)
        }
        batch.details = [...details.values()]
      }
      const updated = new Set(Array.isArray(batch.refreshed) ? batch.refreshed : [])
      if (Array.isArray(batch.skipped)) batch.skipped = batch.skipped.filter(id => !updated.has(id))
      batch.batches_run = batch.processed_batches = doneBatches
    }
    answer = batch
    if (!progress || batch.state !== 'partial' || !batch.remaining_dirty || !count || batch.progress === false || batch.ok === false) break
  }
  return answer
}

/** Keep a Kin-owned session on the `kin` preset even if DSH's blank-session landing flow switches it to `standard`. */
export async function ensureKinPreset(ctx: Context, sessionId: string): Promise<'ok' | 'locked-other' | 'transient-error'> {
  try {
    const presets = ctx.get('agentPresets')
    const controller = ctx.get('sessionController')
    if (!presets || !controller?.resolveAgent) return 'transient-error'
    const resolved = await controller.resolveAgent(sessionId as SessionId)
    if (!('agent' in resolved)) return 'transient-error'
    const preset = () => presets.presetForSession(resolved.agent.session) ?? presets.composedPreset(resolved.agent.ctx)
    if (preset() === 'kin') return 'ok'
    try {
      await presets.select(resolved.agent, 'kin')
      return 'ok'
    } catch (error) {
      const e = error as { code?: string; message?: string }
      if (e?.code !== 'agent-preset/locked' && e?.message !== 'agent-preset/locked') return 'transient-error'
      const locked = preset()
      return locked === 'kin' ? 'ok' : locked ? 'locked-other' : 'transient-error'
    }
  } catch {
    return 'transient-error'
  }
}

export function apply(ctx: Context, config: Config) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
  try { chmodSync(config.dataDir, 0o700) } catch {}
  const file = (name: string) => join(config.dataDir, name)
  const fileLog = createRotatingLog(file('kin.log'))
  const log = (message: string) => {
    ctx.logger('kin').info(message)
    fileLog.write('INFO', message)
  }
  const logWarn = (message: string) => {
    ctx.logger('kin').warn(message)
    fileLog.write('WARN', message)
  }
  const logError = (message: string) => {
    ctx.logger('kin').error(message)
    fileLog.write('ERROR', message)
  }
  const mind = new Mind({ ...config, log })
  ctx.effect(() => () => mind.close(), 'kin mind process')

  const COMPACT_FILES = new Set(['message-sources.json', 'erased.json'])
  const load = <T>(name: string, empty: T): T => loadJsonFile(file(name), empty, logError)
  let relay: ReturnType<typeof phoneRelay> | undefined
  const save = (name: string, value: unknown) => {
    if (name === 'work.json' || name === 'calendar.json') {
      relay?.changed()
      if (name === 'work.json') host.invalidateLiving?.()
    }
    writeAtomic(file(name), (COMPACT_FILES.has(name) ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\n')
  }

  if (!existsSync(file('persona.md'))) writeAtomic(file('persona.md'), DEFAULT_PERSONA)
  let persona = readFileSync(file('persona.md'), 'utf8')
  const sessions = load<Record<string, Conversation>>('sessions.json', {})
  const recorded = load<Record<string, number>>('recorded.json', {})
  const routes = load<Record<Lane, Route[]>>('models.json', { chat: [], task: [] })

  // KIN's conversations ask for `kin/chat` (preset.ts) and her helpers for `kin/task` (cordis.patch.yml);
  // this is where each walks its own route list.
  const sensitiveRefs = new SensitiveRefStore(config.dataDir)
  const model = new KinModel(ctx, (lane) => routes[lane] ?? [], sensitiveRefs)
  const businesses: { trackedSources(): string[]; ownerInputIds?(): string[] }[] = []
  const sources = sourceIndex({ model, mind, load, save, sensitiveRefs, ctx }, () => ({
    sources: businesses.flatMap(service => service.trackedSources()),
    inputs: businesses.flatMap(service => service.ownerInputIds?.() ?? []),
  }))
  const { onForgot, forgot, linkMessage } = sources
  const compactionArchives = new CompactionArchiveStore(file('compaction-archives'))
  const rearview = new RearviewLedger(file('rearview'))
  const pendingCompactionResume = new Map<string, string>()
  onForgot(ids => {
    pendingCompactionResume.clear()
    compactionArchives.purgeBySources(ids)
  })
  onForgot(ids => { rearview.redactLocalRefs(ids) })
  let runSwarmRecovery: () => Promise<void> = () => Promise.resolve()
  let getPendingReviewRuns: () => unknown[] = () => []
  const recoverTombstones = createRetryable(() => sources.recover(true))
  const swarmRecoveryReady = async () => {
    let current
    do {
      current = runSwarmRecovery
      await current()
    } while (current !== runSwarmRecovery)
    await recoverTombstones()
  }
  // Deletions learned in an earlier run still hold: when each was learned says which summaries were written before it.
  for (const [id, at] of Object.entries(load<Record<string, number>>('erased.json', {}))) model.erased.set(id, at)
  sensitiveRefs.markErased(model.erased.keys())
  ctx.llm.registerAdapter([PROVIDER], model)

  // Core's own model calls (reviews, diary, dreams, memory work) come back to the task lane through here.
  const bridge = startBridge(ctx, log)
  ctx.effect(() => () => bridge.close(), 'kin model bridge')
  const replying = new Set<string>()
  const timeline = new Timeline()
  let seen = 0
  const heartbeat = new Heartbeat(mind, () => replying.size > 0, log, config.pace,
    async () => ctx.get('kinContact')?.reviewTargets() ?? {},
    async (eventId, changes) => ctx.get('kinCalendar')?.applyChanges(eventId, changes),
    () => {
      const watchCfg = normalizeWorkspaceConfig(load<WorkspaceWatchConfig>(WORKSPACE_WATCH_FILE, DEFAULT_WORKSPACE_WATCH))
      const activity = scanExploreWorkspace(watchCfg, config.dataDir)
      return activity?.roots.length ? (activity as unknown as Record<string, unknown>) : null
    },
    () => ambientExternalSnapshot(ctx),
    () => ctx.get('kinWechatArchive')?.pulseSnapshot() ?? null, swarmRecoveryReady,
    () => {
      const archive = ctx.get('kinWechatArchive')
      return Boolean(archive?.isEnabled() && archive?.hasAuthorizedConversations())
    },
    () => getPendingReviewRuns(),
    () => ctx.get('kinCalendar')?.retryPendingChanges?.() ?? Promise.resolve(),
    () => {
      const archive = ctx.get('kinWechatArchive')
      return archive?.isEnabled() && archive?.hasAuthorizedConversations()
        ? (archive.recentChatsSnapshot?.() ?? null)
        : null
    },
    () => Boolean(ctx.get('kinMcpBridges')?.hasBackgroundBridges?.()))
  ctx.effect(() => () => heartbeat.close(), 'kin heartbeat')

  const RHYTHM_PRESETS = {
    active: { interactionSettleSeconds: 60, idleMinMinutes: 30, idleMaxMinutes: 180, idleQuietMinutes: 120, coalesceDelivery: false, enrichmentSettleMinutes: 45, concernStaleDays: 30 },
    balanced: { interactionSettleSeconds: 180, idleMinMinutes: 60, idleMaxMinutes: 240, idleQuietMinutes: 180, coalesceDelivery: true, enrichmentSettleMinutes: 90, concernStaleDays: 30 },
    saver: { interactionSettleSeconds: 300, idleMinMinutes: 120, idleMaxMinutes: 360, idleQuietMinutes: 360, coalesceDelivery: true, enrichmentSettleMinutes: 180, concernStaleDays: 30 },
  } as const
  type RhythmPreset = keyof typeof RHYTHM_PRESETS
  interface RhythmFile {
    preset?: RhythmPreset | 'custom'
    interactionSettleSeconds?: number
  }
  const savedRhythm = load<RhythmFile>('rhythm.json', {})
  if (typeof savedRhythm.interactionSettleSeconds === 'number' && Number.isFinite(savedRhythm.interactionSettleSeconds)) {
    heartbeat.setDebounceSeconds(savedRhythm.interactionSettleSeconds)
  }

  // Who she knows goes with her persona, so each of her models -- her replies, her reviews -- reads the ids
  // her memories carry (who said it, in whose conversation) as the people they are.
  let people: People = load<People>('people.json', EMPTY)
  setOwnerIds(ownerIdsOf(people))
  const knowing = () => personaText(persona) + '\n\n' + rosterOf(people)
  let syncedAliasesKey: string | undefined
  let aliasesRetry: NodeJS.Timeout | undefined
  let aliasesFailures = 0
  ctx.effect(() => () => { clearTimeout(aliasesRetry); aliasesRetry = undefined }, 'kin aliases sync retry')
  const scheduleAliasesRetry = () => {
    if (hostClosed || aliasesRetry) return
    const wait = Math.min(2 ** aliasesFailures++, 10) * 60_000 * config.pace
    aliasesRetry = setTimeout(() => {
      aliasesRetry = undefined
      if (!hostClosed) void ensureReady().then(() => Promise.all([syncPersona(), syncOwnerAliases()])).catch(() => scheduleAliasesRetry())
    }, wait)
    aliasesRetry.unref()
  }
  const syncOwnerAliases = async () => {
    const aliases = ownerAliasesOf(people)
    const peopleAliases = peopleAliasesOf(people)
    const knownPeopleNames = peopleNamesOf(people)
    const ownerIds = ownerIdsOf(people)
    const key = JSON.stringify({ aliases, peopleAliases, knownPeopleNames, ownerIds })
    if (syncedAliasesKey === key) return
    await mind.call('configure-memory', {
      recall_owner_aliases: aliases,
      known_people_aliases: peopleAliases,
      known_people_names: knownPeopleNames,
      owner_ids: ownerIds,
    })
    syncedAliasesKey = key
    aliasesFailures = 0
    clearTimeout(aliasesRetry)
    aliasesRetry = undefined
  }

  // Core's reviews, diary pages and dreams are written in her voice: Core reads the persona from its own store.
  // Serialized and deduplicated by content digest so boot + `introduce()` never race or double-sync.
  let syncedPersonaDigest: string | undefined
  let syncingPersona: Promise<void> = Promise.resolve()
  const syncPersona = async () => {
    const run = syncingPersona.then(async () => {
      const text = knowing()
      const digest = createHash('sha256').update(text).digest('hex').slice(0, 12)
      if (syncedPersonaDigest === digest) return
      const path = join(mind.root, 'persona-policy.json')
      const policy = loadJsonFile<Record<string, unknown>>(path, {}, logError)
      writeAtomic(path, JSON.stringify({ ...policy, scope: mind.scope,
        version: 'dsh-' + digest,
        core: text, voice: '', maintenance: '', requires_owner_confirmation: false,
      }, null, 2) + '\n')
      await mind.call('persona-save', { text })
      syncedPersonaDigest = digest
    })
    syncingPersona = run.catch(() => {})
    return run
  }

  // Each conversation has a long-lived DSH session in her KIN workspace.
  const opening = new Map<string, Promise<Conversation>>()
  const conversation: Host['conversation'] = (key, { title, ...entry }) => {
    if (!opening.has(key)) {
      opening.set(key, (async () => {
        if (sessions[key]) {
          if (await ensureKinPreset(ctx, sessions[key].sessionId) !== 'locked-other') {
            // Whose chat it is follows the owner's directory, which may change; a chat that was left is one again once someone it knows speaks there.
            if (entry.recipient !== sessions[key].recipient || (entry.address && !sessions[key].address)) {
              sessions[key] = { ...sessions[key], ...entry }
              save('sessions.json', sessions)
            }
            return sessions[key]
          }
        }
        const controller = ctx.get('sessionController')
        if (!controller) throw new Error('this DSH composition has no session controller')
        const home = file('KIN')
        mkdirSync(home, { recursive: true })
        const workspace = await ctx.workspaceRegistry.create(home, 'KIN')
        const { sessionId } = await controller.create({ workspaceId: workspace.id, agentPreset: 'kin' })
        // A title of its own: DSH would otherwise spend a model call naming the conversation.
        await controller.rename({ sessionId, title })
        sessions[key] = { sessionId, ...entry }
        save('sessions.json', sessions)
        return sessions[key]
      })().finally(() => opening.delete(key)))
    }
    return opening.get(key)!
  }

  ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    if (agentPreset === 'kin') return
    if (!Object.values(sessions).some((entry) => entry.sessionId === sessionId)) return
    void ensureKinPreset(ctx, sessionId)
  })

  const { getCatalog, refreshCatalog, getCachedCatalog } = createModelCatalog(ctx)

  let dimensions: Record<string, Dimension> = {}
  let mindInitialized = false
  const mindReady = createRetryable(async () => {
    if (!mindInitialized) {
      await mind.gateInit(async () => {
        writeModelFile(mind.modelFile, await bridge.url, bridge.key)
        // A fresh mind's first memory is its own awakening, so it is true when recalled.
        await mind.call('ensure-initialized', { text: '我在这台电脑上醒来了。从今天起，我住在这里。' })
      })
      mindInitialized = true
    }
    await syncPersona()
    // DSH compacts KIN's conversations itself and the preset tells Core when it does, so Core need
    // not ration recall over a conversation's whole life (its 12K-token cap would end recall for good).
    await mind.call('configure-memory', { native_window_context: true })
    // Restore the addresses of established chats before her first contact round; no old message is replayed.
    for (const [key, entry] of Object.entries(load<Record<string, Omit<Conversation, 'sessionId'> & { title: string }>>('conversation-import.json', {}))) {
      if (!sessions[key]) await conversation(key, entry)
    }
  }, (error) => logWarn('mind is not ready: ' + error.message))
  // Steward recovery can await the resident mind while the heartbeat waits for Steward.
  let readyRetry: NodeJS.Timeout | undefined
  let readyFailures = 0
  let hostClosed = false
  ctx.effect(() => () => { hostClosed = true; clearTimeout(readyRetry); readyRetry = undefined }, 'kin ready retry')
  const ensureReady = createRetryable(async () => {
    await mindReady()
    await swarmRecoveryReady()
    // What a previous run left half done is settled before her state is read and her minute starts.
    const loadDimensions = async () => {
      const { state } = await mind.call('read', { projection: 'page' })
      dimensions = Object.fromEntries(Object.entries(state.dimensions as Record<string, Dimension>)
        .map(([key, value]) => [key, { label: value.label, baseline: value.baseline }]))
    }
    let loadedDimensions = false
    await heartbeat.start(async () => { await loadDimensions(); loadedDimensions = true })
      .catch((error: Error) => logWarn('heartbeat did not start: ' + error.message))
    if (!loadedDimensions) await loadDimensions()
    clearTimeout(readyRetry)
    readyRetry = undefined
    readyFailures = 0
    void getCatalog().catch(() => {})
  }, (error) => {
    logWarn('mind is not ready: ' + error.message)
    if (!hostClosed && !readyRetry) {
      const wait = Math.min(2 ** readyFailures++, 10) * 60_000 * config.pace
      readyRetry = setTimeout(() => {
        readyRetry = undefined
        if (!hostClosed) void ensureReady().catch(() => {})
      }, wait)
      readyRetry.unref()
    }
  })
  void ensureReady().catch(() => {})

  // What each session's context blocks rest on (memories and their sources), scanned incrementally from
  // the session log. Deletion reaches these blocks and checkpoints too: Core is asked before turns and
  // before idle/manual/overflow compaction so erased memories are redacted before reaching any model.
  const scanned = new WeakMap<Session, { seq: number; ids: Set<string> }>()
  const messageSources = (item: SessionEvent | undefined) => {
    const message = item?.type === 'user/message' ? item.data
      : item?.type === 'assistant/message' || item?.type === 'tool/result' ? item.data.message : undefined
    return message ? model.messageSources(message) : []
  }
  const rest = (ids: Set<string>, session: Session, event: SessionEvent | undefined) => {
    if (event?.type === 'assistant/message') {
      const { turn, step, message } = event.data
      const target = model.replyTargets.get(session.id)
      const current = target?.id === `note:${session.id}:${turn}:${step}`
      if (current || !model.messageLinks.has(message.id)) {
        const directRests = target?.directSourceIds ?? target?.sourceIds ?? []
        const link = { observation: `${session.id}:${event.seq}`,
          ...(current && { rests: [...new Set([...directRests, ...(target.inputId ? [target.inputId] : [])])] }) }
        if (current) linkMessage(message.id, link)
        else model.messageLinks.set(message.id, link)
      }
    } else if (event?.type === 'user/message' && !model.messageLinks.has(event.data.id)) {
      const source = event.data.source
      if (source.kind === 'user') model.messageLinks.set(event.data.id, { owner: true })
      if (source.kind === 'kin-said') model.messageLinks.set(event.data.id, { observation: source.id })
      if (source.kind === 'kin-channel') {
        for (const id of source.inputs) if (!model.messageLinks.has(id)) model.messageLinks.set(id, { owner: true })
      }
    }
    for (const id of messageSources(event)) ids.add(id)
    if (event?.type === 'compaction/start') {
      model.summaries.set(event.data.compactionId, { at: new Date(event.time).getTime(), rests: new Set() })
    } else if (event?.type === 'compaction/summary') {
      const summary = model.summaries.get(event.data.compactionId)
      if (!summary) return
      const exact = sensitiveRefs.sourceIdsIn(event.data.summary)
      if (exact.length) for (const id of exact) summary.rests.add(id)
      else for (const seq of event.data.shadowedSeqs) {
        for (const id of messageSources(session.eventAt(seq))) summary.rests.add(id)
      }
      for (const id of summary.rests) ids.add(id)
    }
  }
  const restsOf = (session: Session): ReadonlySet<string> => {
    let entry = scanned.get(session)
    const end = Number(session.seq)
    if (!entry || end < entry.seq) scanned.set(session, entry = { seq: 0, ids: new Set() })
    for (let seq = entry.seq; seq < end; seq++) rest(entry.ids, session, session.eventAt(SessionSeq(seq)))
    entry.seq = end
    return entry.ids
  }
  const forget = async (session: Session) => {
    await swarmRecoveryReady()
    const ids = [...restsOf(session)].filter(id => !model.erased.has(id))
    const deleted = await sources.verify(ids)
    if (deleted.length) {
      // Ensure a compaction started immediately afterwards gets compaction/start.time > erasedAt
      // so the freshly built redacted checkpoint is not treated as stale.
      const at = Math.max(...deleted.map((id) => model.erased.get(id) ?? 0))
      if (Date.now() <= at) await new Promise((resolve) => setTimeout(resolve, Math.max(2, at - Date.now() + 2)))
    }
  }

  const exclusions = new ChatExclusionStore({ load, save, onForgot })
  const onSessionDeleted = registerSessionDeletion(ctx, {
    sessions, recorded, opening, replying, pendingCompactionResume, model, rearview, compactionArchives, exclusions, save, logWarn,
  })
  const { excludedSourcesOf } = exclusions
  let healthContext: () => string = () => ''
  ctx.provide('kin', {
    phoneHealth: () => healthContext(),
    ownerPrivate(id) {
      const entry = Object.values(sessions).find(s => s.sessionId === id)
      return ownerPrivateConversation(entry)
    },
    excludedSourcesOf,
    compactionArchives, rearview, pendingCompactionResume,
    mind,
    persona: knowing,
    nameOf: (id) => (id === KIN ? '你' : callOf(people, id)),
    ownersLabel: () => ownersPhraseOf(people),
    ownerIds: () => ownerIdsOf(people),
    isOwner: (id) => isOwner(id, people),
    dimensions: () => dimensions,
    channelOf: (sessionId) => Object.values(sessions).find((entry) => entry.sessionId === sessionId)?.channel ?? 'app',
    scopeOf(sessionId) {
      const [key, entry] = Object.entries(sessions).find(([, entry]) => entry.sessionId === sessionId) ?? ['app', { channel: 'app' }]
      return { channel: entry.channel, recipient_person_id: entry.recipient ?? OWNER, conversation_key: key }
    },
    recorded: (sessionId) => recorded[sessionId] ?? 0,
    markRecorded(sessionId, seq) {
      if (seq <= (recorded[sessionId] ?? 0)) return
      recorded[sessionId] = seq
      save('recorded.json', recorded)
    },
    replying(sessionId, running) {
      if (running) replying.add(sessionId)
      else replying.delete(sessionId)
    },
    nudge: () => heartbeat.nudge(),
    timeline,
    seen: () => seen,
    linkMessage, messageLinks: model.messageLinks, messageSources: message => model.messageSources(message),
    observed: sources.observed, verifySources: sources.verify,
    sensitiveRefs, onForgot, sensitiveSourceIds: model.sensitiveSourceIds,
    erased: model.erased,
    forgot,
    restsOf,
    forget,
    summaries: model.summaries,
    replyTargets: model.replyTargets,
    lastSources: model.lastSources,
    stepNotes: model.stepNotes,
    lastSilentNote: model.lastSilentNote,
  } satisfies Kin)
  ctx.inject(['sessionTitle', 'auxiliaryModel', 'sessions'], child => registerKinTitles(child, model))

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
  })
  const routeTable = new Map<string, { handlers: Parameters<Host['route']>[1]; options: Parameters<Host['route']>[2] }>()
  const dispatchRoute = async (request: Request) => {
    const path = new URL(request.url).pathname
    const entry = routeTable.get(path)
    if (!entry) return json({ error: '没有这个接口' }, 404)
    const handler = entry.handlers[request.method as 'GET' | 'POST']
    if (!handler) return json({ error: '不支持的请求方式' }, 405)
    try {
      if (!entry.options?.allowBeforeReady && !READY_EXEMPT_ROUTES.has(path)) await ensureReady()
      const answer = await handleOperation(path, request, handler)
      return answer instanceof Response ? answer : json(answer)
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500
      return json({ error: (error as Error).message }, status)
    }
  }
  const route: Host['route'] = (path, handlers, options) => {
    routeTable.set(path, { handlers, options })
    ctx.effect(() => ctx.connection.fetch.register({
      path, methods: Object.keys(handlers) as ('GET' | 'POST')[], requestBody: options?.requestBody ?? 'buffered',
      fetch: dispatchRoute,
    }), 'kin route ' + path)
  }
  const handleOperation = operations({ load, save, route, log, onForgot })
  onForgot(() => mind.invalidateSleepPreview())
  const body = async <T>(request: Request) => {
    let parsed: unknown
    try {
      parsed = await request.json()
    } catch {
      throw new BadRequestError('请求体不是合法的 JSON')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestError('请求体需要是一个 JSON 对象')
    }
    return parsed as Partial<T>
  }

  route('/api/kin/sensitive-ref', {
    POST: async request => {
      const { refs } = await body<{ refs: string[] }>(request)
      if (!Array.isArray(refs) || !refs.every(isKinRef)) throw new BadRequestError('请提供有效的引用列表。')
      const resolved = Object.fromEntries(refs.map(ref => [ref, sensitiveRefs.resolveText(ref).text]))
      const response = json({ resolved })
      response.headers.set('cache-control', 'no-store')
      return response
    },
  })

  // 此刻: how she is, what is on her mind, what she wants, and the conversation with her.
  route('/api/kin/home', {
    GET: async () => {
      // Her page asks only while it is open and in front (client/api.ts), so asking is the owner being there.
      seen = Date.now()
      const [overview, read, liveness, plans] = await Promise.all([
        mind.call('state-overview', { query: '' }), mind.call('read', { projection: 'page', recipient_person_id: OWNER, conversation_key: 'app' }), mind.call('liveness-facts'), mind.call('autonomous-plans', { status: 'active' }),
      ])
      return {
        overview, state: read.state, drives: read.drives, liveness, plans: plans.plans,
        // When she means to think things over again: her own choice in her last review.
        heartbeat: heartbeat.beats, nextReview: read.memory?.review ?? null, chat: sessions['app'] ?? null,
      }
    },
  })

  // The desktop conversation with KIN, talked to in KIN's own chat box (decoupled from slow home state reads).
  route('/api/kin/chat', {
    GET: () => conversation('app', { channel: 'app', title: '和 KIN 的聊天' }),
    POST: () => conversation('app', { channel: 'app', title: '和 KIN 的聊天' }),
  })

  // Her inner world. Diary replies and sealed letters are the owner's own words, kept as such.
  route('/api/kin/diary', { GET: async (request) => {
    const cursor = Number(new URL(request.url).searchParams.get('cursor') ?? 0)
    if (!Number.isSafeInteger(cursor) || cursor < 0) return json({ error: 'Invalid diary cursor' }, 400)
    return mind.call('diary', { limit: 30, cursor })
  } })
  route('/api/kin/diary/reply', {
    POST: async (request) => {
      const { reflection_id, text } = await body<{ reflection_id: string; text: string }>(request)
      const answer = await mind.call('diary-reply', { reflection_id, text, command_id: randomUUID() })
      // What the owner wrote under her diary is hers to read now, not at the next minute.
      heartbeat.nudge()
      return answer
    },
  })
  route('/api/kin/dreams', { GET: () => mind.call('dreams', { limit: 30 }) })
  route('/api/kin/memory/sleep/preview', { GET: async request => {
    const params = new URL(request.url).searchParams
    const limit = pageNumber(params.get('limit'), 30, 1, 100)
    const offset = pageNumber(params.get('offset'), 0)
    const maxChars = pageNumber(params.get('max_chars'), 280, 80, 2000)
    const preview = await mind.previewSleep({ limit, offset, max_content_chars: maxChars, include_kept_ids: false })
    const raw = preview as SleepPreview
    return sleepPage({ ...raw, archive_proposed: raw.archive_proposed?.map(sleepCard) }, offset, limit, maxChars)
  } })
  route('/api/kin/memory/sleep/run', { POST: () => {
    mind.invalidateSleepPreview()
    return mind.run('memory-sleep-run', {}).finally(() => mind.invalidateSleepPreview())
  } })
  route('/api/kin/memory/sleep/last', { GET: () => mind.call('memory-sleep-last', {}) })
  route('/api/kin/memory/sleep/archive', {
    GET: request => {
      const url = new URL(request.url, 'http://localhost')
      const limit = Number(url.searchParams.get('limit'))
      const offset = Number(url.searchParams.get('offset'))
      const include_expired = url.searchParams.get('include_expired') === '1' || url.searchParams.get('include_expired') === 'true'
      const include_restored = url.searchParams.get('include_restored') === '1' || url.searchParams.get('include_restored') === 'true'
      const args: Record<string, unknown> = { include_expired, include_restored }
      if (Number.isInteger(limit) && limit > 0) args.limit = Math.min(limit, 200)
      if (Number.isInteger(offset) && offset >= 0) args.offset = offset
      return mind.call<{ items: PreviewEntry[] }>('memory-sleep-archive', args)
        .then(page => ({ ...page, items: page.items.map(sleepCard) }))
    },
  })
  route('/api/kin/memory/sleep/restore', {
    POST: async request => {
      const { archive_id } = await body<{ archive_id: string }>(request)
      if (typeof archive_id !== 'string' || !archive_id.trim()) throw new BadRequestError('缺少归档编号')
      return mind.call('memory-sleep-restore', { archive_id })
    },
  })
  route('/api/kin/memory/embed-status', { GET: () => mind.call('embed-status', {}) })
  route('/api/kin/letters', {
    GET: () => mind.call('letters'),
    POST: async (request) => {
      const { text, unlock_at } = await body<{ text: string; unlock_at: string }>(request)
      return mind.call('seal-letter', { text, unlock_at, command_id: randomUUID() })
    },
  })
  route('/api/kin/letters/read', {
    POST: async (request) => {
      const { id } = await body<{ id: string }>(request)
      if (!id) throw new BadRequestError('没说要拆哪一封')
      return mind.call('letter-read', { id })
    },
  })
  const countMemes = () => {
    const raw = loadJsonFile<unknown>(join(config.dataDir, 'memes', 'index.json'), null)
    if (Array.isArray(raw)) return raw.length
    if (raw && typeof raw === 'object') {
      const items = (raw as { items?: unknown }).items
      if (Array.isArray(items)) return items.length
      if (items && typeof items === 'object') {
        return Object.values(items as Record<string, { state?: string }>).filter((m) => !m?.state || m.state === 'active').length
      }
    }
    return 0
  }
  const normalizeWindowNotes = (raw: unknown, fallbackEnabled = false) => {
    const rec = (raw && typeof raw === 'object' ? raw : {}) as {
      enabled?: boolean
      notes?: Record<string, unknown>[]
      items?: Record<string, unknown>[]
      total?: number
    }
    const list = Array.isArray(rec.notes) ? rec.notes : Array.isArray(rec.items) ? rec.items : []
    const notes = list.map((item) => ({
      id: String(item.id ?? item.source_id ?? ''),
      summary: String(item.summary ?? item.text ?? ''),
      created_at: String(item.created_at ?? item.at ?? ''),
      ...(item.conversation_id ? { conversation_id: String(item.conversation_id) } : {}),
      ...(typeof item.exchanges === 'number' ? { exchanges: item.exchanges } : {}),
    })).filter((n) => n.id || n.summary)
    return {
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallbackEnabled,
      notes,
      total: typeof rec.total === 'number' ? rec.total : notes.length,
    }
  }
  const fetchWindowNotes = async (limit = 30) => {
    try {
      const answer = await mind.call('window-notes-list', { limit })
      return normalizeWindowNotes(answer)
    } catch (error) {
      if (!isUnknownAction(error)) throw error
      const settingsRead = await mind.call('read', { projection: 'settings' }).catch(() => ({}))
      const enabled = (settingsRead as { memory?: { settings?: { window_notes?: boolean } } })?.memory?.settings?.window_notes === true
      return { enabled, notes: [], total: 0 }
    }
  }
  const normalizeExploreControls = (rawControls: unknown, readState: unknown) => {
    const ctrl = (rawControls && typeof rawControls === 'object' ? rawControls : {}) as Record<string, unknown>
    const habits = ((readState as { conversation_habits?: { preferences?: Record<string, unknown> } } | undefined)
      ?.conversation_habits?.preferences ?? {}) as Record<string, unknown>
    const rawDirections = ctrl.directions ?? habits.exploration_directions
    const directions = Array.isArray(rawDirections)
      ? rawDirections.map((v) => String(v ?? '').trim()).filter(Boolean)
      : []
    const rawInterests = Array.isArray(ctrl.interests) ? ctrl.interests : []
    const interests = rawInterests.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return []
      const e = entry as Record<string, unknown>
      const tag = String(e.tag ?? e.topic ?? e.name ?? '').trim()
      if (!tag) return []
      return [{
        tag,
        kind: String(e.kind ?? 'interest'),
        strength: typeof e.strength === 'number' && Number.isFinite(e.strength) ? e.strength : 0.5,
      }]
    })
    return {
      paused: typeof ctrl.paused === 'boolean' ? ctrl.paused : habits.exploration_paused === true,
      directions,
      frequency: typeof ctrl.frequency === 'string' && ctrl.frequency.trim()
        ? ctrl.frequency
        : typeof habits.exploration_frequency === 'string' && habits.exploration_frequency.trim()
          ? habits.exploration_frequency
          : 'normal',
      minIntervalMinutes: typeof ctrl.minIntervalMinutes === 'number' && Number.isFinite(ctrl.minIntervalMinutes)
        ? ctrl.minIntervalMinutes
        : typeof ctrl.min_interval_minutes === 'number' && Number.isFinite(ctrl.min_interval_minutes)
          ? ctrl.min_interval_minutes
          : typeof habits.exploration_min_interval_minutes === 'number' && Number.isFinite(habits.exploration_min_interval_minutes)
            ? habits.exploration_min_interval_minutes
            : 0,
      interests,
    }
  }

  const IMPRESSION_BUCKETS = new Set(['fact', 'preference', 'dated_cue', 'recent'])
  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
  const isValidIsoDate = (value: string) => {
    if (!ISO_DATE_RE.test(value)) return false
    const [year, month, day] = value.split('-').map(Number)
    const date = new Date(Date.UTC(year!, month! - 1, day!))
    return date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day
  }
  const impressionPeopleArg = () => people.people.map((person) => ({ id: person.id, name: personNameOf(person) }))
  const nonempty = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined
  const normalizeSuggestion = (raw: unknown): ImpressionSuggestion | undefined => {
    if (!raw || typeof raw !== 'object') return
    const s = raw as Record<string, unknown>
    if (s.action !== 'update' && s.action !== 'retire') return
    const bucket = nonempty(s.suggested_bucket ?? s.suggestedBucket)
    return {
      action: s.action,
      suggestedText: nonempty(s.suggested_text ?? s.suggestedText) ?? '',
      suggestedBucket: bucket && IMPRESSION_BUCKETS.has(bucket) ? bucket as ImpressionBucket : null,
      reason: nonempty(s.reason) ?? null,
      createdAt: nonempty(s.created_at ?? s.createdAt) ?? null,
    }
  }
  const normalizeImpressionItem = (raw: unknown, fallbackPersonId: string) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const pendingSuggestion = normalizeSuggestion(item.pending_suggestion ?? item.pendingSuggestion)
    const rawBucket = typeof item.bucket === 'string' ? item.bucket : ''
    const bucket = IMPRESSION_BUCKETS.has(rawBucket) ? rawBucket as 'fact' | 'preference' | 'dated_cue' | 'recent' : 'fact'
    const asOf = typeof item.as_of === 'string' && item.as_of.trim()
      ? item.as_of.trim()
      : typeof item.asOf === 'string' && item.asOf.trim()
        ? item.asOf.trim()
        : null
    const expiresAt = typeof item.expires_at === 'string' && item.expires_at.trim()
      ? item.expires_at.trim()
      : typeof item.expiresAt === 'string' && item.expiresAt.trim()
        ? item.expiresAt.trim()
        : null
    const recallHint = typeof item.recall_hint === 'string' && item.recall_hint.trim()
      ? item.recall_hint.trim()
      : typeof item.recallHint === 'string' && item.recallHint.trim()
        ? item.recallHint.trim()
        : null
    return {
      id: String(item.id ?? ''),
      personId: String(item.person_id ?? item.personId ?? fallbackPersonId),
      bucket,
      text: typeof item.text === 'string' ? item.text : '',
      asOf,
      expiresAt,
      recallHint,
      basis: typeof item.basis === 'string' && item.basis ? item.basis : 'observed',
      ...(pendingSuggestion ? { pendingSuggestion } : {}),
      updatedAt: typeof item.updated_at === 'string'
        ? item.updated_at
        : typeof item.updatedAt === 'string'
          ? item.updatedAt
          : '',
    }
  }
  const normalizePersonImpression = (raw: unknown, fallbackBudget = 800, fallbackPersonId = '') => {
    const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const personId = String(entry.person_id ?? entry.personId ?? fallbackPersonId)
    const rendered = typeof entry.rendered === 'string' ? entry.rendered : ''
    const rawItems = Array.isArray(entry.items) ? entry.items : []
    return {
      personId,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : callOf(people, personId),
      revision: typeof entry.revision === 'number' && Number.isFinite(entry.revision) ? entry.revision : 0,
      refreshedAt: typeof entry.refreshed_at === 'string'
        ? entry.refreshed_at
        : typeof entry.refreshedAt === 'string'
          ? entry.refreshedAt
          : null,
      dirty: Boolean(entry.dirty),
      charCount: typeof entry.char_count === 'number' && Number.isFinite(entry.char_count)
        ? entry.char_count
        : typeof entry.charCount === 'number' && Number.isFinite(entry.charCount)
          ? entry.charCount
          : rendered.length,
      budget: typeof entry.budget === 'number' && Number.isFinite(entry.budget) ? entry.budget : fallbackBudget,
      rendered,
      items: rawItems.map((item) => normalizeImpressionItem(item, personId)),
    }
  }
  const normalizeImpressionsResponse = (raw: unknown) => {
    const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const budget = typeof rec.budget === 'number' && Number.isFinite(rec.budget) ? rec.budget : 800
    const rawPeople = Array.isArray(rec.people) ? rec.people : []
    return {
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      budget,
      people: rawPeople.map((entry) => normalizePersonImpression(entry, budget)),
    }
  }
  const fetchImpressions = async () => {
    try {
      const raw = await mind.call('person-impressions-list', { people: impressionPeopleArg() })
      if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { people?: unknown }).people)) return null
      return normalizeImpressionsResponse(raw)
    } catch (error) {
      if (isUnknownAction(error)) return null
      throw error
    }
  }

  route('/api/kin/world/summary', {
    GET: async () => {
      const [diaryRes, dreamsRes, lettersRes, wanderRes, creationsRes, windowNotesRes, impressionsRes] = await Promise.allSettled([
        mind.call('diary', { limit: 1, cursor: 0 }),
        mind.call('dreams', { limit: 1, cursor: 0 }),
        mind.call('letters'),
        mind.call('explorations', { limit: 1, cursor: 0 }),
        mind.call('creations', { limit: 24 }),
        fetchWindowNotes(1),
        fetchImpressions().catch(() => null),
      ])
      const summary: Record<string, unknown> = {
        memes: { count: countMemes() },
      }
      if (diaryRes.status === 'fulfilled' && diaryRes.value) {
        const d = diaryRes.value as { entries?: { at?: string }[]; total?: number }
        const entries = Array.isArray(d.entries) ? d.entries : []
        summary.diary = {
          count: typeof d.total === 'number' ? d.total : entries.length,
          ...(entries[0]?.at ? { latest: entries[0].at } : {}),
        }
      }
      if (dreamsRes.status === 'fulfilled' && dreamsRes.value) {
        const d = dreamsRes.value as { dreams?: { at?: string }[]; total?: number }
        const dreams = Array.isArray(d.dreams) ? d.dreams : []
        summary.dreams = {
          count: typeof d.total === 'number' ? d.total : dreams.length,
          ...(dreams[0]?.at ? { latest: dreams[0].at } : {}),
        }
      }
      if (lettersRes.status === 'fulfilled' && lettersRes.value) {
        const items = Array.isArray((lettersRes.value as { items?: unknown[] }).items)
          ? (lettersRes.value as { items: { state?: string; unlock_at?: string }[] }).items
          : []
        const now = Date.now()
        let pending = 0, ready = 0, opened = 0
        for (const item of items) {
          if (item.state === 'opened') opened++
          else if (item.unlock_at && Date.parse(item.unlock_at) <= now) ready++
          else pending++
        }
        summary.letters = { pending, ready, opened }
      }
      if (wanderRes.status === 'fulfilled' && wanderRes.value) {
        const w = wanderRes.value as { activities?: { at?: string }[]; total?: number }
        const activities = Array.isArray(w.activities) ? w.activities : []
        summary.wander = {
          count: typeof w.total === 'number' ? w.total : activities.length,
          ...(activities[0]?.at ? { latest: activities[0].at } : {}),
        }
      }
      if (creationsRes.status === 'fulfilled' && creationsRes.value) {
        const list = Array.isArray((creationsRes.value as { creations?: unknown[] }).creations)
          ? (creationsRes.value as { creations: { finished_at?: string }[] }).creations
          : []
        const now = Date.now()
        const fresh = list.some((c) => {
          const ts = Date.parse(c.finished_at ?? '')
          return Number.isFinite(ts) && now - ts < 72 * 3_600_000
        })
        summary.creations = { count: list.length, fresh }
      }
      if (windowNotesRes.status === 'fulfilled' && windowNotesRes.value) {
        summary.windowNotes = { count: windowNotesRes.value.total, enabled: windowNotesRes.value.enabled }
      }
      if (impressionsRes.status === 'fulfilled' && impressionsRes.value) {
        const imp = impressionsRes.value
        const count = imp.people.reduce((sum, person) => sum + person.items.length, 0)
        const peopleCount = imp.people.filter((person) => person.items.length > 0 || person.rendered.trim().length > 0).length
        summary.impressions = { count, peopleCount, enabled: imp.enabled }
      }
      return summary
    },
  })
  route('/api/kin/impressions', {
    GET: async () => {
      const result = await fetchImpressions()
      return result ?? { enabled: false, budget: 800, people: [] }
    },
  })
  route('/api/kin/impressions/edit', {
    POST: async (request) => {
      const payload = await body<{
        action?: 'upsert' | 'delete' | 'accept_suggestion' | 'dismiss_suggestion'
        personId?: string
        id?: string
        bucket?: 'fact' | 'preference' | 'dated_cue' | 'recent'
        text?: string
        asOf?: string | null
        expiresAt?: string | null
        recallHint?: string | null
      }>(request)
      const action = payload.action
      if (action !== 'upsert' && action !== 'delete' && action !== 'accept_suggestion' && action !== 'dismiss_suggestion') {
        throw new BadRequestError('不支持的印象操作')
      }
      const personId = typeof payload.personId === 'string' ? payload.personId.trim() : ''
      if (!personId || personId.length > 80) {
        throw new BadRequestError('缺少有效的联系人编号')
      }
      const runEdit = (args: Record<string, unknown>) => mind.call('person-impressions-edit', args).catch((error: unknown) => {
        if (error instanceof MindError && error.detail.error === 'ValueError' && !/unknown host action/i.test(error.message)) {
          throw new BadRequestError(error.detail.code || error.message)
        }
        throw error
      })
      if (action !== 'upsert') {
        const cleanId = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!cleanId) throw new BadRequestError(action === 'delete' ? '缺少要删除的印象编号' : '缺少印象编号')
        const answer = await runEdit({
          action,
          person_id: personId,
          id: cleanId,
          name: callOf(people, personId),
        })
        if (answer?.ok === false) throw new BadRequestError(nonempty(answer.error) ?? '印象操作失败')
        const rawPerson = answer && typeof answer === 'object' && 'person' in answer && (answer as { person?: unknown }).person
          ? (answer as { person: unknown }).person
          : answer
        return { ok: true, person: normalizePersonImpression(rawPerson, 800, personId) }
      }
      const bucket = typeof payload.bucket === 'string' ? payload.bucket : ''
      if (!IMPRESSION_BUCKETS.has(bucket)) {
        throw new BadRequestError('印象分类必须是 fact、preference、dated_cue 或 recent')
      }
      if (typeof payload.text !== 'string') {
        throw new BadRequestError('印象内容不能为空')
      }
      const cleanText = payload.text.trim()
      if (!cleanText || cleanText.length > 300) {
        throw new BadRequestError('印象内容不能为空且不超过 300 字')
      }
      let cleanId: string | undefined
      if (payload.id !== undefined && payload.id !== null) {
        if (typeof payload.id !== 'string') throw new BadRequestError('印象编号格式不对')
        cleanId = payload.id.trim() || undefined
      }
      let cleanAsOf: string | null | undefined
      if (payload.asOf !== undefined) {
        if (payload.asOf === null) cleanAsOf = null
        else if (typeof payload.asOf !== 'string') throw new BadRequestError('日期格式需为 YYYY-MM-DD')
        else {
          const trimmed = payload.asOf.trim()
          if (trimmed && !isValidIsoDate(trimmed)) throw new BadRequestError('日期格式需为 YYYY-MM-DD')
          cleanAsOf = trimmed || null
        }
      }
      let cleanExpiresAt: string | null | undefined
      if (payload.expiresAt !== undefined) {
        if (payload.expiresAt === null) cleanExpiresAt = null
        else if (typeof payload.expiresAt !== 'string') throw new BadRequestError('过期日期格式需为 YYYY-MM-DD')
        else {
          const trimmed = payload.expiresAt.trim()
          if (trimmed && !isValidIsoDate(trimmed)) throw new BadRequestError('过期日期格式需为 YYYY-MM-DD')
          cleanExpiresAt = trimmed || null
        }
      }
      let cleanRecallHint: string | null | undefined
      if (payload.recallHint !== undefined) {
        if (payload.recallHint === null) cleanRecallHint = null
        else if (typeof payload.recallHint !== 'string') throw new BadRequestError('检索线索格式不对')
        else {
          const trimmed = payload.recallHint.trim()
          if (trimmed.length > 80) throw new BadRequestError('检索线索不能超过 80 字')
          cleanRecallHint = trimmed || null
        }
      }
      const answer = await runEdit({
        action: 'upsert',
        person_id: personId,
        name: callOf(people, personId),
        bucket,
        text: cleanText,
        ...(cleanId ? { id: cleanId } : {}),
        ...(cleanAsOf !== undefined ? { as_of: cleanAsOf } : {}),
        ...(cleanExpiresAt !== undefined ? { expires_at: cleanExpiresAt } : {}),
        ...(cleanRecallHint !== undefined ? { recall_hint: cleanRecallHint } : {}),
      })
      const rawPerson = answer && typeof answer === 'object' && 'person' in answer && (answer as { person?: unknown }).person
        ? (answer as { person: unknown }).person
        : answer
      return { ok: true, person: normalizePersonImpression(rawPerson, 800, personId) }
    },
  })
  route('/api/kin/impressions/refresh', {
    POST: async (request, progress) => {
      const raw = await request.text()
      let payload: RefreshRequest = {}
      if (raw.trim()) {
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { throw new BadRequestError('请求体不是合法的 JSON') }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new BadRequestError('请求体需要是一个 JSON 对象')
        }
        payload = parsed as RefreshRequest
      }
      let personId: string | undefined
      if (payload.personId !== undefined && payload.personId !== null && payload.personId !== '') {
        if (typeof payload.personId !== 'string' || !payload.personId.trim() || payload.personId.trim().length > 80) {
          throw new BadRequestError('联系人编号格式不对')
        }
        personId = payload.personId.trim()
      }
      const answer = await refreshImpressions(mind, impressionPeopleArg(), personId, payload, progress)
      const refreshed = Array.isArray(answer?.refreshed) ? answer.refreshed.map(String) : []
      const skipped = Array.isArray(answer?.skipped) ? answer.skipped.map(String) : []
      const details: ImpressionRefreshDetail[] = []
      const rawDetails = answer?.details
      const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? n : undefined
      const flag = (v: unknown) => typeof v === 'boolean' ? v : undefined
      for (const [key, value] of Object.entries(rawDetails && typeof rawDetails === 'object' ? rawDetails : {})) {
        if (!value || typeof value !== 'object') continue
        const d = value as Record<string, unknown>
        const id = nonempty(d.person_id ?? d.personId) ?? (Array.isArray(rawDetails) ? undefined : key)
        if (!id) continue
        details.push({
          personId: id,
          outcome: nonempty(d.outcome),
          error: nonempty(d.error) ?? null,
          batchesRun: count(d.batches_run ?? d.batchesRun),
          hasMore: flag(d.has_more ?? d.hasMore),
          remainingDirty: flag(d.remaining_dirty ?? d.remainingDirty),
          acceptedUpserts: count(d.accepted_upserts ?? d.acceptedUpserts),
          retired: count(d.retired),
          suggestionsAdded: count(d.suggestions_added ?? d.suggestionsAdded),
          ...impressionChanges(d),
          ...('reason' in d ? { reason: d.reason } : {}),
        })
      }
      const failed: string[] = []
      const unassigned: string[] = []
      for (const failure of Array.isArray(answer?.failed) ? answer.failed : []) {
        const id = nonempty(typeof failure === 'string' ? failure : failure?.person_id ?? failure?.personId) ?? personId
        const error = nonempty(failure?.error)
        if (!id) {
          unassigned.push(error ?? '有联系人整理失败')
          continue
        }
        failed.push(id)
        if (!error) continue
        const detail = details.find(d => d.personId === id)
        if (!detail) details.push({ personId: id, error })
        else if (detail.error !== error) detail.error = detail.error ? detail.error + '；' + error : error
      }
      for (const detail of details) {
        if ((detail.outcome === 'failed' || detail.error) && !failed.includes(detail.personId)) failed.push(detail.personId)
      }
      const hasMore = flag(answer?.has_more ?? answer?.hasMore) ?? details.some(d => d.hasMore)
      const batchesRun = count(answer?.batches_run ?? answer?.batchesRun) ?? details.reduce((sum, d) => sum + (d.batchesRun ?? 0), 0)
      const remainingDirty = flag(answer?.remaining_dirty ?? answer?.remainingDirty) ?? details.some(d => d.remainingDirty)
      const error = [nonempty(answer?.error), ...unassigned].filter(Boolean).join('；') || details.find(d => d.error)?.error
      const ok = answer?.ok !== false && !error && failed.length === 0
      return { ok, refreshed, skipped, failed, hasMore, batchesRun, remainingDirty, details,
        state: answer.state, processedBatches: answer.processed_batches, remainingPeople: answer.remaining_people,
        ...impressionChanges(answer), ...(error ? { error } : {}) }
    },
  })
  route('/api/kin/window-notes', {
    GET: async () => {
      const { enabled, notes } = await fetchWindowNotes(30)
      return { enabled, notes }
    },
  })
  route('/api/kin/memories/topics', {
    GET: async request => {
      const scope = { recipient_person_id: OWNER, conversation_key: 'app' }
      const answer = await mind.call<{ isError?: boolean; content?: { type?: string; text?: string }[] }>('chat-tool', {
        name: 'browse_topics', arguments: { compact: true }, ...scope,
      })
      if (answer?.isError) return { topics: [], total: 0, has_more: false }
      const parsed = parseChatToolJson(answer)
      const rawItems = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { items?: unknown[] } | null)?.items)
          ? (parsed as { items: Record<string, unknown>[] }).items
          : Array.isArray((parsed as { topics?: unknown[] } | null)?.topics)
            ? (parsed as { topics: Record<string, unknown>[] }).topics
            : []
      const topics = rawItems.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return []
        const e = entry as Record<string, unknown>
        const id = String(e.id ?? '').trim()
        const title = topicTitle(String(e.title ?? e.name ?? e.topic ?? ''))
        if (!title || /^(topic|message|bash|share|note|none|null|untitled|event|memory)$/i.test(title)) return []
        const count = typeof e.member_count === 'number' ? e.member_count
          : Array.isArray(e.members) ? e.members.length
            : typeof e.count === 'number' ? e.count : undefined
        const updated_at = typeof e.updated_at === 'string' ? e.updated_at
          : typeof e.created_at === 'string' ? e.created_at : undefined
        const kind = typeof e.kind === 'string' ? e.kind : undefined
        return [{
          id: id || title,
          title,
          ...(count !== undefined ? { count } : {}),
          ...(updated_at ? { updated_at } : {}),
          ...(kind ? { kind } : {}),
        }]
      })
      const params = new URL(request.url).searchParams
      const offset = pageNumber(params.get('offset'), 0)
      const limit = pageNumber(params.get('limit'), 40, 1, 200)
      const byTitle = new Map<string, typeof topics[number]>()
      for (const topic of topics) {
        const key = topic.title.toLowerCase()
        const old = byTitle.get(key)
        if (!old) byTitle.set(key, topic)
        else {
          old.count = (old.count ?? 0) + (topic.count ?? 0)
          if ((topic.updated_at ?? '') > (old.updated_at ?? '')) old.updated_at = topic.updated_at
        }
      }
      const sorted = [...byTitle.values()].sort((a, b) =>
        (b.updated_at ?? '').localeCompare(a.updated_at ?? '') || (b.count ?? 0) - (a.count ?? 0))
      return { topics: sorted.slice(offset, offset + limit), total: sorted.length, has_more: offset + limit < sorted.length }
    },
  })
  const eventId = (value: unknown) => {
    const id = typeof value === 'string' ? value.trim() : ''
    if (!/^graph_\S+$/.test(id)) throw new BadRequestError('事件编号格式不对')
    return id
  }
  const eventRevision = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new BadRequestError('请指定有效的事件版本')
    }
    return value
  }
  route('/api/kin/memories/events', {
    GET: async (request) => {
      const search = new URL(request.url).searchParams
      const query = search.get('query')?.trim()
      const limit = pageNumber(search.get('limit'), 20, 1, 60)
      const offset = pageNumber(search.get('offset') ?? search.get('cursor'), 0)
      const events: ReturnType<typeof eventItem>[] = []
      let cursor = offset, more = false
      // The graph cursor counts rows consumed, including those hidden by policy or display filters.
      do {
        const page = await mind.call<{ nodes: MemoryEventNode[]; cursor: number | null }>('graph', {
          kind: 'event', ...(query ? { query } : {}), limit: limit - events.length, cursor, hops: 0, exclude_runtime_events: true,
        })
        for (const node of page.nodes) {
          if (activeEvent(node) && node.operation == null && (node.text?.trim() || !isNoiseMemoryText(node.title ?? ''))) {
            events.push(eventItem(node))
          }
        }
        more = page.cursor != null && page.cursor > cursor
        cursor = page.cursor ?? cursor + page.nodes.length
      } while (more && events.length < limit)
      return { events, has_more: more, next_offset: cursor }
    },
  })
  route('/api/kin/memories/event', {
    GET: async (request) => {
      const id = eventId(new URL(request.url).searchParams.get('id'))
      const [node, thread] = await Promise.all([
        mind.call<MemoryEventNode>('graph-detail', { identifier: id }),
        mind.call<{ text?: string; summary_state?: string | null; index?: unknown[] }>(
          'event-thread', { identifier: id, detail: 'summary', budget: 4000 },
        ).catch(() => null),
      ])
      if (!activeEvent(node)) throw new BadRequestError('没找到这条事件')
      return { event: {
        ...eventItem(node), summaryState: thread?.summary_state ?? null,
        ...eventSummary(id, thread?.text),
        memberCount: Array.isArray(thread?.index) ? thread.index.length : node.merge_sources?.length ?? 0,
      } }
    },
  })
  route('/api/kin/memories/event/revise', {
    POST: async (request) => {
      const input = await body<{
        action: 'correct' | 'merge'; id: string; expectedRevision: number
        title?: string; text?: string; targetId?: string; targetRevision?: number; reason?: string
      }>(request)
      const { action } = input
      if (action !== 'correct' && action !== 'merge') throw new BadRequestError('不支持的事件操作')
      const id = eventId(input.id)
      const expectedRevision = eventRevision(input.expectedRevision)
      if ([input.title, input.text, input.reason].some((value) => value !== undefined && typeof value !== 'string')) {
        throw new BadRequestError('标题、内容和修改原因需要是文字')
      }
      const title = input.title?.trim()
      const text = input.text?.trim()
      if (action === 'correct' && !title && !text) throw new BadRequestError('请填写更正后的标题或内容')
      const target = action === 'merge'
        ? { target_id: eventId(input.targetId), target_revision: eventRevision(input.targetRevision) }
        : undefined
      if (target?.target_id === id) throw new BadRequestError('请选择另一条事件作为合并目标')
      const cleanReason = input.reason?.trim() || (action === 'correct' ? '更正事件内容' : '合并重复事件')
      // Validate both events before recording the owner's words. Core checks revisions again on write.
      const checkEvent = async (identifier: string, revision: number) => {
        const node = await mind.call<MemoryEventNode>('graph-detail', { identifier })
        if (!activeEvent(node)) throw new BadRequestError('没找到这条事件')
        if (node.revision !== revision) throw Object.assign(new Error('事件刚更新过，请刷新后再试'), { status: 409 })
      }
      await checkEvent(id, expectedRevision)
      if (target) await checkEvent(target.target_id, target.target_revision)
      const ownerNote = target
        ? `把事件（${id}）并入（${target.target_id}）：${cleanReason}`
        : `更正事件（${id}）：${[title && '标题改为「' + title + '」', text, input.reason?.trim()].filter(Boolean).join('。')}`
      const { source_id } = await mind.call<{ source_id: string }>('ingest', {
        id: 'memory-event-revise:' + randomUUID(), text: ownerNote.slice(0, 600), at: new Date().toISOString(),
        session: sessions['app']?.sessionId, channel: 'app', recipient_person_id: OWNER,
        conversation_key: 'app', speaker_person_id: OWNER,
      })
      const result = await mind.call('graph-revise', {
        command_id: 'revise:' + randomUUID(), action, id, expected_revision: expectedRevision,
        reason: cleanReason, evidence_ids: [source_id],
        ...(target ?? { changes: { ...(title !== undefined ? { title } : {}), ...(text !== undefined ? { text } : {}) } }),
      })
      return { ok: true, result }
    },
  })
  route('/api/kin/memories/action', {
    POST: memoryAction(body, sources, async ({ action, id: cleanId, kind, reason }) => {
      const note = typeof reason === 'string' ? reason.trim().slice(0, 600) : ''
      const scope = { channel: 'app', recipient_person_id: OWNER, conversation_key: 'app' }
      if (action === 'quiet' || action === 'unquiet') {
        // Pre-validate item existence before ingesting so invalid IDs never leave orphan memories.
        if (cleanId.startsWith('graph_')) {
          await mind.call('graph-detail', { identifier: cleanId })
        } else {
          const probe = await mind.call<{ isError?: boolean; content?: { text?: string }[] }>('chat-tool', {
            name: 'read_memory', arguments: { record_id: cleanId, length: 1 }, ...scope,
          })
          if (probe?.isError) throw new BadRequestError(probe.content?.[0]?.text ?? '没找到这条记忆')
        }
        if (action === 'quiet') {
          await mind.call('configure-memory', { recall_quiet_marks: true }).catch(() => {})
        }
        const quiet = action === 'quiet'
        const ownerReason = note || (quiet ? '这条旧事以后不用主动提起' : '这条旧事以后可以正常提起')
        const { source_id } = await mind.call<{ source_id: string }>('ingest', {
          id: `memory-quiet:${randomUUID()}`,
          text: `${ownerReason}（${cleanId}）`,
          at: new Date().toISOString(),
          session: sessions['app']?.sessionId,
          speaker_person_id: OWNER,
          ...scope,
        })
        const answer = await mind.call<{ isError?: boolean; content?: { text?: string }[] }>('chat-tool', {
          name: 'set_memory_quiet',
          arguments: {
            request: {
              command_id: 'quiet:' + randomUUID(),
              item_id: cleanId,
              quiet,
              evidence_ids: [source_id],
              reason: ownerReason,
            },
          },
          ...scope,
        })
        if (answer?.isError) throw new BadRequestError(answer.content?.[0]?.text ?? '操作失败')
        return { ok: true, action, id: cleanId, quiet }
      }
      if (action === 'memorable') {
        const answer = await mind.call<{ isError?: boolean; content?: { text?: string }[] }>('chat-tool', {
          name: 'mark_memorable',
          arguments: {
            evidence_ids: [cleanId],
            reason: note || `${primaryOwnerNameOf(people)}想把这条记在心上`,
          },
          ...scope,
        })
        if (answer?.isError) throw new BadRequestError(answer.content?.[0]?.text ?? '标记失败')
        return { ok: true, action, id: cleanId }
      }
      return eraseMemory(mind, sources, heartbeat, cleanId, note, kind)
    }),
  })
  route('/api/kin/explore', {
    GET: async request => {
      const [read, plans, explorations, rawControls] = await Promise.all([
        mind.call('read', { projection: 'page', include_cadence: true, include_findings: true }),
        mind.call('autonomous-plans', { status: 'active' }),
        mind.call('explorations', { limit: 20 }),
        mind.call('explore-controls', { action: 'read' }).catch(() => null),
      ])
      return {
        wishes: (read.state.desires as { kind?: string }[]).filter((wish) => wish.kind === 'explore'),
        explorations: explorations.activities,
        findings: new URL(request.url).searchParams.get('full') === '1' ? read.findings
          : read.findings?.map(({ evaluated_sources, web_observations, computer_observations, ...item }: Record<string, any>) =>
            ({ ...item, source_count: evaluated_sources?.length ?? item.source_count ?? 0 })),
        cadence: read.exploration_cadence, plans: plans.plans,
        controls: normalizeExploreControls(rawControls, read.state),
      }
    },
  })
  route('/api/kin/explore/workspace', {
    GET: async request => {
      const watchCfg = normalizeWorkspaceConfig(load<WorkspaceWatchConfig>(WORKSPACE_WATCH_FILE, DEFAULT_WORKSPACE_WATCH))
      const settings = { ...watchCfg, rootStatus: watchCfg.roots.map(rootStatus) }
      return new URL(request.url).searchParams.get('includeActivity') === '1'
        ? { ...settings, activity: exploreWorkspace(watchCfg, config.dataDir).activity } : settings
    },
    POST: async (request) => {
      const current = normalizeWorkspaceConfig(load<WorkspaceWatchConfig>(WORKSPACE_WATCH_FILE, DEFAULT_WORKSPACE_WATCH))
      const patch = await body<Partial<WorkspaceWatchConfig>>(request)
      const validatedRoots = validateExploreRoots(patch.roots === undefined ? current.roots : patch.roots,
        current.roots, config.dataDir, patch.roots === undefined)
      const next = normalizeWorkspaceConfig({
        enabled: patch.enabled ?? current.enabled,
        roots: validatedRoots,
        windowHours: patch.windowHours ?? current.windowHours,
        allowWrite: patch.allowWrite ?? current.allowWrite,
      })
      const { activity } = exploreWorkspace(next, config.dataDir)
      save(WORKSPACE_WATCH_FILE, next)
      return { ...next, rootStatus: next.roots.map(rootStatus), activity }
    },
  })
  route('/api/kin/explore/controls', {
    POST: async (request) => {
      const payload = await body<{
        paused?: boolean
        directions?: string[]
        frequency?: string
        minIntervalMinutes?: number
      }>(request)
      const preferences: Record<string, unknown> = {}
      const notes: string[] = []
      if (payload.paused !== undefined) {
        if (typeof payload.paused !== 'boolean') throw new BadRequestError('paused 需要是布尔值')
        preferences.exploration_paused = payload.paused
        notes.push(payload.paused ? '这阵子先暂停出门探索' : '可以恢复出门探索')
      }
      if (payload.directions !== undefined) {
        if (!Array.isArray(payload.directions) || payload.directions.length > 12 || payload.directions.some((d) => typeof d !== 'string' || d.length > 400)) {
          throw new BadRequestError('探索方向最多 12 条短词')
        }
        const cleaned = [...new Set(payload.directions.map((d) => d.trim()).filter(Boolean))]
        preferences.exploration_directions = cleaned
        notes.push(cleaned.length ? `探索方向：${cleaned.join('、')}` : '清空自定义探索方向')
      }
      if (payload.frequency !== undefined) {
        if (typeof payload.frequency !== 'string' || !payload.frequency.trim() || payload.frequency.length > 1200) {
          throw new BadRequestError('探索节奏格式不对')
        }
        preferences.exploration_frequency = payload.frequency.trim()
        notes.push(`探索节奏：${payload.frequency.trim()}`)
      }
      if (payload.minIntervalMinutes !== undefined) {
        if (typeof payload.minIntervalMinutes !== 'number' || !Number.isInteger(payload.minIntervalMinutes) || payload.minIntervalMinutes < 0 || payload.minIntervalMinutes > 10080) {
          throw new BadRequestError('最小间隔需为 0 到 10080 之间的整数分钟')
        }
        preferences.exploration_min_interval_minutes = payload.minIntervalMinutes
        notes.push(`两次探索至少间隔 ${payload.minIntervalMinutes} 分钟`)
      }
      if (!Object.keys(preferences).length) throw new BadRequestError('没有要更新的探索设置')
      let rawControls: unknown = null
      try {
        rawControls = await mind.call('explore-controls', {
          action: 'update',
          ...(payload.paused !== undefined ? { paused: payload.paused } : {}),
          ...(preferences.exploration_directions !== undefined ? { directions: preferences.exploration_directions } : {}),
          ...(preferences.exploration_frequency !== undefined ? { frequency: preferences.exploration_frequency } : {}),
          ...(preferences.exploration_min_interval_minutes !== undefined ? { minIntervalMinutes: preferences.exploration_min_interval_minutes } : {}),
        })
      } catch (error) {
        if (!isUnknownAction(error)) throw error
        await mind.call('owner-habit', {
          command_id: 'explore-controls:' + randomUUID(),
          text: notes.join('；'),
          preferences,
        })
      }
      heartbeat.nudge()
      const read = await mind.call('read', { projection: 'page' }).catch(() => ({ state: {} }))
      return { saved: true, controls: normalizeExploreControls(rawControls, read.state) }
    },
  })
  route('/api/kin/traits', { GET: () => mind.call('traits', { limit: 60 }) })
  route('/api/kin/traits/consolidate', {
    POST: () => mind.run('traits-consolidate', { force: true }),
  })
  route('/api/kin/traits/revoke', {
    POST: async (request) => {
      const { id, revision, text, reason } = await body<{ id: string; revision?: number; text?: string; reason?: string }>(request)
      if (typeof id !== 'string' || !id.trim()) throw new BadRequestError('没说要改哪一条')
      const note = reason?.trim() || '我觉得这条不太像现在的我'
      // Pre-validate trait existence & revision before ingesting so failed revocations never leave orphan memories.
      const existing = await mind.call<{ trait?: { id: string; status: string; revision: number } }>('traits', { identifier: id.trim() })
      if (!existing?.trait) throw new BadRequestError('没找到这条性格记录')
      if (existing.trait.status === 'revoked') return { trait: existing.trait, state: 'already-revoked' }
      if (typeof revision === 'number' && existing.trait.revision !== revision) {
        throw Object.assign(new Error('这条性格记录刚更新过，请刷新后再试'), { status: 409 })
      }
      const scope = { channel: 'app', recipient_person_id: OWNER, conversation_key: 'app' }
      const { source_id } = await mind.call('ingest', {
        id: 'trait-revoke:' + randomUUID(), text: `关于你记的自己「${(text ?? '').slice(0, 80)}」：${note}`, at: new Date().toISOString(),
        session: sessions['app']?.sessionId, speaker_person_id: OWNER, ...scope,
      })
      const answer = await mind.call('trait-revoke', {
        trait_id: id.trim(), ...(typeof revision === 'number' ? { expected_revision: revision } : {}), source_id, reason: note,
      })
      heartbeat.nudge()
      return answer
    },
  })
  route('/api/kin/creations', { GET: () => mind.call('creations', { limit: 24 }) })
  const CREATION_TYPES: Record<string, string> = {
    '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.py': 'text/plain; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
    '.woff2': 'font/woff2', '.woff': 'font/woff',
  }
  route('/api/kin/creations/file', {
    GET: async (request) => {
      const rel = new URL(request.url).searchParams.get('path') ?? ''
      const creationRoot = load<{ creation_directory?: string }>('mind-config.json', {}).creation_directory || join(config.dataDir, 'KIN', 'creations')
      const base = realpathSync(creationRoot)
      const target = realpathSync(resolve(base, rel))
      if (!target.startsWith(base + sep)) throw new Error('not a creation file')
      const dependencies = sensitiveRefs.creationSources(target)
      if (dependencies.length && (dependencies.some(id => model.erased.has(id)) ||
          (await sources.verify(dependencies)).length || sensitiveRefs.isErased(dependencies))) {
        throw new BadRequestError('作品来源已撤回')
      }
      const stat = statSync(target)
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('file unavailable')
      const ext = extname(target).toLowerCase()
      const headers: Record<string, string> = {
        'content-type': CREATION_TYPES[ext] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
      }
      if (ext === '.html' || ext === '.htm' || ext === '.svg') {
        headers['content-security-policy'] = "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:"
      }
      return new Response(readFileSync(target), { headers })
    },
  }, { allowBeforeReady: true })
  route('/api/kin/elsewhere', {
    GET: async () => {
      const memory = await mind.call('memory-context', {
        query: '', mode: 'light', purpose: 'chat', recipient_person_id: OWNER, conversation_key: 'app', recent_dialogue: 'other-conversations',
      })
      const turns = ((memory.recent_dialogue ?? []) as { role: string; text: string; occurred_at: string; channel?: string; kind?: string; state?: string; source_id: string }[])
        .filter((t) => t.text?.trim() && t.channel && t.channel !== 'app')
        .slice(-10)
        .map((t) => ({ id: t.source_id, role: t.role, text: t.text, at: t.occurred_at, channel: t.channel!, kind: t.kind, state: t.state }))
      return { turns }
    },
  })
  // Her memories as the owner reads them on her page: "你" is the owner, "她" is KIN.
  const forOwner = (id: string) => (id === OWNER ? '你' : id === KIN ? '她' : callOf(people, id))
  route('/api/kin/recall', {
    POST: async (request) => {
      const { query } = await body<{ query?: string }>(request)
      return { memories: await recallMemories(mind, typeof query === 'string' ? query : '', forOwner, new Set(model.erased.keys())) }
    },
  })
  // The owner's 记错了 on one of them: what the owner wrote joins her memory as the owner's own words, and the
  // memory carries it from now on (Core's correct_memory, the tool she uses herself).
  route('/api/kin/correct', {
    POST: async (request) => {
      const { id, text, memory } = await body<{ id: string; text: string; memory: string }>(request)
      const trimmed = typeof text === 'string' ? text.trim() : ''
      if (typeof id !== 'string' || !trimmed) throw new BadRequestError('写一句哪里记错了')
      if (!/^(?:mem_|graph_)/.test(id)) throw new BadRequestError('记忆编号格式不对')
      if (trimmed.length > 2000) throw new BadRequestError('更正内容不能超过 2000 字')
      const scope = { channel: 'app', recipient_person_id: OWNER, conversation_key: 'app' }
      // Pre-validate that the target memory/graph node exists before ingesting so invalid targets never leave orphan records.
      if (id.startsWith('graph_')) {
        await mind.call('graph-detail', { identifier: id })
      } else {
        const probe = await mind.call<{ isError?: boolean; content?: { text?: string }[] }>('chat-tool', {
          name: 'read_memory', arguments: { record_id: id, length: 1 }, ...scope,
        })
        if (probe?.isError) throw new BadRequestError(probe.content?.[0]?.text ?? '没找到这条记忆')
      }
      const { source_id } = await mind.call('ingest', {
        id: 'correction:' + randomUUID(), text: `更正你记的「${(memory ?? '').slice(0, 80)}」：${trimmed}`, at: new Date().toISOString(),
        session: sessions['app']?.sessionId, speaker_person_id: OWNER, ...scope,
      })
      const answer = await mind.call('chat-tool', { name: 'correct_memory', arguments: { memory_id: id, correction: trimmed, evidence_id: source_id }, ...scope })
      if (answer.isError) throw new Error(answer.content?.[0]?.text ?? '没改成')
      heartbeat.nudge()
      return { corrected: true }
    },
  })

  // Settings live on KIN's own page: who she is, which models she speaks with, which inner-life parts are on.
  route('/api/kin/settings', {
    GET: async (request) => {
      const refresh = new URL(request.url).searchParams.get('refresh') === '1'
      const [read, catalog] = await Promise.all([
        mind.call('read', { projection: 'settings' }),
        getCatalog(refresh),
      ])
      const settings = (read.memory?.settings ?? {}) as Record<string, unknown>
      return {
        persona: personaText(persona),
        features: Object.fromEntries(FEATURES.map((key) => [
          key,
          key === 'recall_admission'
            ? settings[key] === 'on'
            : key === 'person_impressions'
              ? settings[key] !== false
              : settings[key] === true,
        ])),
        models: {
          budget: {
            inputWindow: CONTEXT_WINDOW, compactAt: Math.floor(CONTEXT_WINDOW * PRESSURE_RATIO),
            idleCompactAt: IDLE_COMPACT_TOKENS,
            idleCompactMs: IDLE_COMPACT_MS,
            outputBudget: OUTPUT_BUDGET, headroom: HEADROOM_TOKENS,
          },
          lanes: Object.fromEntries(LANES.map((lane) => [lane, {
            routes: routes[lane] ?? [], last: model.last[lane] ?? null, fallback: catalog?.default ?? null,
          }])),
          catalog: catalog?.groups.filter((group) => group.id !== PROVIDER) ?? [],
        },
        dataDir: config.dataDir,
      }
    },
  })
  // Persona edits apply from KIN's next reply: the prompt variable reads this value at render.
  const savePersona = async (text: string) => {
    persona = text.trim() + '\n'
    writeAtomic(file('persona.md'), persona)
    await syncPersona()
  }
  route('/api/kin/persona', {
    POST: async (request) => {
      const { text } = await body<{ text: string }>(request)
      if (typeof text !== 'string' || !text.trim()) throw new BadRequestError('人设不能为空')
      await savePersona(text)
      return { saved: true }
    },
  })
  route('/api/kin/rhythm', {
    GET: async () => {
      const cfg = await mind.call<Record<string, unknown>>('memory-config')
      const current = {
        interactionSettleSeconds: heartbeat.getDebounceSeconds(),
        idleMinMinutes: typeof cfg.idle_min_minutes === 'number' ? cfg.idle_min_minutes : 45,
        idleMaxMinutes: typeof cfg.idle_max_minutes === 'number' ? cfg.idle_max_minutes : 240,
        idleQuietMinutes: typeof cfg.idle_quiet_minutes === 'number' ? cfg.idle_quiet_minutes : 180,
        coalesceDelivery: cfg.coalesce_delivery === true,
        enrichmentSettleMinutes: typeof cfg.enrichment_settle_minutes === 'number' ? cfg.enrichment_settle_minutes : 45,
        concernStaleDays: typeof cfg.concern_stale_days === 'number' ? cfg.concern_stale_days : null,
      }
      const matchedPreset = (Object.keys(RHYTHM_PRESETS) as RhythmPreset[]).find((k) => {
        const p = RHYTHM_PRESETS[k]
        return p.interactionSettleSeconds === current.interactionSettleSeconds
          && p.idleMinMinutes === current.idleMinMinutes
          && p.idleMaxMinutes === current.idleMaxMinutes
          && p.concernStaleDays === current.concernStaleDays
          && p.idleQuietMinutes === current.idleQuietMinutes
          && p.coalesceDelivery === current.coalesceDelivery
          && p.enrichmentSettleMinutes === current.enrichmentSettleMinutes
      })
      return { preset: matchedPreset ?? 'custom', ...current, presets: RHYTHM_PRESETS }
    },
    POST: async (request) => {
      const minutes = schema.number().int().min(1).max(1440)
      const parsed = schema.object({
        preset: schema.enum(['active', 'balanced', 'saver', 'custom']),
        interactionSettleSeconds: schema.number().int().min(10).max(600),
        idleMinMinutes: minutes, idleMaxMinutes: minutes, idleQuietMinutes: minutes,
        coalesceDelivery: schema.boolean(),
        enrichmentSettleMinutes: schema.number().int().min(0).max(1440),
        concernStaleDays: schema.number().int().min(1).max(3650).nullable(),
      }).partial().safeParse(await body(request))
      if (!parsed.success) throw new BadRequestError('节奏设置超出范围或类型不正确：' + parsed.error.issues[0]?.path.join('.'))
      const { preset, ...overrides } = parsed.data
      const base = preset && preset !== 'custom' ? RHYTHM_PRESETS[preset] : undefined
      const next = { ...base, ...overrides }
      if (next.idleMinMinutes !== undefined || next.idleMaxMinutes !== undefined) {
        const cfg = next.idleMinMinutes === undefined || next.idleMaxMinutes === undefined
          ? await mind.call<{ idle_min_minutes?: number; idle_max_minutes?: number }>('memory-config') : {}
        if ((next.idleMinMinutes ?? cfg.idle_min_minutes ?? 45) > (next.idleMaxMinutes ?? cfg.idle_max_minutes ?? 240)) {
          throw new BadRequestError('空闲最短时间不能超过最长时间')
        }
      }
      const memPatch: Record<string, unknown> = {}
      if (next.idleMinMinutes !== undefined) memPatch.idle_min_minutes = next.idleMinMinutes
      if (next.idleMaxMinutes !== undefined) memPatch.idle_max_minutes = next.idleMaxMinutes
      if (next.idleQuietMinutes !== undefined) memPatch.idle_quiet_minutes = next.idleQuietMinutes
      if (next.coalesceDelivery !== undefined) memPatch.coalesce_delivery = next.coalesceDelivery
      if (next.enrichmentSettleMinutes !== undefined) memPatch.enrichment_settle_minutes = next.enrichmentSettleMinutes
      if (next.concernStaleDays !== undefined) memPatch.concern_stale_days = next.concernStaleDays
      if (Object.keys(memPatch).length) await mind.call('configure-memory', memPatch)
      if (next.interactionSettleSeconds !== undefined) heartbeat.setDebounceSeconds(next.interactionSettleSeconds)
      const exact = base && Object.entries(base).every(([key, value]) => next[key as keyof typeof next] === value)
      save('rhythm.json', { preset: exact ? preset : 'custom', interactionSettleSeconds: heartbeat.getDebounceSeconds() })
      return { saved: true, interactionSettleSeconds: heartbeat.getDebounceSeconds(), ...memPatch }
    },
  })
  route('/api/kin/features', {
    POST: async (request) => {
      const changes = await body<Record<string, boolean>>(request)
      const allowed: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(changes)) {
        if (!(FEATURES as readonly string[]).includes(key) || typeof value !== 'boolean') continue
        if (key === 'recall_admission') {
          allowed.recall_admission = value ? 'on' : 'off'
          if (value) {
            allowed.recall_reranker = true
            allowed.recall_quiet_marks = true
            allowed.context_usage_hint = true
          }
        } else {
          allowed[key] = value
        }
      }
      await mind.call('configure-memory', allowed)
      return { saved: true }
    },
  })
  route('/api/kin/models', {
    POST: async (request) => {
      const { lane, routes: next } = await body<{ lane: Lane; routes: Route[] }>(request)
      const valid = Array.isArray(next) && next.every((r) => typeof r?.provider === 'string' && typeof r?.model === 'string'
        && r.provider !== PROVIDER && (r.effort === undefined || typeof r.effort === 'string')
        && (r.toolInputLimit === undefined || (Number.isSafeInteger(r.toolInputLimit) && r.toolInputLimit > 8192))
        && (r.longInputWaitMs === undefined || (Number.isSafeInteger(r.longInputWaitMs) && r.longInputWaitMs >= 60000 && r.longInputWaitMs <= 300000)))
      if (!lane || !LANES.includes(lane) || !valid) throw new BadRequestError('模型路线格式不对')
      routes[lane] = next.map(({ provider, model, effort, toolInputLimit, longInputWaitMs }) => ({ provider, model, ...(effort ? { effort } : {}), ...(toolInputLimit ? { toolInputLimit } : {}), ...(longInputWaitMs ? { longInputWaitMs } : {}) }))
      save('models.json', routes)
      model.clearCooling()
      return { saved: true }
    },
  })

  const host: Host = {
    taskCompleted: (id, tainted, label) => relay?.taskCompleted(id, tainted, label),
    dispatchRoute, excludedSourcesOf,
    compactionArchives, rearview, pendingCompactionResume,
    sensitiveRefs, forgot, onForgot, onSessionDeleted, swarmRecoveryReady,
    setSwarmRecoveryReady(task) {
      if (typeof task === 'function') {
        const retryable = createRetryable(task, error => logWarn('swarm recovery failed: ' + String(error)))
        runSwarmRecovery = retryable
        void retryable().catch(() => {})
      } else {
        runSwarmRecovery = () => task
        void task.catch(error => logWarn('swarm recovery failed: ' + String(error)))
      }
    },
    setPendingReviewRuns(provider) {
      getPendingReviewRuns = provider
    },
    pendingReviewRuns: () => getPendingReviewRuns(),
    ctx, config, mind, heartbeat, model, bridge, get ready() { return mindReady() }, replying: () => replying.size > 0, timeline, conversation, conversations: () => sessions,
    leave(key) {
      if (!sessions[key]?.address) return
      const { address: _left, ...kept } = sessions[key]
      sessions[key] = kept
      save('sessions.json', sessions)
    },
    persona: () => personaText(persona), savePersona, route, body, file, load, save, log, ms: (duration) => duration * config.pace,
    getCachedCatalog, refreshCatalog,
    ownerName: () => primaryOwnerNameOf(people),
    ownersLabel: () => ownersPhraseOf(people),
    ownerIds: () => ownerIdsOf(people),
    isOwner: (id) => isOwner(id, people),
    introduce(next) {
      people = next
      setOwnerIds(ownerIdsOf(people))
      void ensureReady()
        .then(() => Promise.all([syncPersona(), syncOwnerAliases()]))
        .catch((error: Error) => {
          log('persona sync failed: ' + error.message)
          scheduleAliasesRetry()
        })
    },
  }
  for (const module of MODULES) {
    if (module === steward) businesses.push(steward(host))
    else if (module === contact) businesses.push(contact(host))
    else module(host)
  }
  ephemeralChat(host)
  provenance(host, exclusions, forOwner)
  healthContext = registerLivingRoutes(host, sources).cached
  relay = phoneRelay(host)
  const talkService = ctx.get('kinTalk')
  if (talkService) businesses.push(talkService)

  log(`KIN is home at ${config.dataDir}`)
}

async function eraseMemory(mind: Host['mind'], sources: Pick<ReturnType<typeof sourceIndex>, 'recover' | 'deleted'>, heartbeat: Host['heartbeat'],
  cleanId: string, note: string, kind?: string, sourceId?: string) {
  const scope = { channel: 'app', recipient_person_id: OWNER, conversation_key: 'app' }
  let erasedResult: ErasureReceipt | undefined
  const erase = async (): Promise<ErasureReceipt | undefined> => {
    try {
      return await mind.call<ErasureReceipt>('erase-memory', {
        id: cleanId,
        ...(typeof kind === 'string' && kind.trim() ? { kind: kind.trim() } : {}),
        ...(note ? { reason: note } : {}),
      })
    } catch (error) {
      if (!isUnknownAction(error)) throw error
      const answer = await mind.call<ErasureReceipt & { isError?: boolean; content?: { type?: string; text?: string }[] }>('chat-tool', {
        name: 'delete_memory',
        arguments: { object_id: cleanId },
        ...scope,
      })
      if (answer?.isError) throw new BadRequestError(answer.content?.[0]?.text ?? '删除失败')
      const parsed = parseChatToolJson(answer)
      const { record_ids, source_ids, job_ids, cleanup } = answer
      const detail = parsed && typeof parsed === 'object' ? parsed as ErasureReceipt : {}
      return { ...detail, cleanup: detail.cleanup ?? cleanup, job_ids: detail.job_ids ?? job_ids,
        record_ids: [...new Set([...strings(record_ids), ...strings(detail.record_ids)])],
        source_ids: [...new Set([...strings(source_ids), ...strings(detail.source_ids)])] }
    }
  }
  try { erasedResult = await erase() }
  catch (error) {
    try { await sources.recover() }
    catch (cleanup) { throw new AggregateError([error, cleanup], String(error) + '，清理未完成，' + String(cleanup)) }
    throw error
  }
  const receipt = await sources.deleted(sourceId ?? cleanId, erasedResult && sourceId ? { ...erasedResult,
    record_ids: [...new Set([cleanId, ...strings(erasedResult.record_ids)])] } : erasedResult)
  heartbeat.nudge()
  return receipt
}

const axis = schema.enum(['energy', 'company', 'load'])
const ownerAction = schema.discriminatedUnion('action', [
  schema.strictObject({ action: schema.literal('opt-out-today'), enabled: schema.boolean() }),
  schema.strictObject({ action: schema.literal('correct'), axis, band: schema.enum(['low', 'steady', 'high']),
    note: schema.string().trim().max(300).optional() }),
  schema.strictObject({ action: schema.literal('clear-correction'), axis: axis.optional() }),
])
const identifier = schema.string().trim().min(1)
const reason = schema.string().trim().max(600).optional()
const retention = schema.number().int().nonnegative().optional()
const archiveInput = schema.union([
  schema.strictObject({ id: identifier, reason }),
  schema.strictObject({ mode: schema.literal('retention'), apply: schema.boolean().default(false),
    days: retention, keep: retention, limit: schema.number().int().positive().optional() }),
])
const messageAction = schema.strictObject({ sessionId: identifier, messageId: identifier, reason,
  action: schema.enum(['memorable', 'quiet', 'unquiet', 'delete', 'correct']), correction: identifier.max(2000).optional() })

const RECENT_RECALL_LIMIT = 16
const INACTIVE_MEMORY_STATES = new Set(['merged', 'deleted', 'retracted', 'archived'])
type RecallGraphNode = MemoryEventNode & { occurred_at_basis?: string; source_occurred_at?: string; basis?: string; needs_review?: boolean; source_ids?: string[] }

function recentTime(node: RecallGraphNode, text: string) {
  const at = [node.occurred_at, node.updated_at].find(value => value && Number.isFinite(Date.parse(value)))
  if (node.occurred_at_basis !== 'unspecified') return at ?? null
  const source = node.source_occurred_at
  const best = source && Number.isFinite(Date.parse(source)) && (!at || Date.parse(source) < Date.parse(at)) ? source : at
  if (!best) return null
  const before = Math.min(Date.now(), Date.parse(best) - 86_400_000)
  for (const match of text.matchAll(/(?<!\d)(\d{4})(?:年(\d{1,2})月(\d{1,2})日|-(\d{2})-(\d{2})(?!\d))/g)) {
    const date = match[1] + '-' + (match[2] ?? match[4])!.padStart(2, '0') + '-' + (match[3] ?? match[5])!.padStart(2, '0')
    const ms = Date.parse(date)
    if (!Number.isFinite(ms) || ms >= before) continue
    const iso = new Date(ms).toISOString()
    if (iso.startsWith(date)) return iso
  }
  return best
}

// A graph summary may quote one clause of a longer message. Shared vocabulary
// alone is weak evidence: two actions often have the very same subject.
function quotesMessage(a: string, b: string) {
  if (a === b) return true
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return short.length >= 4 && long.split(/[，。！？；：,!?;:\n]/u).some(part => part.trim() === short)
}

export async function recallMemories(
  mind: Pick<Host['mind'], 'call'>,
  query: string,
  forOwner: Names,
  erased: ReadonlySet<string> = new Set(),
) {
  const trimmed = query.trim()
  const context = mind.call<Parameters<typeof memoriesOf>[0] & { quiet_ids?: string[] }>(
    'memory-context', { query: trimmed, ...RECALL, include_quiet_ids: true })
  if (trimmed) {
    const answer = await context
    const quiet = new Set(answer.quiet_ids)
    return memoriesOf(answer, forOwner, erased,
      { filterNoise: !/\.[a-z0-9]{1,5}$|https?:\/\//i.test(trimmed) })
      .map(item => ({ ...item, ...(item.id && quiet.has(item.id) ? { quiet: true } : {}), text: clipped(item.text, 2000) }))
  }
  const [contextRes, graphRes] = await Promise.allSettled([
    context,
    mind.call<{ nodes?: RecallGraphNode[]; cursor?: number }>('graph', { limit: 24, hops: 0, exclude_runtime_events: true }),
  ])
  if (contextRes.status === 'rejected' && graphRes.status === 'rejected') throw contextRes.reason
  const quiet = new Set(contextRes.status === 'fulfilled' ? contextRes.value.quiet_ids : [])
  const combined = contextRes.status === 'fulfilled'
    ? memoriesOf(contextRes.value, forOwner, erased, { filterNoise: true, includeSources: true })
    : []
  const backfill = new Set<string>()
  const seen = new Set(combined.map(item => item.id ?? item.text))
  const graph = graphRes.status === 'fulfilled' ? graphRes.value : null
  let nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const isBackfill = (node: RecallGraphNode) => node?.kind === 'finding' && node.basis === 'documented' && node.occurred_at_basis === 'unspecified'
  // A batch import can fill the entire first page before we get to rank it.
  if (graph?.cursor != null && nodes.some(isBackfill) && nodes.filter(n => !isBackfill(n)).length < RECENT_RECALL_LIMIT) {
    const events = await mind.call<{ nodes?: RecallGraphNode[] }>('graph', {
      kind: 'event', limit: RECENT_RECALL_LIMIT, hops: 0, exclude_runtime_events: true,
    })
    nodes = nodes.concat(events.nodes ?? [])
  }
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || !node.id) continue
    if ((node.state && INACTIVE_MEMORY_STATES.has(node.state)) || node.needs_review) continue
    if (erased.has(node.id) || node.operation != null || ['share', 'work', 'artifact', 'thread'].includes(node.kind ?? '') || /^(?:share|runtime|work|artifact|art)_/.test(node.id)) continue
    if (Array.isArray(node.source_ids) && node.source_ids.length && node.source_ids.every(id => erased.has(id))) continue
    const title = typeof node.title === 'string' ? node.title.trim() : ''
    const bodyText = typeof node.text === 'string' ? node.text.trim() : ''
    const rawText = title && bodyText && !bodyText.includes(title) ? `${title}：${bodyText}` : (bodyText || title)
    const text = rawText.replace(/\s*\r?\n+\s*/g, ' / ').trim()
    if (!text || isNoiseMemoryText(text) || (bodyText && isNoiseMemoryText(bodyText))) continue
    if (seen.has(node.id)) {
      const existing = combined.find(item => item.id === node.id)
      if (existing && !existing.sourceIds?.length && node.source_ids) existing.sourceIds = node.source_ids
      if (existing && node.occurred_at_basis === 'unspecified') {
        existing.at = recentTime(node, text)
        if (isBackfill(node)) backfill.add(node.id)
      }
      continue
    }
    seen.add(node.id)
    if (isBackfill(node)) backfill.add(node.id)
    combined.push({
      sourceIds: node.source_ids,
      id: node.id,
      revision: node.revision ?? null,
      text,
      at: recentTime(node, text),
      who: '',
      basis: typeof node.basis === 'string' ? node.basis : null,
    })
  }
  const timeMs = (at: string | null) => {
    const parsed = at ? Date.parse(at) : Number.NaN
    return Number.isFinite(parsed) ? parsed : -Infinity
  }
  const candidates = combined.map(({ sourceIds, ...item }) => ({
    item, sources: new Set(sourceIds), time: timeMs(item.at),
    historical: Number(backfill.has(item.id ?? '')),
  }))
  const messages = candidates.filter(row => row.item.id?.startsWith('mem_'))
  // A shared source identifies a pair only when it belongs to a single event.
  const eventCounts = new Map<string, number>()
  for (const row of candidates) {
    if (!row.item.id?.startsWith('graph_event_')) continue
    for (const id of row.sources) eventCounts.set(id, (eventCounts.get(id) ?? 0) + 1)
  }
  const unique = candidates.filter(row => {
    if (row.item.id && quiet.has(row.item.id)) return false
    if (!row.item.id?.startsWith('graph_event_')) return true
    return !messages.some(message => {
      const gap = Math.abs(row.time - message.time)
      if (!Number.isFinite(gap) || gap > 300_000) return false
      if (row.sources.size && message.sources.size) {
        const shared = [...row.sources].find(id => message.sources.has(id))
        if (!shared) return false
        if (row.sources.size === 1 && message.sources.size === 1 && eventCounts.get(shared) === 1) return true
      }
      return quotesMessage(row.item.text, message.item.text)
    })
  })
  return unique.sort((a, b) => a.historical - b.historical || b.time - a.time ||
    Number(Boolean(b.item.who)) - Number(Boolean(a.item.who)) || b.item.text.length - a.item.text.length).slice(0, RECENT_RECALL_LIMIT)
    .map(({ item }) => ({ ...item, text: clipped(item.text, 600) }))
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))
const isNonNegNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const PHONE_STALE_SEC = 12 * 3600
const LEGACY_DEVICE_KEYS = ['battery_pct', 'charging', 'charge_type', 'screen_on', 'locked', 'dnd_active', 'ringer_mode', 'network_type', 'bt_audio_connected', 'online']
const USAGE_KEYS = ['date', 'usage_permission_granted', 'total_screen_time_min', 'unlock_count_today', 'late_night_minutes', 'top_apps_today', 'recent_2h']
const OVERRIDE_TTL_MS = 6 * 3_600_000

async function phoneSignals(host: Host, signal: AbortSignal, current: () => boolean, healthOnly = false) {
  const bridges = host.ctx.get('kinMcpBridges')
  if (!bridges?.callReadOnlyTool) return
  const connected = bridges.statuses?.().filter(b => b.connected) ?? []
  const log = (message: string) => host.log?.(message)
  const signals: Record<string, unknown> = {}
  let loggedStale = false
  for (const name of ['phone_status', 'phone_usage', 'phone_health'] as const) {
    if (!current()) return
    if (healthOnly && name !== 'phone_health') continue
    const bridge = connected.find(b => b.toolNames.includes(name))
    if (!bridge) continue
    try {
      const result = await bridges.callReadOnlyTool(bridge.id, name, { format: 'json' }, signal)
      if (!result.ok) {
        log(`owner-state: ${name} 读取失败（${result.reason || 'unknown'}）`)
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(result.text)
      } catch {
        log(`owner-state: ${name} 返回非 JSON 格式`)
        continue
      }
      if (!isRecord(parsed)) {
        log(`owner-state: ${name} 结构无效（非对象）`)
        continue
      }
      if (parsed.ok === false) {
        const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'unavailable'
        log(`owner-state: ${name} 暂无可用数据（${reason}）`)
        continue
      }
      let age: number | undefined
      if (parsed.telemetry_age_sec !== undefined && parsed.telemetry_age_sec !== null) {
        if (!isNonNegNumber(parsed.telemetry_age_sec)) {
          log(`owner-state: ${name} telemetry_age_sec 字段无效`)
          continue
        }
        age = parsed.telemetry_age_sec
        if (age > PHONE_STALE_SEC && !loggedStale) {
          loggedStale = true
          log(`owner-state: ${name} 手机数据已过期（${Math.round(age)}s）`)
        }
      }
      if (name === 'phone_health') {
        if (parsed.stale === true || (age !== undefined && age > PHONE_STALE_SEC) || !isRecord(parsed.payload)) continue
        const payload = parsed.payload
        const metrics = Object.fromEntries(['steps', 'sleep', 'heartRate', 'restingHeartRate', 'oxygenSaturation', 'stress', 'activity']
          .filter(k => payload[k] != null).map(k => [k, payload[k]]))
        if (Object.keys(metrics).length) signals.health = metrics
      } else if (name === 'phone_status') {
        let statusObj: Record<string, unknown> | undefined
        let legacyFlat = false
        if (parsed.status !== undefined && parsed.status !== null) {
          if (!isRecord(parsed.status)) {
            log('owner-state: phone_status status 结构无效')
            continue
          }
          if (parsed.status.device !== undefined && parsed.status.device !== null && !isRecord(parsed.status.device)) {
            log('owner-state: phone_status status.device 结构无效')
            continue
          }
          statusObj = parsed.status
        } else if (parsed.device !== undefined && parsed.device !== null) {
          if (!isRecord(parsed.device)) {
            log('owner-state: phone_status device 结构无效')
            continue
          }
          statusObj = { device: parsed.device }
        } else if (LEGACY_DEVICE_KEYS.some(key => key in parsed)) {
          statusObj = parsed
          legacyFlat = true
        }
        let liveHr: { bpm: number; age_sec: number } | null | undefined
        if (parsed.live_hr === null) {
          liveHr = null
        } else if (parsed.live_hr !== undefined) {
          if (isRecord(parsed.live_hr) && isNonNegNumber(parsed.live_hr.bpm) && isNonNegNumber(parsed.live_hr.age_sec)) {
            liveHr = { bpm: parsed.live_hr.bpm, age_sec: parsed.live_hr.age_sec }
          } else {
            log('owner-state: phone_status live_hr 结构无效')
          }
        }
        const tag = parsed.context_tag ?? statusObj?.context_tag ?? (isRecord(statusObj?.device) ? statusObj.device.context_tag : undefined)
        if (!parsed.stale && typeof tag === 'string' && ['home', 'office', 'commute', 'sleep-prep', 'busy', 'available'].includes(tag))
          signals.context_tag = tag
        if (!statusObj && !signals.context_tag && liveHr === undefined && age === undefined) {
          log(Object.keys(parsed).length ? 'owner-state: phone_status 缺少 status.device 结构' : 'owner-state: phone_status 无样本数据')
          continue
        }
        if (legacyFlat) Object.assign(signals, parsed)
        if (statusObj) signals.status = statusObj
        if (age !== undefined) signals.telemetry_age_sec = age
        if (typeof parsed.captured_at === 'string') signals.captured_at = parsed.captured_at
        if (typeof parsed.received_at === 'string') signals.received_at = parsed.received_at
        if (liveHr !== undefined) signals.live_hr = liveHr
      } else {
        let usageObj: Record<string, unknown> | undefined
        if (parsed.usage === null) {
          log('owner-state: phone_usage 无用机样本')
          continue
        }
        if (parsed.usage !== undefined) {
          if (!isRecord(parsed.usage)) {
            log('owner-state: phone_usage usage 结构无效')
            continue
          }
          usageObj = parsed.usage
        } else if (USAGE_KEYS.some(key => key in parsed)) {
          usageObj = parsed
        } else {
          log(Object.keys(parsed).length ? 'owner-state: phone_usage 缺少 usage 结构' : 'owner-state: phone_usage 无用机样本')
          continue
        }
        if (usageObj.usage_permission_granted === false) {
          log('owner-state: phone_usage 未授予使用情况权限')
          signals.usage = {
            usage_permission_granted: false,
            ...(typeof usageObj.date === 'string' ? { date: usageObj.date } : {}),
          }
        } else {
          signals.usage = usageObj
        }
        if (signals.telemetry_age_sec === undefined && age !== undefined) {
          signals.telemetry_age_sec = age
        }
        if (!signals.captured_at && typeof parsed.captured_at === 'string') signals.captured_at = parsed.captured_at
      }
    } catch {
      log(`owner-state: ${name} 读取异常`)
    }
  }
  return Object.keys(signals).length ? signals : undefined
}

type DayCalendarItem = {
  id: string
  at?: string
  title: string
  kind: string
  done?: boolean
  until?: string
  cycleId?: string
  purpose?: string
  predictedFor?: string
  noteCode?: string
}

export function registerLivingRoutes(host: Host, sources: Pick<ReturnType<typeof sourceIndex>, 'verify' | 'deleted' | 'cleanup' | 'recover'>) {
  const { mind, ctx, heartbeat, model, route } = host
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const dayEnd = (start: Date) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
  type Cached = { at: number; data?: unknown; pending?: Promise<unknown> }
  const responses = new Map<string, Cached>()
  host.invalidateLiving = () => responses.clear()
  host.onForgot?.(host.invalidateLiving)
  function cached(key: string, request: Request, load: () => Promise<unknown>) {
    const now = Date.now()
    if (!request.url) return load()
    const refresh = new URL(request.url).searchParams.get('refresh') === '1'
    const entry: Cached = responses.get(key) ?? { at: 0 }
    const age = now - entry.at
    if (!refresh && age < 60_000 && entry.data !== undefined) return entry.data
    if (!entry.pending) {
      for (const [id, item] of responses) if (!item.pending && now - item.at >= 360_000) responses.delete(id)
      responses.set(key, entry)
      entry.pending = load().then(data => {
        entry.data = data
        entry.at = Date.now()
        return data
      }).finally(() => { entry.pending = undefined })
    }
    if (!refresh && age < 360_000 && entry.data !== undefined) {
      void entry.pending.catch(error => console.warn('刷新失败', error))
      return entry.data
    }
    return entry.pending
  }
  route('/api/kin/day-timeline', { GET: async request => {
    const date = new URL(request.url).searchParams.get('date') ?? dayKey(new Date())
    if (!schema.iso.date().safeParse(date).success) throw new BadRequestError('日期应为有效的 YYYY-MM-DD')
    const start = new Date(date + 'T00:00:00'), end = dayEnd(start)
    const params = new URL(request.url).searchParams
    const sessions = host.conversations()
    const id = params.get('sessionId') ?? params.get('session') ?? sessions.app?.sessionId
    const entry = id ? Object.values(sessions).find(s => s.sessionId === id) : undefined
    const recipient = entry ? entry.recipient ?? OWNER : undefined
    const group = entry?.address?.kind === 'group' || recipient?.startsWith('group:') || params.get('conversation_kind') === 'group'
    const privateView = ownerPrivateConversation(entry) && !group
    const key = JSON.stringify([date, dayKey(new Date()), id, recipient, group, privateView])
    return cached(key, request, async () => {
      const [day, calendar] = await Promise.all([
        mind.call('day-timeline', { date, timezone, include_private: privateView, recipient_person_id: recipient,
          owner_private: privateView, conversation_kind: group ? 'group' : 'p2p' }),
        ctx.get('kinCalendar')?.items(start, end) ?? [],
      ])
      const ambient = day.is_today ? await ctx.get('kinAmbient')?.snapshot?.() : undefined
      const moments = day.moments.map(({ local_hour, source_id, ...rest }: Record<string, unknown>) =>
        ({ ...rest, localHour: local_hour, sourceId: source_id }))
      for (const item of calendar as DayCalendarItem[]) {
        if (!item.at || !['reminder', 'routine', 'daily', 'work', 'period', 'review', 'cycle'].includes(item.kind)) continue
        const at = new Date(timeOf(item))
        if (at >= end || (at < start && !item.until) || moments.some((m: { id: string }) => m.id === item.id)) continue
        moments.push({
          id: item.id, at: item.at, title: item.title, kind: item.kind, done: item.done,
          localHour: item.at.length === 10 ? null : at.getHours() + at.getMinutes() / 60, until: item.until,
          ...(typeof item.cycleId === 'string' && item.cycleId ? { cycleId: item.cycleId } : {}),
          ...(typeof item.purpose === 'string' && item.purpose ? { purpose: item.purpose } : {}),
          ...(typeof item.predictedFor === 'string' && item.predictedFor ? { predictedFor: item.predictedFor } : {}),
          ...(typeof item.noteCode === 'string' && item.noteCode ? { noteCode: item.noteCode } : {}),
        })
      }
      return { date: day.date, tz: day.tz, isToday: day.is_today, asOf: day.as_of,
        snapshots: day.snapshots.map(({ local_hour, rhythm_phase, vitals, ...rest }: Record<string, any>) =>
          ({ ...rest, localHour: local_hour, rhythmPhase: rhythm_phase,
            vitals: vitals && { heartRate: vitals.heart_rate ?? vitals.heartRate, breathRate: vitals.breath_rate ?? vitals.breathRate } })),
        moments: moments.sort((a: { at: string }, b: { at: string }) => timeOf(a) - timeOf(b)),
        astronomy: ambient?.astronomy ?? null, hourlyWeather: timelineWeather(ambient, date) }
    })
  } })
  const healthLine = (metrics: unknown) => metrics ? '手机健康记录：' + JSON.stringify(metrics) : ''
  let ownerOptOutCache: { day: number; health?: string; checked?: number; refreshing?: boolean; optedOut?: boolean; probe?: Promise<OwnerStateData> } | undefined
  const overrideExpiries = new Map<string, string>()
  const normalizeOwnerState = (
    raw: OwnerStateData & Record<string, unknown>,
    action?: { action: 'read' | 'opt-out-today' | 'correct' | 'clear-correction'; axis?: string },
  ) => {
    if (!isRecord(raw)) return raw
    if (action?.action === 'clear-correction') {
      if (action.axis) overrideExpiries.delete(action.axis)
      else overrideExpiries.clear()
    }
    const updatedAtMs = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : Number.NaN
    const nowMs = Number.isFinite(updatedAtMs) ? updatedAtMs : Date.now()
    let out: OwnerStateData & Record<string, unknown> = raw
    if ('overridden_until' in raw && !('overriddenUntil' in raw)) {
      const { overridden_until, ...rest } = raw
      out = { ...rest, overriddenUntil: typeof overridden_until === 'string' ? overridden_until : null } as OwnerStateData & Record<string, unknown>
    }
    if (!isRecord(raw.axes)) return out
    let axesChanged = false
    const nextAxes: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(raw.axes)) {
      if (!isRecord(entry)) {
        nextAxes[key] = entry
        continue
      }
      const explicitRaw = entry.overriddenUntil ?? entry.overridden_until ?? entry.expiresAt ?? entry.expires_at
      const hasExplicit = 'overriddenUntil' in entry || 'overridden_until' in entry || 'expiresAt' in entry || 'expires_at' in entry
      const isFullReading = hasExplicit || 'value' in entry || 'confidence' in entry || 'signals' in entry
      let until: string | null | undefined = typeof explicitRaw === 'string' && explicitRaw.trim()
        ? explicitRaw.trim()
        : explicitRaw === null ? null : undefined
      if (entry.overriddenByOwner === false) {
        if (!raw.doNotReadToday) overrideExpiries.delete(key)
        if (isFullReading && until === undefined) until = null
      } else if (entry.overriddenByOwner === true) {
        if (until) {
          overrideExpiries.set(key, until)
        } else if (isFullReading) {
          if (action?.action === 'correct' && action.axis === key && Number.isFinite(updatedAtMs)) {
            until = new Date(updatedAtMs + OVERRIDE_TTL_MS).toISOString()
            overrideExpiries.set(key, until)
          } else {
            const cached = overrideExpiries.get(key)
            if (cached && Date.parse(cached) > nowMs) until = cached
            else {
              overrideExpiries.delete(key)
              until = null
            }
          }
        }
      }
      if ('overridden_until' in entry || 'expires_at' in entry || 'expiresAt' in entry || (until !== undefined && entry.overriddenUntil !== until)) {
        const { overridden_until: _ou, expires_at: _ea, expiresAt: _ex, ...rest } = entry
        nextAxes[key] = { ...rest, overriddenUntil: until ?? null }
        axesChanged = true
      } else {
        nextAxes[key] = entry
      }
    }
    if (!axesChanged) return out
    return { ...out, axes: nextAxes } as OwnerStateData
  }
  const ownerState = async (request: Request) => {
    const parsed = request.method === 'POST' ? ownerAction.safeParse(await host.body(request)) : undefined
    if (parsed && !parsed.success) throw new BadRequestError('请检查状态调整内容')
    const input = parsed?.data ?? { action: 'read' as const }
    let start: Date, end: Date, optedOut: boolean
    for (;;) {
      start = new Date()
      const day = start.setHours(0, 0, 0, 0)
      end = dayEnd(start)
      if (input.action === 'opt-out-today') {
        // Invalidate any older probe immediately. Only resume other reads after Core confirms.
        ownerOptOutCache = { day, optedOut: true }
        optedOut = input.enabled
        break
      }
      if (ownerOptOutCache?.day !== day) ownerOptOutCache = { day }
      const cache = ownerOptOutCache
      if (cache.optedOut === undefined) {
        cache.probe ??= mind.call<OwnerStateData>('owner-state', { action: 'read', timezone })
          .finally(() => { cache.probe = undefined })
        const probe = await cache.probe
        if (cache !== ownerOptOutCache || Date.now() >= end.getTime()) continue
        cache.optedOut = probe.doNotReadToday
        if (cache.optedOut && input.action === 'read') return normalizeOwnerState(probe as OwnerStateData & Record<string, unknown>, input)
      }
      optedOut = cache.optedOut
      break
    }
    const cache = ownerOptOutCache
    const current = () => cache === ownerOptOutCache && Date.now() < end.getTime()
    let [phone, calendar] = optedOut ? [undefined, []] : await Promise.all([
      phoneSignals(host, request.signal, current), ctx.get('kinCalendar')?.items(start, end, true) ?? [],
    ])
    if (!current()) {
      // A slower resume must not undo a later pause or carry yesterday's signals into today.
      if (input.action === 'opt-out-today' || input.action === 'read') {
        const latest = await mind.call<OwnerStateData & Record<string, unknown>>('owner-state', { action: 'read', timezone })
        return normalizeOwnerState(latest, { action: 'read' })
      }
      phone = undefined
      calendar = []
    }
    const pending = calendar.filter(i => !i.done && i.at && ['daily', 'reminder', 'period'].includes(i.kind) && timeOf(i) < end.getTime()).length
    const active = Object.values(host.load<Record<string, { state: string }>>('work.json', {})).filter(w => w.state === 'running').length
    const result = await mind.call<OwnerStateData & Record<string, unknown>>('owner-state', { ...input, timezone, phone, calendar_load: { pending_items: pending, active_work: active } })
    cache.optedOut = result.doNotReadToday
    if (current() && !cache.optedOut) {
      cache.health = healthLine(phone?.health)
      cache.checked = Date.now()
    }
    if (input.action === 'correct' && input.note) {
      await mind.call('ingest', { id: 'owner-state:' + randomUUID(), text: input.note, at: new Date().toISOString(),
        session: host.conversations().app?.sessionId, channel: 'app', speaker_person_id: OWNER,
        recipient_person_id: OWNER, conversation_key: 'app' })
      heartbeat.nudge()
    }
    const normalized = normalizeOwnerState(result, input)
    return phone?.health && !result.doNotReadToday ? { ...normalized, phone_health: phone.health } : normalized
  }
  route('/api/kin/owner-state', {
    GET: async request => cached('owner:' + dayKey(new Date()), request, () => ownerState(request)),
    POST: async request => {
      responses.clear()
      try { return await ownerState(request) } finally { responses.clear() }
    },
  })
  route('/api/kin/desires/archive', { POST: async request => {
    const parsed = archiveInput.safeParse(await host.body(request))
    if (!parsed.success) throw new BadRequestError('请检查心愿编号或归档条件')
    const value = parsed.data
    const result = await mind.call('desire-archive', 'id' in value ? { apply: true, desire_ids: [value.id] }
      : { apply: value.apply, days: value.days, keep: value.keep, limit: value.limit })
    const { state, moved, moved_count: movedCount, holding, archived_total: archivedTotal } = result
    if ('id' in value && holding[value.id]?.length) {
      const reasons = holding[value.id].map((r: string) => /contact/.test(r) ? '联系尚未结束' : /plan/.test(r) ? '计划仍在进行'
        : /explor|outing/.test(r) ? '探索仍在进行' : '还有相关事项在进行')
      return Response.json({ error: '暂时不能放下这条心愿，' + reasons.join('、'), holding }, { status: 409 })
    }
    return { ok: true, state, moved, movedCount, holding, archivedTotal }
  } })
  route('/api/kin/chat/message-memory', { POST: async request => {
    const parsed = messageAction.safeParse(await host.body(request))
    if (!parsed.success || (parsed.data.action === 'correct' && !parsed.data.correction)) throw new BadRequestError('请检查消息编号、操作和更正内容')
    const { messageId, action, reason, correction } = parsed.data
    const missing = () => Response.json({ error: '这条消息还没有进入长期记忆，暂无需操作' }, { status: 404 })
    if (!model.messageLinks.get(messageId)?.sourceId) await sources.verify([messageId])
    const sourceId = model.messageLinks.get(messageId)?.sourceId
    if (!sourceId || model.erased.has(messageId) || model.erased.has(sourceId)) return missing()
    const result = await mind.call<{ items: ResolvedMemory[] }>('provenance-resolve', { ids: [sourceId] })
    const root = result.items.find(row => row.id === sourceId)
    if (!root?.record_id || model.erased.has(root.record_id)) return missing()
    const id = root.record_id
    if (action === 'delete') return eraseMemory(mind, sources, heartbeat, id, reason ?? '', undefined, sourceId)
    const correcting = action === 'correct'
    const response = await host.dispatchRoute(new Request(new URL('/api/kin/' + (correcting ? 'correct' : 'memories/action'), request.url),
      { method: 'POST', body: JSON.stringify(correcting ? { id, text: correction, memory: root.text } : { action, id, reason }) }))
    return correcting && response.ok ? { ok: true, action, id, corrected: true } : response
  } })
  async function refreshHealth() {
    if (!ctx.get('kinMcpBridges')?.statuses?.().some(b => b.connected && b.toolNames.includes('phone_health'))) return ''
    const day = new Date().setHours(0, 0, 0, 0)
    if (ownerOptOutCache?.day !== day) ownerOptOutCache = { day }
    const cache = ownerOptOutCache
    if (cache.optedOut === undefined) {
      cache.probe ??= mind.call<OwnerStateData>('owner-state', { action: 'read', timezone })
        .finally(() => { cache.probe = undefined })
      cache.optedOut = (await cache.probe).doNotReadToday
    }
    const current = () => cache === ownerOptOutCache && cache.optedOut === false && new Date().setHours(0, 0, 0, 0) === day
    if (!current()) return ''
    const phone = await phoneSignals(host, AbortSignal.timeout(5000), current, true)
    if (current() && cache.health !== healthLine(phone?.health)) responses.delete('owner:' + dayKey(new Date()))
    return current() ? healthLine(phone?.health) : ''
  }
  return Object.assign(refreshHealth, { cached() {
    const day = new Date().setHours(0, 0, 0, 0)
    if (ownerOptOutCache?.day !== day) ownerOptOutCache = { day }
    const cache = ownerOptOutCache
    if (cache.optedOut) return ''
    if (!cache.refreshing && Date.now() - (cache.checked ?? -Infinity) >= 180_000) {
      cache.refreshing = true
      cache.checked = Date.now()
      const started = cache.checked
      void Promise.resolve().then(refreshHealth).then(line => {
        if (cache.checked === started) cache.health = line
      }).catch(() => host.log('手机健康记录刷新失败。')).finally(() => { cache.refreshing = false })
    }
    return cache.health ?? ''
  } })
}

const isUnknownAction = (error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error)
  const detail = (error as { detail?: { error?: string; code?: string } })?.detail
  return /unknown host action/i.test(msg) || detail?.error === 'ValueError'
}

const parseChatToolJson = (answer: { content?: { type?: string; text?: string }[] } | undefined): unknown => {
  const text = answer?.content?.find((b) => b.type === 'text' && b.text)?.text
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}
