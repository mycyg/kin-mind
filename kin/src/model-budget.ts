/** KIN's input-history ceiling is independent of an adapter's physical model capacity. */
import type { GenerateOptions, ImageBlock, LlmImageRequestPricing } from '@deepseek-ai/dsh-llm'
import { Tiktoken } from 'js-tiktoken/lite'
import cl100k from 'js-tiktoken/ranks/cl100k_base'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'

let tokenizer: Tiktoken | undefined

export const CONTEXT_WINDOW = 648_000
/** Auto-compact an idle session when no activity occurs for 1 hour and history exceeds 168k tokens. */
export const IDLE_COMPACT_TOKENS = 168_000
export const IDLE_COMPACT_MS = 60 * 60_000
/** Default generation budget; physical adapter output ceilings remain independently configured. */
export const OUTPUT_BUDGET = 128_000
export const PRESSURE_RATIO = 0.9
export const HEADROOM_TOKENS = 32_768
/** Skip multi-route BPE when a byte-level upper bound is well below the target threshold. */
export const FAST_BUDGET_SKIP_RATIO = 0.65

const MAX_CACHE_ENTRIES = 2048
const sharedTokenCache = new Map<string, number>()
let bpeEncodeCount = 0

/** Diagnostic/test counter for how many times js-tiktoken actually encoded a chunk. */
export function getBpeEncodeCount(): number {
  return bpeEncodeCount
}

export function resetBpeTokenCache(): void {
  sharedTokenCache.clear()
  bpeEncodeCount = 0
}

/** Reserve the requested completion and a margin before a model starts producing visible output. */
export function requestThreshold(window: number, output: number): number {
  if (window <= 0) return 0
  const reserve = output + HEADROOM_TOKENS
  const boundedReserve = window < 320_000 ? Math.min(reserve, Math.floor(window * 0.4)) : reserve
  return Math.max(window < 320_000 ? Math.floor(window * 0.5) : 0, Math.floor(Math.min(CONTEXT_WINDOW * PRESSURE_RATIO, window - boundedReserve)))
}

function lruGet(key: string): number | undefined {
  const hit = sharedTokenCache.get(key)
  if (hit === undefined) return undefined
  sharedTokenCache.delete(key)
  sharedTokenCache.set(key, hit)
  return hit
}

function lruSet(key: string, value: number): void {
  if (sharedTokenCache.has(key)) sharedTokenCache.delete(key)
  sharedTokenCache.set(key, value)
  while (sharedTokenCache.size > MAX_CACHE_ENTRIES) {
    const oldest = sharedTokenCache.keys().next().value
    if (oldest === undefined) break
    sharedTokenCache.delete(oldest)
  }
}

function encodeChunk(chunk: string, localCache?: Map<string, number>): number {
  let count = localCache?.get(chunk)
  if (count !== undefined) return count
  count = lruGet(chunk)
  if (count === undefined) {
    tokenizer ??= new Tiktoken(cl100k)
    bpeEncodeCount++
    count = tokenizer.encode(chunk, [], []).length
    lruSet(chunk, count)
  }
  localCache?.set(chunk, count)
  return count
}

function countTextTokens(text: string, localCache?: Map<string, number>): number {
  if (!text) return 0
  // Fast whole-message hit (avoids re-slicing unchanged history messages across routes and steps).
  const whole = localCache?.get(text) ?? lruGet(text)
  if (whole !== undefined) {
    localCache?.set(text, whole)
    return whole
  }
  // Bounded sub-chunks avoid js-tiktoken's O(M^2) BPE merge stall on long unbroken CJK / non-ASCII runs
  // (where cl100k's `\p{L}+` regex matches thousands of Chinese characters as a single word).
  let tokens = 0
  for (let start = 0; start < text.length;) {
    const step = /[^\x00-\x7f]/.test(text.slice(start, start + 64)) ? 64 : 256
    let end = Math.min(start + step, text.length)
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
    tokens += encodeChunk(text.slice(start, end), localCache)
    start = end
  }
  if (text.length <= 16_384) lruSet(text, tokens)
  localCache?.set(text, tokens)
  return tokens
}

/**
 * Fast, conservative upper bound on request tokens without running BPE.
 * Because cl100k_base is byte-level BPE (each token >= 1 UTF-8 byte), UTF-8 byte length of text
 * plus visual image allowance never underestimates actual BPE tokens (for both English and CJK).
 */
export function roughRequestUpperBound(
  options: GenerateOptions,
  imagePricing?: LlmImageRequestPricing,
  fileText?: (ref: FileAttachmentRef) => string,
): number {
  const images: ImageBlock[] = []
  let bytes = 0
  if (options.system) bytes += Buffer.byteLength(typeof options.system === 'string' ? options.system : JSON.stringify(options.system), 'utf8')
  for (const message of options.messages) {
    bytes += 32
    for (const block of message.content) {
      if (block.type === 'image') {
        images.push(block)
        bytes += 24
      } else if (block.type === 'file' && fileText) {
        bytes += Buffer.byteLength(fileText(block.attachment), 'utf8') + 24
      } else if (block.type === 'text' || block.type === 'reasoning') {
        bytes += Buffer.byteLength(block.text, 'utf8') + 24
      } else if (block.type === 'tool-call') {
        bytes += Buffer.byteLength(block.name, 'utf8') + Buffer.byteLength(block.arguments, 'utf8') + Buffer.byteLength(block.id, 'utf8') + 48
      } else {
        bytes += Buffer.byteLength(JSON.stringify(block), 'utf8')
      }
    }
  }
  if (options.tools?.length) bytes += Buffer.byteLength(JSON.stringify(options.tools), 'utf8')
  if (options.toolHistory) bytes += Buffer.byteLength(JSON.stringify(options.toolHistory), 'utf8')
  const prices = imagePricing?.priceImages(images)
  if (prices?.length) {
    for (const price of prices) if (price.text) bytes += Buffer.byteLength(price.text, 'utf8')
  }
  const visual = prices?.reduce((sum, price) => sum + price.visualTokens, 0) ?? images.length * 16_384
  return bytes + options.messages.length * 8 + visual
}

/**
 * BPE estimate of the complete request, including tool updates, arguments/results and expanded files.
 * Tokenizes per logical unit (system, each message, tools, toolHistory, imageText) and shares a bounded
 * cross-step / cross-route LRU cache so unchanged history messages are not re-tokenized on every step.
 */
export function estimateRequestTokens(options: GenerateOptions, imagePricing?: LlmImageRequestPricing,
  fileText?: (ref: FileAttachmentRef) => string, cache = new Map<string, number>()): number {
  const images: ImageBlock[] = []
  let tokens = 0
  if (options.system !== undefined) {
    tokens += countTextTokens(typeof options.system === 'string' ? options.system : JSON.stringify(options.system), cache)
  }
  for (const message of options.messages) {
    // Only serialize wire-visible message fields; internal log metadata such as `source`
    // (e.g. kin-context `rests` provenance arrays) and `id` are never sent to the LLM.
    const normalized: Record<string, unknown> = {
      role: message.role,
      content: message.content.map(block => {
        if (block.type === 'image') { images.push(block); return { type: 'image' } }
        if (block.type === 'file' && fileText) return { type: 'text', text: fileText(block.attachment) }
        return block
      }),
    }
    if (message.role === 'tool') {
      if ('toolCallId' in message && message.toolCallId !== undefined) normalized.toolCallId = message.toolCallId
      if ('toolName' in message && message.toolName !== undefined) normalized.toolName = message.toolName
      if ('isError' in message && message.isError !== undefined) normalized.isError = message.isError
    }
    tokens += countTextTokens(JSON.stringify(normalized), cache)
  }
  if (options.tools?.length) tokens += countTextTokens(JSON.stringify(options.tools), cache)
  if (options.toolHistory) tokens += countTextTokens(JSON.stringify(options.toolHistory), cache)
  const prices = imagePricing?.priceImages(images)
  if (prices?.length) {
    const imageText = prices.map(price => price.text).filter(Boolean)
    if (imageText.length) tokens += countTextTokens(JSON.stringify(imageText), cache)
  }
  // Unknown image routes get a conservative visual allowance; known adapters own exact image projection.
  const visual = prices?.reduce((sum, price) => sum + price.visualTokens, 0) ?? images.length * 16_384
  return tokens + options.messages.length * 8 + visual
}
