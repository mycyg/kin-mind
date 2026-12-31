import { closeSync, lstatSync, openSync, readSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { LockControl } from './swarm-contracts.js'
import { expandRootPath, hasSensitiveSegment, isSafeReadablePath as checkFile } from './workspace-watch.js'

/** Resolve prospective files too. A dangling link is not a missing directory. */
export function canonicalPath(path: string): string {
  const p = resolve(expandRootPath(path))
  const tail: string[] = []
  let parent = p
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (dirname(parent) === parent) throw Error('path-unresolvable')
    tail.unshift(parent.slice(dirname(parent).length).replace(/^\/+/, ''))
    parent = dirname(parent)
  }
  return join(realpathSync(parent), ...tail)
}

export function inside(path: string, root: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
export function intersects(a: string, b: string) {
  const fold = (s: string) => process.platform === 'darwin' ? s.normalize('NFC').toLowerCase() : s
  return inside(fold(a), fold(b)) || inside(fold(b), fold(a))
}

export type WriteScope = 'workspace-sandbox' | 'strict-roots-only'
export interface ExecutionBoundary {
  workspaceRoot: string
  lockRoot?: string
  dataDir: string
  readableRoots: readonly string[]
  writableRoots: readonly string[]
  readOnlyRoots?: readonly string[]
  blockedDirs?: readonly string[]
  exemptDirs?: readonly string[]
  protectedRoots?: readonly string[]
  inputsDir?: string
  writeScope: WriteScope
  strictIsolation: boolean
  network: boolean
  allowShell: boolean
  allowExternalEffects: boolean
  tainted?: 'wechat-sensitive' | false
  requireErasableStorage?: boolean
}

export function checkEffectiveWritableRootOverlap(effectiveWritableRoots: readonly string[], protectedRoots: readonly string[]) {
  const roots = [...new Set([...effectiveWritableRoots, '/tmp', tmpdir()].map(canonicalPath))]
  for (const path of protectedRoots.map(canonicalPath)) {
    if (roots.some(root => intersects(root, path))) throw Error('sandbox-writable-overlap')
  }
  return roots
}

type GuardOptions = Pick<ExecutionBoundary, 'blockedDirs' | 'exemptDirs' | 'tainted' | 'requireErasableStorage'> & { dataDir?: string; workspaceRoot?: string }
export function isSafeReadablePath(path: string, roots: readonly string[], options: GuardOptions = {}) {
  const deny = { ok: false, reason: 'protected-runtime-directory-blocked', realPath: undefined }
  try {
    const allowSensitive = (options.tainted || options.requireErasableStorage) &&
      options.workspaceRoot && hasSensitiveSegment(expandRootPath(options.workspaceRoot))
    const result = checkFile(path, roots, allowSensitive ? { allowKinSensitiveUnder: options.workspaceRoot } : undefined)
    if (!result.ok || !result.realPath) return result
    const target = canonicalPath(path)
    const lexical = resolve(expandRootPath(path))
    const workspace = options.workspaceRoot && canonicalPath(options.workspaceRoot)
    const data = options.dataDir && canonicalPath(options.dataDir)
    const blocks = [...(options.blockedDirs ?? [])]
    if (data) blocks.push(data, join(data, 'swarm-state'))
    if (workspace) blocks.push(join(workspace, '.kin-context'))
    for (const p of [lexical, target]) {
      if (p.split(sep).some(part => /^(?:\.kin-context|\.git|swarm-state)$/i.test(part))) return deny
      for (const block of blocks) {
        const b = canonicalPath(block)
        if (!inside(p, b) && !inside(p, resolve(expandRootPath(block)))) continue
        // Only a specifically authorised child of dataDir may cross its enclosing fence.
        if (b === data && options.exemptDirs?.some(dir => {
          const ex = canonicalPath(dir)
          const skills = join(data, 'KIN', 'skills')
          const authorized = ex === skills ? !options.tainted && !options.requireErasableStorage
            : workspace && inside(ex, workspace)
          return authorized && ex !== data && inside(ex, data) && inside(target, ex)
        })) continue
        return deny
      }
    }
    if (target !== result.realPath) return deny
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) return deny
    return result
  } catch (error) {
    return { ...deny, reason: (error as NodeJS.ErrnoException).code ?? 'path-unresolvable' }
  }
}

export function guardedPath(boundary: ExecutionBoundary, path: string, write = false) {
  if (!path?.trim()) throw Error('empty-path')
  const candidate = resolve(boundary.workspaceRoot, path)
  if (write && boundary.tainted) throw Error('managed-output-required')
  const result = isSafeReadablePath(candidate, write ? boundary.writableRoots : boundary.readableRoots, boundary)
  if (!result.ok || !result.realPath) throw Error(result.reason)
  const target = result.realPath
  if (write && [...(boundary.readOnlyRoots ?? []), ...(boundary.inputsDir ? [boundary.inputsDir] : [])]
    .some(r => inside(target, canonicalPath(r)))) throw Error('read-only')
  return target
}

export function validateReadImagePath(args: { file_path: string }, boundary: ExecutionBoundary) {
  const path = guardedPath(boundary, args.file_path)
  if (!lstatSync(path).isFile()) throw Error('not-file')
  return path
}

export interface SearchRequest { path?: string; glob?: string; grep?: string }
export interface SearchOptions { skipDirs?: ReadonlySet<string> }
type SearchHit = { path: string; line?: number; text?: string; truncated?: true }

// Build snapshots must be synchronous and complete. Interactive callers yield between blocks.
export function workSearchFiles(args: SearchRequest, boundary: ExecutionBoundary, signal?: AbortSignal, mode: 'search' | 'baseline' = 'search', options?: SearchOptions) {
  const scan = scanFiles(args, boundary, signal, mode, options)
  let next = scan.next()
  while (!next.done) next = scan.next()
  return next.value
}

export async function interactiveSearch(args: SearchRequest, boundary: ExecutionBoundary, signal?: AbortSignal) {
  const scan = scanFiles(args, boundary, signal, 'search')
  for (;;) {
    const next = scan.next()
    if (next.done) return next.value
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

function* scanFiles(args: SearchRequest, boundary: ExecutionBoundary, signal: AbortSignal | undefined, mode: 'search' | 'baseline', options?: SearchOptions): Generator<void, SearchHit[]> {
  const root = guardedPath(boundary, args.path ?? '.')
  const hits: SearchHit[] = []
  const skip = mode === 'search' ? new Set(['node_modules', '.git', '.venv', '__pycache__']) : options?.skipDirs
  const limit = 8 * 1024 * 1024
  const buffer = args.grep ? Buffer.allocUnsafe(64 * 1024) : undefined
  let remaining = 256 * 1024
  let stopped = false
  let visited = 0
  function add(hit: SearchHit) {
    if (mode === 'search') {
      remaining -= hit.path.length + (hit.text?.length ?? 0) + 48
      if (remaining < 0) {
        hits.push({ path: hit.path, truncated: true, text: '搜索结果过多，已截断。请缩小目录或指定更具体的关键词。' })
        stopped = true
        return
      }
    }
    hits.push(hit)
  }
  function* search(file: string): Generator<void> {
    const path = file === root ? basename(file) : relative(root, file)
    if (args.glob && !matchesGlob(path, args.glob)) return
    if (!args.grep || !buffer) { add({ path }); return }
    const initial = hits.length, budget = remaining
    try {
      const size = lstatSync(file).size
      const fd = openSync(file, 'r')
      let read = 0, line = 1, carry = '', clipped = false, matched = false
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      try {
        while (read < Math.min(size, limit)) {
          signal?.throwIfAborted()
          const n = readSync(fd, buffer, 0, Math.min(buffer.length, limit - read), read)
          if (!n) break
          read += n
          const block = buffer.subarray(0, n)
          if (block.includes(0)) {
            hits.length = initial
            remaining = budget
            return
          }
          const more = read < Math.min(size, limit)
          const lines = (carry + decoder.decode(block, { stream: more })).split('\n')
          carry = more ? lines.pop()! : ''
          for (const raw of lines) {
            const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
            if (matched || text.includes(args.grep)) {
              add(clipped ? { path, line, truncated: true, text: '该行过长，已省略命中行内容。' } : { path, line, text })
              if (stopped) return
            }
            clipped = matched = false
            line++
          }
          // A newline-free log can span the whole file. Keep only enough overlap to detect a split match.
          if (carry.length > buffer.length) {
            clipped = true
            matched ||= carry.includes(args.grep)
            carry = carry.slice(Math.max(0, carry.length - args.grep.length + 1))
          }
          if (more) yield
        }
      } finally { closeSync(fd) }
      if (read < size) add({ path, truncated: true, text: '文件较大，仅搜索了前 ' + read + ' 字节' })
    } catch (error) {
      signal?.throwIfAborted()
      if (mode === 'baseline') throw error
    }
  }
  function* visit(dir: string): Generator<void> {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) }
    catch (error) {
      if (mode === 'baseline' || dir === root) throw error
      return
    }
    for (const entry of entries) {
      if (stopped) return
      if (mode === 'search' && ++visited % 64 === 0) yield
      signal?.throwIfAborted()
      if (entry.isSymbolicLink() || (entry.isDirectory() && skip?.has(entry.name))) continue
      const file = join(dir, entry.name)
      const checked = isSafeReadablePath(file, boundary.readableRoots, boundary)
      if (!checked.ok || checked.realPath !== file) continue
      if (entry.isDirectory()) yield* visit(file)
      else if (entry.isFile()) yield* search(file)
    }
  }
  signal?.throwIfAborted()
  if (lstatSync(root).isFile()) yield* search(root)
  else yield* visit(root)
  return hits
}

/** Pass only names registered by the isolated preset, never deployment variables. */
export function filterSystemPromptSections(assembly: PromptPresentation, allowed: readonly string[] = ['harness:identity', 'deployment:persona-prefix', 'kin-swarm-isolated']): PromptPresentation {
  return { sections: assembly.sections.filter(s => allowed.includes(s.name) && !/mcp|agents\.md|global/i.test(s.name)),
    contexts: [], variables: { model: assembly.variables.model } }
}

type Release = () => void
type Waiter = {
  waiting?: () => void; roots: string[]; signal?: AbortSignal; start: () => void; cancel: (reason: unknown) => void }
export function scratchSlot(base: ExecutionBoundary, seat: string): ExecutionBoundary {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(seat)) throw Error('invalid-seat')
  const slot = join(canonicalPath(base.workspaceRoot), 'slots', seat)
  if (guardedPath(base, slot, true) !== slot) throw Error('invalid-slot')
  mkdirSync(slot, { recursive: true, mode: 0o700 })
  if (realpathSync(slot) !== slot) throw Error('invalid-slot')
  return { ...base, workspaceRoot: slot, lockRoot: slot, writableRoots: [slot],
    readableRoots: [slot, ...base.inputsDir ? [base.inputsDir] : []],
    exemptDirs: [...base.exemptDirs ?? [], slot] }
}

export interface LockOptions {
  onWorkspaceWait?: () => void
  runId?: string
  onLockControl?: (control: LockControl) => void
  onParkedBlocked?: (owner: string, runId?: string) => void
}
export class WorkspaceCoordinator {
  private readonly held = new Map<string, string | undefined>()
  private readonly blocked = new Set<string>()
  private readonly queue = new Set<Waiter>()

  quarantine(root: string) { this.blocked.add(canonicalPath(root)); this.drain() }
  recovered(root: string) { this.blocked.delete(canonicalPath(root)); this.drain() }

  acquire(lockRoot: string | readonly string[], signal?: AbortSignal): Promise<Release> {
    return this.take(lockRoot, signal, {})
  }
  private take(lockRoot: string | readonly string[], signal: AbortSignal | undefined, options: LockOptions): Promise<Release> {
    const roots = [...new Set((typeof lockRoot === 'string' ? [lockRoot] : lockRoot).map(canonicalPath))]
    return new Promise((accept, reject) => {
      signal?.throwIfAborted()
      if (!roots.length) throw Error('missing-lock-root')
      const abort = () => { entry.cancel(signal!.reason); this.drain() }
      const remove = () => {
        signal?.removeEventListener('abort', abort)
        return this.queue.delete(entry)
      }
      const entry: Waiter = {
        waiting: options.onWorkspaceWait, roots, signal,
        cancel: error => { if (remove()) reject(error) },
        start: () => {
          if (!remove()) return
          let active = true
          const mark = (owner?: string) => {
            if (active) roots.forEach(r => this.held.set(r, owner))
          }
          mark()
          const release = () => {
            if (!active) return
            active = false
            roots.forEach(r => this.held.delete(r))
            this.drain()
          }
          try {
            options.onLockControl?.({
              park: owner => { mark(owner); this.drain() },
              unpark: () => mark(),
            })
            accept(release)
          } catch (error) { release(); reject(error) }
        },
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.queue.add(entry)
      this.drain()
    })
  }
  private drain() {
    const busy = [...this.held.keys()]
    for (const item of this.queue) {
      if (item.signal?.aborted) {
        item.cancel(item.signal.reason)
        continue
      }
      const overlaps = (r: string) => item.roots.some(p => intersects(p, r))
      if ([...this.blocked].some(overlaps)) {
        item.cancel(Error('recovery-conflict'))
        continue
      }
      const parked = [...this.held].find(([root, owner]) => owner !== undefined && overlaps(root))
      if (parked) {
        item.cancel(Object.assign(Error('workspace-parked'), { blockedBy: parked[1] }))
        continue
      }
      if (!busy.some(overlaps)) item.start()
      else item.waiting?.()
      busy.push(...item.roots)
    }
  }
  async withLock<T>(root: string | readonly string[], action: () => T | Promise<T>, signal?: AbortSignal,
    control: LockOptions | LockOptions['onLockControl'] = {}) {
    const options = typeof control === 'function' ? { onLockControl: control } : control
    const release = await this.take(root, signal, options).catch(error => {
      if (error?.message === 'workspace-parked') options.onParkedBlocked?.(error.blockedBy, options.runId)
      throw error
    })
    try { signal?.throwIfAborted(); return await action() } finally { release() }
  }
}
export const workspaceCoordinator = new WorkspaceCoordinator()

/** Synchronous read/replace sections are indivisible on the host event loop. */
export function readState<T>(path: string, schema: { parse(input: unknown): T }, initial: T): T {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return initial
  if (!stat.isFile() || stat.nlink !== 1) throw Error('recovery-conflict')
  return schema.parse(JSON.parse(readFileSync(path, 'utf8')))
}
export function saveState(path: string, state: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true })
  renameSync(tmp, path)
}
