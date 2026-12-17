/**
 * Her own tools in her conversations (preset half of talk/, applied from preset.ts, so KIN sessions only):
 * Core's plan tools, holding a reply back, notes to herself and a change to who she is; and what a
 * reply costs her (Core counts it toward her energy when the owner has that on).
 */
import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SensitiveRefStore } from '../sensitive-refs.js'
import { toolNoteId } from '../reply-context.js'
import type {} from '../index.js'
import { checkedTool } from '../tool-arguments.js'
import { localTimes } from '../render.js'
import { heard, lastTurn, textOf } from '../turn.js'
import type {} from './index.js'

export const name = 'kin-talk'
export const inject = ['kin', 'kinTalk', 'tools']

/** Each of her tools answers her in a few words. */
const text = { schema: { type: 'string' } as const, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }

const TOP_SOURCE_FIELD: Record<string, { field: string; array?: true }> = {
  report_private_moment: { field: 'input_id' },
  correct_memory: { field: 'evidence_id' },
  mark_memorable: { field: 'evidence_ids', array: true },
}
const REQUEST_EVIDENCE_TOOLS = new Set([
  'manage_autonomous_plan', 'manage_desire', 'manage_concern', 'update_conversation_habits', 'set_memory_quiet',
])
const PLACEHOLDER_SOURCE = /^(?:current|this|now|本轮|当前|当前消息)$/i

function stripRequired(node: Record<string, unknown>, field: string) {
  if (Array.isArray(node.required)) node.required = node.required.filter((item) => item !== field)
}

/** Allow omitting current-turn source IDs in DSH chat tool schemas so the host fills them automatically. */
export function prepareCoreToolSchema(toolName: string, inputSchema: Record<string, unknown>): Record<string, unknown> {
  const top = TOP_SOURCE_FIELD[toolName]
  const nested = REQUEST_EVIDENCE_TOOLS.has(toolName)
  if (!top && !nested) return inputSchema
  const copy = structuredClone(inputSchema)
  if (top) stripRequired(copy, top.field)
  if (nested) {
    const req = (copy.properties as Record<string, unknown> | undefined)?.request
    if (req && typeof req === 'object') stripRequired(req as Record<string, unknown>, 'evidence_ids')
    const defs = copy.$defs
    if (defs && typeof defs === 'object') {
      for (const def of Object.values(defs as Record<string, unknown>)) {
        if (def && typeof def === 'object') stripRequired(def as Record<string, unknown>, 'evidence_ids')
      }
    }
  }
  return copy
}

const isMissingSource = (value: unknown) => typeof value !== 'string' || !value.trim() || PLACEHOLDER_SOURCE.test(value.trim())

/** Fill omitted/blank current-turn source IDs before validation so chat turns need not print raw `src_...` hashes. */
export function fillCurrentSource(toolName: string, args: unknown, currentSource?: string): unknown {
  if (!currentSource || !args || typeof args !== 'object' || Array.isArray(args)) return args
  const record = args as Record<string, unknown>
  const top = TOP_SOURCE_FIELD[toolName]
  if (top) {
    if (top.array) {
      const existing = Array.isArray(record[top.field]) ? (record[top.field] as unknown[]).filter((v) => !isMissingSource(v)) : []
      if (!existing.length) return { ...record, [top.field]: [currentSource] }
    } else if (isMissingSource(record[top.field])) {
      return { ...record, [top.field]: currentSource }
    }
  }
  if (REQUEST_EVIDENCE_TOOLS.has(toolName) && record.request && typeof record.request === 'object' && !Array.isArray(record.request)) {
    const req = record.request as Record<string, unknown>
    const existing = Array.isArray(req.evidence_ids) ? req.evidence_ids.filter((v) => !isMissingSource(v)) : []
    if (!existing.length) return { ...record, request: { ...req, evidence_ids: [currentSource] } }
  }
  return args
}

// Each later note, delivery or nested result can have different evidence from its parent.
function protectResult(text: string, store: SensitiveRefStore, fallback: string[]): string {
  const provenance = new Set(['source_ids', 'rests_on', 'evidence_ids', 'input_source_ids', 'source_id'])
  function walk(value: unknown, inherited: string[]): unknown {
    if (Array.isArray(value)) return value.map(item => walk(item, inherited))
    if (!value || typeof value !== 'object') {
      return typeof value === 'string' && value && store.isSensitive(inherited)
        ? store.put(value, inherited, 'chat-tool') : value
    }
    const entries = Object.entries(value)
    const own = entries.flatMap(([key, data]) => provenance.has(key)
      ? (Array.isArray(data) ? data : [data]).filter((id): id is string => typeof id === 'string' && !!id) : [])
    const sources = own.length ? [...new Set(own)] : inherited
    return Object.fromEntries(entries.map(([key, data]) => [key,
      provenance.has(key) || /^(?:id|.*_id|at|state|channel|kind|type|basis|visibility)$/.test(key)
        ? data : walk(data, sources)]))
  }
  let result: unknown
  try { result = JSON.parse(text) } catch {
    return store.isSensitive(fallback) ? store.put(text, fallback, 'chat-tool') : text
  }
  return JSON.stringify(walk(result, fallback))
}

export async function apply(ctx: Context) {
  const { kin, kinTalk } = ctx
  const warn = (what: string) => (error: Error) => ctx.logger('kin').warn('%s: %s', what, error.message)
  // Core runs each call in the conversation's own view (contact/): what is the owner's alone stays in the owner's conversations.
  const viewOf = (session = '') => {
    const { channel: _channel, ...scope } = kin.scopeOf(session)
    return scope
  }

  // Core's own tools, as Core declares them, through DSH's MCP tool bridge; her resident mind runs each call.
  // If Core was unreachable at preset mount, retry before turns once kinTalk.tools recovers.
  const registeredCoreTools = new Set<string>()
  const ensureCoreTools = async () => {
    for (const tool of await kinTalk.tools) {
      if (registeredCoreTools.has(tool.name)) continue
      registeredCoreTools.add(tool.name)
      const inputSchema = prepareCoreToolSchema(tool.name, tool.inputSchema)
      const validated = checkedTool(createMcpToolDefinition(ctx, {
        name: tool.name, rawName: tool.name, description: tool.description, inputSchema,
        // Core answers as an MCP server does: the result as text, or what was wrong with the call. Its times come
        // with their local stamps, as her recall shows them.
        call: async (args, execution) => {
          const answer = await kin.mind.call('chat-tool', { name: tool.name, arguments: args, ...viewOf(execution.agent?.session.id) })
          for (const block of answer.content ?? []) {
            if (block.type !== 'text') continue
            const text = localTimes(block.text)
            block.text = kin.sensitiveRefs ? protectResult(text, kin.sensitiveRefs,
              block.source_ids ?? answer.source_ids ?? []) : text
          }
          return answer
        },
      }))
      ctx.tools.register({
        ...validated,
        execute: (args, execution) => {
          const session = execution.agent?.session.id ?? ''
          const fallback = kin.lastSources.get(session) ?? kin.replyTargets.get(session)?.inputId
          return validated.execute(fillCurrentSource(tool.name, args, fallback), execution)
        },
      })
    }
  }
  await ensureCoreTools()
  ctx.on('agent/pre-step', async (_payload, next) => {
    if (!registeredCoreTools.size) await ensureCoreTools()
    return next()
  }, { prepend: true })

  // Messages she chose to answer together with whatever is said next, with why, by conversation: this preset
  // serves all of her sessions, and what waits in one is not another's to take.
  const merging = new Map<string, { id: string; reason: string }[]>()

  // Whether, and when, to answer what was just said is hers: Core keeps the choice (habits.py) and says
  // whether the owner has left it to her. A reply held back ends her turn without words.
  ctx.tools.register(defineTool({
    name: 'kin_reply',
    description: '想晚点再回、等下一句一起回，或明确记下这次不回时用（想直接已读不回也可以不调它，直接交 action:"silent"）。'
      + 'silent：不回；later：晚点再回，到时候会叫你接着回；merge：先不回，等对方下一句一起回。用它之前别先说话。',
    parameters: {
      choice: { type: 'string', enum: ['silent', 'later', 'merge'], required: true },
      reason: { type: 'string', required: true, description: '一句话，为什么' },
      minutes: { type: 'integer', description: 'later：多少分钟后再回' },
    },
    output: text,
    async execute({ choice, reason, minutes }, exec) {
      const session = exec.agent!.session
      const inputs = heard(exec.agent!)
      const input = inputs.at(-1)
      if (!input) {
        exec.concludeTurn()
        return '好。'
      }
      if (choice === 'merge') {
        merging.set(session.id, [...(merging.get(session.id) ?? []), ...inputs.map(({ id }) => ({ id, reason }))])
        exec.concludeTurn()
        return '好，等下一句。'
      }
      const action = choice === 'later' ? 'defer' : 'silent'
      const view = viewOf(session.id)
      const answer = await kin.mind.call('reply-choice', {
        input_id: input.id, action, reason, ...(choice === 'later' && minutes ? { retry_after_seconds: minutes * 60 } : {}), ...view,
      }).catch((error: Error) => ({ refused: error.message }))
      if ('refused' in answer) return `没能这样做（${answer.refused}），这条还是回吧。`
      // Persist the held reply BEFORE merging earlier inputs so a partial merge failure never orphans Core's defer desire.
      if (action === 'defer') {
        kinTalk.hold({
          inputId: input.id, sessionId: session.id, text: input.text, sourceId: answer.source_id, desireId: answer.desire_id,
          reason, at: answer.at, due: answer.retry_at,
        })
      }
      // Several messages in this turn: best-effort merge earlier ones with the last.
      for (const { id } of inputs.slice(0, -1)) {
        await kin.mind.call('reply-choice', { input_id: id, action: 'merged', merged_into: input.id, reason, ...view })
          .catch(warn('merged input reply-choice skipped'))
      }
      exec.concludeTurn()
      return action === 'defer' ? '好，晚点再回。' : '好，这次不回。'
    },
  }))

  // Notes to herself (Core's private notes): never sent, recalled later with the rest of what she remembers.
  ctx.tools.register(defineTool({
    name: 'kin_note',
    description: '心里记一笔私密札记：用第一人称自然写出此刻的心情、想念、猜想或没说出口的话，只有你自己留着，不会发出去。这里只记真情实感，不要写回复打算、工具安排或思考步骤；公开回复的 private_note 也能留札记，别同一件事记两遍，没话想记就不用调用。',
    parameters: { text: { type: 'string', required: true, description: '第一人称的心情札记，自然口语就好，最多 4000 字' } },
    output: text,
    async execute(args, exec) {
      const sessionId = exec.agent?.session.id ?? ''
      const input = exec.agent ? heard(exec.agent).at(-1) : undefined
      const stepId = kin.replyTargets.get(sessionId)?.id ?? `note:${sessionId || 'unknown'}`
      const note = kin.sensitiveRefs?.resolveText(args.text)
      if (note?.hadErased) throw new Error('札记来源已撤回')
      const sources = new Set([...(kin.replyTargets.get(sessionId)?.sourceIds ?? []),
        ...(kin.sensitiveSourceIds?.get(sessionId) ?? []), ...(note?.hydratedSourceIds ?? [])])
      await kin.mind.call('private-note-save', {
        id: toolNoteId(stepId, exec.callId), group_id: input?.id ?? exec.callId, ...(input ? { input_id: input.id } : {}),
        text: note?.text ?? args.text, ...(sources.size ? { source_ids: [...sources] } : {}), session: sessionId, ...viewOf(sessionId),
      })
      return '记下了。'
    },
  }))

  // Her own changes apply immediately, through the same save as the settings page.
  ctx.tools.register(defineTool({
    name: 'kin_persona',
    description: '想微调或补充自己的人设时用：如果只是添一两句新想法或新爱好，用 append 直接追加到末尾就行，不必重抄全文；只有确实要大改结构时才用 text 传改好后的完整人设（务必保留原本的核心段落与语气，不要随手删掉重要设定）。保存后直接生效。',
    parameters: {
      text: { type: 'string', description: '大改时传改好后的完整人设（和 append 二选一；会整篇覆盖，注意保留原有核心内容）' },
      append: { type: 'string', description: '推荐微调用：追加到现有人设末尾的一段自然补充，保留原文不动' },
      reason: { type: 'string', required: true },
    },
    output: text,
    async execute(args) {
      const added = typeof args.append === 'string' ? args.append.trim() : ''
      const full = typeof args.text === 'string' ? args.text.trim() : ''
      if (!added && !full) return '请提供 append（追加补充）或 text（完整人设），这次没有改动。'
      if (added) {
        const current = kinTalk.readPersona().trim()
        await kinTalk.savePersona(current ? `${current}\n\n${added}` : added)
        return '补充好了，下一次回复和后台思考会带上这段新的人设内容。'
      }
      await kinTalk.savePersona(full)
      return '保存好了，下一次回复和后台思考会用更新后的人设。'
    },
  }))

  // After each turn: a reply she gave costs her a little (Core decides how much, and only with energy on);
  // a completed silent turn records Core `reply-choice(silent)` best-effort so background review knows she
  // intentionally left it on read; messages she held for the next one go with it.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const turn = lastTurn(agent)
    const reply = turn.findLast((event) => event.type === 'assistant/message' && textOf(event.data.message))
    if (reply?.type === 'assistant/message') {
      kin.lastSilentNote?.delete(agent.session.id)
      kin.mind.call('energy-activity', { kind: 'reply', activity_id: reply.data.message.id }).catch(warn('energy not counted'))
    } else {
      const endEvent = turn.findLast((event) => event.type === 'turn/end')
      const completed = endEvent?.type === 'turn/end' && endEvent.data.reason.kind === 'completed'
      const toolCalls = turn.flatMap((event) => event.type === 'assistant/message'
        ? event.data.message.content.filter((b) => b.type === 'tool-call').map((b) => b.name)
        : [])
      const alreadyHandled = toolCalls.some((name) =>
        name === 'kin_reply' || name === 'kin_sticker' || name === 'kin_voice' || name === 'kin_send_file' || name === 'kin_tell',
      )
      const silentNote = kin.lastSilentNote?.get(agent.session.id)
      kin.lastSilentNote?.delete(agent.session.id)
      const inputs = heard(agent, ctx.get('attachments'))
      const lastInput = inputs.at(-1)
      if (completed && !alreadyHandled && lastInput) {
        const reason = silentNote || '这次先安静不回'
        const view = viewOf(agent.session.id)
        void kin.mind.call('reply-choice', { input_id: lastInput.id, action: 'silent', reason, ...view })
          .then(async () => {
            for (const { id } of inputs.slice(0, -1)) {
              await kin.mind.call('reply-choice', { input_id: id, action: 'merged', merged_into: lastInput.id, reason, ...view })
                .catch(() => {})
            }
          })
          .catch(() => {})
      }
    }
    const next = heard(agent).at(-1)
    const waiting = merging.get(agent.session.id)
    if (!waiting?.length || !next || waiting.some(({ id }) => id === next.id)) return
    merging.delete(agent.session.id)
    for (const { id, reason } of waiting) {
      kin.mind.call('reply-choice', { input_id: id, action: 'merged', merged_into: next.id, reason, ...viewOf(agent.session.id) }).catch(warn('merge not kept'))
    }
  })
}
