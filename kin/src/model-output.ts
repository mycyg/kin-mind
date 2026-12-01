/** Some relays wrap private reasoning in a text block instead of emitting a reasoning block. */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const ENVELOPES = [
  { thinking: '🧠\n', answer: '🪒' },
  { thinking: '💭 ', answer: '\n\n' },
] as const
type Envelope = (typeof ENVELOPES)[number]

export interface ModelOutputOptions {
  /** On non-chat task prose (diaries, summaries, creative output), keep `💭 ...` text lacking `\n\n` instead of stripping it to empty. */
  keepUnclosedThought?: boolean
}

/** Decode the relay's explicit thought/answer envelope; ordinary text and emoji stay intact. */
export function answerText(text: string, options?: ModelOutputOptions): string {
  const envelope = ENVELOPES.find(({ thinking }) => text.startsWith(thinking))
  if (!envelope) return text
  const end = text.indexOf(envelope.answer, envelope.thinking.length)
  if (end >= 0) return text.slice(end + envelope.answer.length)
  if (options?.keepUnclosedThought && envelope.thinking === '💭 ') return text
  return ''
}

/** Decode before any text delta reaches the desktop, a channel, or the remembered assistant message. */
export async function* modelOutput(source: AsyncIterable<StreamChunk>, options?: ModelOutputOptions): AsyncIterable<StreamChunk> {
  const blocks = new Map<number, { mode: 'prefix' | 'thinking' | 'answer'; held: string; envelope?: Envelope }>()
  for await (const chunk of source) {
    if (chunk.type === 'text-delta') {
      const state = blocks.get(chunk.index) ?? { mode: 'prefix', held: '' }
      blocks.set(chunk.index, state)
      if (state.mode === 'answer') { yield chunk; continue }
      state.held += chunk.text
      if (state.mode === 'prefix') {
        state.envelope = ENVELOPES.find(({ thinking }) => state.held.startsWith(thinking))
        if (!state.envelope && ENVELOPES.some(({ thinking }) => thinking.startsWith(state.held))) continue
        state.mode = state.envelope ? 'thinking' : 'answer'
      }
      if (state.mode === 'thinking') {
        const { thinking, answer } = state.envelope!
        const end = state.held.indexOf(answer, thinking.length)
        if (end < 0) continue
        state.held = state.held.slice(end + answer.length)
        state.mode = 'answer'
      }
      if (state.held) yield { ...chunk, text: state.held }
      state.held = ''
    } else if (chunk.type === 'block-end' && chunk.block.type === 'text') {
      const state = blocks.get(chunk.index)
      const text = answerText(chunk.block.text, options)
      // A short ordinary emoji or unclosed task-lane `💭 ` prose may still be buffered. Release it once the block ends.
      if ((state?.mode === 'prefix' || (state?.mode === 'thinking' && options?.keepUnclosedThought)) && text) {
        yield { type: 'text-delta', index: chunk.index, text }
      }
      blocks.delete(chunk.index)
      yield { ...chunk, block: { ...chunk.block, text } }
    } else yield chunk
  }
}
