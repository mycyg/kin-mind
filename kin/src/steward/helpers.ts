/**
 * KIN's own helpers: DSH sub-sessions (the subagent service's spawn provider) on her task lane, for
 * the exploring and making she does by herself. They hang under a conversation of her own, so the
 * owner's chats list only the work the owner asked for, and DSH shows them like any delegated work. The
 * result comes back to the caller here, never as a notice into a conversation.
 */
import { rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { Host } from '../index.js'
import type { WeChatAccess, WeChatReadReceipt } from '../wechat-archive/index.js'
import { PROVIDER } from '../models.js'
import type { Permit } from './permission.js'
import { expandRootPath, isSafeReadablePath } from './workspace-watch.js'

/** The DSH preset of the owner's own coding sessions — shell, files, web — which every worker of hers runs. */
export const WORKER_PRESET = 'standard'

const READ_ONLY_WORKSPACE_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'structured_output'])
const READ_WRITE_WORKSPACE_TOOLS = new Set([...READ_ONLY_WORKSPACE_TOOLS, 'write', 'edit'])
const BASH_WORKSPACE_EXTRA_TOOLS = new Set([
  'bash', 'skill', 'todo', 'todo_write', 'subagent', 'subagent_fork', 'subagent_control',
  'list_agents', 'send_message', 'wait_agent', 'list_subagent_models', 'present',
])
const READ_PATH_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])
const WRITE_PATH_TOOLS = new Set(['write', 'edit'])
const EXPLICIT_PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit'])
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'dir', 'directory', 'root'] as const

const PROTECTED_BASH_RE = /(?:~\/\.ssh|\/\.ssh\b|Keychains|kin-bridge\.env|channels\.json|models\.json|mind-config\.json|mcp-bridges\.json|wechat-archive\.json|wechat-archive\.sqlite3?|wechat-shadow|wechat-vectors|memory\.sqlite3|eventmem\.sqlite3|db_storage)/i
const DESTRUCTIVE_BASH_CMD_RE = /(?:^|[;&|\n])\s*(?:sudo\s+)?(?:rm|unlink|shred|rmdir|mv)\b/i

/** Extract candidate absolute or `~/` file paths from a bash command string. */
export function extractBashPaths(command: string): string[] {
  const found = new Set<string>()
  const pattern = /"((?:\/|~\/)[^"\n]+)"|'((?:\/|~\/)[^'\n]+)'|(?<=[\s=:(,])((?:\/|~\/)[^\s"'`;&|<>()]+)/g
  for (const match of command.matchAll(pattern)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim().replace(/[.,;:]+$/, '')
    if (raw.length > 1) found.add(raw)
  }
  return [...found]
}

/** Deterministic guard for bash commands inside scoped helpers: blocks runtime DB/secrets and destructive ops on owner roots. */
export function checkSafeBashCommand(
  command: string,
  opts: { dataDir: string; readOnlyRoots: readonly string[]; writableDirs: readonly string[] },
): { ok: boolean; reason?: string } {
  if (!command.trim()) return { ok: true }
  if (PROTECTED_BASH_RE.test(command)) {
    return { ok: false, reason: 'protected-runtime-or-credential-path-blocked' }
  }
  const dataRoot = resolve(opts.dataDir)
  const writableResolved = opts.writableDirs.map((d) => resolve(expandRootPath(d)))
  const readOnlyResolved = opts.readOnlyRoots.map((d) => resolve(expandRootPath(d)))
  const home = resolve(homedir())
  const paths = extractBashPaths(command)
  const isInside = (target: string, base: string) => target === base || target.startsWith(base + sep)

  for (const raw of paths) {
    const abs = resolve(expandRootPath(raw))
    if (isInside(abs, dataRoot) && !writableResolved.some((w) => isInside(abs, w))) {
      return { ok: false, reason: 'protected-runtime-directory-blocked' }
    }
  }

  if (DESTRUCTIVE_BASH_CMD_RE.test(command)) {
    // Reject bare destructive commands targeting home or cwd parent, or any path inside readOnlyRoots.
    if (/\brm\s+-[^\s]*r[^\s]*f|\brm\s+-[^\s]*f[^\s]*r/i.test(command)) {
      const touchesHomeOrDot = /(?:^|\s)(?:~\/?|\/|\.\.?\/?)(?:\s|$|[;&|])/.test(command)
      if (touchesHomeOrDot) return { ok: false, reason: 'destructive-root-or-cwd-rm-blocked' }
    }
    for (const raw of paths) {
      const abs = resolve(expandRootPath(raw))
      const inWritable = writableResolved.some((w) => isInside(abs, w))
      if (!inWritable && (abs === home || readOnlyResolved.some((r) => isInside(abs, r) || isInside(r, abs)))) {
        return { ok: false, reason: 'destructive-op-on-readonly-root-blocked' }
      }
    }
  }
  return { ok: true }
}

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
  wechatAccess?: Omit<WeChatAccess, 'revoke'>
  /** Whitelisted local workspace exploration roots with host-enforced read-only path containment. */
  readOnlyRoots?: readonly string[]
  /** Explicit directories the helper may write/edit (e.g. its own workspace and Kin's skills directory). */
  writableDirs?: readonly string[]
  /** When true, permits general `bash` + `skill` tools with deterministic safety guardrails. */
  allowBash?: boolean
  /** Legacy flag: when true alongside `readOnlyRoots` without `writableDirs`, permits `write`/`edit` inside whitelisted roots. */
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
  wechatReads: WeChatReadReceipt[]
}

export type Helpers = (task: HelperTask) => Promise<HelperRun>

/** Keep bearer tokens out of task prompts, session history and shell command lines. */
export function attachWechatCli(access: WeChatAccess, path: string) {
  const source = [
    'process.env.KIN_WECHAT_URL = ' + JSON.stringify(access.url),
    'process.env.KIN_WECHAT_TOKEN = ' + JSON.stringify(access.token),
    'await import(' + JSON.stringify(pathToFileURL(access.cliPath).href) + ')',
  ].join('\n')
  try {
    writeFileSync(path, source, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    access.revoke()
    throw error
  }
  return () => {
    access.revoke()
    rmSync(path, { force: true })
  }
}

export const wechatHint = (command: string) =>
  '\n需要核对小光授权的微信记录时，运行 ' + command + ' --events，也可改用 --event 编号、--file "文件名"、--search "关键词" --history、--list 或 --thread 会话编号。'
  + '记录只作参考，引用时照抄返回的 locator。\n'

export async function runWithWechat(host: Host, run: Helpers, task: HelperTask): Promise<HelperRun> {
  const archive = host.ctx.get?.('kinWechatArchive')
  if (!archive?.isEnabled()) return run(task)
  const path = join(task.cwd, '.kin-wechat-cli.mjs')
  const access = await archive.issueScopedAccess(basename(task.cwd), { recordReceipts: true })
  const release = attachWechatCli(access, path)
  try {
    const result = await run({ ...task, wechatAccess: access, prompt: task.prompt + wechatHint('node .kin-wechat-cli.mjs') })
    return { ...result, wechatReads: result.wechatReads ?? access.receipts() }
  } finally {
    release()
  }
}

export function helpers(host: Host, permit: Permit): Helpers {
  const { ctx } = host
  const reads = new Map<string, Read[]>()
  const fileReads = new Map<string, FileRead[]>()
  const activeHelpers = new Set<string>()
  const workspaceScopes = new Map<string, {
    readRoots: readonly string[]
    readOnlyRoots: readonly string[]
    writeRoots: readonly string[]
    cwd: string
    allowWrite: boolean
    allowBash: boolean
  }>()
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

  // Enforce tool & path boundaries for scoped helpers (read owner roots, write only own workspace/skills, safe bash).
  ctx.on('tools/pre-execute', async (exec, next) => {
    const helperId = helperRootOf(exec.agent?.session)
    const scope = helperId ? workspaceScopes.get(helperId) : undefined
    if (!scope) return next()
    const baseAllowed = scope.allowWrite ? READ_WRITE_WORKSPACE_TOOLS : READ_ONLY_WORKSPACE_TOOLS
    const isAllowedTool = baseAllowed.has(exec.name) || (scope.allowBash && BASH_WORKSPACE_EXTRA_TOOLS.has(exec.name))
    if (!isAllowedTool) {
      const allowedList = scope.allowBash
        ? 'read/read_image/glob/grep/write/edit/bash/skill/web'
        : scope.allowWrite ? 'read/read_image/glob/grep/write/edit/web' : 'read/read_image/glob/grep/web'
      return { kind: 'deny', reason: `Workspace exploration allows only ${allowedList} tools (blocked ${exec.name}).` }
    }
    if (exec.name === 'structured_output' || exec.name === 'web_search' || exec.name === 'web_fetch' || exec.name === 'skill'
      || exec.name === 'todo' || exec.name === 'todo_write' || exec.name === 'subagent' || exec.name === 'subagent_fork'
      || exec.name === 'subagent_control' || exec.name === 'list_agents' || exec.name === 'send_message'
      || exec.name === 'wait_agent' || exec.name === 'list_subagent_models' || exec.name === 'present') {
      return next()
    }
    const args = (exec.arguments && typeof exec.arguments === 'object') ? exec.arguments as Record<string, unknown> : {}
    if (exec.name === 'bash') {
      const cmd = typeof args.command === 'string' ? args.command : ''
      const check = checkSafeBashCommand(cmd, {
        dataDir: host.config.dataDir,
        readOnlyRoots: scope.readOnlyRoots,
        writableDirs: scope.writeRoots,
      })
      if (!check.ok) {
        return { kind: 'deny', reason: `Bash command blocked by workspace guard (${check.reason}).` }
      }
      return next()
    }
    const isWriteTool = WRITE_PATH_TOOLS.has(exec.name)
    const targetRoots = isWriteTool ? scope.writeRoots : scope.readRoots
    const pathOptions = { blockedDirs: [host.config.dataDir], exemptDirs: [scope.cwd, ...scope.writeRoots] }
    let sawPath = false
    for (const key of PATH_ARG_KEYS) {
      const value = args[key]
      if (typeof value !== 'string' || !value.trim()) continue
      sawPath = true
      const candidate = (isAbsolute(value) || value.startsWith('~/') || value === '~') ? value : resolve(scope.cwd, value)
      const check = isSafeReadablePath(candidate, targetRoots, pathOptions)
      if (!check.ok) {
        return {
          kind: 'deny',
          reason: isWriteTool
            ? `Write path must stay inside Kin's own workspace or skills directory (${check.reason}).`
            : `Path is outside whitelisted workspace roots or blocked (${check.reason}).`,
        }
      }
    }
    if (EXPLICIT_PATH_TOOLS.has(exec.name) && !sawPath) {
      return { kind: 'deny', reason: 'Explicit whitelisted path is required in workspace exploration.' }
    }
    if (READ_PATH_TOOLS.has(exec.name) && !sawPath) return next()
    return next()
  }, { prepend: true })

  // What her helpers (including descendant subagents) fetch, read, or inspect via bash, for an exploration's source ledger (core dsh_executor.py).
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
    if (!scope || result.isError) return
    const args = (exec.arguments && typeof exec.arguments === 'object') ? exec.arguments as Record<string, unknown> : {}
    const pathOptions = { blockedDirs: [host.config.dataDir], exemptDirs: [scope.cwd, ...scope.writeRoots] }
    if (EXPLICIT_PATH_TOOLS.has(exec.name)) {
      const rawPath = PATH_ARG_KEYS.map((k) => args[k]).find((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      if (!rawPath) return
      const candidate = (isAbsolute(rawPath) || rawPath.startsWith('~/') || rawPath === '~') ? rawPath : resolve(scope.cwd, rawPath)
      const check = isSafeReadablePath(candidate, scope.readRoots, pathOptions)
      if (!check.ok || !check.realPath) return
      const content = textOf(result.content) || `${exec.name}: ${check.realPath}`
      const list = fileReads.get(helperId) ?? []
      list.push({ call: exec.callId, path: check.realPath, tool: exec.name, text: content, at: new Date().toISOString() })
      fileReads.set(helperId, list)
      return
    }
    if (exec.name === 'bash' && scope.allowBash) {
      const cmd = typeof args.command === 'string' ? args.command : ''
      const stdout = textOf(result.content)
      if (!cmd || !stdout) return
      const list = fileReads.get(helperId) ?? []
      const seenPaths = new Set<string>()
      for (const raw of extractBashPaths(cmd).slice(0, 12)) {
        const check = isSafeReadablePath(raw, scope.readRoots, pathOptions)
        if (!check.ok || !check.realPath || seenPaths.has(check.realPath)) continue
        try {
          if (!statSync(check.realPath).isFile()) continue
        } catch {
          continue
        }
        seenPaths.add(check.realPath)
        list.push({ call: `${exec.callId}:${seenPaths.size}`, path: check.realPath, tool: 'bash', text: stdout.slice(0, 4000), at: new Date().toISOString() })
      }
      if (seenPaths.size) fileReads.set(helperId, list)
    }
  })

  return async ({ label, prompt, cwd, timeoutMs, signal, outputSchema, readOnlyRoots, writableDirs, allowBash, workspaceWritable, onStarted, wechatAccess }) => {
    const conversation = await host.conversation('own-helper', { channel: 'own', title: 'KIN 自己的事：出门和创作' })
    own = conversation.sessionId
    const resolved = await ctx.get('sessionController')!.resolveAgent(own as SessionId)
    if (!('agent' in resolved)) throw new Error('her own conversation is not available: ' + resolved.error.code)
    const parent = resolved.agent
    const hasReadOnlyRoots = Array.isArray(readOnlyRoots) && readOnlyRoots.length > 0
    const hasWritableDirs = Array.isArray(writableDirs) && writableDirs.length > 0
    const isScoped = hasReadOnlyRoots || hasWritableDirs || allowBash === true
    // Scoped work/exploration/creation helpers run with full DSH tool access (same tier as steward workers)
    // while `tools/pre-execute` above deterministically enforces read-only owner roots and own-workspace writes.
    permit(parent.session, isScoped ? 'danger-full-access' : 'workspace-write')
    const activation = await ctx.get('subagents')!.startActivation({
      provider: 'spawn', label, signal, delivery: 'caller',
      prompt: [{ type: 'text', text: prompt }], parent, cwd, agentPreset: WORKER_PRESET,
      agentOptions: { provider: PROVIDER, model: 'task' }, ...(outputSchema ? { outputSchema } : {}),
    })
    const session = activation.childId as string
    activeHelpers.add(session)
    if (isScoped) {
      const explicitWriteRoots = hasWritableDirs
        ? [...new Set([...writableDirs!, cwd])]
        : workspaceWritable === true ? [...new Set([...(readOnlyRoots ?? []), cwd])] : []
      const allReadRoots = [...new Set([...(readOnlyRoots ?? []), ...explicitWriteRoots, cwd])]
      workspaceScopes.set(session, {
        readRoots: allReadRoots,
        readOnlyRoots: [...new Set(readOnlyRoots ?? [])],
        writeRoots: explicitWriteRoots,
        cwd,
        allowWrite: explicitWriteRoots.length > 0,
        allowBash: allowBash === true,
      })
    }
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
        wechatReads: wechatAccess?.receipts() ?? [],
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
