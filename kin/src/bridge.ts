/**
 * Core's own model calls, answered by KIN's task lane. Core speaks the Anthropic Messages API to a
 * relay named in its model file (core/src/kin_mind/model_config.py); this is that relay, on a
 * loopback port with a key made fresh at every start. So her reviews, diary pages, dreams and
 * memory work walk the same fallback routes as her helpers, and DSH keeps every credential.
 */
import type { Context } from '@deepseek-ai/cordis'
import { admitEncodedImages, type ImageMediaType } from '@deepseek-ai/dsh-attachment'
import {
  BlockAssembler, ToolCallId, createAssistantMessage, createSystemMessage, createToolResultMessage,
  type ContentBlock, type GenerateOptions, type ReplayEnvelope, type RequestMessage, type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { LANES, PROVIDER, type Lane } from './models.js'

const MAX_BODY = 32 * 1024 * 1024
const REPLAY_TOKEN_PREFIX = 'kin_replay:'
const REPLAY_TTL_MS = 30 * 60_000
const REPLAY_MAX_ENTRIES = 512

export interface StoredReplay {
  readonly replayState: ReplayEnvelope
  readonly source: { readonly provider: string; readonly model: string }
  readonly blockTypes: readonly ('text' | 'reasoning' | 'tool-call')[]
  readonly expiresAt: number
}

/** Bounded TTL store preserving native DSH replay metadata across stateless Anthropic Messages round-trips. */
export class ReplayCache {
  private readonly entries = new Map<string, StoredReplay>()

  constructor(
    private readonly maxEntries = REPLAY_MAX_ENTRIES,
    private readonly ttlMs = REPLAY_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  set(key: string, entry: Omit<StoredReplay, 'expiresAt'>): void {
    const current = this.now()
    this.prune(current)
    this.entries.delete(key)
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.entries.set(key, { ...entry, expiresAt: current + this.ttlMs })
  }

  get(key: string): StoredReplay | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(key)
    }
  }
}

export interface Bridge {
  /** The relay's base URL, once it listens. */
  readonly url: Promise<string>
  readonly key: string
  /**
   * Another loopback route for Core beside its model calls (e.g. `/v1/kin/helper`), under the same key.
   * The handler answers with JSON; its signal aborts when Core stops waiting. Returns the disposer.
   */
  serve(path: string, handler: BridgeRoute): () => void
  close(): void
}

type BridgeRoute = (body: Record<string, any>, signal: AbortSignal) => Promise<unknown>

export function startBridge(ctx: Context, log: (message: string) => void): Bridge {
  const key = randomBytes(32).toString('hex')
  const routes = new Map<string, BridgeRoute>()
  const replayCache = new ReplayCache()
  const server = createServer((request, response) => {
    answer(ctx, key, routes, replayCache, request, response).catch((error: Error) => {
      log('model bridge: ' + error.message)
      if (!response.headersSent) fail(response, 500, 'api_error', 'bridge error')
    })
  })
  const url = new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`))
  })
  return {
    url, key,
    serve(path, handler) {
      routes.set(path, handler)
      return () => routes.delete(path)
    },
    close: () => {
      replayCache.clear()
      server.close()
    },
  }
}

async function answer(ctx: Context, key: string, routes: Map<string, BridgeRoute>, replayCache: ReplayCache, request: IncomingMessage, response: ServerResponse) {
  const route = routes.get(request.url ?? '')
  if (request.method !== 'POST' || (request.url !== '/v1/messages' && !route)) return fail(response, 404, 'not_found_error', 'not found')
  const given = Buffer.from(String(request.headers['x-api-key'] ?? ''))
  if (given.length !== key.length || !timingSafeEqual(given, Buffer.from(key))) return fail(response, 401, 'authentication_error', 'invalid key')
  const body = await readJson(request)
  if (!body) return fail(response, 400, 'invalid_request_error', 'the body is not a JSON object')
  if (route) {
    const gone = new AbortController()
    response.on('close', () => { if (!response.writableFinished) gone.abort() })
    return send(response, 200, await route(body, gone.signal))
  }
  const lane = body.model as Lane
  if (!LANES.includes(lane)) return fail(response, 404, 'not_found_error', 'unknown model')

  let call: Pick<GenerateOptions, 'system' | 'messages' | 'tools' | 'maxTokens'>
  try {
    call = await translate(ctx, lane, body, replayCache)
  } catch (error) {
    return fail(response, 400, 'invalid_request_error', (error as Error).message)
  }
  // Core gave up on this call (its own timeout): stop the model too.
  const stop = new AbortController()
  response.on('close', () => { if (!response.writableFinished) stop.abort() })
  // The route's own effort setting decides how hard it thinks (models.ts), not Core's request.
  const assembler = new BlockAssembler()
  let sawFinish = false
  for await (const chunk of ctx.llm.stream({ ...call, provider: PROVIDER, model: lane, signal: stop.signal })) {
    if (chunk.type === 'finish') sawFinish = true
    assembler.push(chunk)
  }
  if (stop.signal.aborted) {
    if (!response.headersSent && !response.writableEnded) fail(response, 502, 'api_error', 'request aborted')
    return
  }
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') return fail(response, 502, 'api_error', finish.failure.message)
  if (!sawFinish) return fail(response, 502, 'api_error', 'model stream ended without finish confirmation')
  const usage = assembler.usage
  const id = 'msg_' + randomBytes(12).toString('hex')
  const content = toAnthropicContent(assembler.blocks(), assembler.replayState, lane, replayCache)
  send(response, 200, {
    id,
    type: 'message',
    role: 'assistant',
    // The name Core asked for: what answered is the lane's business (models.ts records it).
    model: lane,
    content,
    stop_reason: finish.kind === 'tool-calls' ? 'tool_use' : finish.kind === 'max-tokens' ? 'max_tokens' : 'end_turn',
    usage: usage ? {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      ...(usage.cacheReadTokens ? { cache_read_input_tokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
    } : undefined,
    // The host confirms the call ran on her own lane (model_runtime.verified_decision): what her reviews
    // decide this way, a wish to reach out among them, is hers to act on.
    native_receipt: {
      provider: PROVIDER, model: lane, reasoning: 'lane-default', native_turn_id: id, native_session_id: 'kin-' + lane,
      verified_at: new Date().toISOString(),
    },
  })
}

type Block = Record<string, any>

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}'
}

function realReasoningSignature(replayBlock: unknown): string | undefined {
  const obj = asObject(replayBlock)
  if (!obj) return undefined
  if (typeof obj.signature === 'string' && obj.signature.length > 0) return obj.signature
  if (typeof obj.thinkingSignature === 'string' && obj.thinkingSignature.length > 0) return obj.thinkingSignature
  return undefined
}

function extractReplaySource(replayState: ReplayEnvelope, lane: Lane): { provider: string; model: string } {
  const response = asObject(replayState.response)
  const origin = asObject(response?.kinRoute)
  if (response?.kind === 'pi-ai' && response.version === 2 && typeof response.provider === 'string' && typeof response.model === 'string') {
    return { provider: response.provider, model: response.model }
  }
  if (response?.kind === 'deepseek-messages' && response.version === 1 && typeof response.model === 'string') {
    if (origin?.model === response.model && typeof origin.provider === 'string') {
      return { provider: origin.provider, model: response.model }
    }
  }
  if (typeof origin?.provider === 'string' && typeof origin?.model === 'string') {
    return { provider: origin.provider, model: origin.model }
  }
  return { provider: PROVIDER, model: lane }
}

function primaryReplayKey(blocks: readonly Block[]): string | undefined {
  for (const block of blocks) {
    if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature.startsWith(REPLAY_TOKEN_PREFIX)) {
      return block.signature
    }
  }
  const toolIds = blocks
    .filter((b) => b.type === 'tool_use' && typeof b.id === 'string' && b.id.length > 0)
    .map((b) => `${b.id}:${String(b.name ?? '')}`)
  const sigs = blocks
    .filter((b) => b.type === 'thinking' && typeof b.signature === 'string' && b.signature.length > 0)
    .map((b) => b.signature as string)
  if (sigs.length || toolIds.length) return `r:${sigs.join('|')}#${toolIds.join(',')}`
  if (!blocks.length) return undefined
  const serialized = canonicalJson(blocks)
  return serialized.length <= 16_384 ? `b:${serialized}` : undefined
}

export interface AnthropicSystemBlock {
  readonly type: 'text'
  readonly text: string
  readonly cache_control?: Record<string, unknown>
}

/**
 * Normalize an Anthropic Messages `system` field (string or block array) while preserving the
 * cache-control split between static cached prefix blocks and any trailing uncached blocks.
 *
 * DSH's `GenerateOptions.system` is strictly a string (both `dsh-llm-deepseek` and `dsh-llm-pi-ai`
 * join `[options.system, ...]` with `\n\n`, and `pi-ai` automatically wraps `systemPrompt` with
 * Anthropic `cache_control: { type: 'ephemeral' }`). Keeping only the cached prefix in `system`
 * and placing uncached trailing system blocks into an in-history system message preserves prompt
 * cache stability on both Anthropic and DeepSeek adapters without corrupting non-block adapters.
 */
export function normalizeAnthropicSystem(raw: unknown): {
  system?: string
  trailingSystem?: string
  blocks?: AnthropicSystemBlock[]
} {
  if (typeof raw === 'string') return { system: raw }
  if (!Array.isArray(raw)) return {}
  const blocks: AnthropicSystemBlock[] = []
  let lastCachedIndex = -1
  for (const item of raw) {
    const obj = asObject(item)
    if (!obj) continue
    if (obj.type !== undefined && obj.type !== 'text') continue
    if (typeof obj.text !== 'string') continue
    const cacheControl = asObject(obj.cache_control)
    const block: AnthropicSystemBlock = {
      type: 'text',
      text: obj.text,
      ...(cacheControl ? { cache_control: cacheControl } : {}),
    }
    if (cacheControl) lastCachedIndex = blocks.length
    blocks.push(block)
  }
  if (!blocks.length) return {}
  if (lastCachedIndex >= 0 && lastCachedIndex < blocks.length - 1) {
    const cachedText = blocks.slice(0, lastCachedIndex + 1).map((b) => b.text).filter(Boolean).join('\n')
    const trailingText = blocks.slice(lastCachedIndex + 1).map((b) => b.text).filter(Boolean).join('\n')
    return {
      ...(cachedText ? { system: cachedText } : {}),
      ...(trailingText ? { trailingSystem: trailingText } : {}),
      blocks,
    }
  }
  const text = blocks.map((b) => b.text).join('\n')
  return { system: text, blocks }
}

/** Core's Messages request as DSH sees a one-shot call. Thinking and replayState come back so multi-turn tool loops stay native. */
async function translate(ctx: Context, lane: Lane, body: Block, replayCache: ReplayCache) {
  const parsedSystem = normalizeAnthropicSystem(body.system)
  let system = parsedSystem.system
  const messages: RequestMessage[] = []
  for (const message of body.messages ?? []) {
    const blocks: Block[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
    if (message.role === 'assistant') {
      const content = blocks.flatMap((block): ContentBlock[] => {
        if (block.type === 'text') return [{ type: 'text', text: block.text }]
        if (block.type === 'thinking') return [{ type: 'reasoning', text: block.thinking ?? '' }]
        if (block.type === 'tool_use') return [{ type: 'tool-call', id: ToolCallId(block.id), name: block.name, arguments: JSON.stringify(block.input ?? {}) }]
        return []
      })
      const replayKey = primaryReplayKey(blocks)
      const stored = replayKey ? replayCache.get(replayKey) : undefined
      const aligned = stored !== undefined
        && stored.blockTypes.length === content.length
        && stored.blockTypes.every((type, index) => content[index]?.type === type)
      messages.push(createAssistantMessage({
        content,
        source: aligned
          ? { provider: stored.source.provider, model: stored.source.model, replayState: stored.replayState }
          : { provider: PROVIDER, model: lane },
      }))
      continue
    }
    // A user turn answers the tool calls before it says anything else.
    const content: ContentBlock[] = []
    for (const block of blocks) {
      if (block.type === 'tool_result') {
        messages.push(createToolResultMessage({
          callId: ToolCallId(block.tool_use_id), content: [{ type: 'text', text: textOf(block.content) }], isError: block.is_error === true,
        }))
      } else if (block.type === 'text') {
        content.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && block.source?.type === 'base64') {
        const store = ctx.get('attachments')
        if (!store) throw new Error('images are not available in this DSH')
        const [attachment] = await admitEncodedImages(store, [{ mediaType: block.source.media_type as ImageMediaType, data: block.source.data }])
        content.push({ type: 'image', attachment })
      } else {
        throw new Error('unsupported content: ' + block.type)
      }
    }
    if (content.length) messages.push({ role: 'user', content })
  }
  if (parsedSystem.trailingSystem) {
    // Keep uncached trailing system blocks out of `options.system` when a leading user turn exists so
    // the cached static prefix stays byte-identical across turns; otherwise merge safely into `system`.
    if (messages.length > 0 && messages[0]?.role === 'user') {
      messages.splice(1, 0, createSystemMessage(parsedSystem.trailingSystem))
    } else {
      system = [system, parsedSystem.trailingSystem].filter(Boolean).join('\n')
    }
  }
  const tools: ToolSchema[] | undefined = body.tools?.map((tool: Block) => ({
    name: tool.name, description: tool.description ?? '', parameters: tool.input_schema,
  }))
  return { system, messages, tools, maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined }
}

function toAnthropicContent(
  blocks: readonly ContentBlock[],
  replay: ReplayEnvelope | undefined,
  lane: Lane,
  replayCache: ReplayCache,
): Block[] {
  const hasAlignedReplayBlocks = Array.isArray(replay?.blocks) && replay.blocks.length === blocks.length
  const hasRealSig = hasAlignedReplayBlocks
    && blocks.some((block, index) => block.type === 'reasoning' && realReasoningSignature(replay!.blocks![index]) !== undefined)
  let opaqueToken: string | undefined
  const emitted: Block[] = []
  const keptReplayBlocks: unknown[] = []
  const keptTypes: ('text' | 'reasoning' | 'tool-call')[] = []
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]
    if (block.type === 'text') {
      if (!block.text) continue
      emitted.push({ type: 'text', text: block.text })
      keptTypes.push('text')
      if (hasAlignedReplayBlocks) keptReplayBlocks.push(replay!.blocks![index])
    } else if (block.type === 'reasoning') {
      const realSig = hasAlignedReplayBlocks ? realReasoningSignature(replay!.blocks![index]) : undefined
      const signature = realSig ?? (!hasRealSig && replay ? (opaqueToken ??= REPLAY_TOKEN_PREFIX + randomBytes(16).toString('hex')) : '')
      emitted.push({ type: 'thinking', thinking: block.text, signature })
      keptTypes.push('reasoning')
      if (hasAlignedReplayBlocks) keptReplayBlocks.push(replay!.blocks![index])
    } else if (block.type === 'tool-call') {
      emitted.push({ type: 'tool_use', id: block.id, name: block.name, input: parseArguments(block.arguments) })
      keptTypes.push('tool-call')
      if (hasAlignedReplayBlocks) keptReplayBlocks.push(replay!.blocks![index])
    }
  }
  if (replay && emitted.length > 0) {
    const alignedReplay: ReplayEnvelope = hasAlignedReplayBlocks
      ? { ...replay, blocks: keptReplayBlocks as ReplayEnvelope['blocks'] }
      : replay
    const key = primaryReplayKey(emitted)
    if (key) {
      replayCache.set(key, {
        replayState: alignedReplay,
        source: extractReplaySource(alignedReplay, lane),
        blockTypes: keptTypes,
      })
    }
  }
  return emitted
}

function parseArguments(raw: string): unknown {
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return { __invalid_json__: raw.slice(0, 200) }
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((block: Block) => block.text ?? '').join('')
  return content === undefined ? '' : JSON.stringify(content)
}

async function readJson(request: IncomingMessage): Promise<Block | undefined> {
  const parts: Buffer[] = []
  let size = 0
  for await (const part of request) {
    size += (part as Buffer).length
    if (size > MAX_BODY) return undefined
    parts.push(part as Buffer)
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function fail(response: ServerResponse, status: number, type: string, message: string) {
  send(response, status, { type: 'error', error: { type, message } })
}

/** Core's roles that call a model themselves (model_config.py, DIRECT_ROLES). Every one works on the task lane. */
const ROLES = [
  'memoryCompression', 'memoryRecall', 'memoryMaintenance', 'memoryStructured', 'memoryExtraction', 'memoryConflict',
  'memorySummary', 'memoryPrediction', 'memoryQuery', 'memoryRerank', 'memoryVision', 'memoryAnswer', 'memoryJudge',
]

/** Point Core's model file at the bridge: one relay, every role on the task lane, this start's key in its own file. */
export function writeModelFile(file: string, url: string, key: string) {
  const credentials = join(dirname(file), 'credentials')
  mkdirSync(credentials, { recursive: true, mode: 0o700 })
  try { chmodSync(credentials, 0o700) } catch {}
  const envFile = join(credentials, 'kin-bridge.env')
  writeFileSync(envFile, `RESPONSES_RELAY_API_KEY=${key}\n`, { mode: 0o600 })
  try { chmodSync(envFile, 0o600) } catch {}
  writeFileSync(file, JSON.stringify({
    version: 1,
    providers: { kin: { id: 'kin', baseUrl: url, protocol: 'anthropic-messages', credentialFile: 'kin-bridge.env', models: ['task'] } },
    roleProfiles: Object.fromEntries(ROLES.map((role) => [role, { providerId: 'kin', model: 'task' }])),
  }, null, 2) + '\n')
}
