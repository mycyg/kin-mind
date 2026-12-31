import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assistantStreamChunks, assistantStreamHasVisibleText, LlmError, type FinishReason } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'

type AttemptProgress = { visibleText: boolean; completedToolCall: boolean }

export function durableAttemptHasVisibleOutput(session: Session, turn: number, step: number): boolean {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'step/start') break
    if (event?.type !== 'assistant/attempt' || event.data.turn !== turn || event.data.step !== step) continue
    return assistantStreamHasVisibleText(event.data.stream)
      || assistantStreamChunks(event.data.stream, 'block-end').some(chunk => chunk.block.type === 'tool-call')
  }
  return false
}

export function isReplyNoteSaveFailed(reason: FinishReason): boolean {
  return (reason.kind === 'error' || reason.kind === 'aborted') && reason.failure.code === 'REPLY_NOTE_SAVE_FAILED'
}

export function guardReplyNoteSaveFailure(ctx: Context): void {
  ctx.on('agent/request-finish', async ({ reason }, next) => isReplyNoteSaveFailed(reason) ? undefined : next(), { prepend: true })
}

export function guardRequestFinish(ctx: Context, options?: {
  blockReplyNoteSaveFailure?: boolean
  guardMaxTokensNoProgress?: boolean
}): void {
  const attempts = new WeakMap<Agent, Map<string, AttemptProgress>>()
  ctx.on('agent/disposed', ({ agent }) => { attempts.delete(agent) })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    let current = attempts.get(agent)
    if (frame.type === 'start') {
      if (!current) attempts.set(agent, current = new Map())
      current.set(frame.attemptId, { visibleText: false, completedToolCall: false })
      if (current.size > 64) current.delete(current.keys().next().value!)
      return
    }
    // Error streams can end before the retry decision.
    if (frame.type !== 'chunk') return
    const progress = current?.get(frame.attemptId)
    if (!progress) return
    const { chunk } = frame
    if (chunk.type === 'text-delta' && chunk.text) progress.visibleText = true
    if (chunk.type === 'block-end') {
      if (chunk.block.type === 'text' && chunk.block.text) progress.visibleText = true
      if (chunk.block.type === 'tool-call') progress.completedToolCall = true
    }
  })
  ctx.on('agent/request-finish', async ({ agent, attemptId, turn, step, reason, signal }, next) => {
    const current = attempts.get(agent)
    const progress = current?.get(attemptId)
    current?.delete(attemptId)
    if (reason.kind === 'stop' || reason.kind === 'tool-calls') return next()
    if (options?.blockReplyNoteSaveFailure !== false && isReplyNoteSaveFailed(reason)) return undefined
    if (signal.aborted || progress?.visibleText || progress?.completedToolCall
      || durableAttemptHasVisibleOutput(agent.session, turn, step)) return undefined
    const action = await next()
    if (options?.guardMaxTokensNoProgress !== false && reason.kind === 'max-tokens' && action?.kind === 'retry') {
      const { beforeResend } = action
      return {
        kind: 'retry',
        beforeResend: async () => {
          const beforeGen = agent.session.surface.replaceGeneration
          await beforeResend?.()
          signal.throwIfAborted()
          if (agent.session.surface.replaceGeneration <= beforeGen) throw LlmError.fromFailure({
            code: 'MAX_TOKENS_NO_PROGRESS',
            message: 'max-tokens truncation recovery made no compaction progress; stopping identical resend',
          })
        },
      }
    }
    return action
  }, { prepend: true })
}
