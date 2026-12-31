import type { ControlledSummaryOptions, ControlledSummaryResult as ModelControlledSummaryResult } from '../models.js'

export type { ControlledSummaryOptions }

export function retainHeadTailText(text: string, opts: { headBytes: number; tailBytes: number; scope?: string; recovery?: string }) {
  const bytes = Buffer.from(text)
  let head = Math.max(0, Math.floor(opts.headBytes))
  let tail = bytes.length - Math.max(0, Math.floor(opts.tailBytes))
  if (head >= tail) return { text, omittedBytes: 0 }
  while (head && (bytes[head]! & 192) === 128) head--
  while (tail < bytes.length && (bytes[tail]! & 192) === 128) tail++
  const omittedBytes = tail - head
  const note = [opts.scope, '已省略 ' + omittedBytes + ' 字节', opts.recovery].filter(Boolean).join('，')
  return { text: bytes.toString('utf8', 0, head) + '\n〔' + note + '〕\n' + bytes.toString('utf8', tail), omittedBytes }
}

export function retainItems<T>(items: readonly T[], maxItems: number) {
  const retained = items.slice(0, Math.max(0, maxItems))
  return { items: retained, omitted: items.length - retained.length }
}

export type ControlledSummaryResult = Pick<ModelControlledSummaryResult, 'text'> & Partial<Omit<ModelControlledSummaryResult, 'text'>>

export interface ControlledSummaryModel {
  summarizeControlled?: (opts: ControlledSummaryOptions) => Promise<ControlledSummaryResult>
}
export type DigestInput = Omit<ControlledSummaryOptions, 'purpose'> & {
  text?: string
  purpose?: 'tool-summary' | 'output-distill'
  model?: ControlledSummaryModel
  digest?: ControlledSummaryModel['summarizeControlled']
  erased?: ReadonlySet<string> | ReadonlyMap<string, unknown>
  isErased?: (ids: readonly string[]) => boolean
}
function isSourceVerificationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; failure?: { code?: unknown } }
  return [e.code, e.failure?.code].some(code => code === 'SOURCE_ERASED' || code === 'SOURCE_CHECK_FAILED')
}
async function summarize(input: DigestInput, purpose: ControlledSummaryOptions['purpose']) {
  const { model, digest, erased, isErased, text, ...opts } = input
  const ids = opts.sourceIds ?? []
  const unavailable = () => opts.signal?.aborted || ids.some(id => erased?.has(id)) || isErased?.(ids)
  if (unavailable()) return
  const prompt = opts.prompt ?? text
  const run = digest ?? model?.summarizeControlled?.bind(model)
  let summary: string | undefined
  if (run) {
    try {
      summary = (await run({ system: '用简短中文概括已完成的工作、结果和未解决的问题。', ...opts, purpose, prompt })).text.trim()
    } catch (error) {
      if (isSourceVerificationError(error)) return
      /* An optional summary can fall back to the observed output. */
    }
  }
  if (unavailable()) return
  return summary || retainHeadTailText(text ?? prompt ?? '', { headBytes: 768, tailBytes: 512 }).text
}
export const digestWorkStage = (input: DigestInput) => summarize(input, 'stage-summary')
export const digestToolOutput = (input: DigestInput) => summarize(input, input.purpose ?? 'tool-summary')
