/** Public conversation output has an explicit boundary; no ordinary model text bypasses it. */
import { BlockAssembler, LlmError, type ReplayEnvelope, type StreamChunk } from '@deepseek-ai/dsh-llm'

export function replyInstruction(ownerName = '用户'): string {
  const owner = ownerName.trim() || '用户'
  return '写给对方看的普通文字，只交一个完整的 JSON 对象（不要代码块围栏或外层旁白）：'
    + '{"private_note":"好想她，凑近蹭一下。","action":"send","bubbles":[{"text":"我想对对方说的话"}]}。\n'
    + 'private_note 是留给自己的心情札记：真有心绪、吐槽或没说出口的话才随手记一两句，普通接话直接留空 ""，别写思考步骤。\n'
    + `bubbles 才是对方看到的：平时闲聊像发微信一样干脆，一条气泡通常几字到二三十字，敢拌嘴吐槽、不必每句都铺圆；和${owner}独处调情亲热时完全放开展开细节与渴望。`
    + '日常闲聊不想接话、收尾或想晾一下对方时，直接交 {"private_note":"心里话可留空","action":"silent","bubbles":[]} 已读不回（不用硬接）。\n'
    + '调工具走原生接口，别塞进 JSON；光调工具不说话时文字可留空，既调工具又开口时文字照常交这个 JSON。'
}

export const REPLY_INSTRUCTION = replyInstruction()

export const REPLY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['private_note', 'action', 'bubbles'],
  properties: {
    private_note: { type: 'string', maxLength: 4000 }, action: { type: 'string', enum: ['send', 'silent'] },
    bubbles: { type: 'array', maxItems: 64, items: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1 } } } },
  },
  allOf: [
    { if: { properties: { action: { const: 'send' } } }, then: { properties: { bubbles: { minItems: 1 } } } },
    { if: { properties: { action: { const: 'silent' } } }, then: { properties: { bubbles: { maxItems: 0 } } } },
  ],
} as const

export interface ReplyTarget { id: string; sessionId: string; inputId?: string; sourceIds?: string[] }
export interface ReplyEnvelope { private_note: string; action: 'send' | 'silent'; bubbles: { text: string }[] }
export type ReplyShape =
  | 'empty'
  | 'tag_fragment'
  | 'fenced_json'
  | 'plain_text'
  | 'extra_text'
  | 'malformed_json'
  | 'schema_mismatch'
  | 'stream_error'

export interface ReplyRejectDiagnostic {
  reason: string
  shape: ReplyShape
  chars: number
  lines: number
}

const DIAGNOSTICS = new WeakMap<object, ReplyRejectDiagnostic>()
const TAG_FRAGMENT_RE = /^(?:<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*)?\/?>\s*)+$/

/** Structural metadata only (shape, char/line counts) — never retains raw model text or private notes. */
export function describeReplyShape(raw: string): Omit<ReplyRejectDiagnostic, 'reason'> {
  const chars = raw.length
  const trimmed = raw.trim()
  const lines = trimmed ? trimmed.split(/\r?\n/).filter(line => line.trim()).length : 0
  if (!trimmed) return { shape: 'empty', chars, lines }
  if (TAG_FRAGMENT_RE.test(trimmed)) return { shape: 'tag_fragment', chars, lines }
  if (/^```/.test(trimmed)) return { shape: 'fenced_json', chars, lines }
  if (!trimmed.includes('{') && !trimmed.includes('}')) return { shape: 'plain_text', chars, lines }
  let parsed = false
  try { JSON.parse(trimmed); parsed = true } catch {}
  if (parsed) return { shape: 'schema_mismatch', chars, lines }
  if (!trimmed.startsWith('{')) return { shape: 'extra_text', chars, lines }
  const lastBrace = trimmed.lastIndexOf('}')
  if (lastBrace > 0 && lastBrace < trimmed.length - 1) {
    try { JSON.parse(trimmed.slice(0, lastBrace + 1)); return { shape: 'extra_text', chars, lines } } catch {}
  }
  return { shape: 'malformed_json', chars, lines }
}

export function replyRejectDiagnostic(error: unknown): ReplyRejectDiagnostic | undefined {
  return error && typeof error === 'object' ? DIAGNOSTICS.get(error) : undefined
}

const invalid = (reason: string, meta?: Omit<ReplyRejectDiagnostic, 'reason'>): never => {
  const message = '回复格式错误（公开回复封套无效）：' + reason
  const error = LlmError.fromFailure({ message, code: 'INVALID_REPLY_ENVELOPE' })
  DIAGNOSTICS.set(error, { reason, ...(meta ?? { shape: 'stream_error', chars: 0, lines: 0 }) })
  throw error
}

export function parseReply(text: string): ReplyEnvelope {
  let value: unknown
  try { value = JSON.parse(text) } catch { return invalid('必须是完整 JSON，且没有额外文字', describeReplyShape(text)) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('需要一个对象', describeReplyShape(text))
  const v = value as Record<string, unknown>
  if (Object.keys(v).length !== 3 || !['private_note', 'action', 'bubbles'].every(k => Object.hasOwn(v, k))) return invalid('字段不匹配', describeReplyShape(text))
  if (typeof v.private_note !== 'string' || v.private_note.length > 4000) return invalid('札记须为不超过 4000 字符的字符串', describeReplyShape(text))
  if (!Array.isArray(v.bubbles) || v.bubbles.length > 64 || !v.bubbles.every(b => b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 1 && Object.hasOwn(b, 'text') && typeof b.text === 'string' && b.text.trim())) return invalid('每个气泡须为只有非空 text 字符串的对象', describeReplyShape(text))
  if (v.action === 'send' && v.bubbles.length || v.action === 'silent' && !v.bubbles.length) return v as unknown as ReplyEnvelope
  return invalid('send 须有气泡，silent 须为空数组', describeReplyShape(text))
}

function chunkBytes(chunk: StreamChunk): number {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return Buffer.byteLength(chunk.text)
    case 'tool-call-delta':
      return Buffer.byteLength(chunk.argumentsDelta)
        + (chunk.name ? Buffer.byteLength(chunk.name) : 0)
        + (chunk.id ? Buffer.byteLength(chunk.id) : 0)
    case 'block-end': {
      const b = chunk.block
      if (b.type === 'text' || b.type === 'reasoning') return Buffer.byteLength(b.text)
      if (b.type === 'tool-call') return Buffer.byteLength(b.id) + Buffer.byteLength(b.name) + Buffer.byteLength(b.arguments)
      return 64
    }
    default:
      return 64
  }
}

/** Buffer through the successful terminal event, then save the note before releasing any public text or tool. */
export async function* replyOutput(source: AsyncIterable<StreamChunk>, options: {
  signal?: AbortSignal
  save(note: string, reply: string): Promise<void>
  accepted(empty: boolean, hasNote: boolean, noteText?: string): void
}): AsyncIterable<StreamChunk> {
  const assembled = new BlockAssembler()
  let terminal: Extract<StreamChunk, { type: 'finish' }> | undefined
  let bytes = 0
  for await (const chunk of source) {
    if (terminal) return invalid('结束事件之后仍有内容')
    bytes += chunkBytes(chunk)
    if (bytes > 16 * 1024 * 1024) return invalid('响应超过缓冲上限')
    assembled.push(chunk)
    if (chunk.type === 'finish') terminal = chunk
  }
  if (options.signal?.aborted) throw new LlmError('回复已取消，未公开输出', 'ABORTED')
  if (!terminal) return invalid('缺少结束确认')
  if (terminal.reason.kind === 'error' || terminal.reason.kind === 'aborted') { yield terminal; return }
  if (terminal.reason.kind === 'max-tokens' && terminal.reason.maxTokens !== undefined) { yield terminal; return }
  if (!['stop', 'tool-calls'].includes(terminal.reason.kind)) return invalid('响应未完整完成')
  const blocks = assembled.blocks()
  if (blocks.some(b => !['text', 'reasoning', 'tool-call'].includes(b.type))) return invalid('不支持的输出块')
  const calls = blocks.filter(b => b.type === 'tool-call')
  if ((terminal.reason.kind === 'tool-calls') !== Boolean(calls.length)) return invalid('工具调用与结束类型不一致')
  if (new Set(calls.map(c => c.id)).size !== calls.length) return invalid('工具调用编号重复')
  const replay = assembled.replayState
  if (terminal.replayState && (!replay || replay.blocks?.length !== blocks.length)) return invalid('原生回放元数据与输出块不匹配')
  const raw = blocks.filter(b => b.type === 'text').map(b => b.text).join('')
  const envelope = raw.trim() ? parseReply(raw) : calls.length ? undefined : invalid('缺少回复封套', { shape: 'empty', chars: raw.length, lines: 0 })
  const publicText = envelope?.bubbles.map(b => b.text).join('\n\n') ?? ''
  if (options.signal?.aborted) throw new LlmError('回复已取消，未公开输出', 'ABORTED')
  const hasNote = Boolean(envelope?.private_note.trim())
  if (hasNote) {
    if (options.signal?.aborted) throw new LlmError('回复已取消，未公开输出', 'ABORTED')
    try { await options.save(envelope!.private_note, publicText) }
    catch {
      if (options.signal?.aborted) throw new LlmError('回复已取消，未公开输出', 'ABORTED')
      throw LlmError.fromFailure({ message: '心情札记未确认保存，本步没有公开输出或执行工具', code: 'REPLY_NOTE_SAVE_FAILED' })
    }
  }
  if (options.signal?.aborted) throw new LlmError('回复已取消，未公开输出', 'ABORTED')
  const projected: typeof blocks = []
  const metadata: unknown[] = []
  let textAdded = false
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'text') {
      if (!textAdded && publicText) { projected.push({ type: 'text', text: publicText }); metadata.push({ type: 'text' }); textAdded = true }
    } else { projected.push(block); metadata.push(replay?.blocks?.[index]) }
  }
  // Adapter replay is index-aligned. New public text must not reuse a signature of the private JSON.
  const replayState: ReplayEnvelope | undefined = replay?.blocks?.length === blocks.length
    ? { ...replay, blocks: metadata } : undefined
  options.accepted(!publicText && !calls.length, hasNote, envelope?.private_note ?? '')
  for (const [index, block] of projected.entries()) {
    yield { type: 'block-start', index, blockType: block.type }
    if (block.type === 'text') yield { type: 'text-delta', index, text: block.text }
    else if (block.type === 'reasoning') yield { type: 'reasoning-delta', index, text: block.text }
    else if (block.type === 'tool-call') yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
    yield { type: 'block-end', index, block }
  }
  if (assembled.usage) yield { type: 'usage', usage: assembled.usage }
  yield replayState ? { ...terminal, replayState } : terminal
}

const SHAPE_HINT: Record<ReplyShape, string> = {
  plain_text: '刚才直接输出了普通纯文本，没有用 JSON 封套包裹。',
  tag_fragment: '刚才只输出了无效标签片段，没有有效 JSON 封套。',
  fenced_json: '刚才带了 Markdown 代码块围栏（```），请去掉围栏，直接从 { 开始、以 } 结束。',
  extra_text: '刚才在 JSON 对象外夹带了额外文字，请只输出唯一一个 JSON 对象本身。',
  malformed_json: '刚才的 JSON 语法不完整或有多余字符，请重新输出完整合法的 JSON 对象。',
  schema_mismatch: '刚才的 JSON 字段或取值不符合要求（必须恰好包含 private_note、action、bubbles 三个字段）。',
  empty: '刚才没有输出回复内容。',
  stream_error: '刚才这一步输出没有完整收尾。',
}

/** Bounded same-route format repair, with no rejected text or calls added to conversation history. */
export async function* replyWithCorrection(
  source: (feedback?: string, attempt?: number) => AsyncIterable<StreamChunk>,
  options: Parameters<typeof replyOutput>[1] & {
    maxRetries?: number
    rejected(message: string, diagnostic: ReplyRejectDiagnostic): void
  },
): AsyncIterable<StreamChunk> {
  const maxRetries = Math.max(0, options.maxRetries ?? 1)
  let feedback: string | undefined
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try { yield* replyOutput(source(feedback, attempt), options); return }
    catch (error) {
      if (options.signal?.aborted || (error as { code?: string }).code !== 'INVALID_REPLY_ENVELOPE') throw error
      const message = (error as Error).message
      const diagnostic = replyRejectDiagnostic(error) ?? { reason: message, shape: 'stream_error', chars: 0, lines: 0 }
      options.rejected(message, diagnostic)
      if (attempt >= maxRetries) throw error
      feedback = '刚才这段没发出去（' + message
        + '），也没有保存札记或跑任何工具。' + SHAPE_HINT[diagnostic.shape]
        + '请只把这一步重说一遍，直接输出唯一一个合法 JSON 对象（不要代码块围栏，不要在 JSON 前后加任何文字）。\n'
        + '开口说话示例：{"private_note":"","action":"send","bubbles":[{"text":"我想对对方说的话"}]}\n'
        + '已读不回示例：{"private_note":"","action":"silent","bubbles":[]}\n'
        + '要求：恰好包含 private_note、action、bubbles 三个字段；bubbles 每项只能是 {"text":"非空正文"}；action 为 "send" 时 bubbles 不能为空，为 "silent" 时必须为空数组；'
        + 'private_note 没特别想记的可以留空 ""。不要重做历史中已经完成的工具，也不要解释这次出错；还要调工具就直接调。'
    }
  }
}
