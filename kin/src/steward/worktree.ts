import { DirtyWorktreeError, gitRemoveWorktreeSafe, sweepIdleWorktrees } from './worktree-hygiene.js'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { internalId, validateExternalWorkRoot, type OrchestratorConfig } from './orchestrator-config.js'
import { HostProcessRunner, readActiveProcsStrict } from './backends.js'
import { canonicalPath, inside, readState, saveState, WorkspaceCoordinator, type ExecutionBoundary } from './workspace.js'

export const GitAdminLock = new WorkspaceCoordinator()
const conflict = 'recovery-conflict'
const unsupported = 'worktree-unsupported-entry-type'
const unsafe = 'worktree-unsupported-repo-state'
const transform = 'worktree-unsupported-checkout-transform'
const integrationError = 'worktree_integration_error'
function requireThat(condition: unknown, reason = conflict): asserts condition {
  if (!condition) throw Error(reason)
}
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const absolute = z.string().startsWith('/').refine(p => p !== '/' && resolve(p) === p)
const rel = z.string().min(1).refine(path => !path.includes('\0') &&
  path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'))
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const mode = z.number().int().min(0).max(0o777)
const identity = z.strictObject({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^[1-9]\d*$/),
  birthtimeNs: z.string().regex(/^\d+$/) })
function identify(path: string, dir = false) {
  const s = lstatSync(path, { bigint: true })
  requireThat(dir ? s.isDirectory() : s.isFile() && s.nlink === 1n)
  return identity.parse({ dev: String(s.dev), ino: String(s.ino), birthtimeNs: String(s.birthtimeNs) })
}

export interface GitTarget { root: string; gitDir: string }
function invoke(t: GitTarget, args: string[], input?: Buffer, extra: NodeJS.ProcessEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return spawnSync('/usr/bin/git', ['--git-dir=' + t.gitDir, '--work-tree=' + t.root,
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    cwd: t.root, env: { ...env, LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', ...extra },
    input, maxBuffer: 512 * 1024 * 1024,
  })
}
function git(t: GitTarget, args: string[], input?: Buffer, extra?: NodeJS.ProcessEnv, allowMissing = false) {
  const r = invoke(t, args, input, extra)
  if (r.error || r.signal || (r.status !== 0 && !(allowMissing && r.status === 1 && !r.stderr.length)))
    throw Error('worktree-git-failed: ' + args[0], { cause: r.error ?? r.stderr?.toString() })
  return r.stdout
}
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const fields = (bytes: Buffer) => decode(bytes).split('\0').filter(Boolean)
function line(t: GitTarget, args: string[], optional = false) {
  return decode(git(t, args, undefined, undefined, optional)).replace(/\n$/, '')
}
function discover(folder: string) {
  const root = realpathSync(folder)
  const dot = join(root, '.git')
  const marker = stat(dot)
  if (!marker) {
    for (let parent = dirname(root); parent !== dirname(parent); parent = dirname(parent))
      if (stat(join(parent, '.git'))) throw Error('worktree-unsupported-subdir')
    throw Error('worktree-unsupported-not-git')
  }
  requireThat(marker.isDirectory() || marker.isFile(), unsafe)
  const dir = marker.isDirectory() ? dot : readFileSync(dot, 'utf8').match(/^gitdir: (.+)\n?$/)?.[1]
  requireThat(dir, unsafe)
  const target = { root, gitDir: realpathSync(resolve(root, dir)) }
  const common = invoke(target, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  requireThat(common.status === 0, stat(join(target.gitDir, 'HEAD')) ? 'worktree-unsupported-broken-ref' : 'worktree-unsupported-not-git')
  return { ...target, common: realpathSync(decode(common.stdout).replace(/\n$/, '')) }
}

/** Must precede status and checkout. Attribute lookup uses the tree too when the new index is empty. */
export function assertSafeWorktreeGitSemantics(target: GitTarget | string) {
  const t = typeof target === 'string' ? discover(target) : target
  const config = (key: string, bool = false) => line(t, ['config', ...(bool ? ['--bool'] : []), '--get', key], true)
  requireThat(!line(t, ['config', '--name-only', '--get-regexp', '^core\\.worktree$'], true) &&
    config('core.bare', true) !== 'true' && config('core.sparseCheckout', true) !== 'true', unsafe)
  requireThat(realpathSync(line(t, ['rev-parse', '--show-toplevel'])) === realpathSync(t.root), 'worktree-unsupported-subdir')
  const head = invoke(t, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  const sym = invoke(t, ['symbolic-ref', '-q', 'HEAD'])
  const branch = sym.status === 0 ? decode(sym.stdout).trimEnd() : null
  if (head.status !== 0) {
    if (branch?.startsWith('refs/heads/') && invoke(t, ['show-ref', '--exists', branch]).status === 2)
      throw Error('worktree-unsupported-unborn-head')
    throw Error('worktree-unsupported-broken-ref')
  }
  requireThat(sym.status === 0 || sym.status === 1, 'worktree-unsupported-broken-ref')
  const baseHeadSha = oid.parse(decode(head.stdout).trim())
  const entries = fields(git(t, ['ls-tree', '-r', '-z', 'HEAD']))
  requireThat(!stat(join(t.root, '.gitmodules')) && !entries.some(e => e.startsWith('160000 ') || e.endsWith('\t.gitmodules')), unsafe)
  requireThat(entries.every(e => /^100(644|755) blob /.test(e)), unsupported)
  requireThat(!fields(git(t, ['ls-files', '-v', '-z'])).some(e => /^[a-zS] /.test(e)), unsafe)
  requireThat(!fields(git(t, ['ls-files', '--stage', '-z'])).some(e => /^(?:160000|120000) /.test(e)), unsupported)
  const localFilters = line(t, ['config', '--local', '--get-regexp', '^filter\\.'], true)
  const allFilters = line(t, ['config', '--get-regexp', '^filter\\.'], true)
    .split('\n').filter(Boolean)
  const nonLfsFilters = allFilters.filter(entry => !/^filter\.lfs\./i.test(entry))
  // A system/global `filter.lfs.*` driver (e.g. GitHub Actions ubuntu-latest or `git lfs install`)
  // is inert unless the repository itself enables a filter in `.gitattributes` or `info/attributes`.
  let lfsAttrDeclared = false
  if (allFilters.length > nonLfsFilters.length) {
    for (const file of [join(t.root, '.gitattributes'), join(t.gitDir, 'info', 'attributes')]) {
      const s = stat(file)
      if (s?.isFile() && /\bfilter\s*=\s*\S+/i.test(readFileSync(file, 'utf8'))) lfsAttrDeclared = true
    }
    const headAttrs = invoke(t, ['show', `${baseHeadSha}:.gitattributes`])
    if (headAttrs.status === 0 && /\bfilter\s*=\s*\S+/i.test(decode(headAttrs.stdout))) lfsAttrDeclared = true
  }
  requireThat(!localFilters && !nonLfsFilters.length && !lfsAttrDeclared &&
    /^(?:|false|no|off|0)$/i.test(config('core.autocrlf')) && config('core.eol') !== 'crlf', transform)
  const paths = git(t, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'])
  for (const source of [[], ['--source=' + baseHeadSha]]) {
    const attrs = fields(git(t, ['check-attr', ...source, 'filter', 'working-tree-encoding', 'ident', 'eol', '--stdin', '-z'], paths))
    for (let i = 2; i < attrs.length; i += 3)
      requireThat(['unspecified', 'unset'].includes(attrs[i]) || (attrs[i - 1] === 'eol' && attrs[i] === 'lf'), transform)
  }
  const names = fields(paths)
  checkPaths(names)
  return { baseHeadSha, branch, names }
}
function clean(t: GitTarget) {
  const status = invoke(t, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])
  requireThat(!status.error && status.status === 0, 'worktree-git-status-failed')
  requireThat(!status.stdout.length, 'worktree_blocked_dirty_repo')
}

const fingerprint = z.strictObject({ size: z.number().int().nonnegative(), mode, sha256: sha })
type Fingerprint = z.infer<typeof fingerprint>
type Baseline = Record<string, Fingerprint>
const baseline = z.record(rel, fingerprint)
const treeChange = z.strictObject({
  path: rel, oldPath: rel.optional(), operation: z.enum(['add', 'modify', 'delete', 'rename', 'chmod']),
  baseType: z.enum(['file', 'absent']), targetType: z.enum(['file', 'absent']),
  baseMode: mode.optional(), targetMode: mode.optional(), baseSha256: sha.optional(), targetSha256: sha.optional(),
})
export type TreeChange = z.infer<typeof treeChange>
function checkPaths(paths: Iterable<string>) {
  const seen = new Map<string, string>()
  const files = new Set<string>()
  for (const path of paths) {
    requireThat(rel.safeParse(path).success, unsupported)
    let prefix = ''
    for (const component of path.split('/')) {
      prefix = prefix ? prefix + '/' + component : component
      const key = prefix.normalize('NFD').toLowerCase()
      requireThat(!seen.has(key) || seen.get(key) === prefix, 'worktree_path_collision')
      seen.set(key, prefix)
    }
    files.add(path)
  }
  for (const path of files) for (let dir = dirname(path); dir !== '.'; dir = dirname(dir))
    requireThat(!files.has(dir), 'worktree_path_collision')
}
function checkedPath(root: string, path: string, mkdir = false) {
  rel.parse(path)
  requireThat(realpathSync(root) === root && lstatSync(root).isDirectory(), 'unsafe-ancestor')
  let dir = root
  for (const part of path.split('/').slice(0, -1)) {
    dir = join(dir, part)
    if (!stat(dir) && mkdir) mkdirSync(dir)
    if (stat(dir)) requireThat(lstatSync(dir).isDirectory() && inside(realpathSync(dir), root), 'unsafe-ancestor')
  }
  const file = join(root, path)
  const s = stat(file)
  requireThat(!s || (s.isFile() && s.nlink === 1), unsupported)
  return file
}
function sample(root: string, path: string): Fingerprint | undefined {
  const file = checkedPath(root, path)
  const s = stat(file)
  if (s) return { size: s.size, mode: s.mode & 0o777, sha256: digest(readFileSync(file)) }
}
function snapshot(root: string, names?: string[]) {
  const result: Baseline = Object.create(null)
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && entry.name === '.git') continue
      const path = join(dir, entry.name)
      requireThat(entry.name.toLowerCase() !== '.git' && entry.name !== '.gitmodules', unsupported)
      if (entry.isDirectory()) visit(path)
      else {
        const name = relative(root, path)
        result[name] = sample(root, name)!
      }
    }
  }
  if (!names) visit(root)
  else for (const path of names) {
    const file = sample(root, path)
    requireThat(file, 'baseline-drift')
    result[path] = file
  }
  checkPaths(Object.keys(result))
  return result
}

const evidence = z.strictObject({
  worktreeAdminDir: absolute, gitPointerSha256: sha, adminGitdirSha256: sha,
  wtDirStat: identity, wtGitPointerStat: identity, worktreeAdminDirStat: identity, adminGitdirStat: identity,
})
const record = z.strictObject({
  workId: internalId, generation: z.number().int().positive(), runId: internalId, slotOrder: z.number().int().nonnegative(),
  role: z.enum(['slot', 'staging']), canonicalRepoRoot: absolute, gitCommonDir: absolute, mainGitDir: absolute, wtDir: absolute,
  baseHeadSha: oid, branch: z.string().nullable(), targetPreBaselines: baseline, postCheckoutBaseline: baseline.optional(),
  state: z.enum(['creating', 'active', 'harvesting', 'committing', 'removing', 'recovery-conflict']),
  commitId: internalId.optional(), preserve: z.boolean().optional(), ...evidence.partial().shape,
}).refine(r => ['creating', conflict].includes(r.state) || ((r.postCheckoutBaseline || r.state === 'removing') && evidence.loose().safeParse(r).success))
export type WorktreeRecord = z.infer<typeof record>
const registry = z.array(record).refine(list => new Set(list.map(r => r.wtDir)).size === list.length &&
  new Set(list.map(r => r.runId)).size === list.length)
const statePath = (dataDir: string, name: string) => join(dataDir, 'swarm-state', name + '.json')
export function readActiveWorktreesStrict(dataDir: string): WorktreeRecord[] {
  return readState(statePath(dataDir, 'active-worktrees'), registry, [])
}
const main = (r: WorktreeRecord) => ({ root: r.canonicalRepoRoot, gitDir: r.mainGitDir })
const target = (r: WorktreeRecord) => ({ root: r.wtDir, gitDir: r.worktreeAdminDir! })
function collectIdentity(r: WorktreeRecord, admin: string) {
  const pointer = join(r.wtDir, '.git')
  const reverse = join(admin, 'gitdir')
  requireThat(realpathSync(admin) === admin && dirname(admin) === join(r.gitCommonDir, 'worktrees'))
  const stats = { wtDirStat: identify(r.wtDir, true), wtGitPointerStat: identify(pointer),
    worktreeAdminDirStat: identify(admin, true), adminGitdirStat: identify(reverse) }
  const a = readFileSync(pointer), b = readFileSync(reverse)
  requireThat(decode(a).replace(/\n$/, '') === 'gitdir: ' + admin && decode(b).replace(/\n$/, '') === pointer)
  requireThat(realpathSync(resolve(admin, readFileSync(join(admin, 'commondir'), 'utf8').trimEnd())) === r.gitCommonDir)
  return { ...stats, worktreeAdminDir: admin, gitPointerSha256: digest(a), adminGitdirSha256: digest(b) }
}
function assertIdentity(r: WorktreeRecord, external: string) {
  requireThat(r.worktreeAdminDir && realpathSync(r.wtDir) === r.wtDir && r.wtDir !== external && inside(r.wtDir, external))
  const actual = collectIdentity(r, r.worktreeAdminDir)
  requireThat(isDeepStrictEqual(actual, z.object(evidence.shape).parse(r)))
  const list = decode(git(main(r), ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').map(s => s.split('\0'))
  const item = list.find(fields => fields[0] === 'worktree ' + r.wtDir)
  requireThat(item && item.includes('detached') && item.includes('HEAD ' + r.baseHeadSha) &&
    !item.some(field => /^(locked|prunable)( |$)/.test(field)))
}

function withCandidateIndex<T>(r: WorktreeRecord, use: (t: GitTarget, env: NodeJS.ProcessEnv, after: Baseline) => T): T {
  const tmp = mkdtempSync(join(dirname(r.wtDir), 'index-'))
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index'), GIT_OBJECT_DIRECTORY: join(tmp, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(r.gitCommonDir, 'objects')) }
    mkdirSync(env.GIT_OBJECT_DIRECTORY)
    const t = target(r)
    const run = (args: string[], input?: Buffer) => git(t, args, input, env)
    run(['read-tree', r.baseHeadSha])
    const before = r.postCheckoutBaseline!
    const after = snapshot(r.wtDir)
    const paths = new Set([...Object.keys(before), ...Object.keys(after)])
    checkPaths(paths)
    const updates: string[] = []
    for (const path of paths) {
      const old = Object.hasOwn(before, path) ? before[path] : undefined
      const next = after[path]
      if (isDeepStrictEqual(old, next)) continue
      if (!next) updates.unshift('0 ' + '0'.repeat(r.baseHeadSha.length) + '\t' + path + '\0')
      else {
        const bytes = readFileSync(checkedPath(r.wtDir, path))
        requireThat(digest(bytes) === next.sha256, 'candidate-drift')
        const hash = oid.parse(decode(run(['hash-object', '-w', '--no-filters', '--stdin'], bytes)).trim())
        updates.push((next.mode & 0o111 ? '100755 ' : '100644 ') + hash + '\t' + path + '\0')
      }
    }
    if (updates.length) run(['update-index', '-z', '--index-info'], Buffer.from(updates.join('')))
    return use(t, env, after)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}
function harvestTree(r: WorktreeRecord): TreeChange[] {
  return withCandidateIndex(r, (t, env, after) => {
    const before = r.postCheckoutBaseline!
    const diff = invoke(t, ['diff-index', '--cached', '-M50%', '-l1000', '-z', r.baseHeadSha], undefined, env)
    requireThat(diff.status === 0, integrationError)
    requireThat(!/rename detection|renameLimit/i.test(decode(diff.stderr)), 'ambiguous_dual_rename')
    const parts = fields(diff.stdout)
    const changes: TreeChange[] = []
    for (let i = 0; i < parts.length;) {
      const status = parts[i++].split(' ').at(-1)![0]
      requireThat('ADMR'.includes(status), unsupported)
      const oldPath = status === 'R' ? parts[i++] : undefined
      const path = parts[i++]
      const a = status === 'A' ? undefined : before[oldPath ?? path]
      const b = after[path]
      const operation = oldPath ? 'rename' : !a ? 'add' : !b ? 'delete' : a.sha256 === b.sha256 ? 'chmod' : 'modify'
      changes.push({ path, ...(oldPath ? { oldPath } : {}), operation,
        baseType: a ? 'file' : 'absent', targetType: b ? 'file' : 'absent',
        ...(a ? { baseMode: a.mode, baseSha256: a.sha256 } : {}),
        ...(b ? { targetMode: b.mode, targetSha256: b.sha256 } : {}) })
    }
    for (const rename of changes.filter(c => c.operation === 'rename')) {
      const ambiguous = changes.some(c => c !== rename &&
        ((c.operation === 'delete' || c.operation === 'rename') && c.baseSha256 === rename.baseSha256 ||
         (c.operation === 'add' || c.operation === 'rename') && c.targetSha256 === rename.targetSha256))
      requireThat(!ambiguous, 'ambiguous_dual_rename')
    }
    return changes
  })
}

export function mergeFile(current: string, base: string, slot: string, target: GitTarget) {
  const r = invoke(target, ['merge-file', '-p', current, base, slot])
  if (r.error || r.signal || r.status === null || r.status < 0 || r.status > 127) throw Error(integrationError, { cause: r.error })
  return { clean: r.status === 0, bytes: r.stdout }
}
type Slot = { record: WorktreeRecord; changes: TreeChange[] }
export interface MergeConflict {
  status: 'worktree_merge_conflict'
  reason: string
  conflictFiles: string[]
  patchPaths: string[]
}
function patches(stage: WorktreeRecord, slots: WorktreeRecord[], paths: string[], reason: string): MergeConflict {
  const dir = join(dirname(stage.wtDir), 'conflicts', randomUUID())
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const patchPaths = slots.map(r => {
    const file = join(dir, r.runId + '.patch')
    // A binary-capable patch against HEAD, including new files via an isolated index.
    return withCandidateIndex(r, (t, env) => {
      writeFileSync(file, git(t, ['diff-index', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '-p', r.baseHeadSha], undefined, env), { flag: 'wx' })
      return file
    })
  })
  return { status: 'worktree_merge_conflict', reason, conflictFiles: paths, patchPaths }
}

function writeBytes(root: string, path: string, bytes: Buffer, permissions: number, exclusive: boolean) {
  const file = checkedPath(root, path, true)
  if (!exclusive) requireThat(stat(file), 'candidate-drift')
  // Rollback must see either the original bytes and mode or the complete replacement.
  const dest = exclusive ? file : join(dirname(file), '.kin-' + randomUUID() + '.tmp')
  const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, permissions)
  try {
    try {
      writeFileSync(fd, bytes)
      fchmodSync(fd, permissions)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (!exclusive) renameSync(dest, file)
  } catch (error) {
    if (!exclusive) rmSync(dest, { force: true })
    throw error
  }
}

function fold(stage: WorktreeRecord, slots: Slot[]) {
  const mergedFiles = new Set<string>()
  const seen = new Map<string, TreeChange>()
  const unmatched = new Set<string>()
  const fail = (path: string, reason: string) => patches(stage, slots.map(s => s.record), [path], reason)
  const root = stage.wtDir
  const all = new Set(Object.keys(stage.postCheckoutBaseline!))
  for (const slot of slots) for (const c of slot.changes) all.add(c.path)
  try { checkPaths(all) } catch (error) { return patches(stage, slots.map(s => s.record), [...all], (error as Error).message) }
  for (const { record: r, changes } of slots) {
    const adds = changes.filter(c => c.operation === 'add')
    const deletions = changes.filter(c => c.operation === 'delete')
    if (adds.length && deletions.length) {
      for (const c of deletions) {
        if (unmatched.has(c.path)) return fail(c.path, 'ambiguous_dual_rename')
        unmatched.add(c.path)
      }
    }
    for (const c of changes) {
      const path = c.path
      const source = c.oldPath ?? path
      const previous = seen.get(source) ?? seen.get(path)
      const dest = checkedPath(root, path)
      if (previous && (previous.operation === 'rename' || c.oldPath)) {
        if (isDeepStrictEqual(previous, c)) continue
        return fail(source, 'rename-conflict')
      }
      if (c.oldPath && stat(dest)) return fail(path, 'rename-conflict')
      if (c.operation === 'delete') {
        if (previous?.operation === 'delete') continue
        if (previous) return fail(path, 'delete-modify')
        unlinkSync(dest)
      } else {
        let bytes = readFileSync(checkedPath(r.wtDir, path))
        let permissions = c.targetMode!
        requireThat(digest(bytes) === c.targetSha256, 'candidate-drift')
        if (previous) {
          if (previous.operation === 'delete') return fail(path, 'delete-modify')
          const current = readFileSync(dest)
          const currentMode = lstatSync(dest).mode & 0o777
          if (previous.operation === 'add' || c.operation === 'add') {
            if (current.equals(bytes) && permissions === currentMode) continue
            return fail(path, 'add-add')
          }
          if (permissions === c.baseMode) permissions = currentMode
          else if (currentMode !== c.baseMode && permissions !== currentMode) return fail(path, 'mode-conflict')
          if (!bytes.equals(current)) {
            if (digest(bytes) === c.baseSha256) bytes = current
            else if (digest(current) !== c.baseSha256) {
              const base = git(target(stage), ['cat-file', 'blob', stage.baseHeadSha + ':' + path])
              requireThat(digest(base) === c.baseSha256, 'baseline-drift')
              if ([base, current, bytes].some(b => b.includes(0))) return fail(path, 'binary-conflict')
              const tmp = mkdtempSync(join(dirname(root), 'merge-'))
              try {
                const file = join(tmp, 'base')
                writeFileSync(file, base)
                const merged = mergeFile(dest, file, checkedPath(r.wtDir, path), target(stage))
                if (!merged.clean) return fail(path, 'text-conflict')
                bytes = merged.bytes
                mergedFiles.add(path)
              } finally { rmSync(tmp, { recursive: true, force: true }) }
            }
          }
        }
        writeBytes(root, path, bytes, permissions, c.operation === 'add' || !!c.oldPath)
        requireThat(sample(root, path)?.sha256 === digest(bytes), integrationError)
        if (c.oldPath) unlinkSync(checkedPath(root, c.oldPath))
      }
      seen.set(source, c)
      seen.set(path, c)
    }
  }
  return { status: 'integrated' as const, changes: harvestTree(stage), mergedFiles: [...mergedFiles] }
}

const gate = z.strictObject({
  workId: internalId, generation: z.number().int().positive(), runId: internalId, receiptId: internalId,
  gateRevision: z.number().int().positive(), workspaceRevision: z.number().int().nonnegative(),
  candidateRevision: z.number().int().nonnegative(), baseHeadSha: oid, changes: z.array(treeChange),
  buildReceipt: internalId, auditReceipt: internalId, mergedFiles: z.array(rel),
})
export type GateReceipt = z.infer<typeof gate>
export interface GateChecks {
  gateRevision: number
  candidateRevision: number
  workspaceRevision: number
  current(): boolean
  build(changes: readonly TreeChange[]): Promise<string>
  polish?(changes: readonly TreeChange[]): Promise<void>
  audit(changes: readonly TreeChange[], mergedFiles: readonly string[], purpose: 'gate-audit'): Promise<string>
}
const entrySchema = z.strictObject({ path: rel, before: fingerprint.nullable(), after: fingerprint.nullable() })
const journalSchema = z.strictObject({
  commitId: internalId, root: absolute, common: absolute, receipt: gate, entries: z.array(entrySchema),
  attempted: z.number().int().nonnegative(), state: z.enum(['committing', 'partial_failure', 'committed', 'rolled_back']),
}).refine(j => j.attempted <= j.entries.length && new Set(j.entries.map(e => e.path)).size === j.entries.length)
const journals = z.array(journalSchema).refine(rows => new Set(rows.map(j => j.commitId)).size === rows.length)
type Journal = z.infer<typeof journalSchema>
export function readCommitJournalStrict(dataDir: string): Journal[] {
  return readState(statePath(dataDir, 'commit-journal'), journals, [])
}
function journal(dataDir: string, j: Journal) {
  const rows = readCommitJournalStrict(dataDir).filter(row => row.commitId !== j.commitId)
  saveState(statePath(dataDir, 'commit-journal'), journals.parse([...rows, j]))
}
const backupRoot = (data: string, id: string) => join(data, 'swarm-state/commit-backups', internalId.parse(id))
// Direct commits store one journal per file. Both writers own exactly one directory per commit.
const directStamp = fingerprint.omit({ size: true })
export const directJournal = z.object({
  commitId: internalId, root: absolute, state: journalSchema.shape.state,
  attempted: z.number().int().nonnegative(),
  entries: z.array(z.strictObject({ path: rel, before: directStamp, after: directStamp })),
  receipt: z.object({ receiptId: internalId, workId: internalId }).passthrough(),
}).refine(j => j.attempted <= j.entries.length)

export function writeCommitBackups(data: string, commitId: string, writeAndRecord: (dir: string) => void) {
  const dir = backupRoot(data, commitId)
  requireThat(canonicalPath(dir) === dir)
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
  mkdirSync(dir, { mode: 0o700 })
  try { writeAndRecord(dir) }
  catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function backupOwners(data: string) {
  const owners = new Map<string, Journal | z.infer<typeof directJournal>>()
  for (const row of readCommitJournalStrict(data)) owners.set(row.commitId, row)
  const direct = join(data, 'swarm-state/commit-journal')
  if (stat(direct)) {
    requireThat(realpathSync(direct) === direct)
    for (const name of readdirSync(direct)) {
      if (!name.endsWith('.json')) continue
      const row = readState(join(direct, name), directJournal, null)
      requireThat(row && name === row.commitId + '.json' && !owners.has(row.commitId))
      owners.set(row.commitId, row)
    }
  }
  return owners
}

/** Run after rollback checks. Never follow a journal path into the target workspace. */
export function cleanupCommitBackups(data: string, commitId?: string) {
  const parent = join(data, 'swarm-state/commit-backups')
  if (!stat(parent)) return
  requireThat(realpathSync(parent) === parent)
  const owners = backupOwners(data)
  const trees = readActiveWorktreesStrict(data)
  for (const id of commitId ? [commitId] : readdirSync(parent)) {
    const owner = owners.get(id)
    if (owner && owner.state !== 'committed' && owner.state !== 'rolled_back') continue
    // A crash before the first journal write can leave only the private UUID directory.
    if (!owner && (commitId || !z.uuidv4().safeParse(id).success)) continue
    const dir = backupRoot(data, id)
    if (!stat(dir)) continue
    requireThat(stat(dir)?.isDirectory() && realpathSync(dir) === dir)
    if (!owner && (lstatSync(dir).mode & 0o777) !== 0o700) continue
    for (const tree of trees) {
      if (tree.commitId !== id) continue
      requireThat(owner && 'common' in owner && tree.runId === owner.receipt.runId && tree.workId === owner.receipt.workId &&
        tree.generation === owner.receipt.generation && tree.canonicalRepoRoot === owner.root && tree.gitCommonDir === owner.common &&
        tree.state !== conflict)
    }
    const files = readdirSync(dir).map(name => {
      requireThat(/^(0|[1-9]\d*)$/.test(name))
      const file = checkedPath(dir, name)
      if (owner) {
        const before = owner.entries[Number(name)]?.before
        requireThat(before && digest(readFileSync(file)) === before.sha256)
      } else requireThat((lstatSync(file).mode & 0o777) === 0o600)
      return file
    })
    for (const file of files) unlinkSync(file)
    rmdirSync(dir)
  }
}

function rollback(data: string, j: Journal) {
  const problems: unknown[] = []
  for (let i = j.attempted - 1; i >= 0; i--) {
    const { path, before, after } = j.entries[i]
    try {
      const now = sample(j.root, path) ?? null
      if (isDeepStrictEqual(now, before)) continue
      requireThat(isDeepStrictEqual(now, after))
      if (before) {
        const bytes = readFileSync(checkedPath(backupRoot(data, j.commitId), String(i)))
        requireThat(digest(bytes) === before.sha256)
        writeBytes(j.root, path, bytes, before.mode, !now)
      } else unlinkSync(checkedPath(j.root, path))
      requireThat(isDeepStrictEqual(sample(j.root, path) ?? null, before))
    } catch (error) { problems.push(error) }
  }
  j.state = problems.length ? 'partial_failure' : 'rolled_back'
  journal(data, j)
  if (problems.length) throw new AggregateError(problems, conflict)
}

export interface CreateWorktree {
  workId: string
  generation: number
  runId: string
  role: 'slot' | 'staging'
  slotOrder: number
  kind: 'kin_delegate'
  scratch?: boolean
  folder: string
  tainted?: 'wechat-sensitive' | false
  requireErasableStorage?: boolean
  signal?: AbortSignal
}
export class WorktreeManager {
  private readonly data: string
  private readonly locks: WorkspaceCoordinator
  constructor(readonly config: OrchestratorConfig, readonly processes: HostProcessRunner) {
    this.data = canonicalPath(processes.dataDir)
    this.locks = processes.locks
  }
  list() { return readActiveWorktreesStrict(this.data) }
  preserve(...runIds: string[]) {
    const rows = this.list()
    const selected = new Set(runIds)
    for (const tree of rows) if (selected.delete(tree.runId)) tree.preserve = true
    requireThat(!selected.size)
    saveState(statePath(this.data, 'active-worktrees'), registry.parse(rows))
  }
  private get(id: string) {
    const item = this.list().find(r => r.runId === id)
    requireThat(item)
    return item
  }
  private save(r: WorktreeRecord, remove = false) {
    const rows = this.list().filter(item => item.runId !== r.runId)
    if (!remove) rows.push(r)
    saveState(statePath(this.data, 'active-worktrees'), registry.parse(rows))
  }
  private external(r: WorktreeRecord) {
    const external = validateExternalWorkRoot(this.config.externalWorkRoot, {
      dataDir: this.data, mainRepo: r.canonicalRepoRoot, gitCommonDir: r.gitCommonDir,
    })
    const name = (r.role === 'slot' ? 'wt-' : 'staging-') + r.runId
    requireThat(join(external, r.workId, 'g' + r.generation, name) === r.wtDir)
    return external
  }
  private verify(r: WorktreeRecord) {
    try {
      assertIdentity(r, this.external(r))
    } catch (cause) {
      r.state = 'recovery-conflict'
      this.save(r)
      this.locks.quarantine(r.wtDir)
      throw Error(conflict, { cause })
    }
  }
  private locked<T>(roots: string[], common: string, action: () => T, signal?: AbortSignal) {
    return this.locks.withLock(roots, () => GitAdminLock.withLock(common, action, signal), signal)
  }
  async create(input: CreateWorktree) {
    input.signal?.throwIfAborted()
    if (!this.config.swarmEnabled || !this.config.enableGitWorktrees || input.kind !== 'kin_delegate' || input.scratch ||
      input.tainted || input.requireErasableStorage) throw Error('unsupported')
    const { root, gitDir, common } = discover(input.folder)
    requireThat(!inside(root, this.data), 'unsupported')
    return this.locked([root], common, () => {
      const t = { root, gitDir }
      const { baseHeadSha, branch, names } = assertSafeWorktreeGitSemantics(t)
      clean(t)
      const external = validateExternalWorkRoot(this.config.externalWorkRoot, { dataDir: this.data, mainRepo: root, gitCommonDir: common })
      const { workId, generation, role, runId, slotOrder } = input
      const wtDir = join(external, internalId.parse(workId), 'g' + generation, (role === 'slot' ? 'wt-' : 'staging-') + internalId.parse(runId))
      const rows = this.list()
      const siblings = rows.filter(r => r.workId === workId && r.role === role)
      requireThat(!rows.some(r => r.runId === runId || r.wtDir === wtDir) && !stat(wtDir) && canonicalPath(wtDir) === wtDir)
      requireThat(role === 'staging' ? !siblings.some(r => r.generation === generation) :
        siblings.length < (this.config.maxWorktreesPerWork ?? 4) && !siblings.some(r => r.generation === generation && r.slotOrder === slotOrder), 'worktree-limit')
      const r: WorktreeRecord = record.parse({ workId, generation, role, runId, slotOrder, wtDir,
        canonicalRepoRoot: root, mainGitDir: gitDir, gitCommonDir: common, branch, baseHeadSha, state: 'creating',
        targetPreBaselines: snapshot(root, names) })
      mkdirSync(dirname(wtDir), { recursive: true, mode: 0o700 })
      this.save(r)
      try {
        git(t, ['worktree', 'add', '--detach', '--no-checkout', wtDir, baseHeadSha])
        const pointer = readFileSync(join(wtDir, '.git'), 'utf8').match(/^gitdir: (.+)\n?$/)?.[1]
        requireThat(pointer)
        Object.assign(r, collectIdentity(r, pointer))
        this.save(r)
        const wt = target(r)
        const head = assertSafeWorktreeGitSemantics(wt)
        requireThat(head.baseHeadSha === baseHeadSha && !head.branch)
        git(wt, ['checkout', '--detach', baseHeadSha])
        r.postCheckoutBaseline = snapshot(wtDir)
        requireThat(Object.keys(r.postCheckoutBaseline).length === names.length &&
          names.every(p => r.postCheckoutBaseline![p]?.sha256 === r.targetPreBaselines[p].sha256), transform)
        this.verify(r)
        r.state = 'active'
        this.save(r)
        return r
      } catch (error) {
        if (r.worktreeAdminDir && r.state !== conflict) this.removeLocked(r)
        else if (!stat(wtDir) && !stat(join(common, 'worktrees', basename(wtDir)))) this.save(r, true)
        else { r.state = 'recovery-conflict'; this.save(r) }
        throw error
      }
    }, input.signal)
  }
  boundary(runId: string, base: ExecutionBoundary): ExecutionBoundary {
    const r = this.get(runId)
    requireThat(r.state === 'active' && !base.tainted && !base.requireErasableStorage, 'unsupported')
    this.verify(r)
    const inputs = base.inputsDir ? [canonicalPath(base.inputsDir)] : []
    return { ...base, workspaceRoot: r.wtDir, lockRoot: r.wtDir, dataDir: this.data,
      readableRoots: [r.wtDir, ...inputs], readOnlyRoots: [...base.readOnlyRoots ?? [], ...inputs],
      writableRoots: [r.wtDir], blockedDirs: [...base.blockedDirs ?? [], join(r.wtDir, '.git')],
      protectedRoots: [r.canonicalRepoRoot, r.gitCommonDir, this.data, ...base.protectedRoots ?? [],
        ...this.list().filter(w => w.runId !== runId).map(w => w.wtDir)] }
  }
  private harvestLocked(r: WorktreeRecord) {
    requireThat(r.state === 'active')
    this.processes.assertIdle(r.wtDir)
    this.verify(r)
    r.state = 'harvesting'
    this.save(r)
    try { return harvestTree(r) }
    finally { r.state = 'active'; this.save(r) }
  }
  harvest(runId: string, signal?: AbortSignal) {
    const r = this.get(runId)
    return this.locked([r.wtDir], r.gitCommonDir, () => this.harvestLocked(this.get(runId)), signal)
  }
  integrate(stageId: string, slotIds: string[], signal?: AbortSignal) {
    const stage = this.get(stageId)
    const paths = [stage.wtDir, ...slotIds.map(id => this.get(id).wtDir)]
    return this.locked(paths, stage.gitCommonDir, () => {
      const s = this.get(stageId)
      requireThat(s.role === 'staging' && this.harvestLocked(s).length === 0 && slotIds.length > 0)
      const slots = slotIds.map(id => this.get(id)).sort((a, b) => a.slotOrder - b.slotOrder)
      requireThat(new Set(slots.map(r => r.slotOrder)).size === slots.length)
      for (const r of slots) requireThat(r.role === 'slot' && r.workId === s.workId && r.generation === s.generation &&
        r.gitCommonDir === s.gitCommonDir && r.canonicalRepoRoot === s.canonicalRepoRoot && r.branch === s.branch &&
        r.baseHeadSha === s.baseHeadSha && isDeepStrictEqual(r.targetPreBaselines, s.targetPreBaselines))
      for (const r of slots) {
        this.processes.assertIdle(r.wtDir)
        this.verify(r)
      }
      let result
      try { result = fold(s, slots.map(r => ({ record: r, changes: harvestTree(r) }))) }
      catch (error) {
        if ((error as Error).message !== 'ambiguous_dual_rename') throw error
        result = patches(s, slots, [], 'ambiguous_dual_rename')
      }
      if (result.status === 'worktree_merge_conflict') this.preserve(stageId, ...slotIds)
      return result
    }, signal)
  }

  /** Gate callbacks must return a successful receipt ID or throw. Never approve build by-products. */
  async freeze(stageId: string, integrated: { changes: TreeChange[]; mergedFiles: string[] }, checks: GateChecks, signal?: AbortSignal) {
    const s = this.get(stageId)
    requireThat(s.role === 'staging' && checks.current())
    const paths = new Set(integrated.changes.map(c => c.path))
    const scan = async () => {
      signal?.throwIfAborted()
      requireThat(checks.current(), 'generation-changed')
      const all = await this.harvest(stageId, signal)
      requireThat(all.every(c => paths.has(c.path) || c.operation === 'add'), 'unregistered-source-change')
      return all.filter(c => paths.has(c.path))
    }
    let changes = await scan()
    requireThat(isDeepStrictEqual(changes, integrated.changes), 'candidate-drift')
    let buildReceipt = await checks.build(structuredClone(changes))
    requireThat(isDeepStrictEqual(await scan(), changes), 'candidate-drift')
    if (checks.polish) {
      await checks.polish(structuredClone(changes))
      const polished = await scan()
      requireThat(polished.length === changes.length && polished.every((c, i) =>
        c.operation === changes[i].operation && c.oldPath === changes[i].oldPath && c.path === changes[i].path), 'candidate-drift')
      if (!isDeepStrictEqual(changes, polished)) {
        changes = polished
        buildReceipt = await checks.build(structuredClone(changes))
        requireThat(isDeepStrictEqual(await scan(), changes), 'candidate-drift')
      }
    }
    const mergedFiles = [...integrated.mergedFiles]
    const auditReceipt = await checks.audit(structuredClone(changes), [...mergedFiles], 'gate-audit')
    requireThat(isDeepStrictEqual(await scan(), changes), 'candidate-drift')
    const receipt = gate.parse({ receiptId: 'rcpt_' + randomUUID(), runId: stageId, workId: s.workId, generation: s.generation,
      gateRevision: checks.gateRevision, candidateRevision: checks.candidateRevision, workspaceRevision: checks.workspaceRevision,
      baseHeadSha: s.baseHeadSha, mergedFiles, changes, auditReceipt, buildReceipt })
    saveState(statePath(this.data, 'gates/' + stageId), receipt)
    return receipt
  }
  commit(receipt: GateReceipt, current: (receipt: GateReceipt) => boolean, signal?: AbortSignal, beforeCommit?: () => void) {
    const frozen = gate.parse(receipt)
    const initial = this.get(frozen.runId)
    return this.locked([initial.canonicalRepoRoot, initial.wtDir], initial.gitCommonDir, () => {
      const r = this.get(frozen.runId)
      const root = r.canonicalRepoRoot
      const t = main(r)
      const live = () => {
        signal?.throwIfAborted()
        requireThat(current(structuredClone(frozen)), 'generation-changed')
      }
      requireThat(r.state === 'active' && r.role === 'staging' && r.workId === frozen.workId &&
        r.generation === frozen.generation && frozen.baseHeadSha === r.baseHeadSha &&
        isDeepStrictEqual(readState(statePath(this.data, 'gates/' + r.runId), gate, null), frozen))
      requireThat(!readCommitJournalStrict(this.data).some(j => j.receipt.receiptId === frozen.receiptId ||
        (j.root === root && ['committing', 'partial_failure'].includes(j.state))))
      this.processes.assertIdle(root)
      this.processes.assertIdle(r.wtDir)
      this.verify(r)
      const head = assertSafeWorktreeGitSemantics(t)
      requireThat(head.baseHeadSha === r.baseHeadSha && head.branch === r.branch, 'head-drift')
      clean(t)
      for (const [path, expected] of Object.entries(r.targetPreBaselines))
        requireThat(isDeepStrictEqual(sample(root, path), expected), 'baseline-drift')
      live()
      beforeCommit?.()
      const approved = new Set(frozen.changes.map(c => c.path))
      const actual = harvestTree(r)
      requireThat(isDeepStrictEqual(actual.filter(c => approved.has(c.path)), frozen.changes) &&
        actual.every(c => approved.has(c.path) || c.operation === 'add'), 'candidate-drift')
      const entries: Journal['entries'] = []
      for (const c of frozen.changes) {
        const source = c.oldPath ?? c.path
        const a = sample(root, source)
        const b = sample(r.wtDir, c.path)
        requireThat(a?.sha256 === c.baseSha256 && !!a === (c.baseType === 'file'), 'baseline-drift')
        requireThat(b?.sha256 === c.targetSha256 && b?.mode === c.targetMode && !!b === (c.targetType === 'file'), 'candidate-drift')
        if (c.oldPath) {
          requireThat(!sample(root, c.path) && !sample(r.wtDir, source), 'rename-drift')
          entries.push({ path: source, before: a!, after: null })
        }
        entries.push({ path: c.path, before: c.oldPath ? null : a ?? null, after: b ?? null })
      }
      const commitId = randomUUID()
      const j: Journal = { commitId, root, common: r.gitCommonDir, receipt: frozen, entries, attempted: 0, state: 'committing' }
      writeCommitBackups(this.data, commitId, backups => {
        entries.forEach(({ path, before }, i) => {
          if (!before) return
          const bytes = readFileSync(checkedPath(root, path))
          requireThat(digest(bytes) === before.sha256, 'baseline-drift')
          writeFileSync(join(backups, String(i)), bytes, { flag: 'wx', mode: 0o600, flush: true })
        })
        journal(this.data, j)
      })
      r.commitId = commitId
      r.state = 'committing'
      this.save(r)
      try {
        for (const [i, { path, before, after }] of entries.entries()) {
          live()
          requireThat(isDeepStrictEqual(sample(root, path) ?? null, before), 'baseline-drift')
          const bytes = after && readFileSync(checkedPath(r.wtDir, path))
          if (bytes) requireThat(digest(bytes) === after!.sha256, 'candidate-drift')
          j.attempted = i + 1
          journal(this.data, j)
          if (after) {
            try { writeBytes(root, path, bytes!, after.mode, !before) }
            catch (error) {
              // An exclusive open that lost a race did not create this file. Leave it alone.
              if (!before && (error as NodeJS.ErrnoException).code === 'EEXIST') j.attempted = i
              throw error
            }
          } else unlinkSync(checkedPath(root, path))
          requireThat(isDeepStrictEqual(sample(root, path) ?? null, after), 'commit-drift')
        }
        live()
        j.state = 'committed'
        journal(this.data, j)
      } catch (cause) {
        try { rollback(this.data, j) }
        catch (failure) {
          this.locks.quarantine(root)
          throw new AggregateError([cause, failure], conflict)
        }
        throw cause
      } finally {
        if (j.state === 'committed' || j.state === 'rolled_back') {
          r.state = 'active'
          this.save(r)
          cleanupCommitBackups(this.data, commitId)
        }
      }
      return commitId
    }, signal)
  }
  private removeLocked(r: WorktreeRecord) {
    this.processes.assertIdle(r.wtDir)
    this.verify(r)
    r.state = 'removing'
    this.save(r)
    try {
      git(main(r), ['worktree', 'remove', '--force', r.wtDir])
      requireThat(!stat(r.wtDir) && !stat(r.worktreeAdminDir!))
      this.save(r, true)
    } catch (error) {
      r.state = 'recovery-conflict'
      this.save(r)
      throw Error(conflict, { cause: error })
    }
  }
  // Idle housekeeping is separate from transaction teardown. Keep protected and in-flight trees.
  async sweepIdle(activity: (row: WorktreeRecord) => { active: boolean; ended?: string }) {
    const rows = this.list().filter(r => r.state === 'active' && !r.preserve && !r.commitId)
    return sweepIdleWorktrees({
      candidates: () => rows.map(r => {
        const { active, ended } = activity(r)
        const dir = stat(r.wtDir)
        return { id: r.runId, path: r.wtDir, parentPath: r.canonicalRepoRoot, active,
          createdAt: dir?.birthtimeMs ?? 0, lastActiveAt: Math.max(dir?.mtimeMs ?? 0, ended ? Date.parse(ended) : 0) }
      }),
      exists: path => !!stat(path),
      removeWorktree: async (parent, path) => {
        const row = rows.find(r => r.wtDir === path)!
        await this.locked([path], row.gitCommonDir, async () => {
          const r = this.get(row.runId)
          requireThat(isDeepStrictEqual(row, r) && !activity(r).active, 'worktree-busy')
          this.processes.assertIdle(path)
          assertIdentity(r, this.external(r))
          // Git would silently discard ignored, untracked files as well.
          if (git(target(r), ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']).length)
            throw new DirtyWorktreeError('worktree contains ignored files')
          await gitRemoveWorktreeSafe(parent, path)
        })
      },
      retire: id => {
        const r = this.get(id)
        if (!stat(r.wtDir) && !activity(r).active && r.state === 'active' && !r.preserve && !r.commitId) this.save(r, true)
      },
    })
  }
  remove(runId: string) {
    const r = this.get(runId)
    return this.locked([r.wtDir], r.gitCommonDir, () => {
      const item = this.get(runId)
      requireThat(item.state !== 'committing' && item.state !== conflict)
      this.removeLocked(item)
    })
  }
  /** Await this at host startup before accepting jobs or recovering leases. */
  async recover() {
    try {
      readActiveProcsStrict(this.data)
      const trees = this.list()
      await this.processes.recover()
      const rows = [...backupOwners(this.data).values()].filter((row): row is Journal => 'common' in row)
      for (const j of rows) {
        if (!['committing', 'partial_failure'].includes(j.state)) continue
        const r = trees.find(t => t.runId === j.receipt.runId)
        requireThat(r && r.role === 'staging' && (!r.commitId || r.commitId === j.commitId) && r.canonicalRepoRoot === j.root && r.gitCommonDir === j.common &&
          r.workId === j.receipt.workId && r.generation === j.receipt.generation && r.baseHeadSha === j.receipt.baseHeadSha)
        await this.locked([j.root], j.common, () => rollback(this.data, j))
      }
      for (const r of trees) {
        if (r.state === 'committing') requireThat(rows.some(j => j.commitId === r.commitId && j.receipt.runId === r.runId))
        requireThat(r.state !== conflict)
        if (r.preserve) await this.locked([r.wtDir], r.gitCommonDir, () => this.verify(r))
      }
      cleanupCommitBackups(this.data)
      for (const r of trees) {
        if (r.preserve) continue
        await this.locked([r.wtDir], r.gitCommonDir, () => {
          if (r.state === 'creating' && !r.worktreeAdminDir &&
              !stat(r.wtDir) && !stat(join(r.gitCommonDir, 'worktrees', basename(r.wtDir)))) {
            return this.save(r, true)
          }
          this.removeLocked(r)
        })
      }
    } catch (cause) { throw Error(conflict, { cause }) }
  }
}
