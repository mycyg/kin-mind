import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { Session } from '@deepseek-ai/dsh-session'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import type { Writable } from 'node:stream'
import type { SandboxPolicy, ConfinedArgv, SandboxBackendDescription } from '@deepseek-ai/dsh-sandbox'
import { z } from 'zod'
import { internalId, type Backend, type OrchestratorConfig, type SpecialistProfile } from './orchestrator-config.js'
import { canonicalPath, checkEffectiveWritableRootOverlap, guardedPath, inside, intersects, readState, saveState,
  workspaceCoordinator, type ExecutionBoundary, type WorkspaceCoordinator } from './workspace.js'

export const isExternalExecDisabled = () => process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC === '1'
function assertOnline() {
  if (isExternalExecDisabled()) throw Error('external-exec-disabled')
}
export function preExecuteWorkCommand(boundary?: ExecutionBoundary) {
  const reason = isExternalExecDisabled() ? 'external-exec-disabled'
    : !boundary || !boundary.allowShell || !boundary.allowExternalEffects || !boundary.network ||
      boundary.strictIsolation || boundary.writeScope !== 'workspace-sandbox' || boundary.tainted ||
      boundary.requireErasableStorage || !boundary.writableRoots.some(p => canonicalPath(p) === canonicalPath(boundary.workspaceRoot))
      ? 'unsupported' : undefined
  return reason ? { kind: 'deny' as const, reason } : undefined
}

/** Install before approval handlers. Unknown or cold sessions fail closed. */
export function registerWorkCommandGuard(ctx: Context, lookup: (sessionId: string) => ExecutionBoundary | undefined) {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'work_exec_command') return next()
    if (isExternalExecDisabled()) return { kind: 'deny', reason: 'external-exec-disabled' }
    const id = exec.agent?.session.id
    return preExecuteWorkCommand(id ? lookup(id) : undefined) ?? next()
  }, { prepend: true })
}

export function swarmPermission(requested: string, available: readonly string[]) {
  if (available.includes(requested)) {
    if (requested === 'auto') return { preset: 'auto', approval: 'native' } as const
    if (requested === 'danger-full-access') return { preset: requested, approval: 'never' } as const
  }
  return { preset: 'workspace-write', approval: 'review' } as const
}

/** Read an optional Cordis service safely on both real Cordis contexts (via get()) and plain test mocks. */
export function cordisService<K extends keyof Context & string>(ctx: Context | undefined, key: K): Context[K] | undefined {
  if (!ctx) return undefined
  const isCordis = typeof (ctx as { inject?: unknown }).inject === 'function'
  if (isCordis) return ctx.get(key as string) as Context[K] | undefined
  if (Object.hasOwn(ctx, key)) return (ctx as unknown as Record<string, Context[K]>)[key]
  return typeof ctx.get === 'function' ? ctx.get(key as string) as Context[K] | undefined : undefined
}

/** Attach tools-dependent setup via Cordis `ctx.inject(['tools'], ...)` on real hosts or directly on mocks. */
export function withToolsService(ctx: Context, setup: (tools: Context['tools']) => (() => void) | void): () => void {
  if (typeof (ctx as { inject?: unknown }).inject === 'function') {
    const fork = ctx.inject(['tools'], (injected) => {
      const dispose = setup(injected.tools)
      if (dispose) injected.effect(() => dispose, 'kin swarm tools')
    })
    return () => { void fork.dispose() }
  }
  const tools = cordisService(ctx, 'tools')
  return (tools && setup(tools)) || (() => {})
}

export function applySwarmPermission(ctx: Context, session: Session, requested: string) {
  const service = cordisService(ctx, 'permissionPresets')
  const available = service?.names ?? []
  const choice = swarmPermission(requested, available)
  if (service && available.includes(choice.preset)) service.set(session, choice.preset)
  if (choice.approval === 'review') {
    if (cordisService(ctx, 'sandboxPolicy')?.overrideOf(session) !== 'workspace-write') setSandboxMode(session, 'workspace-write')
    if (cordisService(ctx, 'approval')?.overrideOf(session) !== 'ask') setApprovalPolicy(session, 'ask')
  }
  return choice
}

export interface Sandbox {
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>
  describe(signal?: AbortSignal): Promise<SandboxBackendDescription | undefined>
}
export async function confine(sandbox: Sandbox, argv: string[], boundary: ExecutionBoundary, write: boolean, signal?: AbortSignal,
  runtimeWritableDir?: string, backend?: Backend) {
  assertOnline()
  if (boundary.strictIsolation || boundary.tainted || boundary.requireErasableStorage ||
      !boundary.network || !boundary.allowExternalEffects || (write && preExecuteWorkCommand(boundary))) throw Error('unsupported')
  const workspaceRoot = canonicalPath(boundary.workspaceRoot)
  const data = canonicalPath(boundary.dataDir)
  const tmpRoot = canonicalPath(tmpdir())
  let scratchRule = ''
  if (runtimeWritableDir) {
    const scratch = canonicalPath(runtimeWritableDir)
    if (!inside(scratch, tmpRoot) || scratch === tmpRoot || intersects(scratch, workspaceRoot) || intersects(scratch, data))
      throw Error('unsupported')
    if (!write) scratchRule = ' (allow file-write* (subpath ' + JSON.stringify(scratch) + '))'
  }
  const finalPolicy: SandboxPolicy = { mode: write ? 'workspace-write' : 'read-only', workspaceRoot, additionalWritableRoots: [] }
  const exemptChild = !inside(data, workspaceRoot) && inside(workspaceRoot, data) &&
    boundary.exemptDirs?.some(dir => canonicalPath(dir) === workspaceRoot)
  if (write) {
    // Only the workspace can be exempt. The sandbox also grants writes to temporary directories.
    if (exemptChild) checkEffectiveWritableRootOverlap([], [data])
    checkEffectiveWritableRootOverlap([workspaceRoot], [
      ...(exemptChild ? [] : [data]), join(data, 'swarm-state'), join(data, 'KIN', 'skills'),
      ...boundary.protectedRoots ?? [], ...boundary.readOnlyRoots ?? [],
      ...boundary.inputsDir ? [boundary.inputsDir] : [],
    ])
  }
  const confined = await sandbox.confine(argv, finalPolicy, signal)
  const native = await sandbox.describe?.(signal)
  const [bin, option, profile, separator, ...tail] = confined.argv
  if (('runnerCommand' in sandbox && sandbox.runnerCommand !== undefined) || native?.runner !== 'seatbelt' || native.enforcement !== 'full' || confined.enforcement !== 'full' ||
    !['sandbox-exec', '/usr/bin/sandbox-exec'].includes(bin) || option !== '-p' || separator !== '--' ||
    !profile.includes('(deny file-write*)') || tail.length !== argv.length || tail.some((v, i) => v !== argv[i]))
    throw Error('worktree-slot-sandbox-required')
  // macOS SBPL matches leaf operations (file-read-data) before wildcards (file-read*),
  // so a global file-read-data deny followed by explicit OS/workspace/backend allows and final exclusions
  // blocks all unauthorized paths (/Users/Shared, /Volumes, sibling home/tmp dirs) with strict last-match-wins.
  const denyRead = (path: string) =>
    ' (deny file-read* (subpath ' + JSON.stringify(path) + ')) (deny file-read-data (subpath ' + JSON.stringify(path) + '))'
  const allowRead = (path: string) =>
    ' (allow file-read* (subpath ' + JSON.stringify(path) + ')) (allow file-read-data (subpath ' + JSON.stringify(path) + '))'
  const home = canonicalPath(homedir())
  const tempRoots = new Set([tmpRoot, canonicalPath('/tmp'), '/tmp'])
  const systemRoots = [
    '/System', '/usr', '/bin', '/sbin', '/Library', '/Applications', '/opt/homebrew', '/dev',
    '/private/etc', '/etc', '/private/var/db', '/private/var/run', '/private/var/select', '/private/var/timezone',
    '/var/db', '/var/run', '/var/select', '/var/timezone',
  ]
  let reads = ' (deny file-read-data) (allow file-read-data (literal "/"))'
  for (const root of systemRoots) reads += ' (allow file-read-data (subpath ' + JSON.stringify(root) + '))'
  for (const root of [home, ...tempRoots])
    reads += ' (deny file-read-data (subpath ' + JSON.stringify(root) + '))'
  reads += denyRead(data)

  const runtime = backend === 'codex-cli' ? ['.codex']
    : backend === 'claude-cli' ? ['.claude', '.claude.json', 'Library/Keychains', 'Library/Caches/claude',
      '.local/bin', '.local/share/claude']
    : backend === 'agy-cli' ? ['.gemini/antigravity', '.gemini/antigravity-cli', '.gemini/config', '.agents',
      'Library/Application Support/antigravity', 'Library/Application Support/Antigravity', 'Library/Keychains', '.local/bin', '.config'] : []
  const allowed = new Set([workspaceRoot, ...boundary.readableRoots.map(canonicalPath),
    ...runtime.map(name => join(home, name))])
  if (runtimeWritableDir) allowed.add(canonicalPath(runtimeWritableDir))
  const executable = argv[0] && executablePath(resolveCliExecutable(argv[0]))
  if (executable && (inside(executable, home) || [...tempRoots].some(root => inside(executable, root)))) {
    const parent = dirname(executable)
    // A temporary script or a shell executable does not authorize its siblings.
    allowed.add(runtime.length && inside(parent, home) && parent !== home ? parent : executable)
  }
  for (const root of allowed) {
    if (intersects(root, data) && !(exemptChild && inside(root, workspaceRoot))) continue
    reads += allowRead(root)
  }

  // Explicit exclusions take precedence even inside a granted runtime or workspace.
  const blocked = [
    ...['swarm-state', 'db', 'memory', 'wechat-archive', 'appearance', 'KIN/skills'].map(name => join(data, name)),
    ...boundary.blockedDirs ?? [], ...boundary.protectedRoots ?? [],
  ]
  for (const root of new Set(blocked.map(canonicalPath))) {
    if (root !== data && !inside(workspaceRoot, root)) reads += denyRead(root)
  }
  const credentialDirs = ['.ssh', '.aws', '.gnupg', '.kube', '.netrc', '.npmrc',
    ...(backend === 'agy-cli' || backend === 'claude-cli' ? [] : ['Library/Keychains'])]
  for (const name of credentialDirs)
    reads += denyRead(join(home, name))
  const readOnly = new Set((boundary.readOnlyRoots ?? []).map(canonicalPath).filter(root => !inside(workspaceRoot, root)))
  if (boundary.inputsDir) readOnly.add(canonicalPath(boundary.inputsDir))
  readOnly.add(join(workspaceRoot, '.git'))
  const denyWrites = [...readOnly].map(root => ' (deny file-write* (subpath ' + JSON.stringify(root) + '))').join('')
  return ['/usr/bin/sandbox-exec', '-p', profile + scratchRule + reads + denyWrites, '--', ...argv]
}

const processSchema = z.strictObject({
  workId: internalId, runId: internalId, workspaceRoot: z.string().startsWith('/'),
  pid: z.number().int().min(2).nullable(), pgid: z.number().int().min(2).nullable(), startTime: z.string().min(1).nullable(),
  state: z.enum(['starting', 'running', 'recovery-conflict']),
}).refine(p => p.pid === p.pgid && (p.pid ? !!p.startTime : !p.startTime && p.state !== 'running'))
const processes = z.array(processSchema).refine(list => new Set(list.map(p => p.runId)).size === list.length)
type ActiveProc = z.infer<typeof processSchema>
const procPath = (dataDir: string) => join(dataDir, 'swarm-state/active-procs.json')
export function readActiveProcsStrict(dataDir: string): ActiveProc[] {
  return readState(procPath(dataDir), processes, [])
}

function group(pgid: number) {
  const ps = spawnSync('/bin/ps', ['-g', String(pgid), '-o', 'pid=,pgid=,lstart='], {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' },
  })
  if (ps.error || ps.signal || ps.stderr || (ps.status !== 0 && ps.status !== 1)) throw Error('recovery-conflict')
  if (ps.status === 1 && !ps.stdout.trim()) return []
  if (ps.status !== 0 || !ps.stdout.trim()) throw Error('recovery-conflict')
  return ps.stdout.trim().split('\n').map(row => {
    const match = row.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!match || Number(match[2]) !== pgid || !Number.isFinite(Date.parse(match[3]))) throw Error('recovery-conflict')
    return { pid: Number(match[1]), startTime: match[3] }
  })
}

function killGroup(pgid: number) {
  try { process.kill(-pgid, 'SIGKILL') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}

async function terminate(p: ActiveProc, liveHandle: boolean) {
  if (!p.pgid || !p.pid || !p.startTime) throw Error('recovery-conflict')
  const members = group(p.pgid)
  if (!members.length) return
  const leader = members.find(m => m.pid === p.pid)
  if (leader ? leader.startTime !== p.startTime : !liveHandle) throw Error('recovery-conflict')
  killGroup(p.pgid)
  for (let i = 0; i < 40; i++) {
    if (!group(p.pgid).length) return
    await sleep(50)
  }
  throw Error('recovery-conflict')
}

export type Health = 'queued' | 'starting' | 'running' | 'silent' | 'stalled' | 'rate-limited' | 'auth-required' |
  'interactive' | 'failed' | 'completed' | 'capacity' | 'unsupported' | 'recovery-conflict' | StopReason
export type StopReason = 'user-stopped' | 'work-stopped' | 'generation-changed' | 'permission-denied' |
  'budget-exhausted' | 'creation-lease-aborted'
export function autoRetryEligible(reason: Health, signal?: AbortSignal) {
  return !signal?.aborted && ['silent', 'stalled', 'rate-limited', 'failed'].includes(reason)
}
export function childEnvironment(env: NodeJS.ProcessEnv, backend?: Backend) {
  const base = /^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|TERM|COLORTERM|CI|TZ|KIN_SWARM_DISABLE_EXTERNAL_EXEC|(?:HTTP|HTTPS|ALL|NO)_PROXY|(?:http|https|all|no)_proxy)$|^(?:LC|SSL|NODE|XDG)_/
  const extra = backend === 'codex-cli' ? /^(?:CODEX|OPENAI)_/
    : backend === 'claude-cli' ? /^(?:CLAUDE|ANTHROPIC)_/
    : backend === 'agy-cli' ? /^(?:AGY|ANTIGRAVITY|GEMINI|GOOGLE|CLOUD)_/ : undefined
  return Object.fromEntries(Object.entries(env).filter(([key]) => base.test(key) || extra?.test(key)))
}

export interface CliRequest {
  backend?: Backend
  workId: string
  runId: string
  boundary: ExecutionBoundary
  argv: string[]
  input?: string
  write: boolean
  signal: AbortSignal
  silenceMs: number
  stallMs: number
  beforeStart?: () => void
  onHealth?: (state: Health) => void
  candidatePaths?: string[]
  agy?: { candidates: string[]; polish: boolean }
  codexHome?: { workId: string; ephemeral: boolean }
}
export interface ProcessResult { code: number | null; stdout: string; stderr: string; health: Health; nativeId?: string; response?: string; changedPaths?: string[] }
const launch = Symbol('confined-launch')

export function executablePath(path: string) {
  if (!isAbsolute(path)) return
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() && !stat.isSymbolicLink()) return
    const real = realpathSync(path)
    if (!lstatSync(real).isFile()) return
    accessSync(real, constants.X_OK)
    return real
  } catch { return undefined }
}

function cliPaths(bin: string) {
  return [...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, bin)),
    join(homedir(), '.local/bin', bin), join('/opt/homebrew/bin', bin), join('/usr/local/bin', bin),
    ...(bin === 'codex' ? ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', '/Applications/Codex.app/Contents/Resources/codex'] : [])]
}
function resolveCliExecutable(bin: string) {
  if (!bin || bin.includes('/')) return bin
  return cliPaths(bin).find(executablePath) ?? bin
}
export function listCliCandidates(backend: Backend) {
  if (!backend.endsWith('-cli')) return []
  const bin = backend.slice(0, -4)
  const paths = new Set(cliPaths(bin).filter(executablePath))
  return [...paths].map((path, i) => ({ path, label: bin + ' · ' + path, isDefault: i === 0 }))
}

export const hasEmbeddedAgyEffort = (modelId: string) => /-(?:none|minimal|xhigh|high|medium|low|max|ultra|persistent)$/i.test(modelId.trim())
export function parseAgyModelsOutput(stdout: string) {
  const ids = new Set<string>()
  for (const line of stdout.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /^[\s│|*•-]*(?:\d+[.)]\s+)?([a-z][\w.]*-[\w.-]+)(?=[\s│|:]|$)/i.exec(line)
    if (match) ids.add(match[1])
  }
  return [...ids].map(id => {
    const embeddedEffort = hasEmbeddedAgyEffort(id)
    return { id, name: id, embeddedEffort, effortCapability: embeddedEffort ? 'embedded' as const : 'cli-hint' as const }
  })
}

const codexModel = z.object({
  visibility: z.literal('list'), slug: z.string().min(1), display_name: z.string().nullish(),
  supported_reasoning_levels: z.array(z.unknown()).nullish(), default_reasoning_level: z.string().nullish(),
})
export function discoverCodexModels() {
  try {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const cache = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8'))
    if (!Array.isArray(cache?.models)) return []
    return (cache.models as unknown[]).flatMap(entry => {
      const model = codexModel.safeParse(entry)
      if (!model.success) return []
      const m = model.data
      const efforts = (m.supported_reasoning_levels ?? []).flatMap(level =>
        level && typeof level === 'object' && 'effort' in level && typeof level.effort === 'string' ? [level.effort] : [])
      return [{ id: m.slug, name: m.display_name || m.slug, efforts, defaultEffort: m.default_reasoning_level ?? undefined,
        effortCapability: 'model-declared' as const }]
    })
  } catch { return [] }
}
const claudeModel = z.object({
  id: z.string().min(1), name: z.string().optional(), section: z.string().optional(),
  runtime: z.object({ effort_levels: z.array(z.string()).optional(), default_effort: z.string().optional() }).optional(),
})
function readClaudeJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { return undefined }
}
export function discoverClaudeModels() {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const dir = join(base, 'cache', 'model-catalog')
  let files: string[]
  try { files = readdirSync(dir) } catch { files = [] }
  const catalogs = files.flatMap(name => {
    if (!name.endsWith('.json') || name.endsWith('.badges.json')) return []
    const path = join(dir, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    return stat?.isFile() ? [{ path, cc: Number(name.endsWith('-cc.json')), time: stat.mtimeMs }] : []
  }).sort((a, b) => b.cc - a.cc || b.time - a.time)

  const models = new Map<string, z.infer<typeof claudeModel>>()
  const catalogSchema = z.union([
    z.object({ catalog: z.object({ config: z.object({ models: z.array(z.unknown()) }) }) }).transform(v => v.catalog.config.models),
    z.object({ config: z.object({ models: z.array(z.unknown()) }) }).transform(v => v.config.models),
  ])
  for (const { path } of catalogs) {
    const catalog = catalogSchema.safeParse(readClaudeJson(path))
    if (!catalog.success) continue
    const entries = catalog.data.flatMap(entry => {
      const model = claudeModel.safeParse(entry)
      return model.success ? [model.data] : []
    })
    for (const model of entries.sort((a, b) => Number(b.section === 'main') - Number(a.section === 'main'))) {
      if (!models.has(model.id)) models.set(model.id, model)
    }
    if (models.size) break
  }
  const settings = z.object({ modelSettings: z.record(z.string(), z.unknown()) }).safeParse(readClaudeJson(join(base, 'settings.json')))
  for (const id of Object.keys(settings.data?.modelSettings ?? {})) {
    if (id.startsWith('claude-') && !models.has(id)) models.set(id, { id })
  }
  return [...models.values()].map(({ id, name, runtime }) => ({
    id, name: name || id, group: 'Claude Code 目录', efforts: runtime?.effort_levels, defaultEffort: runtime?.default_effort,
    effortCapability: runtime?.effort_levels?.length ? 'model-declared' as const : 'cli-hint' as const,
  }))
}
export const claudeAliases = ['opus', 'sonnet', 'haiku'].map(id => ({ id, name: id, effortCapability: 'cli-hint' as const }))
export function safeDiagnosticWarning(signal: AbortSignal) {
  return signal.aborted ? signal.reason?.name === 'TimeoutError' ? '刷新超时' : '刷新已取消' : '暂时无法获取模型目录'
}

function createIsolatedCodexHome() {
  const dir = canonicalPath(mkdtempSync(join(tmpdir(), 'kin-codex-home-')))
  chmodSync(dir, 0o700)
  const sourceHome = process.env.CODEX_HOME || join(homedir(), '.codex')
  const auth = join(sourceHome, 'auth.json')
  if (existsSync(auth)) {
    const target = join(dir, 'auth.json')
    copyFileSync(auth, target)
    chmodSync(target, 0o600)
  }
  return dir
}

const activeCodexHomes = new Set<string>()
let codexExitHook = false
function trackCodexHome(dir: string) {
  activeCodexHomes.add(dir)
  if (codexExitHook) return
  codexExitHook = true
  process.once('exit', () => {
    for (const path of activeCodexHomes) rmSync(path, { recursive: true, force: true })
    activeCodexHomes.clear()
  })
}
function untrackCodexHome(dir: string) {
  activeCodexHomes.delete(dir)
  rmSync(dir, { recursive: true, force: true })
}

export class HostProcessRunner {
  private codexHomes = new Map<string, string>()
  constructor(readonly dataDir: string, readonly sandbox: Sandbox, readonly locks: WorkspaceCoordinator = workspaceCoordinator) {}
  clearWork(workId: string) {
    const dir = this.codexHomes.get(workId)
    if (!dir) return
    this.codexHomes.delete(workId)
    untrackCodexHome(dir)
  }
  private prepareCodexHome(spec: { workId: string; ephemeral: boolean }) {
    if (spec.ephemeral) {
      const dir = createIsolatedCodexHome()
      trackCodexHome(dir)
      return { dir, cleanup: () => untrackCodexHome(dir) }
    }
    let dir = this.codexHomes.get(spec.workId)
    if (!dir || !existsSync(dir)) {
      dir = createIsolatedCodexHome()
      trackCodexHome(dir)
      this.codexHomes.set(spec.workId, dir)
    }
    return { dir, cleanup: () => {} }
  }
  private record(p: ActiveProc, remove = false) {
    const list = readActiveProcsStrict(this.dataDir).filter(r => r.runId !== p.runId)
    if (!remove) list.push(processSchema.parse(p))
    saveState(procPath(this.dataDir), list)
  }
  private conflict(p: ActiveProc, cause: unknown): never {
    this.locks.quarantine(p.workspaceRoot)
    this.record({ ...p, state: 'recovery-conflict' })
    throw Error('recovery-conflict', { cause })
  }
  assertIdle(root: string) {
    if (readActiveProcsStrict(this.dataDir).some(p => intersects(p.workspaceRoot, canonicalPath(root)))) throw Error('writer-active')
  }
  async recover() {
    for (const p of readActiveProcsStrict(this.dataDir)) {
      try { await terminate(p, false); this.record(p, true) }
      catch (error) { this.conflict(p, error) }
    }
  }
  async [launch](req: CliRequest): Promise<ProcessResult> {
    const { signal, boundary, runId, workId, onHealth } = req
    const workspaceRoot = canonicalPath(boundary.workspaceRoot)
    if (canonicalPath(boundary.dataDir) !== canonicalPath(this.dataDir)) throw Error('invalid-data-root')
    const codex = req.codexHome ? this.prepareCodexHome(req.codexHome) : undefined
    try {
      const resolvedArgv = req.argv.length ? [resolveCliExecutable(req.argv[0]), ...req.argv.slice(1)] : req.argv
      const argv = await confine(this.sandbox, resolvedArgv, boundary, req.write, signal, codex?.dir, req.backend)
      signal.throwIfAborted()
      assertOnline()
      if (readActiveProcsStrict(this.dataDir).some(p => p.runId === runId)) throw Error('duplicate-run')
      req.beforeStart?.()
      const p: ActiveProc = { workspaceRoot, runId, workId, pid: null, pgid: null, startTime: null, state: 'starting' }
      this.record(p)
      // The child cannot exec the backend until its PID and start time are durable.
      const child = spawn('/bin/sh', ['-c', 'read -r ready <&3 && exec 3<&- && exec "$@"', 'kin', ...argv], {
        cwd: workspaceRoot, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { ...childEnvironment(process.env, req.backend), ...(codex && { CODEX_HOME: codex.dir }) },
      })
      const gate = child.stdio[3] as Writable
      let stdout = '', stderr = '', diagnostic = '', last = Date.now(), progress = last
      let stopped: Health | undefined
      let fault: unknown
      let finish!: () => void
      const ended = new Promise<void>(resolve => { finish = resolve })
      const failed = (error: Error) => { fault = error; finish() }
      child.once('error', failed).once('exit', finish)
      gate.on('error', failed)
      child.stdin.on('error', failed)
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()).once('error', () => resolve()))
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        stdout += text
        last = Date.now()
        if (!/^\s*\{.*"event"\s*:\s*"(heartbeat|ping)".*\}\s*$/.test(text)) progress = last
      })
      child.stderr.setEncoding('utf8').on('data', (text: string) => {
        stderr += text
        last = Date.now()
        if (text !== diagnostic) { diagnostic = text; progress = last }
        if (/\[y\/N\]\s*$/i.test(stderr)) { stopped = 'interactive'; finish() }
      })
      const timer = setInterval(() => {
        if (Date.now() - last >= req.silenceMs) stopped = 'silent'
        else if (Date.now() - progress >= req.stallMs) stopped = 'stalled'
        if (stopped) finish()
      }, Math.max(1, Math.min(1000, req.silenceMs, req.stallMs)))
      signal.addEventListener('abort', finish, { once: true })
      try {
        if (child.pid) {
          const leader = group(child.pid).find(m => m.pid === child.pid)
          if (!leader) throw Error('recovery-conflict')
          p.pid = p.pgid = child.pid
          p.startTime = leader.startTime
          p.state = 'running'
          this.record(p)
          signal.throwIfAborted()
          onHealth?.('running')
          signal.throwIfAborted()
          assertOnline()
          gate.end('ready\n')
          child.stdin.end(req.input ?? '')
        }
        await ended
      } finally {
        clearInterval(timer)
        signal.removeEventListener('abort', finish)
        gate.destroy()
        try {
          if (p.pid) await terminate(p, true)
          else if (child.pid) killGroup(child.pid)
          await closed
          this.record(p, true)
        } catch (error) { this.conflict(p, error) }
      }
      signal.throwIfAborted()
      if (fault) throw fault
      const code = child.exitCode
      const health = stopped ?? (code === 0 ? 'completed' : /permission denied|not permitted/i.test(stderr) ? 'permission-denied'
        : /rate.limit|\b429\b/i.test(stderr) ? 'rate-limited'
        : /unauthorized|login required|\b401\b/i.test(stderr) ? 'auth-required' : 'failed')
      return { code, stdout, stderr, health }
    } finally { codex?.cleanup() }
  }
}

export async function execExternalCli(host: HostProcessRunner, req: CliRequest) {
  assertOnline()
  req.signal.throwIfAborted()
  req.onHealth?.('queued')
  const start = async () => {
    req.beforeStart?.()
    req.onHealth?.('starting')
    const paths = req.agy?.candidates ?? req.candidatePaths
    const changes = req.write === true && paths?.length ? trackCandidates(req.boundary, paths) : undefined
    const raw = await host[launch](req)
    const changedPaths = changes?.()
    const result = req.agy ? assessAgy(raw, !!changedPaths?.length, req.agy.polish) : raw
    if (changedPaths) result.changedPaths = changedPaths
    req.onHealth?.(result.health)
    return result
  }
  return req.write ? host.locks.withLock(req.boundary.lockRoot ?? req.boundary.workspaceRoot, start, req.signal) : start()
}
export function workExecCommand(host: HostProcessRunner, req: Omit<CliRequest, 'argv' | 'write'>, command: string) {
  const denial = preExecuteWorkCommand(req.boundary)
  if (denial) throw Error(denial.reason)
  return execExternalCli(host, { ...req, backend: undefined, codexHome: undefined, argv: ['/bin/bash', '-c', command], write: true })
}

export interface SpecialistRequest extends Omit<CliRequest, 'argv' | 'input'> {
  profile: SpecialistProfile
  prompt: string
  resume?: string
  ephemeral?: boolean
  purpose?: 'gate-audit' | 'polish' | 'ordinary'
  needsApproval?: boolean
}
export function cliArguments(req: SpecialistRequest) {
  const { profile: p, resume, write, ephemeral } = req
  const approval = p.approvalMode ?? 'auto'
  const bypass = write && approval === 'yolo'
  const binary = p.binaryPath ?? p.backend.replace(/-cli$/, '')
  if (resume && (ephemeral || req.purpose === 'gate-audit' || req.boundary.tainted || req.boundary.requireErasableStorage))
    throw Error('unsupported')
  if (resume) internalId.parse(resume)
  const model = p.model.trim()
  switch (p.backend) {
    case 'codex-cli':
      if (resume) z.uuid().parse(resume)
      // HostProcessRunner always confines codex inside outer macOS Seatbelt (read-only or workspace-write + .git deny).
      // Passing codex's inner -s fails with nested sandbox_apply EPERM on macOS; --dangerously-bypass-approvals-and-sandbox
      // is explicitly designed for externally sandboxed hosts.
      return [binary, 'exec', '-C', canonicalPath(req.boundary.workspaceRoot), '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-c', 'approval_policy="never"', '--json', '-m', model,
        ...(p.reasoningEffort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(p.reasoningEffort)] : []),
        ...(ephemeral ? ['--ephemeral'] : []), ...(resume ? ['resume', resume] : []), '-']
    case 'claude-cli':
      return [binary, '--print', '--output-format', 'stream-json', '--verbose', '--model', model,
        ...(p.reasoningEffort ? ['--effort', p.reasoningEffort] : []),
        '--disable-slash-commands', ...(bypass ? [] : ['--permission-prompts', 'none']), '--strict-mcp-config',
        ...(!resume && ephemeral !== false ? ['--no-session-persistence'] : []),
        ...(!write ? ['--restricted', '--tools', 'Read,Glob,Grep', '--disallowedTools', 'Bash,Edit,Write']
          : bypass ? ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions']
          : ['--permission-mode', 'acceptEdits']),
        ...(resume ? ['--resume', resume] : [])]
    case 'agy-cli':
      return [binary, '--model', model, '--output-format', 'stream-json',
        '--disable-slash-commands', ...(bypass ? ['--dangerously-skip-permissions', '--mode', 'auto']
          : ['--mode', write ? 'accept-edits' : 'plan']),
        ...(p.reasoningEffort && !hasEmbeddedAgyEffort(model) ? ['--effort', p.reasoningEffort] : []), ...(resume ? ['--resume', resume] : []),
        '--print=' + (req.prompt ?? '')]
    default: throw Error('unsupported')
  }
}
export function cliDiagnostic(host: HostProcessRunner, req: SpecialistRequest, action: 'models' | 'version' | 'auth' | 'clean', id?: string) {
  assertOnline()
  const { backend, binaryPath } = req.profile
  if (!backend.endsWith('-cli') || ((action === 'models' || action === 'clean') && backend !== 'agy-cli')) throw Error('unsupported')
  const args = action === 'models' ? ['models'] : action === 'clean' ? ['conversations', 'clean', '--yes', internalId.parse(id)]
    : action === 'auth' ? backend === 'codex-cli' ? ['login', 'status']
      : backend === 'agy-cli' ? ['login', '--status'] : ['auth', 'status']
    : ['--version']
  return execExternalCli(host, { ...req, backend, candidatePaths: undefined, agy: undefined, argv: [binaryPath ?? backend.slice(0, -4), ...args], write: action === 'clean' })
}
export function parseCliEvents(stdout: string) {
  return stdout.split(/\r?\n/).flatMap(line => {
    if (!line.trimStart().startsWith('{')) return []
    try { return [JSON.parse(line) as Record<string, unknown>] }
    catch (error) { if (error instanceof SyntaxError) return []; throw error }
  })
}
export function trackCandidates(boundary: ExecutionBoundary, paths: readonly string[] = []) {
  const before = new Map<string, string | undefined>()
  for (const path of paths) {
    const file = guardedPath(boundary, path, true)
    before.set(file, fingerprint(file))
  }
  return () => [...before].flatMap(([path, mark]) => {
    if (guardedPath(boundary, path, true) !== path) throw Error('invalid-candidate')
    const after = fingerprint(path)
    return after && after !== mark ? [path] : []
  })
}
function fingerprint(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid-candidate')
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
export function assessAgy(result: ProcessResult, changed: boolean, polish: boolean) {
  const events = parseCliEvents(result.stdout)
  const final = events.findLast(e => e.event === 'result')
  const payload = final?.result as { status?: string; error?: unknown; conversation_id?: string; response?: string; denied_actions?: unknown[] } | undefined
  const denied = /denied|not permitted|refus(?:e|al)|permission required|not allowed|blocked|拒绝|未授权|无权/i
  // Under outer Seatbelt, agy logs expected home-state persistence failures to stderr even when the turn succeeds.
  const agyStateLog = /(?:antigravity-cli|Application Support\/antigravity|attempt to write a readonly database)/i
  const effectiveStderr = result.stderr.split(/\r?\n/).filter(line => !agyStateLog.test(line)).join('\n')
  const refusal = (Array.isArray(payload?.denied_actions) && payload.denied_actions.length > 0) ||
    denied.test(effectiveStderr) || denied.test(String(payload?.status ?? payload?.error ?? '')) || events.some(e => {
    if (e.event === 'result' || e.event === 'init') return false
    if (denied.test(String(e.error ?? e.status ?? ''))) return true
    const step = e.step_update as { state?: string; tool_info?: { error?: unknown } } | undefined
    if (step) return step.state === 'ERROR' && denied.test(JSON.stringify(step.tool_info?.error ?? step))
    return denied.test(JSON.stringify(e))
  })
  return { ...result, health: refusal ? 'permission-denied' as const
    : !final || result.code !== 0 || final.error || final.success === false || payload?.error || (payload?.status && payload.status !== 'SUCCESS') ||
      (polish && !changed) ? 'failed' as const : result.health,
    nativeId: payload?.conversation_id, response: payload?.response }
}

export interface Activation {
  result: Promise<ProcessResult>
  dispose(): Promise<void> | void
}
export interface BackendServices {
  host: HostProcessRunner
  startIsolated?: (request: SpecialistRequest & { agentPreset: 'kin-swarm-isolated' }) => Promise<Activation>
  /** In-memory fixtures implement this instead of calling the process entry point. */
  synthetic?: (request: SpecialistRequest) => Promise<ProcessResult>
}
export async function runSpecialist(services: BackendServices, req: SpecialistRequest): Promise<ProcessResult> {
  const { signal, profile, boundary } = req
  const unsupported: ProcessResult = { health: 'unsupported', code: null, stdout: '', stderr: '' }
  signal.throwIfAborted()
  if (!profile.enabled || boundary.tainted || boundary.requireErasableStorage || profile.backend === 'kin-ephemeral' ||
      (req.purpose === 'gate-audit' && (req.resume || req.write))) return unsupported
  if (profile.backend !== 'dsh-route' && (boundary.strictIsolation || boundary.writeScope === 'strict-roots-only')) return unsupported
  if (services.synthetic) {
    req.beforeStart?.()
    const result = await services.synthetic(req)
    signal.throwIfAborted()
    return result
  }
  if (profile.backend === 'dsh-route') {
    if (req.needsApproval || !services.startIsolated || req.resume) return unsupported
    let handle: Activation
    try {
      req.beforeStart?.()
      handle = await services.startIsolated({ ...req, agentPreset: 'kin-swarm-isolated',
        boundary: { ...boundary, allowShell: false, writableRoots: req.write ? boundary.writableRoots : [] } })
    } catch (error) {
      signal.throwIfAborted()
      if ((error as { code?: string }).code === 'ACTIVATION_LIMIT_REACHED') return { ...unsupported, health: 'capacity' }
      throw error
    }
    let disposal: Promise<void> | undefined
    const dispose = () => disposal ??= Promise.resolve().then(() => handle.dispose())
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const result = await Promise.race([handle.result, cancelled])
      signal.throwIfAborted()
      return result
    } finally {
      signal.removeEventListener('abort', abort)
      await dispose()
    }
  }
  assertOnline()
  const result = await execExternalCli(services.host, { ...req, backend: profile.backend, argv: cliArguments(req),
    input: profile.backend === 'agy-cli' ? undefined : req.prompt,
    agy: profile.backend === 'agy-cli' ? { candidates: req.candidatePaths ?? [], polish: req.purpose === 'polish' } : undefined,
    codexHome: profile.backend === 'codex-cli' ? { workId: req.workId, ephemeral: !!req.ephemeral || req.purpose === 'gate-audit' } : undefined })
  if (profile.backend !== 'agy-cli') {
    const events = parseCliEvents(result.stdout)
    const nativeId = events.find(e => typeof e.thread_id === 'string')?.thread_id ??
      events.find(e => typeof e.session_id === 'string')?.session_id
    const last = events.findLast(e => e.type === 'result' || e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error')
    const health = last && (last.type === 'turn.failed' || last.type === 'error' || (last.type === 'result' && last.is_error)) && result.health === 'completed'
      ? 'failed' as const : result.health
    return { ...result, health, nativeId: typeof nativeId === 'string' ? nativeId : undefined }
  }
  return result
}

/** Share one pool across Works. Skip saturated backends without overtaking a runnable waiter. */
export class BackendSlots {
  private active = new Set<{ backend: Backend; workId: string }>()
  private waiting = new Set<() => void>()
  constructor(private config: Pick<OrchestratorConfig, 'maxGlobalSlots' | 'backendSlots' | 'maxSlotsPerWork'>) {}

  acquire(backend: Backend, workId: string, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const cancel = () => {
        this.waiting.delete(start)
        reject(signal.reason)
      }
      const start = () => {
        const active = [...this.active]
        if (active.length >= this.config.maxGlobalSlots ||
            active.filter(a => a.backend === backend).length >= this.config.backendSlots[backend] ||
            active.filter(a => a.workId === workId).length >= this.config.maxSlotsPerWork) return
        this.waiting.delete(start)
        signal.removeEventListener('abort', cancel)
        const slot = { backend, workId }
        this.active.add(slot)
        resolve(() => {
          if (this.active.delete(slot)) for (const launch of this.waiting) launch()
        })
      }
      this.waiting.add(start)
      signal.addEventListener('abort', cancel, { once: true })
      start()
    })
  }
}
