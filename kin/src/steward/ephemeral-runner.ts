import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { resolveArtifactBounds, validateStructuredOutput, normalizeStructuredToolSchema } from './structured-output.js'
import { mkdirSync, readdirSync, readFileSync, lstatSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { Ajv } from 'ajv'
import { createAssistantMessage, createToolResultMessage, type ContentBlock, type GenerateOptions, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type { KinModel } from '../models.js'
import { creationRevision, SensitiveRefStore, type SensitiveFileEntry } from '../sensitive-refs.js'
import { internalId } from './orchestrator-config.js'
import { canonicalPath, guardedPath, saveState, interactiveSearch, workspaceCoordinator, type ExecutionBoundary } from './workspace.js'

export interface EphemeralRequest {
  runId: string
  workId: string
  prompt: string
  sourceIds: string[]
  sensitiveSourceIds?: readonly string[]
  onSources?: (sourceIds: string[]) => void
  model?: string
  signal: AbortSignal
  boundary: ExecutionBoundary
  verifyWorkspace?: () => void
  creation?: { directory: string; planKey: string; stepKey: string; schema: ObjectJsonSchema }
  readWechat?: (query: string, signal: AbortSignal) => Promise<{ text: string; sourceIds: string[] }>
}
function tool(name: string, description: string, fields: string[], required = fields): ToolSchema {
  return { name, description, parameters: { type: 'object', additionalProperties: false, required,
    properties: Object.fromEntries(fields.map(key => [key, { type: 'string' }])) } }
}

export class EphemeralSwarmRunner {
  private running = new Map<string, { sources: Set<string>; stop: AbortController; done: Promise<void> }>()
  constructor(readonly dataDir: string, readonly model: Pick<KinModel, 'stream'>, readonly refs = new SensitiveRefStore(dataDir)) {}

  async forgot(erasedIds: Iterable<string>) {
    const ids = new Set(erasedIds)
    const pending = [...this.running.values()].filter(job => [...ids].some(id => job.sources.has(id)))
    for (const job of pending) job.stop.abort(Error('source-erased'))
    await Promise.all(pending.map(job => job.done))
    return this.refs.purgeBySources(ids)
  }

  async run(req: EphemeralRequest) {
    const runId = internalId.parse(req.runId)
    const workId = internalId.parse(req.workId)
    const creation = req.creation
    const thread_id = (creation ? 'ephemeral_creation:' : 'ephemeral_work:') + runId
    const state = join(canonicalPath(this.dataDir), 'swarm-state')
    const store = join(state, 'sensitive-store', runId)
    const output = creation
      ? join(canonicalPath(creation.directory), '.kin-sensitive', internalId.parse(creation.planKey), internalId.parse(creation.stepKey))
      : join(state, 'sensitive-outputs', workId)
    if (this.running.has(runId) || canonicalPath(store) !== store || canonicalPath(output) !== output) throw Error('invalid-run')
    const sources = new Set(req.sourceIds)
    const sensitive = new Set(req.sourceIds.filter(id =>
      req.sensitiveSourceIds?.includes(id) || this.refs.isSensitive([id]) || id.startsWith('wechat:')))
    const stop = new AbortController()
    const signal = AbortSignal.any([req.signal, stop.signal])
    signal.throwIfAborted()
    const expectedWorkspace = canonicalPath(req.boundary.workspaceRoot)
    const checkWorkspace = () => {
      req.verifyWorkspace?.()
      if (canonicalPath(req.boundary.workspaceRoot) !== expectedWorkspace) throw Error('workspace-changed')
    }
    checkWorkspace()
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    this.running.set(runId, { sources, stop, done })
    try {
      mkdirSync(join(state, 'sensitive-store'), { recursive: true, mode: 0o700 })
      mkdirSync(store, { mode: 0o700 })
      mkdirSync(output, { recursive: true, mode: 0o700 })
      const observe = (ids: string[], protectedIds: string[]) => {
        signal.throwIfAborted()
        ids.forEach(id => sources.add(id))
        protectedIds.forEach(id => sensitive.add(id))
        req.onSources?.(ids)
        this.refs.registerCreationDir(output, [...sources], runId, { sensitiveSourceIds: [...sensitive] })
        saveState(join(store, 'run.json'), { runId, sourceIds: [...sources] })
      }
      observe([], [])
      const files = new Map<string, SensitiveFileEntry>()
      const tools = [tool('read', '读取已授权文件或本轮产物', ['path']),
        tool('write', '以相对文件名写入本轮托管产物', ['path', 'content']),
        tool('edit', '替换本轮产物中唯一匹配的文字', ['path', 'old', 'replacement']),
        tool('work_search_files', '在授权目录按 glob 或原文搜索', ['path', 'glob', 'grep'], [])]
      if (req.readWechat) tools.push(tool('work_read_wechat_context', '读取相关微信上下文', ['query']))
      if (creation) tools.push({ name: 'structured_output', description: '提交已写入的创作产物', parameters: { ...normalizeStructuredToolSchema(creation.schema) } })
      const ajv = new Ajv({ strict: false })
      const validators = new Map(tools.map(t => [t.name, ajv.compile(t.parameters)]))
      const model = req.model ?? 'task'
      const prompt = this.refs.resolveText(req.prompt, observe)
      if (prompt.hadErased) throw Error('source-erased')
      const messages: GenerateOptions['messages'] = [{ role: 'user', content: [
        { type: 'text', text: prompt.text },
      ] }]
      const managed = (entry: SensitiveFileEntry) => {
        const stat = lstatSync(entry.absPath)
        if (!stat.isFile() || stat.nlink !== 1 || canonicalPath(entry.absPath) !== entry.absPath ||
          creationRevision(entry.absPath) !== entry.revision) throw Error('invalid-artifact')
        return readFileSync(entry.absPath, 'utf8')
      }
      const write = (path: string, content: string) => workspaceCoordinator.withLock(output, () => {
        if (!sources.size || !path || /(^\/|(^|\/)\.\.(\/|$)|\0)/.test(path) || canonicalPath(output) !== output)
          throw Error('invalid-artifact')
        const prior = files.get(path)
        const ext = /^\.[a-zA-Z0-9]{1,10}$/.test(extname(path)) ? extname(path) : ''
        let relativePath: string
        if (prior) {
          managed(prior)
          relativePath = prior.relativePath
        } else {
          // A previous run may have registered a name before writing its bytes.
          const registered = this.refs.listSensitiveCreationEntries().find(dir => dir.dirPath === output)
          const names = [...readdirSync(output), ...Object.keys(registered?.files ?? {})]
          const used = new Set(names.map(name => name.split('.')[0].toLowerCase()))
          let idx = 0
          while (used.has('art_' + idx)) idx++
          relativePath = 'art_' + idx + ext
        }
        const absPath = join(output, relativePath)
        const entry: SensitiveFileEntry = { relativePath, absPath, runId, sourceIds: [...sources],
          sensitiveSourceIds: [...sensitive], displayName: basename(path), originalRelative: path }
        this.refs.registerCreationFile(output, entry)
        writeFileSync(absPath, content, { mode: 0o600, flag: prior ? 'w' : 'wx' })
        entry.revision = creationRevision(absPath)
        if (!entry.revision) throw Error('invalid-artifact')
        this.refs.registerCreationFile(output, entry)
        files.set(path, entry)
        return path
      }, signal)
      const complete = (text: string, structured?: Record<string, unknown>) => ({
        thread_id, runId, sourceIds: [...sources], files: [...files.values()], structured,
        resultRef: this.refs.put(text, [...sources], 'swarm-result', { sensitiveSourceIds: [...sensitive] }),
      })
      while (true) {
        signal.throwIfAborted()
        const content: ContentBlock[] = []
        let reason: string | undefined
        for await (const chunk of this.model.stream({ provider: 'kin', model, tools, messages, signal })) {
          signal.throwIfAborted()
          if (chunk.type === 'block-end') content.push(this.refs.resolveAllRefsInObject(chunk.block, observe))
          if (chunk.type === 'finish') reason = chunk.reason.kind
        }
        signal.throwIfAborted()
        if (reason !== 'stop' && reason !== 'tool-calls') throw Error('ephemeral-incomplete')
        const calls = content.filter(b => b.type === 'tool-call')
        if (!calls.length) {
          if (creation || reason !== 'stop') throw Error('missing-structured-output')
          return complete(content.map(b => b.type === 'text' ? b.text : '').join(''))
        }
        messages.push(createAssistantMessage({ content, source: { provider: 'kin', model } }))
        for (const call of calls) {
          signal.throwIfAborted()
          const raw = JSON.parse(call.arguments)
          if (!validators.get(call.name)?.(raw)) throw Error('invalid-tool-call')
          const args = raw as Record<string, string> & { artifacts?: string[] }
          const path = args.path
          const file = files.get(path)
          let result: unknown
          switch (call.name) {
            case 'read': {
              if (!file) checkWorkspace()
              result = file ? managed(file) : readFileSync(guardedPath(req.boundary, path), 'utf8')
              break
            }
            case 'write': result = await write(path, args.content); break
            case 'edit': {
              if (!file) throw Error('not-managed')
              const text = managed(file)
              if (!args.old || text.split(args.old).length !== 2) throw Error('ambiguous-edit')
              result = await write(path, text.replace(args.old, () => args.replacement))
              break
            }
            case 'work_search_files': {
              checkWorkspace()
              result = await interactiveSearch({ path, glob: args.glob, grep: args.grep }, req.boundary, signal)
              break
            }
            case 'work_read_wechat_context': {
              const reply = await req.readWechat!(args.query, signal)
              if (!reply.sourceIds.length) throw Error('missing-observation')
              observe(reply.sourceIds, reply.sourceIds)
              result = reply.text
              break
            }
            case 'structured_output': {
              const artifacts = args.artifacts
              if (!creation || !Array.isArray(artifacts) || call !== calls.at(-1)) throw Error('invalid-artifacts')
              const schema = creation.schema
              const { max } = resolveArtifactBounds(schema)
              const checked = validateStructuredOutput(args, { schema, artifactBounds: { min: 1, max: Number.isFinite(max) ? max : 48 } })
              if (!checked.ok) throw Error(checked.code === 'invalid-tool-call' ? checked.code : 'invalid-artifacts')
              const structured = { ...args, artifacts: artifacts.map((name: string) => {
                const entry = files.get(name)
                if (!entry || !managed(entry).length) throw Error('invalid-artifact')
                return entry.relativePath
              }) }
              return complete(JSON.stringify(structured), structured)
            }
            default: throw Error('unsupported')
          }
          messages.push(createToolResultMessage({ callId: call.id, isError: false,
            content: [{ type: 'text', text: this.refs.resolveAllRefsInObject(JSON.stringify(result), observe) }] }))
        }
      }
    } finally { this.running.delete(runId); finish() }
  }
}
