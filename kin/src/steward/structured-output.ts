import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import { Ajv } from 'ajv'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { JsonSchemaNode, ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

export const STRUCTURED_OUTPUT_TOOL = 'structured_output'
export const KIN_STRUCTURED_OUTPUT_ORDER = 9900
type Bounds = { min: number; max: number }
type Options = { schema: ObjectJsonSchema; artifactBounds?: Bounds; cwd?: string; checkFiles?: boolean }
const ajv = new Ajv({ strict: false })
const keywords = new Set(['type', 'required', 'additionalProperties', 'enum', 'const', 'description', 'title', 'default', 'examples'])

export function normalizeStructuredToolSchema(schema: ObjectJsonSchema): ObjectJsonSchema {
  function normalize(node: JsonSchemaNode): JsonSchemaNode {
    const clean = Object.fromEntries(Object.entries(node).filter(([key]) => keywords.has(key)))
    if (node.properties) clean.properties = Object.fromEntries(Object.entries(node.properties).map(([k, v]) => [k, normalize(v)]))
    if (node.items) clean.items = normalize(node.items)
    if (node.oneOf) clean.oneOf = node.oneOf.map(normalize)
    return clean
  }
  return normalize(schema) as ObjectJsonSchema
}

export function resolveArtifactBounds(schema?: ObjectJsonSchema, bounds?: Bounds) {
  const array = schema?.properties?.artifacts as { minItems?: number; maxItems?: number } | undefined
  return { min: Math.max(bounds?.min ?? 0, array?.minItems ?? 0), max: Math.min(bounds?.max ?? Infinity, array?.maxItems ?? Infinity) }
}

export function validateStructuredOutput(value: unknown, opts: Options):
  { ok: true; value: Record<string, unknown> } | { ok: false; code: string; message: string } {
  const fail = (code: string, message: string) => ({ ok: false as const, code, message })
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('invalid-tool-call', '请提交对象。')
  const record = value as Record<string, unknown>
  const files = record.artifacts
  const { min, max } = resolveArtifactBounds(opts.schema, opts.artifactBounds)
  if (Array.isArray(files) ? files.length < min || files.length > max : !!opts.artifactBounds)
    return fail('invalid-artifact-count', '产物数量不符合要求。')
  if (Array.isArray(files) && (opts.artifactBounds || opts.schema.properties?.artifacts || opts.checkFiles)) {
    const seen = new Set<string>()
    for (const file of files) {
      let key = file
      if (opts.checkFiles && opts.cwd) {
        try {
          if (typeof file !== 'string' || !file || file !== file.trim() || file.includes('\0') || file.startsWith('~') ||
              isAbsolute(file) || win32.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw Error()
          const root = realpathSync(opts.cwd)
          key = realpathSync(resolve(root, file))
          const rel = relative(root, key)
          if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw Error()
          const stat = statSync(key)
          if (!stat.isFile() || !stat.size) throw Error()
        } catch { return fail('invalid-artifact', '请使用工作区内已有的非空文件相对路径。') }
      }
      if (seen.has(key)) return fail('duplicate-artifact-path', '产物路径重复。')
      seen.add(key)
    }
  }
  if (!ajv.validate(opts.schema, record)) return fail('invalid-tool-call', ajv.errorsText())
  return { ok: true, value: record }
}

export function attachStructuredOutput(agent: Agent, opts: Options & { signal?: AbortSignal }) {
  let disposed = false
  let staged: { token?: unknown; callId: string; value: Record<string, unknown>; signal?: AbortSignal } | undefined
  let confirmed: Record<string, unknown> | undefined
  const unregister = agent.ctx.tools.register({
    name: STRUCTURED_OUTPUT_TOOL, description: '提交本轮最终结果。',
    parameters: { ...normalizeStructuredToolSchema(opts.schema) },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text) }] },
    async execute(args, exec) {
      if (disposed || opts.signal?.aborted || exec.signal?.aborted || (exec.agent && exec.agent !== agent)) throw Error('structured-output-inactive')
      if (confirmed || staged) throw Error('structured-output-already-submitted')
      const session = agent.session
      if (session.eventAt) for (let i = Number(session.seq) - 1; i >= 0; i--) {
        const event = session.eventAt(SessionSeq(i))
        // This tool runs exclusively. Earlier siblings are already committed.
        if (event?.type === 'tool/result' && event.data.message.isError) throw Error('structured-output-sibling-failed')
        if (event?.type !== 'assistant/message') continue
        const last = event.data.message.content.findLast(block => block.type === 'tool-call')
        if (last?.id !== exec.callId) throw Error('structured-output-not-last')
        break
      }
      if (agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length) throw Error('structured-output-pending-input')
      const result = validateStructuredOutput(args, opts)
      if (!result.ok) throw Error(result.code + ': ' + result.message)
      staged = { token: exec.token, callId: exec.callId, value: structuredClone(result.value), signal: exec.signal }
      exec.concludeTurn?.()
      return JSON.stringify(result.value)
    },
  })
  let remove: (() => void) | undefined
  try {
    remove = agent.ctx.systemPrompt?.section?.({ name: 'tool:structured_output', order: KIN_STRUCTURED_OUTPUT_ORDER,
      text: '完成任务并处理待办输入后，将 structured_output 作为最后一次工具调用，提交最终结果。产物填写工作区内的相对路径。' })
  } catch (error) { unregister(); throw error }
  return {
    onToolResult(exec: { name: string; token?: unknown; callId: string }, result: { isError?: boolean }) {
      if (!staged || exec.name !== STRUCTURED_OUTPUT_TOOL ||
          (staged.token != null ? staged.token !== exec.token : staged.callId !== exec.callId)) return
      if (!result.isError && !disposed && !opts.signal?.aborted && !staged.signal?.aborted) confirmed = staged.value
      staged = undefined
    },
    confirmed: () => confirmed,
    dispose() {
      if (disposed) return
      disposed = true
      staged = confirmed = undefined
      try { unregister?.() } finally { remove?.() }
    },
  }
}
