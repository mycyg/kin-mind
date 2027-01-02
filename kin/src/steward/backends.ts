import { sanitizeDistillText } from './recipes.js'
import { ClaudeAliasLedgerStore } from './claude-alias-ledger.js'
import { SpecialistSessions } from './specialist-sessions.js'
import { CliObserver, nativeSession } from './cli-observer.js'
import { readCodexRollout, type QuotaObservation } from './quota.js'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
import type { ParkControl } from './swarm-contracts.js'
import { internalId, type ApprovalMode, type Backend, type OrchestratorConfig, type SpecialistProfile } from './orchestrator-config.js'
import { canonicalPath, checkEffectiveWritableRootOverlap, guardedPath, inside, intersects, readState, saveState,
  workspaceCoordinator, type ExecutionBoundary, type LockOptions, type WorkspaceCoordinator } from './workspace.js'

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
function claudeProject(root: string) {
  return join(canonicalPath(homedir()), '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'))
}

const CLAUDE_AUTH_CONFIG_PREFIXES = ['.oauth_refresh.lock', '.storage-write.lock', '.credentials.json', '.set-aside-'] as const
const CLAUDE_AUTH_KEYCHAIN_PREFIXES = ['login.keychain', '.fl', 'lck~'] as const

export async function confine(sandbox: Sandbox, argv: string[], boundary: ExecutionBoundary, write: boolean, signal?: AbortSignal,
  runtimeWritableDir?: string, backend?: Backend, ownedSession?: string) {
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
    scratchRule = ' (allow file-write* (subpath ' + JSON.stringify(scratch) + '))'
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
  if (exemptChild) {
    // Allow stat/getcwd/realpath along ancestor directories between dataDir and an exempt child workspace
    // (scratch, direct gate staging, creation) without allowing directory listing or reading sibling entries.
    for (let dir = dirname(workspaceRoot); inside(dir, data); dir = dirname(dir)) {
      reads += ' (allow file-read-metadata (literal ' + JSON.stringify(dir) + '))'
      if (dir === data) break
    }
  }

  const runtime = backend === 'codex-cli' ? ['.codex']
    : backend === 'claude-cli' ? ['.claude', '.claude.json', 'Library/Keychains/login.keychain-db', '.local/share/claude']
    : backend === 'agy-cli' ? ['.gemini/antigravity', '.gemini/antigravity-cli', '.gemini/config', '.agents',
      'Library/Application Support/antigravity', 'Library/Application Support/Antigravity', 'Library/Keychains', '.local/bin', '.config'] : []
  const allowed = new Set([workspaceRoot, ...boundary.readableRoots.map(canonicalPath),
    ...runtime.map(name => join(home, name))])
  if (runtimeWritableDir) {
    allowed.add(canonicalPath(runtimeWritableDir))
    const login = join(runtimeWritableDir, 'auth.json')
    if (backend === 'codex-cli' && existsSync(login)) allowed.add(realpathSync(login))
  }
  if (backend === 'claude-cli') {
    const claudeDir = join(home, '.claude')
    const keychainsDir = join(home, 'Library/Keychains')
    const claudeAuthWrites: string[] = []
    if (!intersects(claudeDir, data)) {
      // Tightly scoped OAuth refresh locks and credential overflow files inside ~/.claude.
      // Sensitive sibling paths (history.jsonl, plans, sessions, projects, settings.json, ~/.claude.json) stay write-denied.
      for (const prefix of CLAUDE_AUTH_CONFIG_PREFIXES) {
        claudeAuthWrites.push('(prefix ' + JSON.stringify(join(claudeDir, prefix)) + ')')
      }
    }
    if (!intersects(keychainsDir, data)) {
      // Tightly scoped login keychain db + Security.framework lock files for Keychain write-check and OAuth token persistence.
      for (const prefix of CLAUDE_AUTH_KEYCHAIN_PREFIXES) {
        claudeAuthWrites.push('(prefix ' + JSON.stringify(join(keychainsDir, prefix)) + ')')
      }
    }
    if (claudeAuthWrites.length) scratchRule += ' (allow file-write* ' + claudeAuthWrites.join(' ') + ')'
  }
  const addNodePrefix = (binPath: string) => {
    const real = realpathSync(binPath)
    allowed.add(real)
    const dir = dirname(real)
    const prefix = basename(dir) === 'bin' ? dirname(dir) : dir
    if (inside(prefix, home) && prefix !== home) allowed.add(prefix)
  }
  if (backend === 'agy-cli') {
    const clean = argv[1] === 'conversations' && argv[2] === 'clean'
    const resume = argv.indexOf('--resume')
    const diagnostic = ['models', 'usage', 'login', '--version'].includes(argv[1] ?? '')
    const id = clean ? argv.at(-1) : resume >= 0 ? argv[resume + 1] : undefined
    for (const name of ['antigravity-cli', 'antigravity']) {
      const root = join(home, '.gemini', name)
      if (!existsSync(root) || canonicalPath(root) !== root || intersects(root, data)) continue
      const databases = join(root, 'conversations')
      const dbStat = lstatSync(databases, { throwIfNoEntry: false })
      if ((dbStat && !dbStat.isDirectory()) || canonicalPath(databases) !== databases ||
          intersects(databases, data) || (!write && intersects(databases, workspaceRoot))) continue
      if (clean || resume >= 0) {
        if (id && internalId.safeParse(id).success) {
          for (const suffix of ['', '-wal', '-shm', '-journal']) {
            const file = join(databases, id + '.db' + suffix)
            scratchRule += ' (allow file-write* (literal ' + JSON.stringify(file) + '))'
          }
        }
      } else if (!diagnostic) {
        scratchRule += ' (allow file-write* (subpath ' + JSON.stringify(databases) + '))'
      }
      for (const suffix of ['', '-wal', '-shm', '-journal'])
        scratchRule += ' (allow file-write* (literal ' + JSON.stringify(join(root, 'conversation_summaries.db' + suffix)) + '))'
    }
  }
  if (backend === 'dsh-route') {
    addNodePrefix(process.execPath)
    allowed.add(dshModules())
  }
  if (backend && argv.some(arg => arg.includes('kin-swarm-mcp.mjs'))) {
    const script = join(dirname(fileURLToPath(import.meta.resolve('dsh-kin/package.json'))), 'scripts/kin-swarm-mcp.mjs')
    if (argv.some(arg => arg === process.execPath || arg.includes(JSON.stringify(process.execPath)))) addNodePrefix(process.execPath)
    if (argv.some(arg => arg === script || arg.includes(JSON.stringify(script)))) allowed.add(realpathSync(script))
  }
  const executable = argv[0] && executablePath(resolveCliExecutable(argv[0]))
  if (executable) {
    const parent = dirname(executable)
    // A temporary script or a shell executable does not authorize its siblings.
    if (backend === 'claude-cli') {
      allowed.add(executable)
      addNodePrefix(process.execPath)
    } else if (runtime.length && inside(parent, home) && parent !== home) {
      allowed.add(parent)
      if (basename(parent) === 'bin') {
        const pkg = dirname(parent)
        if (inside(pkg, home) && pkg !== home) allowed.add(pkg)
      }
      const nm = executable.indexOf('/lib/node_modules/')
      if (nm > 0) {
        const prefix = executable.slice(0, nm)
        if (inside(prefix, home) && prefix !== home) allowed.add(prefix)
      }
      if (backend === 'codex-cli') addNodePrefix(process.execPath)
    } else {
      allowed.add(executable)
    }
  }
  for (const root of allowed) {
    if (intersects(root, data) && !(exemptChild && inside(root, workspaceRoot))) continue
    reads += allowRead(root)
  }

  if (backend === 'claude-cli') {
    const config = join(home, '.claude')
    const keychainsDir = join(home, 'Library/Keychains')
    reads += denyRead(config)
    reads += ' (allow file-read-metadata (literal ' + JSON.stringify(config) + '))'
    for (const file of ['.credentials.json', 'settings.json']) {
      reads += ' (allow file-read* (literal ' + JSON.stringify(join(config, file)) + '))'
      reads += ' (allow file-read-data (literal ' + JSON.stringify(join(config, file)) + '))'
    }
    if (!intersects(config, data)) {
      for (const prefix of CLAUDE_AUTH_CONFIG_PREFIXES) {
        reads += ' (allow file-read* (prefix ' + JSON.stringify(join(config, prefix)) + '))'
        reads += ' (allow file-read-data (prefix ' + JSON.stringify(join(config, prefix)) + '))'
      }
    }
    if (!intersects(keychainsDir, data)) {
      reads += ' (allow file-read-metadata (literal ' + JSON.stringify(keychainsDir) + '))'
      for (const prefix of CLAUDE_AUTH_KEYCHAIN_PREFIXES) {
        reads += ' (allow file-read* (prefix ' + JSON.stringify(join(keychainsDir, prefix)) + '))'
        reads += ' (allow file-read-data (prefix ' + JSON.stringify(join(keychainsDir, prefix)) + '))'
      }
    }
  }

  // Explicit exclusions take precedence even inside a granted runtime or workspace.
  const blocked = [
    ...['swarm-state', 'db', 'memory', 'wechat-archive', 'appearance', 'KIN/skills'].map(name => join(data, name)),
    ...boundary.blockedDirs ?? [], ...boundary.protectedRoots ?? [],
    ...(backend === 'claude-cli' ? [
      'history.jsonl', 'plans', 'sessions', 'projects',
    ].map(name => join(home, '.claude', name)) : []),
  ]
  for (const root of new Set(blocked.map(canonicalPath))) {
    if (root !== data && !inside(workspaceRoot, root)) reads += denyRead(root)
  }
  if (backend === 'claude-cli') {
    const flag = argv.includes('--resume') ? '--resume' : '--session-id'
    if (argv.includes(flag)) {
      const id = z.uuid().parse(argv[argv.indexOf(flag) + 1])
      if (ownedSession !== id) throw Error('claude-session-unavailable')
      const projects = join(home, '.claude', 'projects')
      const project = claudeProject(workspaceRoot)
      const file = join(project, id + '.jsonl')
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (canonicalPath(file) !== file || intersects(projects, data) ||
          (flag === '--resume' ? !stat?.isFile() || stat.nlink !== 1 : !!stat)) throw Error('claude-session-unavailable')
      for (const dir of [projects, project]) {
        reads += ' (allow file-read-metadata file-write-create (literal ' + JSON.stringify(dir) + '))'
      }
      reads += ' (allow file-read* file-read-data file-write* (literal ' + JSON.stringify(file) + '))'
    }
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
  workId: internalId, runId: internalId, generation: z.number().int().nonnegative().optional(), workspaceRoot: z.string().startsWith('/'),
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
  const ps = spawnSync('/bin/ps', ['-e', '-o', 'pid=,pgid=,lstart='], {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' },
  })
  if (ps.error || ps.signal || ps.stderr || (ps.status !== 0 && ps.status !== 1)) throw Error('recovery-conflict')
  if (ps.status === 1 && !ps.stdout.trim()) return []
  if (ps.status !== 0 || !ps.stdout.trim()) throw Error('recovery-conflict')
  return ps.stdout.trim().split('\n').flatMap(row => {
    const match = row.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!match) throw Error('recovery-conflict')
    if (Number(match[2]) !== pgid) return []
    if (!Number.isFinite(Date.parse(match[3]))) throw Error('recovery-conflict')
    return { pid: Number(match[1]), startTime: match[3] }
  })
}

function killGroup(pgid: number) {
  try { process.kill(-pgid, 'SIGKILL') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}

async function terminate(p: ActiveProc, liveHandle: boolean) {
  if (!p.pgid || !p.pid || !p.startTime) throw Error('recovery-conflict')
  let denied: unknown
  for (let i = 0; i <= 40; i++) {
    const members = group(p.pgid)
    if (!members.length) return
    const leader = members.find(m => m.pid === p.pid)
    if (leader ? leader.startTime !== p.startTime : !liveHandle && !i) throw Error('recovery-conflict')
    // A child may finish forking as its parent receives the first group signal.
    if (!i || (liveHandle && !leader && !denied)) {
      try { killGroup(p.pgid) }
      catch (error) {
        // A group in the middle of exiting can refuse signals. Only an empty group confirms exit.
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
        denied = error
      }
    }
    if (i < 40) await sleep(50)
  }
  throw Error('recovery-conflict', { cause: denied })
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
    : backend === 'dsh-route' ? /^DEEPSEEK_API_KEY$/
    : backend === 'agy-cli' ? /^(?:AGY|ANTIGRAVITY|GEMINI|GOOGLE|CLOUD)_/ : undefined
  const result = Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] =>
    pair[1] !== undefined && (base.test(pair[0]) || !!extra?.test(pair[0]))))
  if (backend === 'claude-cli') {
    for (const key of Object.keys(result)) {
      if (key === 'CLAUDE_CONFIG_DIR' || key === 'LANG' || key === 'TZ' || key.startsWith('LC_')) delete result[key]
    }
    result.LANG = 'en_US.UTF-8'
    result.LC_ALL = 'en_US.UTF-8'
    result.TZ = 'UTC'
  }
  return result
}

interface LaunchChanges { argv?: string[]; env?: Record<string, string>; revoke: () => void }
export interface CliRequest extends LockOptions {
  generation?: number
  approvedMode?: ApprovalMode
  claudeSeat?: string
  purpose?: 'specialist' | 'audit' | 'polish' | 'diagnostic' | 'clean' | 'command' | 'blind' | 'opinion' | 'gate-audit' | 'ordinary'
  onParkControl?: (control: ParkControl) => void
  prepareLaunch?: (ctx: { argv: string[]; env: Record<string, string>; cwd: string; boundary: ExecutionBoundary;
    backend: Backend; approvedMode?: ApprovalMode }) => Promise<LaunchChanges | undefined> | LaunchChanges | undefined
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
  onRollout?: (observation: QuotaObservation) => void
  onCliEvent?: (event: Record<string, unknown>) => void
  onHealth?: (state: Health) => void
  candidatePaths?: string[]
  candidateDirectories?: string[]
  onQuiet?: (state: "quiet" | "running" | "stalled") => void
  agy?: { candidates: string[]; polish: boolean }
  codexHome?: { workId: string; seat?: string; ephemeral: boolean }
  runtimeWritableDir?: string
}
export interface ProcessResult { deniedDetail?: string; code: number | null; stdout: string; stderr: string; health: Health; nativeId?: string; response?: string; changedPaths?: string[] }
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
  return dir
}

function createIsolatedCommandTmp() {
  const dir = canonicalPath(mkdtempSync(join(tmpdir(), 'kin-cmd-tmp-')))
  chmodSync(dir, 0o700)
  return dir
}

function syncCodexLogin(dir: string) {
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw Error('invalid-codex-home')
  const source = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json')
  const dest = join(dir, 'auth.json')
  if (canonicalPath(dirname(source)) === dir) throw Error('invalid-codex-home')
  const current = lstatSync(dest, { throwIfNoEntry: false })
  const loggedIn = existsSync(source)
  if (current?.isSymbolicLink() && loggedIn && readlinkSync(dest) === source) return
  if (current) unlinkSync(dest)
  if (loggedIn) symlinkSync(source, dest)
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
  private claudeSessions = new Map<string, { workId: string; generation?: number; seat: string; root: string }>()
  private dshHomes = new Map<string, string>()
  dshHome(key: string) {
    let dir = this.dshHomes.get(key)
    if (!dir) {
      dir = createIsolatedCommandTmp()
      this.dshHomes.set(key, dir)
    }
    return dir
  }
  private codexHomes = new Map<string, string>()
  runtimeHome(workId: string, seat: string, backend: Backend) {
    return backend === 'codex-cli' ? this.codexHomes.get(workId + ':' + seat)
      : backend === 'dsh-route' ? this.dshHomes.get(workId + ':' + seat) : undefined
  }
  restoreRuntime(workId: string, seat: string, backend: Backend, path: string) {
    const prefix = backend === 'codex-cli' ? 'kin-codex-home-' : 'kin-cmd-tmp-'
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) ||
        !basename(path).startsWith(prefix) || canonicalPath(path) !== path || dirname(path) !== canonicalPath(tmpdir()))
      throw Error('native-session-unavailable')
    if (backend === 'codex-cli') this.codexHomes.set(workId + ':' + seat, path)
    if (backend === 'dsh-route') this.dshHomes.set(workId + ':' + seat, path)
  }
  constructor(readonly dataDir: string, readonly sandbox: Sandbox, readonly locks: WorkspaceCoordinator = workspaceCoordinator) {}
  restoreClaudeSession(id: string, workId: string, generation: number, seat: string, root: string, erased: (source: string) => boolean) {
    z.uuid().parse(id)
    const record = new SpecialistSessions(this.dataDir).find(workId, generation, seat)
    if (!record?.claude || record.backend !== 'claude-cli' || record.nativeSessionId !== id ||
        !['ready', 'waiting-input', 'waiting-permission'].includes(record.state)) throw Error('claude-session-unavailable')
    new ClaudeAliasLedgerStore(this.dataDir).requireSession(workId, { generation, seat, nativeId: id,
      revision: record.claude.ledgerRevision, dir: root }, erased)
    const current = this.claudeSessions.get(id)
    if (current && (current.workId !== workId || current.generation !== generation || current.seat !== seat || current.root !== root))
      throw Error('claude-session-unavailable')
    this.claudeSessions.set(id, { workId, generation, seat, root })
  }
  clearClaudeSessions(workId: string) {
    for (const [id, session] of this.claudeSessions) if (session.workId === workId) this.claudeSessions.delete(id)
  }
  clearWork(workId: string) {
    this.clearClaudeSessions(workId)
    for (const [key, dir] of this.dshHomes) if (key.startsWith(workId + ':')) {
      this.dshHomes.delete(key)
      rmSync(dir, { recursive: true, force: true })
    }
    for (const [key, dir] of this.codexHomes) if (key.startsWith(workId + ':')) {
      this.codexHomes.delete(key)
      untrackCodexHome(dir)
    }
  }
  prepareCodexHome({ workId, seat = '', ephemeral }: { workId: string; seat?: string; ephemeral: boolean }) {
    const key = workId + ':' + seat
    let dir = ephemeral ? undefined : this.codexHomes.get(key)
    if (!dir || !existsSync(dir)) {
      dir = createIsolatedCodexHome()
      if (ephemeral) trackCodexHome(dir)
      if (!ephemeral) this.codexHomes.set(key, dir)
    }
    try { syncCodexLogin(dir) }
    catch (error) {
      if (ephemeral) untrackCodexHome(dir)
      throw error
    }
    return { dir, cleanup: () => {
      if (ephemeral) untrackCodexHome(dir)
      else if (existsSync(dir)) syncCodexLogin(dir)
    } }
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
      // The launch gate cannot release a backend before the running record is durable.
      if (p.state === 'starting' && !p.pid && !p.pgid && !p.startTime) {
        this.record(p, true)
        continue
      }
      try { await terminate(p, false); this.record(p, true) }
      catch (error) {
        this.locks.quarantine(p.workspaceRoot)
        this.record({ ...p, state: 'recovery-conflict' })
        console.warn('recovery-conflict', p.runId, (error as NodeJS.ErrnoException).code ?? 'unverified-process')
      }
    }
  }
  async [launch](req: CliRequest, env: Record<string, string>, revoke: () => void): Promise<ProcessResult> {
    const { signal, boundary, runId, workId, onHealth } = req
    const workspaceRoot = canonicalPath(boundary.workspaceRoot)
    if (canonicalPath(boundary.dataDir) !== canonicalPath(this.dataDir)) throw Error('invalid-data-root')
    const resolvedArgv = [resolveCliExecutable(req.argv[0]), ...req.argv.slice(1)]
    let ownedSession: string | undefined
    if (req.backend === 'claude-cli' && req.claudeSeat) {
      if (resolvedArgv.includes('--resume')) {
        ownedSession = resolvedArgv[resolvedArgv.indexOf('--resume') + 1]!
        const owner = this.claudeSessions.get(ownedSession)
        if (!owner || owner.workId !== workId || owner.generation !== req.generation ||
            owner.seat !== req.claudeSeat || owner.root !== workspaceRoot) throw Error('claude-session-unavailable')
      } else if (!resolvedArgv.includes('--no-session-persistence')) {
        ownedSession = randomUUID()
        resolvedArgv.push('--session-id', ownedSession)
      }
    }
    const argv = fullAccess(req) ? resolvedArgv : await confine(this.sandbox, resolvedArgv, boundary, req.write, signal,
      req.codexHome ? env.CODEX_HOME : req.runtimeWritableDir, req.backend, ownedSession)
    revalidate(req)
    if (readActiveProcsStrict(this.dataDir).some(p => p.runId === runId)) throw Error('duplicate-run')
    const p: ActiveProc = { workspaceRoot, runId, workId, generation: req.generation,
      pid: null, pgid: null, startTime: null, state: 'starting' }
    this.record(p)
    // The child cannot exec the backend until its PID and start time are durable.
    let child
    try {
      child = spawn('/bin/sh', ['-c', 'read -r ready <&3 && exec 3<&- && exec "$@"', 'kin', ...argv], {
        cwd: workspaceRoot, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env,
      })
    } catch (error) {
      this.record(p, true)
      throw error
    }
    const gate = child.stdio[3] as Writable
    let parked = false
    const observer = new CliObserver(req.onCliEvent)
    // Only consult the owned history for liveness. It cannot certify a resume or supply model output.
    const transcript = ownedSession && join(claudeProject(workspaceRoot), ownedSession + '.jsonl')
    const history = new CliObserver()
    let watching = !!transcript
    let stdout = '', stderr = '', diagnostic = ''
    let pendingDiagnostic = ''
    let stopped: Health | undefined
    let fault: unknown
    let finish!: () => void
    const ended = new Promise<void>(resolve => { finish = resolve })
    const failed = (error: Error) => { fault ??= error; finish() }
    child.once('error', failed).once('exit', finish)
    gate.on('error', failed)
    child.stdin.on('error', failed)
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    child.stdout.on('error', failed)
    child.stderr.on('error', failed)
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      stdout += text
      try { observer.push(text) } catch (error) { failed(error as Error) }
    })
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      stderr += text
      observer.last = Date.now()
      const lines = (pendingDiagnostic + text).split(/\r?\n/)
      pendingDiagnostic = lines.pop()!
      for (const line of lines) {
        if (line.trim() && line !== diagnostic) { diagnostic = line; observer.progress = observer.last }
      }
      if (/\[y\/N\]\s*$/i.test(stderr)) { stopped = 'interactive'; finish() }
    })
    const timer = setInterval(() => {
      if (parked) return
      if (watching && transcript && existsSync(transcript)) {
        try {
          if (canonicalPath(transcript) !== transcript) throw Error('invalid-transcript')
          history.read(transcript, resolvedArgv.includes('--resume'))
          observer.last = Math.max(observer.last, history.last)
          observer.progress = Math.max(observer.progress, history.progress)
        } catch { watching = false; diagnostic = 'transcript-unavailable' }
      }
      const state = observer.state(req.silenceMs, req.stallMs)
      req.onQuiet?.(state)
      if (state === 'stalled') stopped = state
      else if (state === 'quiet' && !dispatch(req)) stopped = 'silent'
      if (stopped) finish()
    }, Math.max(1, Math.min(1000, req.silenceMs, req.stallMs)))
    signal.addEventListener('abort', finish, { once: true })
    try {
      req.onParkControl?.({ setParked(value) {
        if (parked && !value) observer.last = observer.progress = Date.now()
        parked = value
      } })
      if (child.pid) {
        const leader = group(child.pid).find(m => m.pid === child.pid)
        if (!leader) throw Error('recovery-conflict')
        p.pid = p.pgid = child.pid
        p.startTime = leader.startTime
        p.state = 'running'
        this.record(p)
        signal.throwIfAborted()
        onHealth?.('running')
        revalidate(req)
        gate.end('ready\n')
        // Even an empty string issues a write, which can race a fast command's exit (EPIPE).
        child.stdin.end(req.input || undefined)
      }
      await ended
    } finally {
      clearInterval(timer)
      signal.removeEventListener('abort', finish)
      revoke()
      try {
        try {
          if (p.pid) await terminate(p, true)
          else if (child.pid) killGroup(child.pid)
        } finally { gate.destroy() }
        await closed
        this.record(p, true)
      } catch (error) { this.conflict(p, error) }
    }
    signal.throwIfAborted()
    if (fault) throw fault
    const code = child.exitCode
    const health = stopped ?? classifyProcessHealth(code, stdout, stderr, req.backend)
    if (ownedSession && req.claudeSeat) {
      const session = parseCliEvents(stdout).find(e => typeof e.session_id === 'string')?.session_id
      if (session && session !== ownedSession) throw Error('claude-session-unavailable')
      if (session) this.claudeSessions.set(ownedSession, { workId, generation: req.generation, seat: req.claudeSeat, root: workspaceRoot })
    }
    return { code, stdout, stderr, health }
  }
}

function dispatch(req: CliRequest) {
  return (!!req.backend?.endsWith('-cli') || req.backend === 'dsh-route') && !!req.purpose &&
    ['ordinary', 'specialist', 'audit', 'gate-audit', 'polish', 'blind', 'opinion'].includes(req.purpose)
}
function fullAccess(req: CliRequest) {
  return req.backend !== 'claude-cli' && dispatch(req) && req.approvedMode === 'yolo'
}
function revalidate(req: CliRequest) {
  req.signal.throwIfAborted()
  req.beforeStart?.()
  req.signal.throwIfAborted()
  assertOnline()
}

export async function execExternalCli(host: HostProcessRunner, req: CliRequest) {
  assertOnline()
  req.signal.throwIfAborted()
  req.onHealth?.('queued')
  const writer = req.write || fullAccess(req)
  const start = async () => {
    revalidate(req)
    req.onHealth?.('starting')
    const paths = req.agy?.candidates ?? req.candidatePaths
    const boundary = fullAccess(req) ? { ...req.boundary, writableRoots: [req.boundary.workspaceRoot] } : req.boundary
    const changes = writer && (paths?.length || req.candidateDirectories?.length) ? trackCandidates(boundary, paths, req.candidateDirectories) : undefined
    const env = childEnvironment(process.env, req.backend)
    const codex = req.codexHome ? host.prepareCodexHome(req.codexHome) : undefined
    if (req.backend === 'dsh-route' && req.runtimeWritableDir) env.DSH_HOME = req.runtimeWritableDir
    if (codex) env.CODEX_HOME = codex.dir
    const cmdTmp = (req.purpose === 'command' || req.backend === 'claude-cli') && !codex && !req.runtimeWritableDir ? createIsolatedCommandTmp() : undefined
    if (cmdTmp && req.purpose === 'command') env.TMPDIR = cmdTmp
    let prepared: LaunchChanges | undefined
    let revokeFailure: unknown
    const revoke = () => {
      const grant = prepared
      prepared = undefined
      try { grant?.revoke() } catch (error) { revokeFailure = error }
    }
    try {
      if (req.backend && dispatch(req) && req.prepareLaunch && (req.purpose === 'ordinary' || req.purpose === 'specialist')) {
        revalidate(req)
        prepared = await req.prepareLaunch({ argv: [...req.argv], env: { ...env }, cwd: canonicalPath(req.boundary.workspaceRoot),
          boundary: req.boundary, backend: req.backend, approvedMode: req.approvedMode })
        req.signal.addEventListener('abort', revoke, { once: true })
        revalidate(req)
      }
      const claudeTmpEnv = cmdTmp && req.backend === 'claude-cli' ? { TMPDIR: cmdTmp, CLAUDE_CODE_TMPDIR: cmdTmp } : undefined
      const launchReq = { ...(prepared?.argv ? { ...req, argv: prepared.argv } : req), ...(cmdTmp ? { runtimeWritableDir: cmdTmp } : {}) }
      const raw = await host[launch](launchReq, { ...env, ...claudeTmpEnv, ...prepared?.env }, revoke)
      if (codex && req.onRollout) {
        const thread = parseCliEvents(raw.stdout).find(e => e.type === 'thread.started')?.thread_id
        const obs = typeof thread === 'string' && readCodexRollout(codex.dir, thread)
        if (obs) req.onRollout(obs)
      }
      const changedPaths = changes?.()
      const result = req.agy ? assessAgy(raw, !!changedPaths?.length, req.agy.polish ? 'polish' : req.purpose ?? 'ordinary') : raw
      if (changedPaths) result.changedPaths = changedPaths
      req.onHealth?.(result.health)
      return result
    } finally {
      req.signal.removeEventListener('abort', revoke)
      revoke()
      if (codex && !readActiveProcsStrict(host.dataDir).some(p => p.runId === req.runId)) codex.cleanup()
      if (cmdTmp && !readActiveProcsStrict(host.dataDir).some(p => p.runId === req.runId)) rmSync(cmdTmp, { recursive: true, force: true })
      if (revokeFailure) throw revokeFailure
    }
  }
  return writer ? host.locks.withLock(req.boundary.lockRoot ?? req.boundary.workspaceRoot, start, req.signal, req) : start()
}

function maintenanceRequest(req: Omit<CliRequest, 'argv' | 'write'>) {
  const { workId, generation, runId, boundary, signal, silenceMs, stallMs, beforeStart, onHealth } = req
  return { workId, generation, runId, boundary, signal, silenceMs, stallMs, beforeStart, onHealth }
}
export function workExecCommand(host: HostProcessRunner, req: Omit<CliRequest, 'argv' | 'write'>, command: string) {
  const denial = preExecuteWorkCommand(req.boundary)
  if (denial) throw Error(denial.reason)
  return execExternalCli(host, { ...maintenanceRequest(req), purpose: 'command', argv: ['/bin/bash', '-c', command], write: true })
}

export interface SpecialistRequest extends Omit<CliRequest, 'argv' | 'input'> {
  profile: SpecialistProfile
  prompt: string
  resume?: string
  ephemeral?: boolean
  needsApproval?: boolean
}
function dshModules() {
  return resolve(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))), '../..')
}
export function cliArguments(req: SpecialistRequest) {
  const { profile: p, resume, write, ephemeral } = req
  const bypass = (req.approvedMode ?? p.approvalMode) === 'yolo'
  const binary = p.binaryPath ?? p.backend.replace(/-cli$/, '')
  if (resume && (ephemeral || req.purpose === 'audit' || req.purpose === 'gate-audit' || req.boundary.tainted || req.boundary.requireErasableStorage))
    throw Error('unsupported')
  if (resume) internalId.parse(resume)
  const model = p.model.trim()
  switch (p.backend) {
    case 'dsh-route':
      return [p.binaryPath ?? join(dshModules(), '.bin/dsh'),
        'headless', '--json', ...(resume ? ['--session-id', resume] : []), '--permission-mode', write ? 'workspace-write' : 'read-only', '-']
    case 'codex-cli':
      if (resume) z.uuid().parse(resume)
      // Non-yolo calls use the outer Seatbelt policy.
      // Passing codex's inner -s fails with nested sandbox_apply EPERM on macOS; --dangerously-bypass-approvals-and-sandbox
      // is explicitly designed for externally sandboxed hosts.
      return [binary, 'exec', '-C', canonicalPath(req.boundary.workspaceRoot), '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-c', 'approval_policy="never"', '--json', '-m', model,
        ...(p.reasoningEffort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(p.reasoningEffort)] : []),
        ...(ephemeral ? ['--ephemeral'] : []), ...(resume ? ['resume', resume] : []), '-']
    case 'claude-cli': {
      const restrictedAddDir = !bypass && !write && req.boundary.inputsDir
        ? ['--add-dir', canonicalPath(req.boundary.inputsDir)] : []
      return [binary, '--print', '--output-format', 'stream-json', '--verbose', '--model', model,
        ...(p.reasoningEffort ? ['--effort', p.reasoningEffort] : []),
        '--disable-slash-commands', ...(bypass ? [] : ['--permission-prompts', 'none']), '--strict-mcp-config',
        '--setting-sources', 'user',
        ...(!resume && ephemeral !== false ? ['--no-session-persistence'] : []),
        ...(bypass ? ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions']
          : !write ? ['--restricted', '--tools', 'Read,Glob,Grep', '--disallowedTools', 'Bash,Edit,Write', ...restrictedAddDir]
          : ['--permission-mode', 'acceptEdits']),
        ...(resume ? ['--resume', resume] : [])]
    }
    case 'agy-cli':
      // Outer Seatbelt enforces read-only when !write; --mode plan is ignored with --disable-slash-commands.
      return [binary, '--model', model, '--output-format', 'stream-json',
        '--disable-slash-commands', ...(bypass ? ['--dangerously-skip-permissions'] : []), '--mode', 'auto',
        ...(p.reasoningEffort && !hasEmbeddedAgyEffort(model) ? ['--effort', p.reasoningEffort] : []), ...(resume ? ['--resume', resume] : []),
        '--print=' + (req.prompt ?? '')]
    default: throw Error('unsupported')
  }
}
export function cliDiagnostic(host: HostProcessRunner, req: SpecialistRequest, action: 'models' | 'version' | 'auth' | 'clean' | 'usage', id?: string) {
  assertOnline()
  const { backend, binaryPath } = req.profile
  if (!backend.endsWith('-cli') || ((action === 'models' || action === 'clean' || action === 'usage') && backend !== 'agy-cli')) throw Error('unsupported')
  const args = action === 'models' ? ['models'] : action === 'usage' ? ['usage', '--json'] : action === 'clean' ? ['conversations', 'clean', '--yes', internalId.parse(id)]
    : action === 'auth' ? backend === 'codex-cli' ? ['login', 'status']
      : backend === 'agy-cli' ? ['login', '--status'] : ['auth', 'status']
    : ['--version']
  return execExternalCli(host, { ...maintenanceRequest(req), backend, purpose: action === 'clean' ? 'clean' : 'diagnostic',
    argv: [binaryPath ?? backend.slice(0, -4), ...args], write: action === 'clean' })
}
export function parseCliEvents(stdout: string) {
  return stdout.split(/\r?\n/).flatMap(line => {
    if (!line.trimStart().startsWith('{')) return []
    try { return [JSON.parse(line) as Record<string, unknown>] }
    catch (error) { if (error instanceof SyntaxError) return []; throw error }
  })
}
export function trackCandidates(boundary: ExecutionBoundary, paths: readonly string[] = [], directories: readonly string[] = []) {
  const dirs = [...directories, ...paths.filter(p => p.endsWith('/'))]
  const check = (path: string) => {
    const raw = resolve(boundary.workspaceRoot, path)
    const file = guardedPath(boundary, raw, true)
    if (file !== raw) throw Error('invalid-candidate')
    return file
  }
  const snapshot = () => {
    const files = new Map<string, string | undefined>()
    const walk = (path: string) => {
      const dir = check(path)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (!stat) return
      if (!stat.isDirectory()) throw Error('invalid-candidate')
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = check(join(dir, entry.name))
        if (entry.isDirectory()) walk(file)
        else files.set(file, fingerprint(file))
      }
    }
    for (const path of paths) if (!path.endsWith('/')) {
      const file = check(path)
      files.set(file, fingerprint(file))
    }
    for (const dir of dirs) walk(dir)
    return files
  }
  const before = snapshot()
  return () => {
    const after = snapshot()
    return [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file))
  }
}
function fingerprint(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid-candidate')
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
// Seatbelt may prevent AGY from persisting its own conversation/runtime state and its Go runtime emits non-fatal glog lines.
const AGY_STATE_LOG_RE = /(?:antigravity-cli|\.gemini\/antigravity(?:\/|$)|Application Support\/antigravity|attempt to write a readonly database|^[IWE]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ [\w.-]+\.go:\d+\])/i
const STRONG_AUTH_RE = /(?:failed to authenticate|oauth(?: access)? token (?:has )?expired|oauth token revoked|re-authenticate|authentication[_ ]failed|authentication[_ ]error|authentication required|could not refresh your login|login required|api error:\s*401\b)/i
const AUTH_RE = /(?:unauthorized|login required|failed to authenticate|oauth(?: access)? token (?:has )?expired|oauth token revoked|re-authenticate|authentication[_ ]failed|authentication[_ ]error|authentication required|could not refresh your login|\b401\b)/i
const RATE_LIMIT_RE = /rate[._ -]?limit|\b429\b/i
const PERMISSION_DENIED_RE = /permission[_. -]denied|not permitted|\b(?:EACCES|EPERM|EROFS)\b|read-only file system/i

function collectDiagnosticStrings(value: unknown, out: string[], depth = 0) {
  if (value == null || depth > 3) return
  if (typeof value === 'string') {
    if (value.trim()) out.push(value)
    return
  }
  if (typeof value === 'number') {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDiagnosticStrings(item, out, depth + 1)
    return
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    for (const key of ['message', 'text', 'error', 'result', 'code', 'status', 'api_error_status', 'api_error_type', 'error_status', 'detail', 'reason', 'content']) {
      if (key in obj) collectDiagnosticStrings(obj[key], out, depth + 1)
    }
  }
}

function extractStdoutDiagnostics(stdout: string) {
  const plain: string[] = []
  const terminal: Record<string, unknown>[] = []
  const auxiliary: Record<string, unknown>[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!trimmed.startsWith('{')) {
      plain.push(trimmed)
      continue
    }
    let parsed: unknown
    try { parsed = JSON.parse(trimmed) } catch { plain.push(trimmed); continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const e = parsed as Record<string, unknown>
    const agyResult = e.event === 'result' && e.result && typeof e.result === 'object' && !Array.isArray(e.result)
      ? e.result as Record<string, unknown> : undefined
    if ((e.type === 'final' && (e.reason as { kind?: string })?.kind === 'error') || (e.type === 'result' && e.is_error === true) || e.type === 'turn.failed' || e.type === 'error' || e.event === 'error' ||
        (agyResult && (agyResult.error || (typeof agyResult.status === 'string' && agyResult.status !== 'SUCCESS')))) {
      terminal.push(e)
    } else if ((e.type === 'assistant' && (e.is_api_error_message === true || e.error)) ||
        (e.type === 'system' && e.subtype === 'api_retry' && (e.error || e.error_status))) {
      auxiliary.push(e)
    }
  }
  const structured: string[] = []
  for (const frame of terminal.length ? terminal : auxiliary) collectDiagnosticStrings(frame, structured)
  return { structured: structured.join('\n'), plain: plain.join('\n') }
}

export function classifyProcessHealth(code: number | null, stdout: string, stderr: string, backend?: Backend): Health {
  if (code === 0) return 'completed'
  const effectiveStderr = backend === 'agy-cli'
    ? stderr.split(/\r?\n/).filter(line => !AGY_STATE_LOG_RE.test(line)).join('\n')
    : stderr
  const { structured, plain } = extractStdoutDiagnostics(stdout)
  const cliStdout = [structured, plain].filter(Boolean).join('\n')
  if (AUTH_RE.test(effectiveStderr) || STRONG_AUTH_RE.test(cliStdout) ||
      (backend?.endsWith('-cli') && AUTH_RE.test(cliStdout))) return 'auth-required'
  if (RATE_LIMIT_RE.test(effectiveStderr) ||
      (backend?.endsWith('-cli') && RATE_LIMIT_RE.test(structured || plain))) return 'rate-limited'
  if (PERMISSION_DENIED_RE.test(effectiveStderr) || PERMISSION_DENIED_RE.test(structured)) return 'permission-denied'
  return 'failed'
}

export function assessAgy(result: ProcessResult, changed: boolean, purpose: boolean | CliRequest['purpose'] = false): ProcessResult {
  const ordinary = purpose === false || purpose === 'ordinary' || purpose === 'specialist'
  const polish = purpose === true || purpose === 'polish'
  const events = parseCliEvents(result.stdout)
  const final = events.findLast(e => e.event === 'result')
  const payload = final?.result as { status?: string; error?: unknown; conversation_id?: string; response?: string; denied_actions?: unknown[] } | undefined
  const denied = /denied|not permitted|permission required|not allowed|refused|未授权|无权/i
  const diagnostics = result.stderr.split(/\r?\n/).filter(line => !AGY_STATE_LOG_RE.test(line)).join('\n')
  let globalDenial = denied.test(diagnostics) || result.health === 'permission-denied'
  let failed = /\b(?:error|fatal|failed)\b/i.test(diagnostics) || result.code !== 0 || result.health !== 'completed' ||
    events.length !== result.stdout.split(/\r?\n/).filter(line => line.trim()).length ||
    events.at(-1) !== final || events.filter(e => e.event === 'result').length !== 1 ||
    payload?.status !== 'SUCCESS' || typeof payload.response !== 'string' || !payload.response.trim() || (polish && !changed)
  const actions = new Set<string>()
  for (const e of events) {
    const step = e.step_update as { state?: string; step_type?: string; tool_info?: { name?: string; error?: unknown }; error?: unknown } | undefined
    if (typeof e.event !== 'string' || e.success === false) failed = true
    const error = e.error || (e.event === 'error' && e.message)
    if (denied.test(JSON.stringify([error, e.status, e.event]))) {
      if (e.event === 'tool' && typeof e.name === 'string' && e.name.trim()) actions.add(e.name)
      else globalDenial = true
    } else if (error || e.event === 'error' || e.status === 'ERROR' || e.status === 'FAILED') failed = true
    if (step) {
      const toolError = step.tool_info?.error
      if (denied.test(JSON.stringify([step.state, step.error, toolError]))) {
        if (step.step_type === 'tool' && step.tool_info) actions.add(step.tool_info.name || '工具调用')
        else globalDenial = true
      } else if (step.error || (!(step.step_type === 'tool' && step.tool_info) &&
          (step.state === 'ERROR' || step.state === 'FAILED' || toolError))) failed = true
    }
  }
  if (payload?.error) failed = true
  if (denied.test(JSON.stringify([payload?.status, payload?.error]))) globalDenial = true
  if (payload?.denied_actions != null) {
    if (!Array.isArray(payload.denied_actions)) globalDenial = true
    else for (const item of payload.denied_actions) {
      const action = item as { action?: string; tool_name?: string; scope?: string }
      const name = action?.tool_name ?? action?.action
      if (typeof name !== 'string' || !name.trim() || (action.scope && action.scope !== 'tool') ||
          (!action.tool_name && action.scope !== 'tool' && !/^(?:read_file|write_file|edit_file|run_command|list_directory|search_files)$/.test(name)))
        globalDenial = true
      else actions.add(name)
    }
  }
  const refused = globalDenial || (actions.size > 0 && (!ordinary || failed))
  const health = refused ? 'permission-denied' : result.health !== 'completed' ? result.health : failed ? 'failed' : 'completed'
  const init = events.find(e => e.event === 'init')?.init as { conversation_id?: string } | undefined
  const nativeId = payload?.conversation_id ?? init?.conversation_id ?? events.map(nativeSession).find(Boolean)
  const response = health !== 'completed' ? undefined : actions.size
    ? payload!.response + '\n\n以下操作未获授权，未能完成：' + [...actions].join('、') : payload!.response
  return { ...result, health, nativeId: typeof nativeId === 'string' ? nativeId : undefined, response,
    ...(refused && actions.size ? { deniedDetail: [...actions].join('、') } : {}) }
}

export interface Activation {
  result: Promise<ProcessResult>
  dispose(): Promise<void> | void
}
export interface BackendServices {
  host: HostProcessRunner
  startIsolated?: (request: SpecialistRequest & { agentPreset: 'kin-swarm-isolated' }) => Promise<Activation>
  preferIsolatedDsh?: boolean
  /** In-memory fixtures implement this instead of calling the process entry point. */
  synthetic?: (request: SpecialistRequest) => Promise<ProcessResult>
}
function deniedDetail(result: ProcessResult, root: string) {
  const clean = (value: string) => sanitizeDistillText(value.replaceAll(root + '/', '')).replace(/\s+/g, ' ').slice(0, 180)
  if (result.deniedDetail) return clean(result.deniedDetail)
  const denial = (value: string) => value.split(/\r?\n/).find(line =>
    PERMISSION_DENIED_RE.test(line) || /approval[_. -](required|unavailable)|权限不足/i.test(line))
  for (const event of parseCliEvents(result.stdout).reverse()) {
    const denied = Array.isArray(event.permission_denials) && event.permission_denials[0]
    if (denied) {
      const path = denied.tool_input?.file_path ?? denied.tool_input?.path ?? denied.tool_input?.command?.split?.(/\s+/)[0]
      const action = [denied.tool_name, path].filter(v => typeof v === 'string').join(' ')
      if (action) return clean(action)
    }
    const item = event.item as { aggregated_output?: string } | undefined
    const error = event.error as { message?: string; code?: string } | undefined
    for (const detail of [item?.aggregated_output, error?.message, error?.code, event.error]) {
      const line = typeof detail === 'string' && denial(detail)
      if (line) return clean(line)
    }
  }
  const { structured, plain } = extractStdoutDiagnostics(result.stdout)
  return clean(denial(result.stderr) ?? denial(structured) ?? denial(plain) ?? denial(result.response ?? '') ?? '')
}

export async function runSpecialist(services: BackendServices, req: SpecialistRequest): Promise<ProcessResult> {
  const result = await executeSpecialist(services, req)
  if (result.health !== 'permission-denied') return result
  return { ...result, deniedDetail: deniedDetail(result, req.boundary.workspaceRoot) }
}

async function executeSpecialist(services: BackendServices, req: SpecialistRequest): Promise<ProcessResult> {
  const { signal, profile, boundary } = req
  const unsupported: ProcessResult = { health: 'unsupported', code: null, stdout: '', stderr: '' }
  signal.throwIfAborted()
  if (!profile.enabled || boundary.tainted || boundary.requireErasableStorage || profile.backend === 'kin-ephemeral' ||
      ((req.purpose === 'gate-audit' || req.purpose === 'audit') && (req.resume || req.write))) return unsupported
  if (profile.backend !== 'dsh-route' && (boundary.strictIsolation || boundary.writeScope === 'strict-roots-only')) return unsupported
  if (services.synthetic) {
    req.beforeStart?.()
    const result = await services.synthetic(req)
    signal.throwIfAborted()
    if (!result.nativeId) {
      const id = parseCliEvents(result.stdout).map(nativeSession).find(Boolean)
      if (id) return { ...result, nativeId: id }
    }
    return result
  }
  if (profile.backend === 'dsh-route' && (req.ephemeral || boundary.strictIsolation || boundary.writeScope === 'strict-roots-only' ||
      (!req.resume && (services.preferIsolatedDsh || isExternalExecDisabled())))) {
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
    const outcome = Promise.race([cancelled, handle.result]).then(result => ({ result }), error => ({ error }))
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      req.onHealth?.('running')
      const settled = await outcome
      signal.throwIfAborted()
      if ('error' in settled) throw settled.error
      return settled.result
    } finally {
      signal.removeEventListener('abort', abort)
      await dispose()
    }
  }
  assertOnline()
  const result = await execExternalCli(services.host, { ...req, purpose: req.purpose ?? 'specialist', backend: profile.backend, argv: cliArguments(req),
    runtimeWritableDir: profile.backend === 'dsh-route' ? services.host.dshHome(req.workId + ':' + profile.id) : req.runtimeWritableDir,
    claudeSeat: profile.backend === 'claude-cli' ? profile.id : undefined,
    input: profile.backend === 'agy-cli' ? undefined : req.prompt,
    agy: profile.backend === 'agy-cli' ? { candidates: req.candidatePaths ?? [], polish: req.purpose === 'polish' } : undefined,
    codexHome: profile.backend === 'codex-cli' ? { workId: req.workId, seat: profile.id, ephemeral: !!req.ephemeral || req.purpose === 'gate-audit' || req.purpose === 'audit' } : undefined })
  if (profile.backend !== 'agy-cli') {
    const events = parseCliEvents(result.stdout)
    const nativeId = events.map(nativeSession).find(Boolean)
    const final = events.at(-1)
    if (final && (final.type === 'final' || final.type === 'result') &&
        nativeSession(final) && nativeSession(final) !== nativeId) throw Error('native-session-mismatch')
    if (profile.backend === 'dsh-route') {
      const reason = final?.reason as { kind?: string } | undefined
      const ok = final?.type === 'final' && reason?.kind === 'completed' && result.code === 0
      const denied = events.some(e => e.type === 'tool_result' && e.status === 'error' &&
        /permission[_. -]denied|approval[_. -](?:required|unavailable)|EACCES/i.test(JSON.stringify(e.error ?? {})))
      const health = denied && ['completed', 'failed'].includes(result.health) ? 'permission-denied'
        : !ok && result.health === 'completed' ? 'failed' : result.health
      return { ...result, nativeId, health,
        response: ok && typeof final?.text === 'string' ? final.text : undefined }
    }
    const last = events.findLast(e => e.type === 'result' || e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error')
    const complete = profile.backend === 'codex-cli' ? last?.type === 'turn.completed'
      : last?.type === 'result' && !last.is_error
    let health = result.health
    if (health === 'completed' && !complete) {
      const classified = classifyProcessHealth(1, result.stdout, result.stderr, profile.backend)
      health = ['auth-required', 'rate-limited', 'permission-denied'].includes(classified) ? classified : 'failed'
    }
    if (profile.backend === 'codex-cli' && ['completed', 'failed'].includes(health) && events.some(e => {
      const item = e.item as { type?: string; status?: string; exit_code?: number; aggregated_output?: string } | undefined
      return e.type === 'item.completed' && item?.type === 'command_execution' &&
        (item.status === 'failed' || !!item.exit_code) && PERMISSION_DENIED_RE.test(item.aggregated_output ?? '')
    })) {
      const recovered = req.write && health === 'completed' && complete && events.some(e => {
        const item = e.item as { type?: string; text?: string } | undefined
        return e.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string' && !!item.text.trim()
      })
      if (!recovered) health = 'permission-denied'
    }
    if (profile.backend === 'claude-cli' && last?.type === 'result' && Array.isArray(last.permission_denials) &&
        last.permission_denials.length && !['auth-required', 'rate-limited'].includes(health)) {
      const recovered = req.write && health === 'completed' && complete &&
        typeof last.result === 'string' && !!last.result.trim()
      if (!recovered) health = 'permission-denied'
    }
    return { ...result, health, nativeId: typeof nativeId === 'string' ? nativeId : undefined }
  }
  return result
}

type Capacity = Pick<OrchestratorConfig, 'maxGlobalSlots' | 'backendSlots' | 'maxSlotsPerWork'>
type Slot = { backend: Backend; workId: string; tag?: string }

/** Share one pool across Works. Skip saturated backends without overtaking a runnable waiter. */
export class BackendSlots {
  private active = new Set<Slot>()
  private waiting = new Set<Slot & { signal: AbortSignal; cancel(reason: unknown): void; start(): void }>()
  constructor(private config: Capacity) {}

  refreshCapacity(config = this.config, valid?: (tag: string) => boolean) {
    this.config = config
    for (const ticket of this.waiting) {
      if (ticket.signal.aborted) ticket.cancel(ticket.signal.reason)
      else if (valid && ticket.tag !== undefined && !valid(ticket.tag)) ticket.cancel(Error('config-changed'))
    }
    for (const ticket of this.waiting) {
      if (this.active.size >= config.maxGlobalSlots) break
      const active = [...this.active]
      if (active.filter(a => a.backend === ticket.backend).length >= config.backendSlots[ticket.backend] ||
          active.filter(a => a.workId === ticket.workId).length >= config.maxSlotsPerWork) continue
      ticket.start()
    }
  }

  acquire(backend: Backend, workId: string, signal: AbortSignal, tag?: string): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const slot = { backend, workId, tag }
      const abort = () => ticket.cancel(signal.reason)
      const remove = () => {
        signal.removeEventListener('abort', abort)
        return this.waiting.delete(ticket)
      }
      const ticket = { ...slot, signal,
        cancel: (reason: unknown) => { if (remove()) reject(reason) },
        start: () => {
          if (!remove()) return
          this.active.add(slot)
          resolve(() => { if (this.active.delete(slot)) this.refreshCapacity() })
        },
      }
      this.waiting.add(ticket)
      signal.addEventListener('abort', abort, { once: true })
      this.refreshCapacity()
    })
  }
}
