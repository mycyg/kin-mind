import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import { summarizeToolStep, summarizeToolSteps, type ToolStepSummary } from '../client/lg/words/tools.js'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type { PromptContentPart, SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { sendKeyOf } from '../client/threadLedger.js'
import { cursorPage } from '../cursor.js'
import { publicDeltas } from '../ephemeral-chat.js'
import { BadRequestError, ownerAppSession, type Host } from '../index.js'
import { answerText } from '../model-output.js'
import { WITHDRAWN } from '../sensitive-refs.js'
import { textOf } from '../turn.js'

const sendInput = z.strictObject({
  afterSeq: z.number().int().nonnegative().optional(),
  text: z.string(), clientRequestId: z.string().trim().min(1), replyToSeq: z.number().int().nonnegative().optional(),
  attachments: z.array(z.union([
    z.strictObject({ type: z.literal('image'), mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
      name: z.string().optional(), data: z.string().min(1) }),
    z.strictObject({ type: z.enum(['file', 'image']), receiptId: z.string().trim().min(1) }),
  ])).default([]),
}).refine(v => v.text.trim() || v.attachments.length)

type TurnKind = 'assistant' | 'user' | 'kin-said'
type TurnTextBlock = { blockIndex: number; type: 'text'; text: string }
type TurnToolMeta = ToolStepSummary

export async function readSessionHistory(controller: Pick<SessionController, 'events'>,
  req: Parameters<SessionController['events']>[0], signal: AbortSignal) {
  const { records, cursor, hasMore } = await controller.events(req, signal)
  return { records, cursor, hasMore }
}

function runningTool(name: string, id?: string, raw = '') {
  return summarizeToolStep({ name, id, arguments: publicDeltas()(raw, true).trim(), status: 'running' })
}

function toolResult(host: Host, data: Extract<SessionEvent, { type: 'tool/result' }>['data']) {
  const msg = data.message
  const legacy = data as { toolCallId?: string; isError?: boolean; resultText?: string }
  const id = msg?.source?.callId ?? msg?.toolCallId ?? legacy.toolCallId
  const ids = [msg?.id, id].flatMap(key => {
    if (!key) return []
    const link = host.model.messageLinks.get(key)
    return [key, ...link?.rests ?? [], ...link?.sourceId ? [link.sourceId] : []]
  })
  if (msg) ids.push(...host.model.messageSources?.(msg) ?? [])
  if (!id || privateBlock({ ...data }) || privateBlock({ ...msg }) ||
      ids.some(key => host.model.erased.has(key)) || host.sensitiveRefs.isErased(ids)) return
  const text = msg?.content?.filter(block => block.type === 'text' && !privateBlock({ ...block }))
    .map(block => block.type === 'text' ? block.text : '').join('\n') ?? legacy.resultText ?? ''
  return { id, isError: msg?.isError ?? legacy.isError, resultText: publicDeltas()(text, true).trim() }
}

function toolTracker(host: Host) {
  const calls = new Map<string, { call: TurnToolMeta; start: number }>()
  const hidden = new Set<string>()
  return {
    hide(event: SessionEvent<'assistant/message'>) {
      const withdrawn = isHidden(host, event)
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call' && (withdrawn || privateBlock({ ...block }))) hidden.add(event.data.turn + ':' + block.id)
      }
      return withdrawn
    },
    add(event: SessionEvent<'tool/call' | 'assistant/message'>, call: TurnToolMeta) {
      if (privateBlock({ ...event.data })) return false
      if (!call.id) return true
      const key = event.data.turn + ':' + call.id
      if (hidden.has(key)) return false
      const prior = calls.get(key)
      if (prior) {
        if (event.type === 'tool/call' && prior.call.status === 'running') prior.start = Number(event.time)
        return false
      }
      calls.set(key, { call, start: Number(event.time) })
      return true
    },
    finish(event: SessionEvent<'tool/result'>) {
      const result = toolResult(host, event.data)
      const tracked = result && calls.get(event.data.turn + ':' + result.id)
      if (!tracked || !result || tracked.call.status !== 'running') return
      const durationMs = Number(event.time) - tracked.start
      return Object.assign(tracked.call, summarizeToolStep({ ...tracked.call, ...result, status: 'done', durationMs }))
    },
    clear() { calls.clear() },
  }
}

function privateBlock(block: Record<string, unknown>) {
  return block.retracted === true || block.hidden === true || block.erased === true || block.withdrawn === true || block.public === false
}

function extractTools(content: readonly Record<string, unknown>[]): TurnToolMeta[] {
  const tools: TurnToolMeta[] = []
  for (const block of content) {
    if (block.type !== 'tool-call' || privateBlock(block)) continue
    const name = typeof block.name === 'string' ? block.name.trim() : ''
    if (!name) continue
    const rawArgs = typeof block.arguments === 'string' ? block.arguments : ''
    tools.push(runningTool(name, typeof block.id === 'string' ? block.id : undefined, rawArgs))
  }
  return tools
}

function isHidden(host: Host, event: SessionEvent) {
  const source = event.type === 'user/message' ? event.data.source : undefined
  const message = event.type === 'assistant/message' ? event.data.message : event.type === 'user/message' ? event.data : undefined
  if (!message) return false
  const link = host.model.messageLinks.get(message.id)
  const ids = [message.id, ...link?.rests ?? [], ...link?.sourceId ? [link.sourceId] : []]
  const flags = event.data as { withdrawn?: boolean; retracted?: boolean; hidden?: boolean; erased?: boolean; memory?: { forgotten?: boolean } }
  return flags.withdrawn || flags.retracted || flags.hidden || flags.erased || flags.memory?.forgotten ||
    (source && 'withdrawn' in source && source.withdrawn === true) || ids.some(id => host.model.erased.has(id)) || host.sensitiveRefs.isErased(ids)
}

export function asTurn(host: Host, event: SessionEvent, sessionId?: SessionId | string) {
  const user = event.type === 'user/message' ? event.data : undefined
  const message = event.type === 'assistant/message' ? event.data.message : user
  if (!message || user && !['user', 'kin-said', 'kin-channel'].includes(user.source.kind)) return
  const source = user?.source
  const kind: TurnKind = event.type === 'assistant/message' ? 'assistant' : source?.kind === 'kin-said' ? 'kin-said' : 'user'
  const rpcId = source?.kind === 'user' && 'rpcId' in source ? source.rpcId : undefined
  const link = host.model.messageLinks.get(message.id)
  const hidden = isHidden(host, event)
  const content = Array.isArray(message.content) ? message.content as readonly Record<string, unknown>[] : []
  const visible = message.content.filter((_, i) => !privateBlock(content[i]))
  const interrupted = event.type === 'assistant/message' && event.data.interrupted
  const text = hidden ? WITHDRAWN : publicDeltas()(source?.kind === 'kin-said' ? source.text :
    textOf({ role: kind, content: visible }), true)
  const attachments = hidden ? [] : visible.flatMap(b => b.type === 'image' || b.type === 'file' ? [b.attachment] : [])
  const renderBlock = publicDeltas()
  const blocks: TurnTextBlock[] = hidden || kind === 'kin-said' ? [] : content.flatMap((block, blockIndex) => {
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) return []
    const flags = Object.fromEntries(['hidden', 'withdrawn', 'interrupted', 'erased']
      .filter(k => block[k] === true).map(k => [k, true]))
    if (interrupted) flags.interrupted = true
    if (block.public === false) flags.public = false
    if (privateBlock(block))
      return [{ blockIndex, type: 'text' as const, text: WITHDRAWN, ...flags }]
    const rendered = renderBlock(kind === 'assistant' ? answerText(block.text) : block.text, true).trim()
    return rendered ? [{ blockIndex, type: 'text' as const, text: rendered, ...flags }] : []
  })
  const tools = hidden || kind !== 'assistant' ? [] : extractTools(content)
  if (!text && !attachments.length && !blocks.length) return
  return {
    sessionId: sessionId ?? host.conversations().app?.sessionId,
    sessionSeq: Number(event.seq), messageId: message.id,
    role: user && source?.kind !== 'kin-said' ? 'user' : 'assistant',
    kind,
    sendKey: sendKeyOf({ id: 'e' + event.seq, optimisticId: rpcId ? 'r' + rpcId : undefined }), text,
    ...(tools.length && { toolSummary: summarizeToolSteps(tools).headline }),
    blocks, tools, attachments, ...(interrupted && { interrupted: true }), ...(hidden && { hidden: true, withdrawn: true }), at: event.time, restsCount: hidden ? 0 : link?.rests?.length ?? 0,
  }
}

type Retractions = { sessionId?: string; erasedCount?: number; seqs?: Set<number> }

export async function chatHistory(host: Host, params: URLSearchParams, signal: AbortSignal, cache: Retractions = {}) {
  const sessionId = host.conversations().app?.sessionId as SessionId | undefined
  const rows: NonNullable<ReturnType<typeof asTurn>>[] = []
  const limit = Math.max(1, Math.min(200, Number(params.get('limit') ?? 40)))
  let beforeSeq = params.has('beforeSeq') ? Number(params.get('beforeSeq')) : undefined
  const since = Number(params.get('sinceSeq') ?? -1)
  if (![limit, since, beforeSeq ?? 0].every(Number.isSafeInteger) || since < -1 || (beforeSeq ?? 0) < 0) throw new BadRequestError('分页参数无效')
  const latest = params.get('latest') === '1' || !params.has('sinceSeq') && beforeSeq === undefined
  const erasedCount = host.model.erased.size
  const cached = cache.sessionId === sessionId && cache.erasedCount === erasedCount ? cache.seqs : undefined
  // Resolve old deletions once after restart or a change, without rendering old replies.
  const scanErased = since >= 0 && !latest && beforeSeq === undefined && erasedCount > 0 && !cached
  const retracted = new Set<number>(since >= 0 ? cached : undefined)
  let more = false
  const controller = host.ctx.get('sessionController')
  let throughSeq: number | undefined
  const pages: SessionEvent[][] = []
  const visible = new Map<number, (typeof rows)[number]>()
  while (controller && sessionId && beforeSeq !== 0) {
    const page = await readSessionHistory(controller, { address: { kind: 'session', sessionId }, beforeSeq, throughSeq,
      maxMessages: Math.max(limit + 1, 40) }, signal)
    throughSeq ??= page.cursor
    const events = page.records.map(record => record.event as unknown as SessionEvent)
    if (events.some(event => event.seq > since)) pages.push(events)
    const first = events[0]?.seq
    for (const event of events) {
      if (event.seq <= since) {
        if (isHidden(host, event)) retracted.add(event.seq)
        continue
      }
      const row = asTurn(host, event, sessionId)
      if (row) visible.set(event.seq, row)
      if (row?.hidden) retracted.add(row.sessionSeq)
    }
    if (!page.hasMore || first === undefined || first === beforeSeq || !scanErased && first <= since) break
    // An assistant reply at the cut may still own calls from an older page.
    if (!scanErased && (latest || since < 0) && (visible.size > limit ||
        visible.size === limit && events[0]?.type === 'user/message')) { more = true; break }
    beforeSeq = first
  }
  const pendingTools = new Map<number, TurnToolMeta[]>()
  const tracker = toolTracker(host)
  for (const events of pages.reverse()) for (const event of events) {
    if (event.seq <= since) continue
    const row = visible.get(event.seq)
    if (event.type === 'tool/result') {
      tracker.finish(event)
    } else if (event.type === 'tool/call' || event.type === 'assistant/message') {
      const turn = event.data.turn
      const pending = pendingTools.get(turn) ?? []
      if (event.type === 'assistant/message' && tracker.hide(event)) {
        pendingTools.delete(turn)
        if (row) rows.push(row)
        continue
      }
      const tools = event.type === 'tool/call'
        ? [runningTool(event.data.name, event.data.callId, event.data.arguments)]
        : row?.tools ?? extractTools(event.data.message.content as unknown as readonly Record<string, unknown>[])
      for (const tool of tools) {
        if (tracker.add(event, tool)) pending.push(tool)
      }
      if (row) {
        row.tools = pending
        pendingTools.delete(turn)
      } else if (pending.length) pendingTools.set(turn, pending)
    }
    if (row) rows.push(row)
  }
  for (const row of rows) if (row.tools.length) row.toolSummary = summarizeToolSteps(row.tools).headline
  // Rows were already filtered by sinceSeq. An explicit latest request takes the tail.
  const cursor = new URLSearchParams(params)
  if (latest) cursor.delete('sinceSeq')
  const { page, ...meta } = cursorPage(rows, cursor, row => row.sessionSeq)
  if (scanErased || since >= 0 && cached) Object.assign(cache, { sessionId, erasedCount, seqs: retracted })
  return { sessionId: sessionId ?? null, turns: page, retractedSeqs: [...retracted].sort((a, b) => a - b),
    ...meta, hasMore: more || meta.hasMore }
}

type FrameType = 'ack' | 'delta' | 'tool' | 'done' | 'error'
function replayStream(turnId: string, firstSeq: number) {
  let nextSeq = firstSeq
  const listeners = new Map<ReadableStreamDefaultController<Uint8Array>, number>()
  const lines: Uint8Array[] = []
  const encoder = new TextEncoder()
  let closed = false
  function emit(type: FrameType, text?: string, extra?: Record<string, unknown>) {
    if (closed) return
    const frame: Record<string, unknown> = { type, seq: nextSeq++, turnId, ...extra }
    if (type === 'done') {
      // Omit `text` on normal completion; older clients treat any present `text` as full replacement.
      if (typeof text === 'string' && text.length > 0) frame.text = text
    } else if (type === 'ack') {
      if (typeof text === 'string' && text.length > 0) frame.text = text
    } else if (type === 'error') {
      frame.text = text || '本轮对话已中断'
      if (!('error' in frame)) frame.error = frame.text
    } else {
      frame.text = text ?? ''
    }
    const line = encoder.encode(JSON.stringify(frame) + '\n')
    lines.push(line)
    closed = type === 'done' || type === 'error'
    for (const [listener, after] of listeners) {
      if (nextSeq - 1 > after) listener.enqueue(line)
      if (closed) listener.close()
    }
    if (closed) listeners.clear()
  }
  function response(signal: AbortSignal, afterSeq = -1) {
    let subscriber: ReadableStreamDefaultController<Uint8Array>
    function disconnect() {
      listeners.delete(subscriber)
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(c) {
        subscriber = c
        const start = Math.max(0, afterSeq + 1 - (nextSeq - lines.length))
        for (let i = start; i < lines.length; i++) c.enqueue(lines[i])
        if (closed || signal.aborted) c.close()
        else {
          listeners.set(c, afterSeq)
          signal.addEventListener('abort', () => {
            if (listeners.has(c)) c.close()
            disconnect()
          }, { once: true })
        }
      },
      cancel: disconnect,
    }), { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } })
  }
  return { emit, response, clear() {
    lines.length = 0
    if (closed) {
      closed = false
      emit('done')
    }
  } }
}

export function chatStream(host: Host) {
  const { ctx, route } = host
  const pending = new Map<string, ReturnType<typeof replayStream> & { abort(): boolean; deleted(ids: readonly string[]): void }>()
  let retractions: Retractions = {}
  host.onSessionDeleted?.(ids => {
    for (const stream of pending.values()) stream.deleted(ids)
  })
  host.onForgot(() => {
    retractions = {}
    for (const stream of pending.values()) stream.clear()
  })
  route('/api/kin/app/chat/upload', { POST: async request => {
    const params = new URL(request.url).searchParams
    const sessionId = (params.get('session') ?? params.get('sessionId')) as SessionId | null
    if (!sessionId) return Response.json({ error: '请指定会话' }, { status: 400 })
    const app = host.conversations().app
    if (sessionId !== ownerAppSession(app))
      return Response.json({ error: '会话不可用' }, { status: 403 })
    const max = 4 * 1024 * 1024
    const tooLarge = () => Response.json({ error: '附件超过 4 MiB' }, { status: 413 })
    if (Number(request.headers.get('content-length')) > max) return tooLarge()
    const reader = request.body?.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) { await reader.cancel(); return tooLarge() }
      chunks.push(value)
    }
    if (!size) return Response.json({ error: '附件内容为空' }, { status: 400 })
    const mediaType = (params.get('mime') || params.get('mimeType') || request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    const imageType = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mediaType)
    const uploads = ctx.get('fileUploads')
    if (!uploads || !(imageType ? uploads.uploadImageStream : uploads.uploadStream))
      return Response.json({ error: '附件服务不可用' }, { status: 503 })
    const input = { sessionId, name: params.get('name') || params.get('filename') || undefined, signal: request.signal,
      data: (async function* () { yield* chunks })() }
    try {
      const result = imageType ? await uploads.uploadImageStream({ ...input, mediaType }) : await uploads.uploadStream(input)
      return { receiptId: result.receiptId, ...('image' in result ? { image: result.image } : { file: result.file }), sessionId }
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'session/not-found' || code === 'session/attachment-invalid')
        return Response.json({ error: '会话或附件不可用' }, { status: 400 })
      throw error
    }
  } }, { requestBody: 'streaming' })
  route('/api/kin/app/chat/history', { GET: async request =>
    Response.json(await chatHistory(host, new URL(request.url).searchParams, request.signal, retractions), { headers: { 'Cache-Control': 'no-store' } }) })
  route('/api/kin/app/chat/abort', { POST: async request => {
    const body = (await request?.text())?.trim()
    if (body) {
      let input: unknown
      try { input = JSON.parse(body) } catch { throw new BadRequestError('请求体不是合法的 JSON') }
      const parsed = z.strictObject({ clientRequestId: z.string().trim().min(1).optional() }).safeParse(input)
      if (!parsed.success) throw new BadRequestError('请求编号无效')
      const key = parsed.data.clientRequestId
      if (key) return pending.get(key)?.abort()
        ? { ok: true, cancelled: true } : { ok: true, cancelled: false, scoped: true }
    }
    const sessionId = host.conversations().app?.sessionId as SessionId | undefined
    return { ok: true, cancelled: !!sessionId && !!ctx.get('sessionController')?.cancel({ sessionId }).accepted }
  } })
  route('/api/kin/app/chat/send', { POST: async request => {
    const input = sendInput.safeParse(await host.body(request))
    if (!input.success) throw new BadRequestError('请检查消息和附件')
    const { clientRequestId: key, text, attachments, replyToSeq, afterSeq } = input.data
    if (attachments.some(part => 'receiptId' in part) && !ownerAppSession(host.conversations().app))
      return Response.json({ error: '会话不可用' }, { status: 403 })
    const existing = pending.get(key)
    if (existing) return existing.response(request.signal, afterSeq)
    const turnAbort = new AbortController()
    let sessionId: SessionId | undefined
    let active = false, admitted = false
    const matches = ({ source }: { source: { kind: string } }) =>
      source.kind === 'user' && 'rpcId' in source && source.rpcId === key
    function queued() {
      const inbox = sessionId && ctx.get('agents')?.get(sessionId)?.inbox
      return inbox && [...inbox.nextTurn, ...inbox.nextStep].find(matches)
    }
    function removeQueued() {
      const item = queued()
      if (sessionId && item) void ctx.get('sessionController')?.updateQueue?.({
        sessionId, itemId: item.id, action: { kind: 'remove' },
      }).catch(error => host.log('移除排队消息失败：' + String(error)))
    }
    function abort() {
      if (finished) return false
      const running = active
      finish('本轮对话已中断', 'request_cancelled')
      turnAbort.abort()
      if (running && sessionId) ctx.get('sessionController')?.cancel({ sessionId })
      else removeQueued()
      return running
    }
    // A cold resume starts a fresh sequence above the phone's durable cursor.
    const tracker = toolTracker(host)
    const steps: TurnToolMeta[] = []
    const replay = replayStream(key, (afterSeq ?? -1) + 1)
    const stream = { ...replay, abort,
      clear() { tracker.clear(); steps.length = 0; replay.clear() },
      deleted(ids: readonly string[]) {
        if (sessionId && ids.includes(sessionId)) {
          stream.clear()
          finish('会话已删除', 'session_deleted')
          turnAbort.abort()
        }
      },
    }
    pending.set(key, stream)
    const dispose: (() => void)[] = []
    let finished = false, acked = false
    const ack = () => { if (!acked) stream.emit('ack'); acked = true }
    function finish(error?: string, code?: string) {
      if (finished) return
      finished = true
      active = false
      if (error) stream.emit('error', error, { code: code ?? 'chat_error' })
      else stream.emit('done', undefined, steps.length ? { toolSummary: summarizeToolSteps(steps).headline } : undefined)
      for (const off of dispose) off()
      if (error && !acked && code !== 'request_cancelled') pending.delete(key)
      else setTimeout(() => { if (pending.get(key) === stream) pending.delete(key) }, 300_000).unref()
    }
    function settle(reason: string) {
      if (reason === 'completed') finish()
      else finish('本轮对话已中断', 'turn_interrupted')
    }
    // Search backwards. Each turn/start separates an older prompt from the newer turn's outcome.
    function recover(event: SessionEvent | undefined, running: boolean) {
      if (event?.type === 'turn/end') outcome = event.data.reason.kind
      if (event?.type === 'turn/start') outcome = 'interrupted'
      if (event?.type !== 'user/message' || !matches(event.data)) return false
      if (!outcome && running) active = true
      else settle(outcome ?? 'interrupted')
      return true
    }
    let outcome: string | undefined
    async function send() {
      const app = host.conversation
        ? await host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })
        : host.conversations().app
      if (!app) throw Error('app-session-unavailable')
      if (finished) return
      sessionId = app.sessionId as SessionId
      // DSH resolves both kinds of staged receipt via the file part and binds them on admission.
      const content = attachments.map(a => 'receiptId' in a ? { type: 'file', receiptId: a.receiptId } : a) as PromptContentPart[]
      let replyId: string | undefined
      if (replyToSeq !== undefined) {
        const history = await chatHistory(host, new URLSearchParams({ beforeSeq: String(replyToSeq + 1), limit: '1' }), turnAbort.signal)
        if (finished) return
        const row = history.turns[0]
        if (row?.sessionSeq !== replyToSeq || row.text === WITHDRAWN) throw Error('reply-unavailable')
        replyId = row.messageId
        content.push({ type: 'text', text: '（回复上一条消息 ' + replyId + '）\n' })
      }
      if (text) content.push({ type: 'text', text })
      let visible = publicDeltas(), streamed = false
      dispose.push(ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return
        if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(matches)) admitted = true
        if (event.type === 'user/message' && matches(event.data)) {
          active = true
          ack()
          if (replyId) ctx.get('kin')?.linkMessage(event.data.id, { owner: true, rests: [replyId] })
        }
        if (!active) return
        if (event.type === 'tool/call') {
          const call = runningTool(event.data.name, event.data.callId, event.data.arguments)
          if (!tracker.add(event, call)) return
          steps.push(call)
          stream.emit('tool', call.name, { ...call })
        }
        if (event.type === 'tool/result') {
          const call = tracker.finish(event)
          if (call) stream.emit('tool', call.name, { ...call })
        }
        if (event.type === 'assistant/message') {
          if (tracker.hide(event)) { visible = publicDeltas(); streamed = false; return }
          const last = visible(streamed ? '' : textOf(event.data.message), true)
          if (last) stream.emit('delta', last)
          visible = publicDeltas()
          streamed = false
        }
        if (event.type === 'turn/end') settle(event.data.reason.kind)
      }))
      dispose.push(ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        if (agent.session.id !== sessionId || !matches(message)) return
        // Editing or steering a queue item also discards its previous occurrence.
        queueMicrotask(() => {
          if (!active && !queued()) finish('本轮对话已中断', 'request_cancelled')
        })
      }))
      dispose.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (active && agent.session.id === sessionId && frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
          streamed = true
          const delta = visible(frame.chunk.text)
          if (delta) stream.emit('delta', delta)
        }
      }))
      const controller = ctx.get('sessionController')
      if (!controller) throw Error('session-controller-unavailable')
      // A durable frame cursor means this request was already admitted before the relay restarted.
      if (afterSeq === undefined)
        await controller.prompt({ sessionId, requestId: key as SessionRequestId, mode: 'queue', content }, turnAbort.signal)
      if (finished) {
        if (turnAbort.signal.aborted) removeQueued()
        return
      }
      ack()
      if (active || admitted || queued()) return

      // DSH also acknowledges old request IDs without inserting another inbox item.
      // Only a message in the open turn can own the live stream.
      const agent = ctx.get('agents')?.get(sessionId)
      if (agent?.session?.eventAt) {
        for (let i = agent.session.seq - 1; i >= 0; i--) {
          if (recover(agent.session.eventAt(SessionSeq(i)), agent.status === 'running')) return
        }
        finish()
        return
      }
      // Without a live session, allow delayed admission events while checking persisted history.
      const fallback = setTimeout(() => { if (!active && !admitted) finish() }, 15_000)
      fallback.unref()
      dispose.push(() => clearTimeout(fallback))
      if (typeof controller.events !== 'function') return
      let beforeSeq: number | undefined, throughSeq: number | undefined
      while (!turnAbort.signal.aborted) {
        const page = await readSessionHistory(controller, { address: { kind: 'session', sessionId }, beforeSeq, throughSeq, maxMessages: 40 }, turnAbort.signal)
        if (finished || active || admitted || queued()) return
        throughSeq ??= page.cursor
        for (let i = page.records.length - 1; i >= 0; i--) {
          const event = page.records[i]!.event as unknown as SessionEvent
          if (recover(event, agent?.status === 'running')) return
        }
        const first = page.records[0]?.event.seq
        if (!page.hasMore || first === undefined || beforeSeq !== undefined && first >= beforeSeq) break
        beforeSeq = first
      }
    }
    void send().catch(() => finish('消息发送失败', 'send_failed'))
    return stream.response(request.signal, afterSeq)
  } })
}
