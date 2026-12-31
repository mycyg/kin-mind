import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, SessionSeq, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { BadRequestError, type Host } from '../index.js'
import { answerText } from '../model-output.js'
import { removeManagedInputsDir, type ManagedInputsDir } from './host-staging.js'
import type { HumanTarget, Orchestrator, PrivateInput } from './orchestrator.js'
import { WorkBudget } from './room.js'
import type { OpinionSelection, OpinionSource } from './swarm-contracts.js'

const id = z.string().min(1).refine(value => !!value.trim())
const position = z.number().int().nonnegative().refine(n => !Object.is(n, -0) && Number.isSafeInteger(n + 1))
const base = { sessionId: id, seq: position, messageId: id }
const selection = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('assistant'), blockIndex: position }),
  z.strictObject({ ...base, kind: z.literal('kin-said') }),
])
const action = z.object({
  action: z.enum(['start', 'list', 'status', 'approve', 'cancel', 'output', 'tell']).default('start'),
  requestId: id.optional(), sessionId: id.optional(), selection: selection.optional(), specialistId: id.optional(),
  materialIds: z.array(id).default([]), offset: position.optional(), approvalId: id.optional(), allow: z.boolean().optional(),
})
type Review = {
  requestId: string
  selection: OpinionSelection
  specialistId: string
  materialIds: string[]
  workId: string
  sources: string[]
  inputs: string[]
  state: 'running' | 'completed' | 'failed' | 'cancelled' | 'withdrawn'
  runId?: string
  reason?: string
  directory?: ManagedInputsDir
  followup?: UserMessage & { source: OpinionSource }
  delivered?: boolean
  claimed?: number
  rejected?: boolean
}
type Approval = { approvalId: string; target: HumanTarget; resolve(allow: boolean): void }
const scope = (r: Review) => ({ sessionId: r.selection.sessionId, requestId: r.requestId })
const conflict = (message: string): never => { throw Object.assign(new Error(message), { status: 409 }) }
const gone = () => Object.assign(new Error('原消息已撤回或不在当前对话中'), { status: 410 })
const unique = (ids: string[]) => [...new Set(ids)]
const CLAUDE_BINARY_EXT = /\.(?:pdf|docx|xlsx|pptx|zip|png|jpe?g|webp|gif)$/i
function isBinaryAttachment(name: string, bytes: Uint8Array): boolean {
  if (CLAUDE_BINARY_EXT.test(name)) return true
  const limit = Math.min(bytes.length, 8192)
  for (let i = 0; i < limit; i++) if (bytes[i] === 0) return true
  return false
}
function claudeFailureReason(detail?: string): string | undefined {
  if (!detail) return undefined
  if (detail.includes('claude-binary-attachment-unsupported'))
    return 'Claude 席位暂不支持直接复核图片或二进制附件，请去掉附件或改选 DeepSeek / Codex / AGY 复核'
  if (detail.includes('claude-cn-desensitization-required'))
    return '内容含敏感线索且未能自动脱敏，请改选 DeepSeek / Codex / AGY 复核'
  return undefined
}

/** Each review owns one dispatch in the steward's existing pool. The stored row never contains an expanded answer. */
export function secondOpinion(host: Host, orch: Orchestrator) {
  const { ctx, sensitiveRefs: refs, model } = host
  const file = 'second-opinions.json'
  const records = new Map(host.load<Review[]>(file, []).map(r => [r.requestId, r]))
  const save = () => host.save(file, [...records.values()])
  const jobs = new Map<Review, AbortController>()
  const approvals = new Map<Review, Approval>()
  const telling = new Map<Review, Promise<unknown>>()
  const closed = new WeakSet<Agent>()
  const live = (r: Review) => records.get(r.requestId) === r && r.state !== 'withdrawn'
    && !r.sources.some(key => model.erased.has(key)) && !refs.isErased(r.sources)
  const app = (sessionId: string) => {
    const original = host.conversations().app
    if (!original || original.channel !== 'app' || original.sessionId !== sessionId) throw gone()
  }
  const current = (agent: Agent) => {
    const agents = ctx.get('agents')
    return !closed.has(agent) && (!agents || agents.get(agent.session.id) === agent)
  }
  const visible = (agent: Agent, s: OpinionSelection) => {
    const { session } = agent
    return session.id === s.sessionId && session.isOwnSeq(SessionSeq(s.seq)) && session.surface.nodes.includes(SessionSeq(s.seq))
  }
  async function select(s: OpinionSelection) {
    app(s.sessionId)
    const resolved = await ctx.get('sessionController')!.resolveAgent(SessionId(s.sessionId))
    if (!('agent' in resolved)) throw new Error('暂时打不开原会话')
    const { agent } = resolved
    const { session } = agent
    const { seq } = s
    for (;;) {
      const revision = session.surface.contentGeneration
      if (seq >= Number(session.seq)) throw gone()
      const events = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
      app(s.sessionId)
      if (!current(agent)) return conflict('会话已重新打开，请刷新')
      if (revision !== session.surface.contentGeneration) continue
      const event = events[0]
      if (events.length !== 1 || Number(event.seq) !== seq || !visible(agent, s)) throw gone()
      const sources = [s.messageId]
      const inputs: string[] = []
      let text = ''
      if (s.kind === 'assistant' && event.type === 'assistant/message' && !event.data.interrupted
        && event.data.message.id === s.messageId) {
        const block = event.data.message.content[s.blockIndex]
        if (block?.type !== 'text') throw new BadRequestError('请选择一段已经发出的文字')
        text = answerText(block.text).trim()
        const observation = `${s.sessionId}:${seq}`
        let link = model.messageLinks.get(s.messageId)
        if (!link?.rests) {
          // Old logs predate the per-request index. Recover only the inputs of this turn.
          const history = await session.readEvents(SessionLogOffset(0), SessionLogOffset(seq))
          if (revision !== session.surface.contentGeneration) continue
          const nodes = new Set(session.surface.nodes)
          const rests = new Set<string>()
          for (const previous of history.slice(history.findLastIndex(e => e.type === 'turn/start') + 1)) {
            if (!nodes.has(previous.seq) || !session.isOwnSeq(previous.seq)) continue
            const message = previous.type === 'user/message' ? previous.data
              : previous.type === 'tool/result' || previous.type === 'assistant/message' ? previous.data.message : undefined
            if (!message) continue
            if (message.source?.kind === 'user') {
              inputs.push(message.id)
              if (!model.messageLinks.has(message.id)) model.messageLinks.set(message.id, { owner: true })
            }
            for (const key of model.messageSources(message)) rests.add(key)
          }
          ctx.kin.linkMessage(s.messageId, { observation, rests: [...rests] })
          link = model.messageLinks.get(s.messageId)
        }
        sources.push(observation, ...link?.rests ?? [])
        if (link?.sourceId) sources.push(link.sourceId)
      } else if (s.kind === 'kin-said' && event.type === 'user/message' && event.data.id === s.messageId
        && event.data.source.kind === 'kin-said') {
        text = event.data.source.text.trim()
        const link = model.messageLinks.get(s.messageId)
        if (!link?.observation) ctx.kin.linkMessage(s.messageId, { observation: event.data.source.id })
        sources.push(event.data.source.id, ...link?.rests ?? [])
      } else throw gone()
      if (!text) throw new BadRequestError('这条消息没有可复核的文字')
      for (const key of sources) if (model.messageLinks.get(key)?.owner) inputs.push(key)
      const hydrated = refs.resolveText(text)
      if (hydrated.hadErased) throw gone()
      sources.push(...hydrated.hydratedSourceIds)
      return { agent, revision, text, sources, inputs }
    }
  }

  // Material ids refer only to immutable DSH attachments on the original app surface.
  async function materials(agent: Agent, r: Review, signal: AbortSignal) {
    const files: PrivateInput['materials']['files'] = []
    let hasImage = false
    if (!r.materialIds.length) return { files, hasImage }
    const events = await agent.session.readEvents()
    const nodes = new Set(agent.session.surface.nodes)
    const store = ctx.get('attachments')
    for (const key of r.materialIds) {
      const event = events.findLast(e => nodes.has(e.seq) && agent.session.isOwnSeq(e.seq) && e.type === 'user/message'
        && e.data.source.kind === 'user' && e.data.content.some(b => (b.type === 'image' || b.type === 'file') && b.attachment.attachmentId === key))
      if (!store || event?.type !== 'user/message') throw new BadRequestError('所选附件不可用')
      const index = event.data.content.findIndex(b => (b.type === 'image' || b.type === 'file') && b.attachment.attachmentId === key)
      const block = event.data.content[index]
      if (block.type !== 'file' && block.type !== 'image') throw new BadRequestError('所选附件不可用')
      if (block.type === 'image') hasImage = true
      const ref = block.attachment
      const label = block.type === 'image' ? 'image.' + block.attachment.mediaType.split('/')[1] : block.attachment.name
      const name = (files.length + 1) + '-' + label.replace(/[\\/\x00-\x1f]/g, '_')
      const chunks: Uint8Array[] = []
      if (block.type === 'image') chunks.push((await store.readImage(block.attachment, signal)).data)
      else for await (const chunk of store.readFileStream(block.attachment, signal)) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      if (bytes.length !== ref.bytes) throw new BadRequestError('附件读取不完整')
      const fileIndex = event.data.content.slice(0, index).filter(b => b.type === 'image' || b.type === 'file').length
      r.sources.push(event.data.id, event.data.id + ':file:' + fileIndex)
      r.inputs.push(event.data.id)
      files.push({ bytes, entry: { name, bytes: ref.bytes, sha256: ref.attachmentId,
        revision: Number(event.seq) + 1, stagedAt: new Date(event.time).toISOString() } })
    }
    return { files, hasImage }
  }

  function approve(r: Review, target: HumanTarget, signal: AbortSignal) {
    if (!live(r) || signal.aborted || r.state !== 'running') return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      const cancel = () => settle(false)
      const settle = (allow: boolean) => {
        signal.removeEventListener('abort', cancel)
        approvals.delete(r)
        resolve(allow)
      }
      approvals.set(r, { approvalId: randomUUID(), target, resolve: settle })
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  const queued = (agent: Agent, msg: UserMessage) =>
    [...agent.inbox.nextTurn, ...agent.inbox.nextStep].filter(m => m.id === msg.id)
  const removeQueued = (r: Review) => {
    const agent = ctx.get('agents')?.get(SessionId(r.selection.sessionId))
    if (agent && r.followup && queued(agent, r.followup).length) agent.inbox.remove(r.followup.id)
  }
  function withdraw(r: Review) {
    r.state = 'withdrawn'
    approvals.get(r)?.resolve(false)
    jobs.get(r)?.abort(Error('source-erased'))
    wake.get(r)?.()
    removeQueued(r)
    delete r.followup
    delete r.delivered
    delete r.reason
    save()
    if (r.runId) orch.outputs.removeRun(r.runId, scope(r))
    refs.purgeBySources([r.workId])
  }
  async function validate(r: Review) {
    if (!live(r)) throw gone()
    try {
      for (;;) {
        const selected = await select(r.selection)
        await ctx.kin.verifySources(unique([...r.sources, ...selected.sources]), r.inputs)
        if (!live(r)) throw gone()
        app(r.selection.sessionId)
        if (!current(selected.agent)) return conflict('会话已重新打开，请刷新')
        if (selected.revision !== selected.agent.session.surface.contentGeneration) continue
        if (!visible(selected.agent, r.selection)) throw gone()
        const sourceId = model.messageLinks.get(r.selection.messageId)?.sourceId
        if (sourceId) selected.sources.push(sourceId)
        const known = new Set(r.sources)
        const extra = unique(selected.sources).filter(key => !known.has(key))
        if (extra.length) { r.sources.push(...extra); save() }
        return selected
      }
    } catch (error) {
      if ((error as { status?: number }).status === 410 && r.state !== 'withdrawn') withdraw(r)
      throw error
    }
  }
  async function run(r: Review, prompt: string, files: PrivateInput['materials']['files'], controller: AbortController) {
    const isCurrent = () => live(r) && r.state === 'running' && !controller.signal.aborted
    try {
      const result = await orch.runPrivate({ kind: 'opinion', requestId: r.requestId }, {
        workId: r.workId, generation: 1, specialistId: r.specialistId, signal: controller.signal, isCurrent,
        budget: new WorkBudget(join(host.file('swarm-state'), 'opinions', r.workId), orch.config()),
        materials: { revision: 1, files, sourceIds: r.sources }, prompt,
        approve: (target, signal) => approve(r, target, signal),
        onManagedDir(dir) { r.directory = dir; save() },
      })
      if (!isCurrent()) return
      await validate(r)
      if (!isCurrent()) return
      r.runId = result.runId
      if (result.health !== 'completed' || !(result.response || result.resultRef)) {
        r.state = 'failed'
        r.reason = claudeFailureReason(result.stderr) ?? result.health
      } else {
        r.sources = unique([...r.sources, result.runId, ...refs.sourceIdsIn(result.resultRef ?? result.response)])
        save()
        orch.outputs.writeRunOutput({ scope: scope(r), runId: result.runId, text: result.response,
          resultRef: result.resultRef, sourceIds: r.sources })
        r.state = 'completed'
      }
    } catch (error) {
      if (isCurrent()) {
        const detail = error instanceof Error ? error.message : String(error)
        r.state = 'failed'
        r.reason = claudeFailureReason(detail) ?? '复核未完成'
        host.log('second opinion ' + String(error))
      }
    } finally {
      jobs.delete(r)
      approvals.get(r)?.resolve(false)
      if (r.directory) { removeManagedInputsDir(r.directory); delete r.directory }
      save()
    }
  }
  function page(r: Review, offset = 0) {
    if (r.state !== 'completed' || !r.runId || !live(r)) return conflict('复核结果不可用')
    try { return orch.outputs.readRunOutput({ scope: scope(r), runId: r.runId, offset }) }
    catch (error) {
      if (error instanceof RangeError) throw new BadRequestError(error.message)
      throw error
    }
  }
  function status(r: Review) {
    const output = r.state === 'completed' ? page(r) : undefined
    const approval = approvals.get(r)
    const snapshot = approval?.target.snapshot
    return { requestId: r.requestId, selection: r.selection, specialistId: r.specialistId,
      state: r.state, runId: r.runId, reason: r.reason, delivered: !!r.delivered,
      ...(output && { summary: output.text, codePoints: output.codePoints, truncated: output.nextOffset !== undefined }),
      ...(approval && { approval: { approvalId: approval.approvalId, role: approval.target.role,
        backend: snapshot?.backend, model: snapshot?.model, approvalMode: snapshot?.approvalMode } }) }
  }

  const moving = new Set<string>()
  const pending = (message: UserMessage) => {
    if (message.source.kind !== 'second-opinion-followup') return
    const r = records.get(message.source.requestId)
    return r && r.followup?.id === message.id && !r.delivered ? r : undefined
  }
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const r = pending(message)
    if (r && current(agent) && r.selection.sessionId === agent.session.id) { r.claimed = turn; save() }
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const r = pending(message)
    if (r && !moving.has(message.id) && current(agent) && r.selection.sessionId === agent.session.id) {
      r.rejected = true
      save()
    }
  })
  const wake = new Map<Review, () => void>()
  ctx.on('agent/disposed', ({ agent }) => {
    closed.add(agent)
    for (const [r, notify] of wake) if (r.selection.sessionId === agent.session.id) notify()
  })
  ctx.on('agent/created', ({ agent }) => {
    for (const msg of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
      if (msg.source.kind !== 'second-opinion-followup') continue
      const r = records.get(msg.source.requestId)
      if (r && !live(r) && agent.session.id === r.selection.sessionId) agent.inbox.remove(msg.id)
    }
    return undefined
  })
  ctx.on('session/event', (session, event) => {
    if (!session.isOwnSeq(event.seq)) return
    const agent = ctx.get('agents')?.get(session.id)
    if (agent && agent.session !== session) return
    if (event.type === 'user/message') {
      const r = pending(event.data)
      if (r && r.selection.sessionId === session.id) {
        delete r.claimed
        wake.get(r)?.()
      }
    }
    if (event.type === 'turn/end' && agent) {
      // Failed pre-step claims may have returned to nextTurn already. Never let that drive a second attempt.
      for (const r of telling.keys()) {
        if (r.selection.sessionId !== session.id || r.claimed !== event.data.turn || !r.followup) continue
        delete r.claimed
        if (event.data.reason.kind !== 'interrupted') {
          r.rejected = true
          removeQueued(r)
        }
        save()
        wake.get(r)?.()
      }
    }
    if (isReplacementSurfaceEvent(event) || (event.type === 'compaction/end' && !event.data.error)) {
      for (const r of records.values()) {
        if (r.selection.sessionId === session.id && live(r) && !session.surface.nodes.includes(SessionSeq(r.selection.seq)))
          withdraw(r)
      }
    }
  })

  async function deliver(r: Review) {
    const { agent, text } = await validate(r)
    const { session } = agent
    const source: OpinionSource = { kind: 'second-opinion-followup', requestId: r.requestId, messageId: r.selection.messageId }
    if (!r.followup) {
      let body = '', offset: number | undefined = 0
      do {
        const part = page(r, offset)
        body += part.text
        offset = part.nextOffset
      } while (offset !== undefined)
      const ref = refs.put('以下是对你先前回复的复核材料，供你参考。\n原文引用\n' + text + '\n复核意见\n' + body,
        r.sources, 'opinion-followup', { sensitiveSourceIds: r.sources.filter(key => refs.isSensitive([key])) })
      r.followup = createUserMessage({ source, content: [{ type: 'text', text: ref }] })
    }
    const msg = r.followup
    const block = msg.content[0]
    const record = block?.type === 'text' && refs.get(block.text)
    if (!isDeepStrictEqual(msg.source, source) || msg.content.length !== 1 || !record
      || !record.sourceIds.includes(r.workId) || !record.sourceIds.includes(source.messageId)) return conflict('原复核引用不可用')
    if (!r.delivered) save()
    const same = (m: UserMessage) => isDeepStrictEqual(m.source, msg.source) && isDeepStrictEqual(m.content, msg.content)
    const guard = () => {
      app(r.selection.sessionId)
      if (!current(agent)) return conflict('会话已重新打开，请刷新')
      if (!live(r) || !visible(agent, r.selection) || r.followup !== msg) throw gone()
    }
    let posted = false, retries = 0, wakes = 0
    for (;;) {
      guard()
      const end = session.seq
      const flushed = await ctx.get('sessions')!.flush(session)
      const events = await session.readEvents(SessionLogOffset(r.selection.seq + 1), end)
      guard()
      const found = events.flatMap(e => e.type === 'user/message' && session.isOwnSeq(e.seq) &&
        (e.data.id === msg.id || (e.data.source.kind === 'second-opinion-followup' && e.data.source.requestId === r.requestId))
        ? [e.data] : [])
      if (found.length > 1 || found.some(m => m.id !== msg.id || !same(m))) return conflict('跟进消息回执不一致')
      if (!flushed) return conflict('还无法确认消息是否已写入，请稍后再查')
      if (found.length) {
        r.delivered = true
        delete r.claimed
        save()
        return { requestId: r.requestId, delivered: true, messageId: msg.id }
      }
      if (session.seq !== end) continue
      if (r.delivered || r.rejected) return conflict('没有找到有效的跟进回执')
      const queue = queued(agent, msg)
      if (queue.length > 1 || queue.some(m => !same(m))) return conflict('待送消息内容不一致')
      if (r.claimed !== undefined && events.some(e => e.type === 'turn/end' && e.data.turn === r.claimed
        && session.isOwnSeq(e.seq) && e.data.reason.kind === 'interrupted')) delete r.claimed
      if ((posted || queue.length || r.claimed !== undefined) && agent.status === 'running') {
        const notice = new Promise<void>(resolve => wake.set(r, resolve))
        try { await Promise.race([agent.whenIdle(), notice]) } finally { wake.delete(r) }
        continue
      }
      if (r.claimed !== undefined) {
        if (queue.length) agent.inbox.remove(msg.id)
        r.rejected = true
        save()
        return conflict('跟进消息未被会话接收')
      }
      if (queue.length || posted) {
        const delay = queue.length ? (wakes++ < 3 ? 300 : undefined) : [300, 1000, 3000, 3000, 3000][retries++]
        if (delay === undefined) return conflict('跟进消息尚未送达')
        await wait(delay)
        await agent.whenIdle()
        guard()
        if (session.seq !== end || r.claimed !== undefined || r.rejected || agent.status === 'running') continue
        if (queue.length) {
          moving.add(msg.id)
          try { if (!agent.inbox.remove(msg.id)) continue } finally { moving.delete(msg.id) }
        }
      }
      guard()
      posted = true
      if (agent.status === 'running') agent.steer(msg)
      else agent.followup(msg)
    }
  }
  function tell(r: Review) {
    let promise = telling.get(r)
    if (!promise) {
      promise = deliver(r).finally(() => telling.delete(r))
      telling.set(r, promise)
    }
    return promise
  }
  async function invalidate(ids: readonly string[], sessions?: readonly string[]) {
    const erased = new Set(ids)
    const affected = [...records.values()].filter(r => sessions?.includes(r.selection.sessionId) || r.sources.some(key => erased.has(key)) ||
      r.inputs.some(key => erased.has(key)) || erased.has(r.selection.messageId))
    const results = await Promise.allSettled(affected.map(async r => {
      withdraw(r)
      await orch.drain({ workId: r.workId, generation: 1 }, 'source-erased')
      if (r.directory) { removeManagedInputsDir(r.directory); delete r.directory; save() }
    }))
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, '复核结果清理失败')
  }
  const off = host.onForgot(invalidate)
  const offDeleted = host.onSessionDeleted?.(ids => invalidate([], ids))
  ctx.effect(() => () => {
    off()
    offDeleted?.()
    for (const controller of jobs.values()) controller.abort(Error('work-stopped'))
    for (const notify of wake.values()) notify()
  }, 'kin second opinions')

  const restored = [...records.values()]
  for (const r of restored) {
    if (r.state === 'running') {
      if (r.runId) orch.outputs.removeRun(r.runId, scope(r))
      r.state = 'failed'
      r.reason = '复核已中断'
    }
    if (r.directory) { removeManagedInputsDir(r.directory); delete r.directory }
  }
  if (records.size) save()
  void host.ready.then(() => host.swarmRecoveryReady()).then(async () => {
    for (const r of restored) {
      if (!live(r)) continue
      try {
        if (r.followup && !r.delivered && !r.rejected) await tell(r)
        else await validate(r)
      } catch (error) { host.log('opinion recovery ' + String(error)) }
    }
  }).catch(error => host.log('opinion recovery ' + String(error)))

  host.route('/api/kin/chat/second-opinion', {
    POST: async request => {
      await host.swarmRecoveryReady()
      const parsed = action.safeParse(await host.body(request))
      if (!parsed.success) throw new BadRequestError('复核参数无效')
      const { action: op, requestId, sessionId, selection: s, specialistId, materialIds, offset, approvalId, allow } = parsed.data
      if (op === 'list') {
        if (!sessionId || !s || sessionId !== s.sessionId) throw new BadRequestError('请指定原会话和气泡')
        app(sessionId)
        const requests = []
        for (const r of records.values()) {
          if (!live(r) || !isDeepStrictEqual(s, r.selection)) continue
          try { await validate(r); requests.push(status(r)) }
          catch (error) { if ((error as { status?: number }).status !== 410) throw error }
        }
        return { requests }
      }
      if (!requestId) throw new BadRequestError('缺少复核请求号')
      if (op === 'start') {
        if (!s || !specialistId || (sessionId && s.sessionId !== sessionId) || new Set(materialIds).size !== materialIds.length)
          throw new BadRequestError('请指定气泡、专家和有效材料')
        const replay = async (old: Review) => {
          if (old.specialistId !== specialistId || !isDeepStrictEqual(old.selection, s) ||
            !isDeepStrictEqual(old.materialIds, materialIds)) return conflict('请求号已用于另一次复核')
          await validate(old)
          return { requestId, state: old.state }
        }
        const existing = records.get(requestId)
        if (existing) return replay(existing)
        const selected = await select(s)
        const workId = 'opinion-' + randomUUID()
        const r: Review = { requestId, selection: s, specialistId, materialIds, workId, state: 'running',
          sources: [workId, ...selected.sources], inputs: selected.inputs }
        const controller = new AbortController()
        const { files, hasImage } = await materials(selected.agent, r, controller.signal)
        r.sources = unique(r.sources)
        r.inputs = unique(r.inputs)
        await ctx.kin.verifySources(r.sources, r.inputs)
        const prior = records.get(requestId)
        if (prior) return replay(prior)
        app(s.sessionId)
        if (!current(selected.agent) || !visible(selected.agent, s) || refs.isErased(r.sources) ||
          r.sources.some(key => model.erased.has(key))) throw gone()
        if (selected.revision !== selected.agent.session.surface.contentGeneration) {
          const refreshed = await select(s)
          if (refreshed.agent !== selected.agent || refreshed.text !== selected.text || files.length)
            return conflict('对话已更新，请重新选取')
          const concurrent = records.get(requestId)
          if (concurrent) return replay(concurrent)
          if (refs.isErased(r.sources)) throw gone()
        }
        const sourceId = model.messageLinks.get(s.messageId)?.sourceId
        if (sourceId && !r.sources.includes(sourceId)) r.sources.push(sourceId)
        const specialist = orch.config().swarmEnabled
          ? orch.eligibleSpecialists({}).find(p => p.id === specialistId)
          : undefined
        if (!specialist)
          return conflict('这位专家当前不可用')
        if (specialist.backend === 'claude-cli' && (hasImage || files.some(f => isBinaryAttachment(f.entry.name, f.bytes))))
          throw new BadRequestError('Claude 席位暂不支持直接复核图片或二进制附件（避免泄露敏感资料），请去掉附件或改选 DeepSeek / Codex / AGY。')
        records.set(requestId, r)
        try { save() } catch (error) { records.delete(requestId); throw error }
        jobs.set(r, controller)
        void run(r, selected.text, files, controller).catch(error => host.log('opinion cleanup ' + String(error)))
        return { requestId, state: r.state }
      }
      const r = records.get(requestId)
      if (!r || !sessionId || r.selection.sessionId !== sessionId) throw gone()
      if (op === 'tell') return tell(r)
      await validate(r)
      if (op === 'output') return page(r, offset)
      if (op === 'cancel' && r.state === 'running') {
        r.state = 'cancelled'
        approvals.get(r)?.resolve(false)
        jobs.get(r)?.abort(Error('user-stopped'))
        save()
      }
      if (op === 'approve') {
        const approval = approvals.get(r)
        if (!approval || approvalId !== approval.approvalId || typeof allow !== 'boolean') return conflict('审批已失效')
        approval.resolve(allow)
      }
      return status(r)
    },
  })
  const valid = () => [...records.values()].filter(r => r.state !== 'withdrawn')
  return { invalidate, trackedSources: () => valid().flatMap(r => r.sources), ownerInputIds: () => valid().flatMap(r => r.inputs) }
}
