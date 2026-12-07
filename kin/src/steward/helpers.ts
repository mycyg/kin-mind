/**
 * KIN's own helpers: DSH sub-sessions (the subagent service's spawn provider) on her task lane, for
 * the exploring and making she does by herself. They hang under a conversation of her own, so the
 * owner's chats list only the work the owner asked for, and DSH shows them like any delegated work. The
 * result comes back to the caller here, never as a notice into a conversation.
 */
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { Host } from '../index.js'
import { PROVIDER } from '../models.js'
import type { Permit } from './permission.js'
import { isSafeReadablePath } from './workspace-watch.js'

/** The DSH preset of the owner's own coding sessions — shell, files, web — which every worker of hers runs. */
export const WORKER_PRESET = 'standard'

const READ_ONLY_WORKSPACE_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch'])
const READ_WRITE_WORKSPACE_TOOLS = new Set([...READ_ONLY_WORKSPACE_TOOLS, 'write', 'edit'])
const EXPLICIT_PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit'])
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'dir', 'directory', 'root'] as const

/** A page a helper fetched, as its tool returned it. */
export interface Read {
  call: string
  url: string
  final_url?: string
  status?: number
  text: string
  truncated?: boolean
  at: string
}

/** A whitelisted local file a read-only workspace exploration helper read. */
export interface FileRead {
  call: string
  path: string
  tool: string
  text: string
  at: string
}

export interface HelperTask {
  label: string
  prompt: string
  /** The helper's working directory. */
  cwd: string
  timeoutMs: number
  signal: AbortSignal
  outputSchema?: ObjectJsonSchema
  /** Whitelisted local workspace exploration roots with host-enforced path containment. */
  readOnlyRoots?: readonly string[]
  /** When true alongside `readOnlyRoots`, also permits `write` and `edit` inside whitelisted roots (never delete or shell). */
  workspaceWritable?: boolean
  /** The helper exists and has its task. */
  onStarted?: (session: string) => void
}

export interface HelperRun {
  /** `complete`, or how it stopped: aborted, error, max-tokens, refusal, timed-out. */
  state: string
  text: string
  structured?: unknown
  diagnostic?: string
  session: string
  reads: Read[]
  fileReads: FileRead[]
}

export type Helpers = (task: HelperTask) => Promise<HelperRun>

export function helpers(host: Host, permit: Permit): Helpers {
  const { ctx } = host
  const reads = new Map<string, Read[]>()
  const fileReads = new Map<string, FileRead[]>()
  const activeHelpers = new Set<string>()
  const workspaceScopes = new Map<string, { roots: readonly string[]; cwd: string; allowWrite: boolean }>()
  let own: string | undefined

  /** Resolve a helper session or any descendant subagent session back to the top-level helper under `own`. */
  const helperRootOf = (session: Session | undefined): string | undefined => {
    if (!session || !own) return undefined
    let cur: string | undefined = session.id
    const seen = new Set<string>()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      if (activeHelpers.has(cur)) return cur
      const parentId: string | undefined = cur === session.id
        ? session.header.parentSession
        : ctx.get('agents')?.get(cur as SessionId)?.session.header.parentSession
      if (parentId === own) return cur
      cur = parentId
    }
    return undefined
  }

  // Enforce tool & path whitelist for local workspace exploration helpers (read-only or read/edit/create).
  ctx.on('tools/pre-execute', async (exec, next) => {
    const helperId = helperRootOf(exec.agent?.session)
    const scope = helperId ? workspaceScopes.get(helperId) : undefined
    if (!scope) return next()
    const allowedTools = scope.allowWrite ? READ_WRITE_WORKSPACE_TOOLS : READ_ONLY_WORKSPACE_TOOLS
    if (!allowedTools.has(exec.name)) {
      const allowedList = scope.allowWrite ? 'read/read_image/glob/grep/write/edit/web' : 'read/read_image/glob/grep/web'
      return { kind: 'deny', reason: `Workspace exploration allows only ${allowedList} tools (blocked ${exec.name}).` }
    }
    if (exec.name === 'web_search' || exec.name === 'web_fetch') return next()
    const args = (exec.arguments && typeof exec.arguments === 'object') ? exec.arguments as Record<string, unknown> : {}
    const pathOptions = { blockedDirs: [host.config.dataDir], exemptDirs: [scope.cwd] }
    let sawPath = false
    for (const key of PATH_ARG_KEYS) {
      const value = args[key]
      if (typeof value !== 'string' || !value.trim()) continue
      sawPath = true
      const check = isSafeReadablePath(value, scope.roots, pathOptions)
      if (!check.ok) {
        return { kind: 'deny', reason: `Path is outside whitelisted workspace roots or blocked (${check.reason}).` }
      }
    }
    if (EXPLICIT_PATH_TOOLS.has(exec.name) && !sawPath) {
      return { kind: 'deny', reason: 'Explicit whitelisted path is required in workspace exploration.' }
    }
    return next()
  }, { prepend: true })

  // What her helpers (including descendant subagents) fetch, read, or write/edit, for an exploration's source ledger (core dsh_executor.py).
  ctx.on('tools/result', (exec, result) => {
    const helperId = helperRootOf(exec.agent?.session)
    if (!helperId) return
    if (exec.name === 'web_fetch') {
      const value = result.isError ? undefined : result.value as { url?: string; statusCode?: number; truncated?: boolean }
      const list = reads.get(helperId) ?? []
      list.push({
        call: exec.callId, url: String((exec.arguments as { url?: unknown }).url ?? ''), final_url: value?.url,
        status: value?.statusCode, text: textOf(result.content), truncated: value?.truncated, at: new Date().toISOString(),
      })
      reads.set(helperId, list)
      return
    }
    const scope = workspaceScopes.get(helperId)
    if (scope && !result.isError && EXPLICIT_PATH_TOOLS.has(exec.name)) {
      const args = (exec.arguments && typeof exec.arguments === 'object') ? exec.arguments as Record<string, unknown> : {}
      const rawPath = PATH_ARG_KEYS.map((k) => args[k]).find((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      if (!rawPath) return
      const check = isSafeReadablePath(rawPath, scope.roots, { blockedDirs: [host.config.dataDir], exemptDirs: [scope.cwd] })
      if (!check.ok || !check.realPath) return
      const content = textOf(result.content) || `${exec.name}: ${check.realPath}`
      const list = fileReads.get(helperId) ?? []
      list.push({ call: exec.callId, path: check.realPath, tool: exec.name, text: content, at: new Date().toISOString() })
      fileReads.set(helperId, list)
    }
  })

  return async ({ label, prompt, cwd, timeoutMs, signal, outputSchema, readOnlyRoots, workspaceWritable, onStarted }) => {
    const conversation = await host.conversation('own-helper', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
    own = conversation.sessionId
    const resolved = await ctx.get('sessionController')!.resolveAgent(own as SessionId)
    if (!('agent' in resolved)) throw new Error('her own conversation is not available: ' + resolved.error.code)
    const parent = resolved.agent
    const isLocalWorkspace = Array.isArray(readOnlyRoots) && readOnlyRoots.length > 0
    // Regular web outings stay inside her own workspace; whitelisted local workspace outings bypass
    // approval prompts while `tools/pre-execute` above enforces strict tool & root containment.
    permit(parent.session, isLocalWorkspace ? 'danger-full-access' : 'workspace-write')
    const activation = await ctx.get('subagents')!.startActivation({
      provider: 'spawn', label, signal, delivery: 'caller',
      prompt: [{ type: 'text', text: prompt }], parent, cwd, agentPreset: WORKER_PRESET,
      agentOptions: { provider: PROVIDER, model: 'task' }, ...(outputSchema ? { outputSchema } : {}),
    })
    const session = activation.childId as string
    activeHelpers.add(session)
    if (isLocalWorkspace) workspaceScopes.set(session, { roots: [...readOnlyRoots!, cwd], cwd, allowWrite: workspaceWritable === true })
    onStarted?.(session)
    let late = false
    const stop = () => void activation.dispose().catch(() => {})
    const timer = setTimeout(() => { late = true; stop() }, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    try {
      const result = await activation.result
      return {
        state: result.stopReason === 'completed' ? 'complete' : late ? 'timed-out' : result.stopReason,
        text: textOf(result.output), structured: result.structured, diagnostic: result.diagnostic, session,
        reads: reads.get(session) ?? [],
        fileReads: fileReads.get(session) ?? [],
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      activeHelpers.delete(session)
      workspaceScopes.delete(session)
      reads.delete(session)
      fileReads.delete(session)
    }
  }
}

export function textOf(content: readonly { type: string; text?: string }[] | undefined): string {
  return (content ?? []).flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n').trim()
}
