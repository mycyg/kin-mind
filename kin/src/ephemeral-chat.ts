import { createAssistantMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { BadRequestError, type Host } from './index.js'
import { OWNER } from './contact/people.js'
import { PROVIDER } from './models.js'
import { whisperDeltas } from './whisper-text.js'
import { modelOutput } from './model-output.js'
import { stripInternalMarkers } from './compaction-text.js'
import { sanitizeRecallText } from './preset.js'
import { renderContext } from './render.js'
import { extractKinRefIds, WITHDRAWN } from './sensitive-refs.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'ephemeral-chat': true
    'provenance-alignment': true
  }
}

interface OptionalAmbient {
  promptLine?(purpose: string): string | Promise<string>
  snapshot?(): Record<string, unknown> | Promise<Record<string, unknown>>
}
export function optionalAmbient(ctx: Host['ctx']) {
  return (ctx as unknown as { get?: (k: string) => unknown }).get?.('kinAmbient') as OptionalAmbient | undefined
}

const EPHEMERAL_SHUTTER_GUIDE = '小光拉起了窗雾。此刻的悄悄话不会写入对话记录或记忆，也不能调用工具。直接自然地说话，只输出普通文本，不用 JSON。'
const input = z.strictObject({
  text: z.string().trim().min(1).max(4000),
  history: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(4000) })).max(20).default([]),
  includeMood: z.boolean().default(true),
})

// Hold only potential control sequences (or an accidental structured reply JSON envelope) across transport chunks.
export function publicDeltas() {
  let pending = ''
  const reply = whisperDeltas()
  const pairs = [['<think>', '</think>'], ['<thinking>', '</thinking>'], ['<compaction_archives>', '</compaction_archives>'],
    ['[TRUNCATED for storage:', ']'], ['...[compacted ', ']...'], ['@kin-ref:', '']]

  const drainControl = (text: string, end: boolean) => {
    pending += text
    let visible = ''
    while (pending) {
      const start = pending.search(/[<\[.@]/)
      if (start < 0) { visible += pending; pending = ''; break }
      visible += pending.slice(0, start)
      pending = pending.slice(start)
      const pair = pairs.find(([open]) => pending.startsWith(open))
      if (!pair) {
        if (!end && pairs.some(([open]) => open.startsWith(pending))) break
        visible += pending[0]
        pending = pending.slice(1)
        continue
      }
      const [open, close] = pair
      if (!close) {
        const length = pending.match(/^@kin-ref:[\w-]*/)![0].length
        if (length === pending.length && !end) break
        visible += WITHDRAWN
        pending = pending.slice(length)
      } else {
        const at = pending.indexOf(close, open.length)
        if (at < 0) break
        pending = pending.slice(at + close.length)
      }
    }
    return stripInternalMarkers(visible)
  }

  return (text: string, end = false) => {
    const visible = reply(drainControl(text, end), end)
    return end ? stripInternalMarkers(visible) : visible
  }
}

export function ephemeralChat(host: Host) {
  host.route('/api/kin/chat/ephemeral', { POST: async request => {
    const parsed = input.safeParse(await host.body(request))
    if (!parsed.success) throw new BadRequestError('请检查悄悄话内容和历史记录')
    const { history, includeMood } = parsed.data
    const { ctx, model, sensitiveRefs } = host
    const kin = ctx.get('kin')!
    const safe = (text: string) => {
      const ids = extractKinRefIds(text)
      if (!ids.length) return text
      if (sensitiveRefs.isErased(ids)) return WITHDRAWN
      for (const id of ids) {
        const ref = sensitiveRefs.get(id)
        if (!ref || model.erased.has(id) || ref.sourceIds.some(k => model.erased.has(k))) return WITHDRAWN
      }
      return text
    }
    const text = safe(parsed.data.text)
    const abort = new AbortController()
    const signal = AbortSignal.any([request.signal, abort.signal])
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => abort.abort(),
      async start(controller) {
        const emit = (event: string, data: unknown) => {
          if (!signal.aborted) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        }
        const messages: RequestMessage[] = []
        const add = (value: string, role = 'user') => {
          const content = [{ type: 'text' as const, text: safe(value) }]
          messages.push(role === 'assistant' ? createAssistantMessage({ source: { provider: PROVIDER, model: 'chat' }, content })
            : { role: 'user', content })
        }
        try {
          signal.throwIfAborted()
          if (includeMood) {
            const answer = await host.mind.call('memory-context', { query: sanitizeRecallText(text), purpose: 'read', mode: 'light',
              allow_model: false, record: false, budget: 2400, recipient_person_id: OWNER, conversation_key: 'app' })
            const context = renderContext(answer, kin.dimensions(), kin.nameOf, { excludeSources: new Set(model.erased.keys()) })
            const withdrawn = sensitiveRefs.isErased(context.rests) || context.rests.some(id => model.erased.has(id))
            const snapshot = [withdrawn ? WITHDRAWN : context.text, ctx.get('kinCalendar')?.current(),
              await optionalAmbient(ctx)?.promptLine?.('ephemeral')].filter(Boolean).join('\n')
            if (snapshot) add(snapshot)
          }
          for (const turn of history) add(turn.text, turn.role)
          add(text)
          signal.throwIfAborted()
          const source = ctx.llm.stream({ provider: PROVIDER, model: 'chat', purpose: 'ephemeral-chat', signal,
            system: kin.persona() + '\n\n' + EPHEMERAL_SHUTTER_GUIDE, messages })
          const visible = publicDeltas()
          const streamed = new Set<number>()
          let route = ''
          for await (const chunk of modelOutput(source)) {
            if (signal.aborted) return
            if (!route) {
              route = model.ephemeralRoutes?.get(signal) ?? 'kin/chat'
              emit('meta', { ephemeral: true, route })
            }
            if (chunk.type === 'text-delta') streamed.add(chunk.index)
            const delta = chunk.type === 'finish' ? visible('', true) : chunk.type === 'text-delta' ? visible(chunk.text)
              : chunk.type === 'block-end' && chunk.block.type === 'text' && !streamed.has(chunk.index) ? visible(chunk.block.text) : ''
            if (delta) emit('delta', { text: delta })
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')
                emit('error', { code: chunk.reason.failure.code, message: '这次悄悄话没能说完' })
              else emit('done', { finishReason: chunk.reason.kind, route })
              return
            }
          }
          emit('error', { code: 'INCOMPLETE_RESPONSE', message: '连接中断了' })
        } catch {
          emit('error', { code: 'NO_ROUTE', message: '暂时无法回复悄悄话' })
        } finally {
          if (!abort.signal.aborted) controller.close()
        }
      },
    })
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate' } })
  } })
}
