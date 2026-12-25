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
import { compactChatToolOutput } from './compact.js'
import type {} from './index.js'

export { compactChatToolOutput } from './compact.js'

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

/** Bulk internal provenance array keys returned by Core `chat-tool` that stay index-only (never shown to the chat model). */
const STRIP_PROVENANCE_ARRAY_KEYS = new Set([
  'source_ids', 'record_ids', 'evaluated_sources', 'input_source_ids', 'shown_sources', 'runtime_source_ids',
])
/** Compact reference arrays kept in model-visible output while also harvested for derived erasure. */
const COLLECT_PROVENANCE_ARRAY_KEYS = new Set(['rests_on', 'evidence_ids'])
/** Scalar source/record identifiers kept in model-visible output while also harvested for derived erasure. */
const COLLECT_PROVENANCE_SCALAR_KEYS = new Set(['source_id', 'artifact_source_id', 'record_id'])

/** Nested object keys inside stripped provenance structures (e.g. `evaluated_sources` / `shown_sources` ref objects). */
const STRIPPED_OBJECT_ID_KEYS = new Set(['source_id', 'record_id', 'artifact_source_id', 'id'])
const STRIPPED_OBJECT_NESTED_KEYS = new Set([
  ...STRIP_PROVENANCE_ARRAY_KEYS, ...COLLECT_PROVENANCE_ARRAY_KEYS, 'sources', 'refs', 'evidence',
])

function addStringId(target: Set<string>, value: unknown) {
  if (typeof value === 'string' && value.trim()) target.add(value.trim())
}

function collectProvenanceIds(target: Set<string>, value: unknown) {
  if (typeof value === 'string') {
    addStringId(target, value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectProvenanceIds(target, item)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (STRIPPED_OBJECT_ID_KEYS.has(key)) {
      addStringId(target, entry)
    } else if (STRIPPED_OBJECT_NESTED_KEYS.has(key)) {
      collectProvenanceIds(target, entry)
    }
  }
}

/**
 * Extract internal provenance IDs from a Core `chat-tool` text payload for `kin.linkMessage()`
 * and strip bulky provenance arrays from the JSON returned to the chat model.
 */
export function stripChatToolProvenance(text: string): { text: string; rests: string[] } {
  const rests = new Set<string>()
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const trimmed = value.trimStart()
      if ((trimmed.startsWith('{') || trimmed.startsWith('['))
        && (value.includes('"source_ids"') || value.includes('"record_ids"') || value.includes('"evaluated_sources"')
          || value.includes('"input_source_ids"') || value.includes('"shown_sources"') || value.includes('"runtime_source_ids"'))) {
        const nested = stripChatToolProvenance(value)
        for (const id of nested.rests) rests.add(id)
        return nested.text
      }
      return value
    }
    if (Array.isArray(value)) return value.map(walk)
    if (!value || typeof value !== 'object') return value
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (STRIP_PROVENANCE_ARRAY_KEYS.has(key) && Array.isArray(entry)) {
        collectProvenanceIds(rests, entry)
        continue
      }
      if (COLLECT_PROVENANCE_ARRAY_KEYS.has(key) && Array.isArray(entry)) {
        collectProvenanceIds(rests, entry)
      } else if (COLLECT_PROVENANCE_SCALAR_KEYS.has(key)) {
        addStringId(rests, entry)
      }
      out[key] = walk(entry)
    }
    return out
  }
  const trimmed = text.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { text: JSON.stringify(walk(JSON.parse(text))), rests: [...rests] }
    } catch {
      // Fall through to line-by-line JSONL handling.
    }
  }
  const stripped = text.split('\n').map((line) => {
    if (!/^[{[]/.test(line)) return line
    try { return JSON.stringify(walk(JSON.parse(line))) } catch { return line }
  }).join('\n')
  return { text: stripped, rests: [...rests] }
}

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

const DEFAULT_PLANS_LIMIT = 6
const DEFAULT_HISTORY_BUDGET = 1200
const DEFAULT_CHAT_TOOL_MAX_CHARS = 10_000
const EXPLICIT_CHAT_TOOL_MAX_CHARS = 16_000

/** Apply tighter default page/budget bounds on bulk Core read tools without overriding explicit caller arguments. */
export function applyChatToolDefaults(toolName: string, args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args
  const record = args as Record<string, unknown>
  if (toolName === 'read_autonomous_plans') {
    if (!record.identifier && record.limit === undefined) return { ...record, limit: DEFAULT_PLANS_LIMIT }
  } else if (toolName === 'read_work_history' || toolName === 'read_share_history') {
    if (!record.identifier && record.budget === undefined) return { ...record, budget: DEFAULT_HISTORY_BUDGET }
  }
  return args
}

function compactPlanForBudget(plan: unknown): unknown {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return plan
  const copy: Record<string, unknown> = { ...(plan as Record<string, unknown>) }
  if (Array.isArray(copy.history) && copy.history.length > 2) {
    copy.history_omitted = copy.history.length - 2
    copy.history = copy.history.slice(-2)
  }
  if (Array.isArray(copy.steps)) {
    copy.steps = copy.steps.map((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step
      const s: Record<string, unknown> = { ...(step as Record<string, unknown>) }
      if (Array.isArray(s.receipts) && s.receipts.length > 2) {
        s.receipts_omitted = s.receipts.length - 2
        s.receipts = s.receipts.slice(-2)
      }
      return s
    })
  }
  return copy
}

function hasExplicitLargeRequest(toolName: string, args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const record = args as Record<string, unknown>
  if (typeof record.identifier === 'string' && record.identifier.trim()) return true
  if (toolName === 'read_autonomous_plans') {
    return record.history === true || (typeof record.limit === 'number' && record.limit > DEFAULT_PLANS_LIMIT)
  }
  if (toolName === 'read_work_history' || toolName === 'read_share_history') {
    return typeof record.budget === 'number' && record.budget > DEFAULT_HISTORY_BUDGET
  }
  return false
}

/**
 * Bound oversized Core `chat-tool` text payloads after provenance extraction and local-time stamping,
 * preserving valid JSON and explicit pagination hints (`cursor` / `identifier`).
 */
export function boundChatToolOutput(toolName: string, text: string, args?: unknown, maxCharsOverride?: number): string {
  const maxChars = maxCharsOverride ?? (hasExplicitLargeRequest(toolName, args) ? EXPLICIT_CHAT_TOOL_MAX_CHARS : DEFAULT_CHAT_TOOL_MAX_CHARS)
  if (text.length <= maxChars) return text

  const trimmed = text.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (toolName === 'read_autonomous_plans' && Array.isArray(parsed.plans)) {
          const baseCursor = typeof (args as Record<string, unknown> | undefined)?.cursor === 'number'
            ? Math.max(0, Math.trunc((args as Record<string, unknown>).cursor as number))
            : 0
          const compactedPlans = parsed.plans.map(compactPlanForBudget)
          const compactObj: Record<string, unknown> = { ...parsed, plans: compactedPlans }
          let serialized = JSON.stringify(compactObj)
          if (serialized.length <= maxChars) return serialized
          if ('state_meanings' in compactObj) {
            delete compactObj.state_meanings
            serialized = JSON.stringify(compactObj)
            if (serialized.length <= maxChars) return serialized
          }
          const kept = [...compactedPlans]
          let omitted = 0
          while (kept.length > 1) {
            kept.pop()
            omitted += 1
            const candidate = {
              ...compactObj,
              plans: kept,
              truncated: true,
              omitted_plans: omitted,
              next_cursor: baseCursor + kept.length,
              hint: '计划列表过长已截断，可用 cursor 翻页或传 identifier 查看单个计划详情',
            }
            const out = JSON.stringify(candidate)
            if (out.length <= maxChars) return out
          }
        }
        const textField = typeof parsed.rendered_text === 'string' ? 'rendered_text'
          : typeof parsed.text === 'string' ? 'text' : undefined
        if (textField) {
          const body = parsed[textField] as string
          const shell = {
            ...parsed,
            [textField]: '',
            truncated: true,
            hint: '结果过长已截断，可用 cursor 翻页或传 identifier 查看单条详情',
          }
          const avail = maxChars - JSON.stringify(shell).length - 64
          if (avail > 200 && body.length > avail) {
            const cut = body.slice(0, avail)
            const nl = cut.lastIndexOf('\n')
            const keptBody = (nl > Math.floor(avail * 0.5) ? cut.slice(0, nl) : cut).trimEnd()
            const candidate = { ...shell, [textField]: `${keptBody}\n…（其余已截断）` }
            const out = JSON.stringify(candidate)
            if (out.length <= maxChars) return out
          }
        }
      }
      return serializeBoundedPreview(
        {
          truncated: true,
          original_chars: text.length,
          hint: '结果过长已截断，请使用 cursor 翻页、缩小查询或传 identifier 查看单条详情',
        },
        text,
        maxChars,
      )
    } catch {
      // Fall through to plain-text truncation.
    }
  }
  const suffix = `\n…（结果过长已截断，原长 ${text.length} 字，请分页或缩小范围）`
  const keep = Math.max(0, maxChars - suffix.length)
  return `${text.slice(0, keep).trimEnd()}${suffix}`
}

function serializeBoundedPreview(shell: Record<string, unknown>, source: string, maxChars: number): string {
  const empty = JSON.stringify({ ...shell, preview: '' })
  if (empty.length >= maxChars) return empty
  let lo = 0
  let hi = Math.min(source.length, maxChars)
  let best = empty
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = JSON.stringify({ ...shell, preview: source.slice(0, mid) })
    if (candidate.length <= maxChars) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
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
  // Register at startup and on turn/agent start (before ToolStep capture); only retry on step 1 if still empty.
  const registeredCoreTools = new Set<string>()
  let loadingCoreTools: Promise<void> | undefined
  const ensureCoreTools = () => {
    if (registeredCoreTools.size) return Promise.resolve()
    if (loadingCoreTools) return loadingCoreTools
    loadingCoreTools = (async () => {
      for (const tool of await kinTalk.tools) {
        if (registeredCoreTools.has(tool.name)) continue
        registeredCoreTools.add(tool.name)
        const inputSchema = prepareCoreToolSchema(tool.name, tool.inputSchema)
        const validated = checkedTool(createMcpToolDefinition(ctx, {
          name: tool.name, rawName: tool.name, description: tool.description, inputSchema,
          // Core answers as an MCP server does: the result as text, or what was wrong with the call.
          // Strip bulky internal provenance arrays (registering them via `linkMessage` for erasure) and stamp local times.
          call: async (args, execution) => {
            const effectiveArgs = applyChatToolDefaults(tool.name, args)
            const answer = await kin.mind.call('chat-tool', { name: tool.name, arguments: effectiveArgs, ...viewOf(execution.agent?.session.id) })
            const collected = new Set<string>()
            for (const block of answer.content ?? []) {
              if (block.type !== 'text') continue
              const { text: cleaned, rests } = stripChatToolProvenance(block.text)
              for (const id of rests) collected.add(id)
              const compacted = compactChatToolOutput(tool.name, localTimes(cleaned), effectiveArgs, {
                planListHint: '列表为摘要视图，传 identifier 查看单个计划的完整回执与历史',
              })
              block.text = boundChatToolOutput(tool.name, compacted, args)
            }
            if (collected.size && execution.callId) {
              kin.linkMessage?.(execution.callId, { rests: [...collected] })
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
    })().finally(() => { loadingCoreTools = undefined })
    return loadingCoreTools
  }
  await ensureCoreTools()
  ctx.on('agent/created', async () => {
    if (!registeredCoreTools.size) await ensureCoreTools()
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    if (!registeredCoreTools.size && (payload?.step === undefined || payload.step === 1)) await ensureCoreTools()
    return next()
  }, { prepend: true })

  // Messages she chose to answer together with whatever is said next, with why, by conversation: this preset
  // serves all of her sessions, and what waits in one is not another's to take.
  const merging = new Map<string, { id: string; reason: string; reason_evidence_ids: string[] }[]>()
  const revoked = (ids: string[]) => ids.some(id => kin.erased?.has(id)) || kin.sensitiveRefs?.isErased(ids)
  const unsubscribe = kin.onForgot?.(ids => {
    const gone = new Set(ids)
    for (const [session, rows] of merging) {
      const kept = rows.filter(row => !row.reason_evidence_ids.some(id => gone.has(id)))
      if (kept.length) merging.set(session, kept)
      else merging.delete(session)
    }
  })
  if (unsubscribe) ctx.effect?.(() => unsubscribe, 'pending reply merges')
  function decision(session: string, heardInputs: ReturnType<typeof heard>, reason: string) {
    const target = kin.replyTargets.get(session)
    // A new message can arrive while the model is thinking. It belongs to the next step.
    const inputs = target?.inputId ? heardInputs.slice(0, heardInputs.findIndex(i => i.id === target.inputId) + 1) : heardInputs
    const resolved = kin.sensitiveRefs?.resolveText(reason)
    const ids = [...new Set([...inputs.map(i => i.id), ...target?.sourceIds ?? [],
      ...kin.sensitiveSourceIds?.get(session) ?? [], ...resolved?.hydratedSourceIds ?? []])]
    if (resolved?.hadErased || revoked(ids)) return
    return { inputs, reason: resolved?.text ?? reason, reason_evidence_ids: ids }
  }
  const merge = async (id: string, into: string, reason: string, ids: string[], view: ReturnType<typeof viewOf>) => {
    if (revoked([...ids, into])) return
    await kin.mind.call('reply-choice', { input_id: id, action: 'merged', merged_into: into, reason, reason_evidence_ids: ids, ...view })
      .catch(warn('merged input reply-choice skipped'))
  }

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
    async execute({ choice, reason: explanation, minutes }, exec) {
      const session = exec.agent!.session
      const choiceStep = decision(session.id, heard(exec.agent!, ctx.get?.('attachments')), explanation)
      const input = choiceStep?.inputs.at(-1)
      if (!choiceStep || !input) {
        exec.concludeTurn()
        return '好。'
      }
      const { inputs, reason, reason_evidence_ids } = choiceStep
      if (choice === 'merge') {
        merging.set(session.id, [...(merging.get(session.id) ?? []), ...inputs.map(({ id }) => ({ id, reason, reason_evidence_ids }))])
        exec.concludeTurn()
        return '好，等下一句。'
      }
      const action = choice === 'later' ? 'defer' : 'silent'
      const view = viewOf(session.id)
      const answer = await kin.mind.call('reply-choice', {
        input_id: input.id, action, reason, reason_evidence_ids, ...(choice === 'later' && minutes ? { retry_after_seconds: minutes * 60 } : {}), ...view,
      }).catch((error: Error) => ({ refused: error.message }))
      // Replay keeps Core's original evidence even if this step has since seen other sources.
      const evidence: string[] = answer.reason_evidence_ids ?? reason_evidence_ids
      if (revoked([input.id, answer.source_id, ...evidence])) {
        exec.concludeTurn()
        if (answer.desire_id) {
          const { state } = await kin.mind.call('read', { projection: 'page', ...view })
          if (state.desires.some((wish: { id: string; status: string }) =>
            wish.id === answer.desire_id && ['wanted', 'waiting'].includes(wish.status))) {
            const done = await kin.mind.call('chat-tool', { name: 'manage_desire', arguments: { request: {
              command_id: 'reply-withdrawn:' + answer.desire_id, agent_version: state.agent_version, expected_revision: state.revision,
              action: 'abandon', desire_id: answer.desire_id, subjective: true, reason: '这条延迟回复的来源已撤回',
            } }, ...view })
            if (done.isError) throw new Error(done.content[0].text)
          }
        }
        return '来源已撤回。'
      }
      if ('refused' in answer) return `没能这样做（${answer.refused}），这条还是回吧。`
      // Persist the held reply BEFORE merging earlier inputs so a partial merge failure never orphans Core's defer desire.
      if (action === 'defer') {
        kinTalk.hold({
          inputId: input.id, sessionId: session.id, text: input.text, sourceId: answer.source_id, desireId: answer.desire_id,
          reason, reasonEvidenceIds: evidence, at: answer.at, due: answer.retry_at,
        })
      }
      // Several messages in this turn: best-effort merge earlier ones with the last.
      for (const { id } of inputs.slice(0, -1)) {
        await merge(id, input.id, reason, evidence, view)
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
      const target = kin.replyTargets.get(sessionId)
      const inputId = target ? target.inputId : exec.agent ? heard(exec.agent).at(-1)?.id : undefined
      const stepId = target?.id ?? `note:${sessionId || 'unknown'}`
      const note = kin.sensitiveRefs?.resolveText(args.text)
      if (note?.hadErased) throw new Error('札记来源已撤回')
      const sources = new Set([...(target?.sourceIds ?? []),
        ...(kin.sensitiveSourceIds?.get(sessionId) ?? []), ...(note?.hydratedSourceIds ?? [])])
      if (revoked([...sources, ...inputId ? [inputId] : []])) throw new Error('札记来源已撤回')
      await kin.mind.call('private-note-save', {
        id: toolNoteId(stepId, exec.callId), group_id: inputId ?? exec.callId, ...(inputId ? { input_id: inputId } : {}),
        text: note?.text ?? args.text, ...(sources.size ? { source_ids: [...sources] } : {}), session: sessionId, ...viewOf(sessionId),
      })
      const toolRests = [...new Set([...(note?.hydratedSourceIds ?? []), ...(inputId ? [inputId] : [])])]
      if (toolRests.length && exec.callId) kin.linkMessage?.(exec.callId, { rests: toolRests })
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
    if (status === 'running') {
      if (!registeredCoreTools.size) void ensureCoreTools().catch(warn('core tools not ready'))
      return
    }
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
      const step = completed && !alreadyHandled && decision(agent.session.id, heard(agent, ctx.get('attachments')), silentNote || '这次先安静不回')
      if (step && step.inputs.length) {
        const { inputs, reason, reason_evidence_ids } = step
        const lastInput = inputs.at(-1)!
        const view = viewOf(agent.session.id)
        void kin.mind.call('reply-choice', { input_id: lastInput.id, action: 'silent', reason, reason_evidence_ids, ...view })
          .then(async () => {
            for (const { id } of inputs.slice(0, -1)) {
              await merge(id, lastInput.id, reason, reason_evidence_ids, view)
            }
          })
          .catch(warn('silent reply-choice skipped'))
      }
    }
    const next = heard(agent).at(-1)
    const waiting = merging.get(agent.session.id)
    if (!waiting?.length || !next || waiting.some(({ id }) => id === next.id)) return
    merging.delete(agent.session.id)
    for (const { id, reason, reason_evidence_ids } of waiting) {
      void merge(id, next.id, reason, reason_evidence_ids, viewOf(agent.session.id))
    }
  }, { prepend: true })
}
