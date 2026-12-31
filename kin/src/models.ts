/**
 * KIN's models: virtual routes over the model routes DSH already has, each an ordered list.
 * - `kin/chat`: her replies in conversation, where feeling matters.
 * - `kin/task`: helpers, exploration, reviews and background work.
 * - `kin/summary`: Flash when available, then the configured task routes.
 * A call tries its lane's routes in order and moves on while a route has not started answering:
 * an error, or no first token (including thinking) within a minute, unless the route has a longer
 * configured wait for large inputs. Once a route answers it keeps the turn. A route that just failed is tried
 * after the others for a few minutes, so a route that is down does not cost every reply its wait.
 * An empty lane speaks with DSH's default model. Credentials stay in DSH.
 */
import {
  CONTEXT_WINDOW, FAST_BUDGET_SKIP_RATIO, OUTPUT_BUDGET,
  estimateRequestTokens, requestThreshold, resetBpeTokenCache, roughRequestUpperBound,
} from './model-budget.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { bindSessionTitleModel } from '@deepseek-ai/dsh-session-title-llm'
import type { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { classifyTransportError, GENERATION_RETRY_MAX, GenerationRetryBudget } from './retry-budget.js'
import type { SensitiveRefStore } from './sensitive-refs.js'
import { answerText, modelOutput } from './model-output.js'
import { replyWithCorrection, type ReplyTarget } from './reply-output.js'
import type {} from './index.js'
import { modelRequest, rememberRoute } from './model-history.js'
import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler, type ContentBlock, type TokenUsage, LlmAdapter, LlmError, ReasoningEffortId, type GenerateOptions, type RequestMessage, type LlmFailure, type LlmResolvedModelInfo, type StreamChunk,
  type SystemPromptUpdate, type ToolHistory, type ToolSchema, type ToolUpdate,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-compaction'

export const PROVIDER = 'kin'
export const SUMMARY_MODEL = 'summary'
export const SUMMARY_PREFERRED_MODEL = 'deepseek-flash'
export const SUMMARY_REASONING_EFFORT = 'max'
export const SUMMARY_FLASH_PROVIDERS = ['deepseek-account', 'deepseek-official'] as const
export type SummaryPurpose = 'session-title' | 'tool-summary' | 'stage-summary' | 'output-distill' | 'compaction'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'tool-summary': true
    'stage-summary': true
    'output-distill': true
  }
}

export interface ControlledSummaryOptions {
  purpose: SummaryPurpose
  system?: string
  prompt?: string
  messages?: readonly RequestMessage[]
  sessionId?: string
  sourceIds?: readonly string[]
  maxTokens?: number
  signal?: AbortSignal
  frozenModel?: string
}
export interface ControlledSummaryUsageRecord {
  at: string
  purpose: SummaryPurpose
  provider: string
  model: string
  effort?: string
  sessionId?: string
  sourceIds?: readonly string[]
  usage: TokenUsage | 'unknown'
  attempts: number
  outcome: 'ok' | 'fail' | 'aborted'
  durationMs: number
}
export interface ControlledSummaryResult {
  text: string
  blocks: ContentBlock[]
  provider: string
  model: string
  effort?: string
  usage?: TokenUsage
  record: ControlledSummaryUsageRecord
}

// Carry provenance through DSH's adapter boundary without sending it to the provider.
export interface CompactionSummaryContext { sources: readonly string[]; usage?: TokenUsage }
export const compactionSummaryContext = new AsyncLocalStorage<CompactionSummaryContext>()

function addUsage(prior: TokenUsage | 'unknown', current: TokenUsage): TokenUsage {
  if (prior === 'unknown') return current
  const sum: TokenUsage = { inputTokens: prior.inputTokens + current.inputTokens, outputTokens: prior.outputTokens + current.outputTokens }
  for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (prior[key] != null && current[key] != null) sum[key] = prior[key] + current[key]
  }
  return sum
}

export const LANES = ['chat', 'task'] as const
export type Lane = (typeof LANES)[number]
const NAMES: Record<Lane, string> = { chat: 'KIN 聊天', task: 'KIN 做事' }
const FIRST_CHUNK_MS = 60_000
const CHAT_FIRST_CHUNK_MS = 60_000
const IDLE_CHUNK_MS = 120_000
const LONG_INPUT_TOKENS = 128_000
const COOL_MS = 5 * 60_000

export interface Route {
  provider: string
  model: string
  /** Reasoning effort for this route; unset, the chat lane thinks lightly and the task lane uses the model's default. */
  effort?: string
  /** Verified relay input ceiling when tool definitions are present; independent of model capacity. */
  toolInputLimit?: number
  /** Bounded first-token wait for requests estimated at 128k tokens or more on this route. */
  longInputWaitMs?: number
}

/** How a lane's latest call went: which route answered and why the ones before it did not. */
export interface LastCall {
  at: string
  answered: Route | null
  failed: { route: Route; reason: string; code?: string }[]
}

const modelId = (model: string) => model.replace(/^kin\//, '')
export function isSummaryModel(model: string): boolean { return modelId(model) === SUMMARY_MODEL }
const laneOf = (model: string): Lane => modelId(model) === 'task' || modelId(model).startsWith('task@') ? 'task' : 'chat'

export interface RouteProfile {
  readonly profileId: string
  readonly routes: readonly Route[]
}

export interface MessageLink {
  owner?: boolean
  observation?: string
  sourceId?: string
  rests?: string[]
}

/**
 * Keep `toolHistory` synchronized with already-projected `messages` and `tools` when forwarding
 * from the virtual `kin/*` adapter to a concrete route adapter, preventing double-projection from
 * dropping all `developer` tool updates when outer `LlmRuntime` pruned or rebased earlier updates.
 */
export function syncToolHistory(
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[] | undefined,
  toolHistory: ToolHistory | undefined,
): ToolHistory | undefined {
  if (!toolHistory) return undefined
  const developerMessages = new Map(
    messages.flatMap((message) => (message.role === 'developer' ? [[message.id, message.content] as const] : [])),
  )
  // With no developer blocks to rebase, keep the supplied declarations for pricing and forwarding.
  if (!developerMessages.size) return toolHistory
  let changed = false
  const updates = toolHistory.updates.flatMap((update) => {
    const content = developerMessages.get(update.messageId)
    if (!content) {
      changed = true
      return []
    }
    const addedNames = new Set(content.flatMap((block) => (block.type === 'tool-addition' ? [block.toolName] : [])))
    const additions = update.additions.filter((tool) => addedNames.has(tool.name))
    if (additions.length !== update.additions.length) {
      changed = true
      return [{ ...update, additions }]
    }
    return [update]
  })
  if (!changed) return toolHistory
  return { tools: tools ?? toolHistory.tools, updates }
}

function permanentHttp(failure: LlmFailure) {
  return [401, 403, 404].includes(failure.status ?? 0) || /\bHTTP\s+(401|403|404)\b/i.test(failure.message) ||
    /^HTTP (401|403|404)$/.test(classifyTransportError(failure.message).reason ?? '')
}

// RC2's executeSessionTitleLlm logs a second copy of the first prompt. Keep the
// slot and the service's local fallback, and submit only the original message.
export function registerKinTitles(ctx: Context, model: KinModel) {
  const slot = bindSessionTitleModel(ctx)
  // RC2 also derives a fallback before it calls the provider. Supersede an
  // erased title without pinning it as a manual rename.
  function redact(session: Session) {
    const title = ctx.sessionTitle.get(session)
    if (!title || title.source.kind === 'user' || title.title === '新会话') return
    const erased = title.messageSeqs.some(seq => {
      const event = session.eventAt(seq)
      return event?.type === 'user/message' && model.messageSources(event.data).some(id => model.erased.has(id))
    })
    if (erased) session.append('session/title', { title: '新会话', messageSeqs: title.messageSeqs, source: { kind: 'fallback' } })
  }
  const kin = ctx.get('kin')
  if (kin) ctx.effect(() => kin.onForgot(() => ctx.get('sessions')?.list().forEach(redact)))
  // Session creation and event notification are read-only dispatches.
  function checkLater(session: Session) {
    if (model.erased.size) queueMicrotask(() => {
      if (ctx.get('sessions')?.get(session.id) === session) redact(session)
    })
  }
  ctx.on('session/created', checkLater)
  ctx.on('session/event', (session, event) => { if (event.type === 'session/title') checkLater(session) })
  ctx.sessionTitle.register({
    id: 'kin-title' as SessionTitleProviderId, automatic: 'first-prompt',
    async generate(request) {
      const first = request.messages[0]
      const event = first && request.session.eventAt(first.seq)
      if (!first || event?.type !== 'user/message' || Buffer.byteLength(first.text) > 4096)
        throw Error('会话标题来源不可用')
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
      const { route } = await slot.resolve(request.route, signal)
      if (route.provider !== PROVIDER || route.model !== SUMMARY_MODEL) throw Error('会话标题需要受控摘要路线')
      const result = await model.summarizeControlled({
        purpose: 'session-title', sessionId: request.session.id, signal,
        system: '用消息的语言概括成一行简短的会话标题，约十个汉字或五个词。只写标题。',
        messages: [{ ...event.data, content: [{ type: 'text', text: first.text }] }],
      })
      return { title: result.text.trim().split(/\r?\n/)[0]!, messageSeqs: [first.seq], model: route }
    },
  })
}

export class KinModel extends LlmAdapter {
  readonly replyTargets = new Map<string, ReplyTarget & { signal?: AbortSignal; directSourceIds?: string[]; resume?: RequestMessage }>()
  private readonly retries = new WeakMap<AbortSignal, { budget: GenerationRetryBudget; remaining: number; permanent: Set<string> }>()
  readonly ephemeralRoutes = new WeakMap<AbortSignal, string>()
  readonly messageLinks = new Map<string, MessageLink>()

  /** Only dependencies represented by this message. Recalled sources are not automatically sensitive. */
  messageSources(message: RequestMessage): string[] {
    const source = message.source
    const ids = new Set<string>()
    if (source?.kind === 'kin-context') {
      for (const id of source.rests ?? []) ids.add(id)
    } else if (source?.kind === 'compact-checkpoint') {
      const summary = this.summaries.get(source.compactionId)
      if (summary) for (const id of summary.rests) {
        const erased = this.erased.get(id)
        if (erased === undefined || erased >= summary.at) ids.add(id)
      }
    } else if (message.id && (message.role === 'assistant' || source?.kind === 'user'
        || source?.kind === 'kin-channel' || source?.kind === 'kin-said' || source?.kind === 'second-opinion-followup')) {
      ids.add(message.id)
      const link = this.messageLinks.get(message.id)
      if (link?.sourceId) ids.add(link.sourceId)
      if (link?.observation) ids.add(link.observation)
      if (source?.kind === 'kin-channel') {
        ids.add(source.source)
        for (const id of source.inputs) ids.add(id)
      }
      if (source?.kind === 'kin-said') {
        ids.add(source.id)
        for (const id of link?.rests ?? []) ids.add(id)
      }
      if (source?.kind === 'second-opinion-followup') ids.add(source.messageId)
    } else if (message.role === 'tool') {
      const toolCallId = 'toolCallId' in message && typeof message.toolCallId === 'string' ? message.toolCallId : ''
      for (const key of [toolCallId, message.id]) {
        if (!key) continue
        const link = this.messageLinks.get(key)
        if (!link) continue
        if (link.sourceId) ids.add(link.sourceId)
        for (const id of link.rests ?? []) ids.add(id)
      }
    }
    for (const id of this.store?.sourceIdsIn(message.content) ?? []) ids.add(id)
    return [...ids]
  }
  /** Most recently heard Core source_id per session, for automatic tool-argument fallback without printing raw hashes into chat context. */
  readonly lastSources = new Map<string, string>()
  /** Per-step record of whether a completed chat step actually saved a non-empty private_note (`undefined` on cold/restarted sessions -> fail-closed). */
  readonly stepNotes = new Map<string, boolean>()
  /** Latest private_note text from an accepted empty/silent step per session, used to record Core `reply-choice(silent)`. */
  readonly lastSilentNote = new Map<string, string>()
  readonly last: Partial<Record<Lane, LastCall>> = {}
  private readonly light = new Map<string, Promise<string | undefined>>()
  /** Routes that failed lately: why, and until when they wait behind the others. */
  private readonly cooling = new Map<string, { until: number; reason: string }>()
  /**
   * Memories and sources deleted since she was shown them, and when that was learned (preset.ts asks Core as each
   * turn starts; index.ts keeps the list): a block of her context that rests on one is not sent to a model again,
   * in a reply or in a summary of the conversation.
   */
  readonly erased = new Map<string, number>()
  /**
   * What each summary of a conversation (a DSH compaction, by its id) rests on, and when its writing began
   * (preset.ts reads both from the session log). One written before a deletion among these was learned of
   * carries the deleted words and is not sent again either; one written after was made without them.
   */
  readonly summaries = new Map<string, { at: number; rests: Set<string> }>()

  readonly sensitiveSourceIds = new Map<string, Set<string>>()
  private readonly profiles = new Map<string, readonly Route[]>()

  constructor(private readonly ctx: Context, private readonly configured: (lane: Lane) => Route[],
    private readonly store?: SensitiveRefStore) {
    super()
  }

  /** A fresh id per edit. A persisted Work may register the same snapshot again on restart. */
  registerRouteProfile(snapshot: RouteProfile | readonly Route[], id: string = randomUUID()): string {
    const { profileId, routes } = 'profileId' in snapshot ? snapshot : { profileId: id, routes: snapshot }
    if (!/^[\w.-]+$/.test(profileId)) throw new Error('无效的路线编号')
    const frozen = Object.freeze((routes.length ? routes : this.routes('task')).map(
      ({ provider, model, effort, toolInputLimit, longInputWaitMs }) => {
        if (!provider || provider === PROVIDER || !model) throw new Error('无效的模型路线')
        return Object.freeze({ provider, model, effort, toolInputLimit, longInputWaitMs })
      }))
    const previous = this.profiles.get(profileId)
    if (previous && JSON.stringify(previous) !== JSON.stringify(frozen)) throw new Error('冻结的模型路线不能覆盖')
    if (!previous) this.profiles.set(profileId, frozen)
    return 'task@' + profileId
  }

  private readonly summaryCooling = new Map<string, { until: number; reason: string }>()
  private readonly usageRecords: ControlledSummaryUsageRecord[] = []
  private readonly controlled = new WeakMap<GenerateOptions, ControlledSummaryUsageRecord>()

  get summaryUsage(): readonly ControlledSummaryUsageRecord[] { return this.usageRecords }

  private recordSummaryUsage(record: ControlledSummaryUsageRecord): void {
    this.usageRecords.push(record)
    if (this.usageRecords.length > 256) this.usageRecords.shift()
  }

  forgetSessions(sessionIds: readonly string[]): void {
    const gone = new Set(sessionIds)
    for (const id of gone) {
      this.replyTargets.delete(id)
      this.lastSources.delete(id)
      this.lastSilentNote.delete(id)
      this.sensitiveSourceIds.delete(id)
    }
    for (const record of this.usageRecords) {
      if (record.sessionId && gone.has(record.sessionId)) {
        delete record.sessionId
        delete record.sourceIds
      }
    }
  }

  private async resolveSummaryRoutes(signal?: AbortSignal): Promise<Route[]> {
    const routes: Route[] = []
    const add = (route: Route) => {
      if (!routes.some(r => r.provider === route.provider && r.model === route.model)) routes.push(route)
    }
    for (const route of [...this.configured('task'), ...this.configured('chat')]) {
      if (route.model === SUMMARY_PREFERRED_MODEL) add({ ...route, effort: SUMMARY_REASONING_EFFORT })
    }
    const llm = this.ctx.llm
    for (const provider of SUMMARY_FLASH_PROVIDERS) {
      if (routes.some(route => route.provider === provider)) continue
      try {
        const available = llm.isModelInCatalog
          ? await llm.isModelInCatalog(provider, SUMMARY_PREFERRED_MODEL)
          : await llm.resolveModelInfo?.(provider, SUMMARY_PREFERRED_MODEL, signal)
        if (available) add({ provider, model: SUMMARY_PREFERRED_MODEL, effort: SUMMARY_REASONING_EFFORT })
      } catch {
        signal?.throwIfAborted()
      }
    }
    for (const route of this.routes('task')) add(route)
    return routes
  }

  // The title plugin wraps the input in a fresh message. Its event retains the original user seqs.
  private titleSources(options: GenerateOptions): string[] {
    const id = options.messages[0]?.id
    if (options.messages[0]?.source?.kind !== 'dsh-session-title-llm') return []
    const session = options.sessionId && this.ctx.get?.('sessions')?.get?.(options.sessionId)
    if (!session || !id) throw Error('会话标题缺少原始消息')
    for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
      const request = session.eventAt(SessionSeq(seq))
      if (request?.type !== 'session/title-llm-request' || request.data.messages[0]?.id !== id) continue
      return request.data.messageSeqs.flatMap(sourceSeq => {
        const event = session.eventAt(sourceSeq)
        if (event?.type !== 'user/message') throw Error('会话标题缺少原始消息')
        return this.messageSources(event.data)
      })
    }
    throw Error('会话标题缺少来源记录')
  }

  private checkSummarySources(ids: readonly string[]): void {
    if (ids.some(id => this.erased.has(id)) || (this.store ?? this.ctx.kin?.sensitiveRefs)?.isErased(ids))
      throw LlmError.fromFailure({ code: 'SOURCE_ERASED', message: '摘要来源已撤回，已阻止发送到模型' })
  }

  private summaryRecord(purpose: SummaryPurpose, sessionId?: string, sourceIds?: readonly string[]): ControlledSummaryUsageRecord {
    return {
      at: new Date().toISOString(), purpose, sessionId, sourceIds, provider: PROVIDER, model: SUMMARY_MODEL,
      usage: 'unknown', attempts: 0, outcome: 'fail', durationMs: 0,
    }
  }

  async summarizeControlled(options: ControlledSummaryOptions): Promise<ControlledSummaryResult> {
    options.signal?.throwIfAborted()
    const store = this.store ?? this.ctx.kin?.sensitiveRefs
    const ids = [...new Set([...options.sourceIds ?? [], ...store?.sourceIdsIn([options.messages, options.prompt, options.system]) ?? [],
      ...options.messages?.flatMap(message => message.role === 'tool' && message.id
        ? [message.id, ...this.messageSources(message)] : this.messageSources(message)) ?? []])]
    this.checkSummarySources(ids)
    const request: GenerateOptions = {
      provider: PROVIDER, model: options.frozenModel || SUMMARY_MODEL, purpose: options.purpose,
      messages: options.messages ? [...options.messages] : [{ role: 'user', content: [{ type: 'text', text: options.prompt ?? '' }] }],
      maxTokens: options.maxTokens ?? 4096,
      ...(options.system ? { system: options.system } : {}),
      ...(options.sessionId ? { sessionId: SessionId(options.sessionId) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }
    const record = this.summaryRecord(options.purpose, options.sessionId, ids)
    this.controlled.set(request, record)
    const assembler = new BlockAssembler()
    for await (const chunk of this.stream(request)) assembler.push(chunk)
    options.signal?.throwIfAborted()
    this.checkSummarySources(ids)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
    if (finish.kind !== 'stop') throw Error('摘要没有完整生成')
    const blocks = assembler.blocks()
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
    return { text, blocks, provider: record.provider, model: record.model, effort: record.effort, usage: assembler.usage, record }
  }

  forgetSources(ids: readonly string[]) {
    resetBpeTokenCache()
    const erased = new Set(ids)
    for (const record of this.usageRecords) {
      if (record.sourceIds) record.sourceIds = record.sourceIds.filter(id => !erased.has(id))
    }
    for (const [session, active] of this.sensitiveSourceIds) {
      if (![...active].some(id => erased.has(id))) continue
      this.lastSilentNote.delete(session)
      this.sensitiveSourceIds.delete(session)
    }
    for (const [session, target] of this.replyTargets) {
      if (target.sourceIds?.some(id => erased.has(id))) this.lastSilentNote.delete(session)
    }
    for (const [session, id] of this.lastSources) if (erased.has(id)) this.lastSources.delete(session)
  }

  /** Clear route cooldowns (e.g. after route order or config changes). */
  clearCooling(lane?: Lane): void {
    this.summaryCooling.clear()
    if (!lane) {
      this.cooling.clear()
      return
    }
    for (const route of this.routes(lane)) this.cooling.delete(route.provider + '/' + route.model)
  }

  private recordStepNote(stepId: string, hasNote: boolean): void {
    if (this.stepNotes.has(stepId)) this.stepNotes.delete(stepId)
    this.stepNotes.set(stepId, hasNote)
    while (this.stepNotes.size > 512) {
      const oldest = this.stepNotes.keys().next().value
      if (oldest === undefined) break
      this.stepNotes.delete(oldest)
    }
  }

  private recordSilentNote(sessionId: string, empty: boolean, noteText: string): void {
    if (!empty) {
      this.lastSilentNote.delete(sessionId)
      return
    }
    if (this.lastSilentNote.has(sessionId)) this.lastSilentNote.delete(sessionId)
    this.lastSilentNote.set(sessionId, noteText.trim())
    while (this.lastSilentNote.size > 128) {
      const oldest = this.lastSilentNote.keys().next().value
      if (oldest === undefined) break
      this.lastSilentNote.delete(oldest)
    }
  }

  /**
   * The effort a route runs at. Chatting needs feeling, not long hidden reasoning, and a model left
   * at its default (DeepSeek's is `high`) reasons at length before every reply; so an unset chat
   * route asks for `low` when the model offers it. Task routes keep the model's own default.
   */
  private effortOf(lane: Lane, route: Route): Promise<string | undefined> {
    if (route.effort || lane === 'task') return Promise.resolve(route.effort)
    const key = route.provider + '/' + route.model
    if (!this.light.has(key)) {
      const pending = this.ctx.llm.resolveModelInfo(route.provider, route.model)
        .then((info) => info.reasoning?.efforts.find((effort) => effort.id === 'low')?.id as string | undefined)
        .catch(() => {
          if (this.light.get(key) === pending) this.light.delete(key)
          return undefined
        })
      this.light.set(key, pending)
    }
    return this.light.get(key)!
  }

  /** The routes a call on this lane walks. */
  routes(model: string): Route[] {
    const key = modelId(model)
    if (key.startsWith('task@')) {
      const profile = this.profiles.get(key.slice(5))
      if (!profile) throw new Error('未找到冻结的模型路线')
      return [...profile]
    }
    const lane = laneOf(model)
    const chosen = this.configured(lane)
    if (chosen.length) return chosen
    const fallback = this.ctx.get?.('agentDefaultModel')?.currentSelection()
    return fallback ? [{ provider: fallback.provider, model: fallback.model }] : []
  }

  override providerInfo() {
    return { id: PROVIDER, name: 'KIN' }
  }

  // Not advertised: DSH's model picker is for coding sessions; KIN's sessions ask for her lanes directly.
  override async listModels() {
    return []
  }

  /**
   * Prune `dependencies` down to direct DAG parent edges for the current request: any id already
   * reachable as an ancestor of a linked prior assistant message in `messages` is represented by
   * that assistant message's own id (since `sourceIndex.forgot()` walks `messageLinks` transitively).
   */
  directDependencies(messages: readonly RequestMessage[], dependencies: ReadonlySet<string>): string[] {
    const priorAssistants: string[] = []
    for (const message of messages) {
      if (message.role !== 'assistant' || !message.id) continue
      if (!dependencies.has(message.id)) continue
      if (this.messageLinks.get(message.id)?.rests !== undefined) priorAssistants.push(message.id)
    }
    if (!priorAssistants.length) return [...dependencies]
    const covered = new Set<string>()
    const stack: string[] = []
    for (const id of priorAssistants) {
      const link = this.messageLinks.get(id)
      if (!link?.rests) continue
      for (const parent of link.rests) {
        if (parent && !covered.has(parent)) {
          covered.add(parent)
          stack.push(parent)
        }
      }
    }
    while (stack.length) {
      const current = stack.pop()!
      const link = this.messageLinks.get(current)
      if (!link) continue
      for (const parent of [link.observation, link.sourceId, ...(link.rests ?? [])]) {
        if (parent && !covered.has(parent)) {
          covered.add(parent)
          stack.push(parent)
        }
      }
    }
    return [...dependencies].filter((id) => !covered.has(id))
  }

  // Any route of the lane may take the turn, so the conversation must fit the smallest of them.
  override async resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const lane = laneOf(model)
    const summary = isSummaryModel(model)
    const routes = summary ? await this.resolveSummaryRoutes(signal) : this.routes(model)
    const settled = await Promise.allSettled(routes.map(async route => this.ctx.llm.resolveModelInfo?.(route.provider, route.model, signal)))
    const infos = settled.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []))
    const allResolved = routes.length > 0 && infos.length === routes.length
    const sized = infos.flatMap((info) => (info.context ? [{ window: info.context.contextWindow, output: info.defaultMaxTokens ?? OUTPUT_BUDGET }] : []))
    const images = infos.length > 0 && infos.every((info) => info.inputModalities?.includes('image'))
    const systemPromptUpdate: SystemPromptUpdate | undefined = allResolved && infos.every((info) => info.systemPromptUpdate === 'in-history')
      ? 'in-history'
      : undefined
    const toolUpdate: ToolUpdate | undefined = allResolved && infos.every((info) => info.toolUpdate !== undefined)
      ? (infos.every((info) => info.toolUpdate === 'in-history') ? 'in-history' : 'addition-only')
      : undefined
    // What a request leaves for the conversation is its route's window less the output that route reserves:
    // the lane says the smallest window and, as its own reservation, what makes the smallest such room.
    const window = Math.min(...sized.map((route) => route.window))
    const reserved = window - Math.min(...sized.map((route) => route.window - Math.min(OUTPUT_BUDGET, route.output)))
    return {
      provider: PROVIDER, id: summary ? SUMMARY_MODEL : modelId(model).startsWith('task@') ? model : lane, name: summary ? 'Kin 摘要' : NAMES[lane],
      inputModalities: images ? ['text', 'image'] : ['text'],
      ...(systemPromptUpdate ? { systemPromptUpdate } : {}),
      ...(toolUpdate ? { toolUpdate } : {}),
      ...(sized.length ? { context: { contextWindow: window }, ...(reserved > 0 ? { defaultMaxTokens: reserved } : {}) } : {}),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // DSH shares the signal across steps of a turn. A successful step resets only the streak.
    const signal = options.signal
    const started = Date.now()
    const outer = options.purpose === 'compaction' ? compactionSummaryContext.getStore() : undefined
    const summary = this.controlled.get(options) ?? (outer || isSummaryModel(options.model)
      ? this.summaryRecord((options.purpose ?? 'tool-summary') as SummaryPurpose, options.sessionId, outer?.sources) : undefined)
    const turn = (signal && !summary ? this.retries.get(signal) : undefined) ?? { budget: new GenerationRetryBudget(), remaining: GENERATION_RETRY_MAX, permanent: new Set<string>() }
    if (signal && !summary) this.retries.set(signal, turn)
    const { budget } = turn
    const ledger = options.purpose === 'ephemeral-chat' || (summary && outer) ? undefined : this.ctx.kin?.rearview
    const chain = ledger?.startChain('model', { sessionId: options.sessionId })
    let receipt: 'ok' | 'unknown' | 'fail' = 'unknown'
    try {
      for (;;) {
        let retryMs: number | undefined
        for await (const chunk of this.routeStream(options, turn, summary)) {
          if (chunk.type !== 'finish') {
            yield chunk
            continue
          }
          if (chunk.reason.kind === 'error') {
            receipt = 'fail'
            const { failure } = chunk.reason
            // Only an exhausted route list can yield a transport failure. Partial replies throw.
            if (!signal?.aborted && turn.remaining > 0 && transient(failure) && budget.fail()) {
              retryMs = Math.max(budget.backoffMs(), failure.providerRetryAfterMs ?? 0)
              break
            }
          } else if (chunk.reason.kind !== 'aborted') {
            budget.progressed()
            turn.remaining = GENERATION_RETRY_MAX
            receipt = summary && chunk.reason.kind !== 'stop' ? 'fail' : 'ok'
          }
          yield chunk
        }
        if (retryMs === undefined) return
        if (chain) ledger?.step(chain, 'model', 'fail')
        await delay(retryMs, undefined, { signal })
      }
    } catch (error) {
      receipt = signal?.aborted ? 'unknown' : 'fail'
      if (signal?.aborted && (error as Error).name === 'AbortError') {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } } }
        return
      }
      throw error
    } finally {
      if (summary) {
        summary.durationMs = Date.now() - started
        summary.outcome = signal?.aborted || receipt === 'unknown' ? 'aborted' : receipt
        const store = this.store ?? this.ctx.kin?.sensitiveRefs
        summary.sourceIds = summary.sourceIds?.filter(id => !this.erased.has(id) && !store?.isErased([id]))
        this.recordSummaryUsage(summary)
      }
      const usage = summary?.usage === 'unknown' ? undefined : summary?.usage
      if (outer) outer.usage = usage
      if (chain) ledger?.finish(chain, receipt, usage)
    }
  }

  private async *routeStream(options: GenerateOptions, turn: { remaining: number; permanent: Set<string> },
    summary?: ControlledSummaryUsageRecord): AsyncIterable<StreamChunk> {
    const lane = summary ? 'task' : laneOf(options.model)
    const session = !summary && !options.purpose ? options.sessionId : undefined
    const target = session && lane === 'chat' ? this.replyTargets.get(session) : undefined
    if (session && lane === 'chat' && (!target || target.sessionId !== session || (target.signal && target.signal !== options.signal)))
      throw LlmError.fromFailure({ message: '会话输出边界尚未就绪，未调用模型', code: 'REPLY_CONTEXT_MISSING' })
    const store = this.store ?? this.ctx.kin?.sensitiveRefs
    // A chat retry may have a different post-compaction surface. Rebuild both sets from that request.
    const active = new Set(session && !target ? this.sensitiveSourceIds.get(session) : undefined)
    const dependencies = new Set<string>(summary?.sourceIds)
    if (summary?.purpose === 'session-title') {
      for (const id of this.titleSources(options)) dependencies.add(id)
    }
    const hydrate = (all: string[], sensitive: string[]) => {
      for (const id of all) dependencies.add(id)
      for (const id of sensitive) active.add(id)
    }
    let inputId: string | undefined
    const messages = options.messages.map((message): RequestMessage => {
      const ids = this.messageSources(message)
      if (message.role === 'tool' && message.id) ids.push(message.id)
      const source = message.source
      if (ids.some(id => this.erased.has(id)) || store?.isErased(ids)) {
        const text = source?.kind === 'compact-checkpoint'
          ? '（这里原来是前面对话的摘要，其中有后来被删掉的内容，已经撤下；前面说过的事，需要时用 kin_recall 找。）'
          : '（这里原来有一段你想起来的事，其中有后来被删掉的内容，已经撤下。）'
        return { role: 'user', content: [{ type: 'text', text }] }
      }
      if (target && source?.kind === 'user') inputId = message.id
      if (target && source?.kind === 'kin-channel') inputId = source.inputs.at(-1)
      if (target && source?.kind === 'second-opinion-followup') inputId = undefined
      if (summary || target || source?.kind === 'kin-context' || source?.kind === 'compact-checkpoint')
        hydrate(ids, ids.filter(id => store?.isSensitive([id])))
      // Older sessions can contain the relay envelope. Preserve the frozen SDK message.
      if (message.role === 'assistant') {
        const content = message.content.map(block => block.type === 'text'
          ? { ...block, text: answerText(block.text, { keepUnclosedThought: lane === 'task' }) } : block)
        if (content.some((block, i) => block.type === 'text' && block.text !== (message.content[i] as { text: string }).text))
          message = { ...message, content, source: { ...message.source, replayState: undefined } }
      }
      return store ? store.resolveAllRefsInObject(message, hydrate) : message
    })
    if (target?.resume) {
      const at = messages.findLastIndex(message => message.source?.kind === 'compact-checkpoint')
      if (at >= 0) messages.splice(at + 1, 0, target.resume)
      delete target.resume
    }
    if (summary && store) {
      for (const id of store.sourceIdsIn([options.messages, options.system])) dependencies.add(id)
      if (options.system) options = { ...options, system: store.resolveAllRefsInObject(options.system, hydrate) }
    }
    const sources = [...new Set([...dependencies, ...active])], sensitiveSourceIds = [...active]
    if (summary) {
      summary.sourceIds = sources
      this.checkSummarySources(sources)
      if (sources.length && this.ctx.kin?.verifySources) {
        const deleted = await this.ctx.kin.verifySources(sources).catch(() => {
          throw LlmError.fromFailure({ code: 'SOURCE_CHECK_FAILED', message: '摘要来源核对失败' })
        })
        if (deleted.length) throw LlmError.fromFailure({ code: 'SOURCE_ERASED', message: '摘要来源已撤回' })
      }
      this.checkSummarySources(sources)
    }
    const directDeps = target ? this.directDependencies(messages, dependencies) : undefined
    if (sensitiveSourceIds.length && !store) throw new Error('敏感引用存储未就绪')
    // The note writer can wrap a local cancellation in a save error.
    let localAbort: LlmFailure | undefined
    const checkLive = () => {
      if (summary) return this.checkSummarySources(sources)
      if (target && this.replyTargets.get(target.sessionId) !== target)
        localAbort = { code: 'ABORTED', message: '这一步回复已结束' }
      else if (sources.some(id => this.erased.has(id)) || store?.isErased(sources))
        localAbort = { code: 'ABORTED', message: '来源已撤回' }
      if (localAbort) throw LlmError.fromFailure(localAbort)
    }
    if (session && active.size) this.sensitiveSourceIds.set(session, active)
    else if (target) this.sensitiveSourceIds.delete(target.sessionId)
    if (target) {
      if (options.messages.length || inputId !== undefined) target.inputId = inputId
      // Keep full active-window dependencies on `target.sourceIds` for Core boundaries (`private-note-save`,
      // `reply-choice`, deliveries), while storing compact direct DAG parent edges on `target.directSourceIds`
      // for Host `message-sources.json` (whose `forgot()` + `checkSources()` traverse `messageLinks` transitively).
      target.sourceIds = [...dependencies]
      target.directSourceIds = directDeps
    }
    const syncedToolHistory = syncToolHistory(messages, options.tools, options.toolHistory)
    const forwardedOptions = syncedToolHistory === options.toolHistory
      ? options
      : { ...options, toolHistory: syncedToolHistory }
    const tokenCache = new Map<string, number>()
    const fileText: Context['llm']['fileRequestText'] = ref => this.ctx.llm.fileRequestText(ref)
    const routes = isSummaryModel(options.model) ? await this.resolveSummaryRoutes(options.signal) : this.routes(options.model)
    let cachedRoughUpper: number | undefined
    const roughUpperFor = (route?: Route): number => {
      if (route) {
        return roughRequestUpperBound(
          { ...options, messages },
          this.ctx.llm.imageRequestPricing?.(route.provider, route.model),
          fileText,
        )
      }
      if (cachedRoughUpper !== undefined) return cachedRoughUpper
      if (!routes.length) return cachedRoughUpper = roughRequestUpperBound({ ...options, messages }, undefined, fileText)
      return cachedRoughUpper = Math.max(...routes.map((r) => roughUpperFor(r)))
    }
    // This is after the loop assembled the newest system prompt, tools and incoming messages.
    // A pressure finish here reaches DSH's normal compaction recovery before any route can answer.
    // Fast-path skip multi-route BPE when a conservative byte-level upper bound is well below 65% of threshold.
    if (!summary && options.sessionId && !options.purpose) {
      const info = await this.resolveModel(PROVIDER, options.model, options.signal)
      if (info.context) {
        const output = options.maxTokens ?? info.defaultMaxTokens ?? 0
        const threshold = requestThreshold(info.context.contextWindow, output)
        if (routes.length && roughUpperFor() >= threshold * FAST_BUDGET_SKIP_RATIO) {
          const estimates = routes.map(route => {
            const request = modelRequest({ ...forwardedOptions, messages, provider: route.provider, model: route.model }, route)
            return estimateRequestTokens(request, this.ctx.llm.imageRequestPricing?.(route.provider, route.model),
              fileText, tokenCache)
          })
          const estimate = Math.max(...estimates)
          if (estimate >= threshold) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED',
              message: `Request preflight: estimated ${estimate} input tokens reaches ${threshold}; context ${info.context.contextWindow}, output reservation ${output}. Compact before generation.` } } }
            return
          }
        }
      }
    }
    const failed: LastCall['failed'] = []
    let failure: LlmFailure | undefined
    const key = (route: Route) => route.provider + '/' + route.model
    const cooling = summary ? this.summaryCooling : this.cooling
    const cool = (route: Route) => (cooling.get(key(route))?.until ?? 0) > Date.now()
    const order = [...routes.filter((route) => !cool(route)), ...routes.filter(cool)]
    for (const [index, route] of order.entries()) {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } } }
        return
      }
      if (turn.remaining <= 0) {
        failure ??= { code: 'ATTEMPT_LIMIT', message: '本轮模型调用已达六次' }
        break
      }
      if (turn.permanent.has(key(route))) continue
      let estimatedTokens: number | undefined
      const requestEstimate = () => {
        if (estimatedTokens !== undefined) return estimatedTokens
        const request = modelRequest({ ...forwardedOptions, messages, provider: route.provider, model: route.model }, route)
        return estimatedTokens = estimateRequestTokens(request, this.ctx.llm.imageRequestPricing?.(route.provider, route.model),
          fileText, tokenCache)
      }
      if (route.toolInputLimit && options.tools?.length) {
        const safeBudget = Math.max(0, route.toolInputLimit - 8192)
        if (roughUpperFor(route) >= safeBudget * FAST_BUDGET_SKIP_RATIO) {
          const estimate = requestEstimate()
          if (estimate >= safeBudget) {
            failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: `Route tool-input limit: estimated ${estimate} tokens exceeds safe budget ${route.toolInputLimit - 8192} (relay limit ${route.toolInputLimit}).` }
            failed.push({ route, reason: failure.message })
            continue
          }
        }
      }
      const attempt = new AbortController()
      const stop = () => attempt.abort()
      options.signal?.addEventListener('abort', stop, { once: true })
      const normalPatience = lane === 'chat' && index < order.length - 1 ? CHAT_FIRST_CHUNK_MS : FIRST_CHUNK_MS
      const patience = route.longInputWaitMs
        && roughUpperFor(route) >= LONG_INPUT_TOKENS * FAST_BUDGET_SKIP_RATIO
        && requestEstimate() >= LONG_INPUT_TOKENS
        ? Math.max(normalPatience, Math.min(300_000, route.longInputWaitMs)) : normalPatience
      let timedOut: 'first' | 'idle' | undefined
      let timer = setTimeout(() => { timedOut = 'first'; stop() }, patience)
      const held: StreamChunk[] = []
      let answering = false
      let acceptedEmpty = false
      let finished = false
      let envelopeRejections = 0
      let lastEnvelopeReason: string | undefined
      failure = undefined
      // A model's own facts that never come are not waited on past a stop or this route's patience.
      const effort = await Promise.race([
        this.effortOf(lane, route),
        new Promise<undefined>((resolve) => attempt.signal.addEventListener('abort', () => resolve(undefined), { once: true })),
      ])
      // Observe transport tokens before envelope decoding: hidden reasoning is progress too.
      const observe = async function* (source: AsyncIterable<StreamChunk>) {
        // Each usage frame replaces the cumulative reading for this physical attempt.
        const prior = summary?.usage ?? 'unknown'
        for await (const chunk of source) {
          if (summary && chunk.type === 'usage') summary.usage = addUsage(prior, chunk.usage)
          if (((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && Boolean(chunk.text))
            || (chunk.type === 'tool-call-delta' && Boolean(chunk.argumentsDelta))
            || (chunk.type === 'block-end' && (chunk.block.type === 'tool-call'
              || ((chunk.block.type === 'text' || chunk.block.type === 'reasoning') && Boolean(chunk.block.text))))) {
            clearTimeout(timer)
            timer = setTimeout(() => { timedOut = 'idle'; stop() }, IDLE_CHUNK_MS)
          }
          yield chunk
        }
      }
      try {
        const info = await this.ctx.llm.resolveModelInfo?.(route.provider, route.model, attempt.signal)
        const maxTokens = Math.min(options.maxTokens ?? OUTPUT_BUDGET, info?.defaultMaxTokens ?? OUTPUT_BUDGET)
        const source = (feedback?: string, retryAttempt = 0) => {
          if (feedback) {
            clearTimeout(timer)
            timedOut = undefined
            timer = setTimeout(() => { timedOut = 'first'; stop() }, patience)
          }
          // Unset chat routes auto-downgrade to `low` effort for speed; lift that auto-downgrade on format repairs.
          let attemptEffort = retryAttempt > 0 && !route.effort ? undefined : effort
          if (isSummaryModel(options.model) && effort && info
            && !info.reasoning?.efforts?.some(item => item.id === effort)) attemptEffort = undefined
          checkLive()
          if (turn.remaining <= 0) throw LlmError.fromFailure({ code: 'ATTEMPT_LIMIT', message: '本轮模型调用已达六次' })
          turn.remaining--
          if (summary) {
            summary.attempts++
            summary.provider = route.provider
            summary.model = route.model
            summary.effort = attemptEffort
          }
          return modelOutput(observe(this.ctx.llm.stream(modelRequest({
            ...forwardedOptions, messages: feedback ? [...messages, { role: 'user', content: [{ type: 'text', text: feedback }] }] : messages, maxTokens, provider: route.provider, model: route.model, signal: attempt.signal,
            reasoningEffort: attemptEffort ? ReasoningEffortId(attemptEffort) : undefined,
          }, route))), { keepUnclosedThought: lane === 'task' })
        }
        const output = target ? replyWithCorrection(source, {
          maxRetries: index < order.length - 1 ? 1 : 2,
          rejected: (reason, diagnostic) => {
            envelopeRejections++
            lastEnvelopeReason = `INVALID_REPLY_ENVELOPE (${diagnostic.shape}, chars=${diagnostic.chars}, lines=${diagnostic.lines}): ${reason}`
            this.ctx.logger?.('kin')?.warn(
              'chat reply envelope rejected on %s/%s (attempt=%d shape=%s chars=%d lines=%d): %s',
              route.provider, route.model, envelopeRejections, diagnostic.shape, diagnostic.chars, diagnostic.lines, diagnostic.reason,
            )
          },
          signal: attempt.signal, accepted: (empty, hasNote, noteText = '') => {
            acceptedEmpty = empty
            checkLive()
            this.recordStepNote(target.id, hasNote)
            this.recordSilentNote(target.sessionId, empty, noteText)
          },
          save: async (note, reply) => {
            if (attempt.signal.aborted || options.signal?.aborted) throw LlmError.fromFailure({ message: '回复已取消，未保存札记', code: 'ABORTED' })
            const { channel: _channel, ...scope } = this.ctx.kin.scopeOf(target.sessionId)
            checkLive()
            const sourceIds = [...new Set([...(target.sourceIds ?? []), ...sources])]
            const saved = await this.ctx.kin.mind.call<{ state: string }>('private-note-save', {
              id: target.id, group_id: target.id, ...(target.inputId ? { input_id: target.inputId } : {}),
              ...(sourceIds.length ? { source_ids: sourceIds } : {}),
              text: note, reply_text: reply, session: target.sessionId, provider: route.provider, model: route.model, ...scope,
            })
            if (saved.state !== 'saved') throw new Error('note not saved')
          },
        }) : source()
        for await (const chunk of output) {
          checkLive()
          if (chunk.type === 'finish') {
            finished = true
            if (answering && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
              if (options.signal?.aborted) {
                yield chunk
                return
              }
              const cause = chunk.reason.failure
              // Keep the original terminal failure; the compaction engine guards agent-level
              // recovery after partial output, including transports whose receipts are still pending.
              throw LlmError.fromFailure(cause)
            }
          }
          if (!answering) {
            if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
              failure = chunk.reason.failure
              break
            }
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'max-tokens' && chunk.reason.maxTokens !== undefined) {
                yield rememberRoute(chunk, route)
                return
              }
              if (acceptedEmpty) { yield* held; yield rememberRoute(chunk, route) }
              break
            }
            // Thinking and incomplete tool arguments have not answered or executed anything yet.
            const visible = (chunk.type === 'text-delta' && Boolean(chunk.text))
              || (chunk.type === 'block-end' && (chunk.block.type === 'tool-call' || (chunk.block.type === 'text' && Boolean(chunk.block.text))))
            if (!visible) {
              held.push(chunk)
              continue
            }
            if (options.purpose === 'ephemeral-chat' && options.signal) this.ephemeralRoutes.set(options.signal, key(route))
            answering = true
            yield* held
          }
          yield rememberRoute(chunk, route)
        }
        if (answering && !finished) {
          if (options.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } } }
            return
          }
          throw LlmError.fromFailure({ message: '模型开始回复后连接中断，未收到结束确认', code: 'INCOMPLETE_RESPONSE' })
        }
        if (!answering && !acceptedEmpty && !failure) failure = { code: 'NO_RESPONSE', message: '模型没有返回内容' }
      } catch (error) {
        if (summary) this.checkSummarySources(sources)
        if (localAbort) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: localAbort } }
          return
        }
        if (options.signal?.aborted) {
          failure = { code: 'ABORTED', message: (error as Error).message || '请求已取消' }
        } else if ((error as { code?: string }).code === 'REPLY_NOTE_SAVE_FAILED') {
          if (!summary) this.last[lane] = { at: new Date().toISOString(), answered: null, failed: [...failed, { route, reason: (error as Error).message }] }
          throw error
        } else if (answering) {
          const reason = options.purpose === 'ephemeral-chat' ? '悄悄话回复中断' : (error as Error).message
          cooling.set(key(route), { until: Date.now() + COOL_MS, reason })
          if (!summary) this.last[lane] = { at: new Date().toISOString(), answered: null, failed: [...failed, { route, reason }] }
          throw error
        } else {
          const err = error as Error & { code?: string; status?: number; failure?: LlmFailure }
          failure = err.failure ?? { code: err.code ?? 'ROUTE_FAILED', status: err.status, message: err.message }
        }
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', stop)
      }
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: failure ?? { code: 'ABORTED', message: '请求已取消' } } }
        return
      }
      if (!failure) {
        cooling.delete(key(route))
        if (lastEnvelopeReason) failed.push({ route, reason: lastEnvelopeReason, code: 'INVALID_REPLY_ENVELOPE' })
        // Only routes configured ahead of the answering route count as earlier routes that failed;
        // backup routes behind a healthy primary must never trigger false fallback alerts.
        const configuredIndex = routes.indexOf(route)
        const restingEarlier = configuredIndex > 0
          ? routes.slice(0, configuredIndex)
              .filter((r) => cool(r) && !failed.some((miss) => key(miss.route) === key(r)))
              .map((r) => ({ route: r, reason: cooling.get(key(r))!.reason }))
          : []
        if (!summary) this.last[lane] = { at: new Date().toISOString(), answered: route, failed: [...failed, ...restingEarlier] }
        return
      }
      // A compatible endpoint can advertise an effort and still reject it on the wire.
      if (isSummaryModel(options.model) && route.effort && summary?.effort && turn.remaining > 0 &&
          (failure.code === 'UNSUPPORTED_REASONING_EFFORT' ||
            (failure.status === 400 && /reasoning[_ -]?effort/i.test(failure.message)))) {
        order.splice(index + 1, 0, { ...route, effort: undefined })
        continue
      }
      if (permanentHttp(failure)) turn.permanent.add(key(route))
      const isEnvelopeError = failure.code === 'INVALID_REPLY_ENVELOPE'
      const reason = timedOut === 'first' ? `${patience / 1000} 秒未收到首个 token（含思考）`
        : timedOut === 'idle' ? '120 秒未收到后续输出'
          : options.purpose === 'ephemeral-chat' ? '悄悄话回复失败'
            : isEnvelopeError && lastEnvelopeReason ? lastEnvelopeReason : describe(failure)
      if (!isEnvelopeError || routes.length > 1) cooling.set(key(route), { until: Date.now() + COOL_MS, reason })
      failed.push({ route, reason, ...(isEnvelopeError ? { code: 'INVALID_REPLY_ENVELOPE' } : {}) })
    }
    if (!summary) this.last[lane] = { at: new Date().toISOString(), answered: null, failed }
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: failure ?? { code: 'NO_ROUTE', message: 'KIN 还没有可用的模型路线' } },
    }
  }
}

/** A successful connectivity check requires visible text and a successful terminal event. */
export async function probe(ctx: Context, route: Route): Promise<{ ok: boolean; ms: number; reason?: string }> {
  const started = Date.now()
  const ms = () => Date.now() - started
  let visible = false
  try {
    for await (const chunk of modelOutput(ctx.llm.stream({
      provider: route.provider, model: route.model, reasoningEffort: route.effort ? ReasoningEffortId(route.effort) : undefined,
      messages: [{ role: 'user', content: [{ type: 'text', text: '只回复：连通成功' }] }], maxTokens: 4096, signal: AbortSignal.timeout(FIRST_CHUNK_MS),
    }))) {
      if ((chunk.type === 'text-delta' && chunk.text.trim())
        || (chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text.trim())) visible = true
      if (chunk.type !== 'finish') continue
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        return { ok: false, ms: ms(), reason: describe(chunk.reason.failure) }
      }
      return visible && chunk.reason.kind === 'stop' ? { ok: true, ms: ms() }
        : { ok: false, ms: ms(), reason: visible ? '回复未正常完成：' + chunk.reason.kind : '没有可见回复' }
    }
    return { ok: false, ms: ms(), reason: visible ? '回复未收到结束确认' : '没有回应' }
  } catch (error) {
    return { ok: false, ms: ms(), reason: (error as Error).message.slice(0, 200) }
  }
}

function transient(failure: LlmFailure): boolean {
  if (permanentHttp(failure) || failure.code === 'ABORTED' || failure.code === 'CONTEXT_WINDOW_EXCEEDED' || (failure.status && failure.status < 500)) return false
  const classified = classifyTransportError([failure.code, failure.status && 'HTTP ' + failure.status, failure.message].filter(Boolean).join(' '))
  return classified.reason ? classified.retryable : ['TRANSPORT', 'SERVER', 'STREAM_CLOSED', 'TIMEOUT'].includes(failure.code)
}

function describe(failure: LlmFailure): string {
  if (failure.status) return `${failure.status} ${failure.message}`.slice(0, 200)
  return failure.message.slice(0, 200) || failure.code
}
