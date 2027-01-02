import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync,
  readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { inflateSync } from 'node:zlib'
import { unzipSync } from 'fflate'
import { z } from 'zod'
import { internalId, type KinHostReadAccess } from './orchestrator-config.js'
import { canonicalPath, inside, intersects, readState } from './workspace.js'
import { expandRootPath } from './workspace-watch.js'

export interface HostFindOptions {
  query?: string
  glob?: string
  roots?: string[]
  maxResults?: number
  recentDays?: number
}
export interface HostFindHit { path: string; name: string; bytes: number; mtimeMs: number }
type HostContext = { mode: KinHostReadAccess; watchRoots: readonly string[]; dataDir: string }
export interface StageContext {
  inputsDir: string
  workId: string
  sourceIds?: readonly string[]
  onMaterialChange?: (change: MaterialChange) => void
  ownership?: (name: string) => ManagedMaterial | undefined
}
const MiB = 1024 * 1024

const secretNames = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.password-store', '.kin-sensitive',
  '.netrc', '.npmrc', '.pypirc', '.env', 'wechat-archive.json', 'credentials.json', 'cookies.sqlite'])
const secretPattern = /^(?:\.env\.|id_(?:rsa|ed25519|ecdsa)|wechat-archive\.sqlite3)|\.(?:pem|key|p12|pfx|sqlite-wal|sqlite-shm)$|keystore/i
const secretLocation = /\/(?:library\/keychains|\.config\/gh|\.codex\/auth\.json|\.claude\/\.credentials[^/]*|\.gemini\/antigravity-cli\/antigravity-oauth-token[^/]*)(?:\/|$)/i
const systemSecret = /^\/(?:private\/)?(?:etc\/(?:shadow|master\.passwd)|var\/db\/dslocal)(?:\/|$)/i
const fold = (path: string) => path.normalize('NFC').toLowerCase()

const protectedDataSubdirs = ['swarm-state', 'db', 'memory', 'wechat-archive', 'appearance', 'KIN/skills'] as const

function secretPath(path: string, dataRoots: string[], allowedWorkspace?: string) {
  const normalized = fold(path)
  if (normalized.split(sep).some(part => secretNames.has(part) || secretPattern.test(part)) ||
      secretLocation.test(normalized) || systemSecret.test(normalized)) return true
  if (allowedWorkspace && inside(normalized, allowedWorkspace)) return false
  return dataRoots.some(root => inside(normalized, root))
}

function safeWorkspaceException(workspaceRoot: string | undefined, dataRoots: string[]) {
  if (!workspaceRoot?.trim()) return undefined
  try {
    const normalized = fold(canonicalPath(expandRootPath(workspaceRoot)))
    if (normalized.split(sep).some(part => secretNames.has(part) || secretPattern.test(part)) ||
        secretLocation.test(normalized) || systemSecret.test(normalized)) return undefined
    if (dataRoots.some(root => normalized === root ||
        protectedDataSubdirs.some(sub => inside(normalized, fold(join(root, sub)))))) return undefined
    return normalized
  } catch { return undefined }
}

// Resolve the data directory once per scan, and use the same checked path for access.
function hostPathGuard(dataDir: string, allowedWorkspaceRoot?: string) {
  let data: string[]
  try { data = [...new Set([fold(expandRootPath(dataDir)), fold(canonicalPath(dataDir))])] }
  catch { return () => null }
  const allowedWorkspace = safeWorkspaceException(allowedWorkspaceRoot, data)
  return (candidate: string) => {
    try {
      const lexical = expandRootPath(candidate)
      if (!lexical || !dataDir.trim() || secretPath(lexical, data, allowedWorkspace)) return null
      const real = canonicalPath(lexical)
      return real !== lexical && secretPath(real, data, allowedWorkspace) ? null : real
    } catch { return null } // Inaccessible ancestors and dangling links fail closed.
  }
}

export function isHostSecretPath(candidatePath: string, dataDir: string, allowedWorkspaceRoot?: string): boolean {
  return !hostPathGuard(dataDir, allowedWorkspaceRoot)(candidatePath)
}

function existingRoots(paths: readonly string[], dataDir: string, allowed?: readonly string[]) {
  const result = new Set<string>()
  const check = hostPathGuard(dataDir)
  for (const path of paths) {
    try {
      const real = check(path)
      if (!real || (allowed && !allowed.some(root => inside(real, root)))) continue
      if (lstatSync(real).isDirectory()) result.add(real)
    } catch { continue } // Missing or unreadable watch roots are optional.
  }
  return [...result]
}

function hostRoots({ mode, watchRoots, dataDir }: HostContext): string[] {
  if (mode === 'workspace-watch') return existingRoots(watchRoots, dataDir)
  if (mode === 'full-home') return existingRoots([homedir(), '/Volumes'], dataDir)
  return []
}

export function resolveAllowedHostRoots(mode: KinHostReadAccess, watchRoots: readonly string[], dataDir: string,
  requestedRoots?: readonly string[]): string[] {
  const allowed = hostRoots({ mode, watchRoots, dataDir })
  if (!allowed.length) return []
  if (requestedRoots) return existingRoots(requestedRoots, dataDir, allowed)
  if (mode === 'workspace-watch') return allowed
  const home = homedir()
  return existingRoots([...watchRoots, join(home, 'Desktop'), join(home, 'Documents'), join(home, 'Downloads'),
    join(home, 'Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files'), home], dataDir, allowed)
}

const skipSearch = /\/(?:node_modules|\.git|\.venv|library\/(?:caches|application support)|\.?trash|build|dist)(?:\/|$)/i
function clamp(value: number | undefined, fallback: number, max: number) {
  return Math.min(max, Math.max(1, Math.trunc(value ?? fallback) || 1))
}

export function hostFindFiles(opts: HostFindOptions, ctx: HostContext & { signal?: AbortSignal }): HostFindHit[] {
  ctx.signal?.throwIfAborted()
  const roots = resolveAllowedHostRoots(ctx.mode, ctx.watchRoots, ctx.dataDir, opts.roots)
  if (!roots.length) return []
  const check = hostPathGuard(ctx.dataDir)
  const query = opts.query?.toLowerCase()
  const since = opts.recentDays == null ? -Infinity : Date.now() - opts.recentDays * 86_400_000
  const hits: HostFindHit[] = []
  const seen = new Set<string>()
  let remaining = 8000
  function walk(root: string, dir: string, depth: number) {
    if (!remaining || seen.has(dir) || skipSearch.test(dir)) return
    seen.add(dir)
    let stream
    try { stream = opendirSync(dir) } catch { return }
    try {
      while (remaining > 0) {
        ctx.signal?.throwIfAborted()
        let entry
        try { entry = stream.readSync() } catch { break }
        if (!entry) break
        remaining--
        if (entry.isSymbolicLink()) continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < 6 && check(path) === path) walk(root, path, depth + 1)
          continue
        }
        const rel = relative(root, path)
        if (!entry.isFile() || (query && !rel.toLowerCase().includes(query)) ||
          (opts.glob && !matchesGlob(rel, opts.glob) && !matchesGlob(entry.name, opts.glob))) continue
        if (check(path) !== path) continue
        let stat
        try { stat = lstatSync(path) } catch { continue }
        if (stat?.isFile() && stat.nlink === 1 && stat.mtimeMs >= since)
          hits.push({ path, name: entry.name, bytes: stat.size, mtimeMs: stat.mtimeMs })
      }
    } finally { stream.closeSync() }
  }
  for (const root of roots) walk(root, root, 0)
  return hits.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, clamp(opts.maxResults, 20, 50))
}

function readHostBytes(source: string, ctx: HostContext, maxBytes: number) {
  if (ctx.mode === 'off') throw Error('host-read-denied')
  const path = hostPathGuard(ctx.dataDir)(source)
  if (!path || !hostRoots(ctx).some(root => inside(path, root))) throw Error('host-read-denied')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1) throw Error('host-unsafe-file')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    if (file.dev !== stat.dev || file.ino !== stat.ino || file.nlink !== 1 || realpathSync(path) !== path)
      throw Error('host-unsafe-file')
    if (file.size > maxBytes) throw Error('host-file-too-large')
    const bytes = Buffer.alloc(file.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw Error('host-file-changed')
      offset += count
    }
    return { path, bytes }
  } finally { closeSync(fd) }
}

export function hostReadFile(args: { path: string; offset?: number; limit?: number }, ctx: HostContext) {
  const { path, bytes } = readHostBytes(args.path, ctx, 10 * MiB)
  if (bytes.subarray(0, 8192).includes(0)) throw Error('host-binary-file')
  const content = bytes.toString('utf8')
  const offset = Math.max(0, Math.trunc(args.offset ?? 0) || 0)
  const text = content.slice(offset, offset + clamp(args.limit, 16000, 16000))
  return { path, offset, charLength: content.length, text, truncated: offset + text.length < content.length }
}

export function inputsDirFor(externalWorkRoot: string, workId: string): string {
  return join(canonicalPath(externalWorkRoot), 'inputs', internalId.parse(workId))
}

export function claudeInputsDirFor(externalWorkRoot: string, workId: string): string {
  return join(canonicalPath(externalWorkRoot), 'claude-inputs', internalId.parse(workId))
}

export function removeClaudeInputsDir(externalWorkRoot: string, workId: string): void {
  const root = join(canonicalPath(externalWorkRoot), 'claude-inputs')
  const dir = claudeInputsDirFor(externalWorkRoot, workId)
  if (!inside(dir, root) || dir === root) throw Error('invalid-claude-inputs-dir')
  rmSync(dir, { recursive: true, force: true })
}

export function claudeWorkspaceDirFor(externalWorkRoot: string, workId: string, slotId = 'main'): string {
  const extRoot = canonicalPath(externalWorkRoot)
  const wsRoot = join(extRoot, 'claude-workspace')
  const dir = join(wsRoot, internalId.parse(workId), internalId.parse(slotId))
  if (!inside(dir, wsRoot) || !inside(dir, extRoot) || dir === wsRoot) throw Error('invalid-claude-workspace-dir')
  return dir
}

export function removeClaudeWorkspaceDir(externalWorkRoot: string, workId: string): void {
  const extRoot = canonicalPath(externalWorkRoot)
  const root = join(extRoot, 'claude-workspace')
  const dir = join(root, internalId.parse(workId))
  if (!inside(dir, root) || !inside(dir, extRoot) || dir === root) throw Error('invalid-claude-workspace-dir')
  rmSync(dir, { recursive: true, force: true })
}

export function ensureInputsDir(externalWorkRoot: string, workId: string, dataDir: string): string {
  const dir = inputsDirFor(externalWorkRoot, workId)
  if (canonicalPath(dir) !== dir || [dataDir, '/tmp', tmpdir()].some(root => intersects(dir, canonicalPath(root))))
    throw Error('invalid-inputs-dir')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return canonicalPath(dir)
}

const stagedName = z.string().refine(name => !/[\\\x00-\x1f]/.test(name) &&
  name.split('/').every(part => part.trim() && !/^(?:\.|\.\.|\.git|\.kin-sensitive|manifest\.json)$/i.test(part)),
  'invalid-staged-name')
const audienceSchema = z.enum(['all', 'claude', 'non-claude'])
export type StagedAudience = z.infer<typeof audienceSchema>
const entrySchema = z.strictObject({
  name: stagedName, bytes: z.number().int().nonnegative().max(25 * MiB), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().positive().optional(), stagedAt: z.iso.datetime(), note: z.string().optional(),
  audience: audienceSchema.optional(),
})
const manifestSchema = z.strictObject({
  revision: z.number().int().nonnegative().optional(), workId: internalId, inputsDir: z.string().startsWith('/'), entries: z.array(entrySchema).max(64),
}).refine(({ entries }) => new Set(entries.map(e => fold(e.name))).size === entries.length &&
  entries.reduce((total, e) => total + e.bytes, 0) <= 100 * MiB, 'staged-input-limit')
export type StagedManifestEntry = z.infer<typeof entrySchema>
export type StagedManifest = z.infer<typeof manifestSchema>

export function readInputsManifest(inputsDir: string): StagedManifest | null {
  try {
    const dir = canonicalPath(inputsDir)
    const manifest = readState(join(dir, 'MANIFEST.json'), manifestSchema, null)
    return manifest?.inputsDir === dir ? manifest : null
  } catch { return null }
}

function writeAtomic(dir: string, path: string, bytes: Buffer, mode: number) {
  const temp = join(dir, '.' + randomUUID())
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true })
    chmodSync(temp, mode)
    renameSync(temp, path) // POSIX rename replaces even a read-only destination atomically.
  } finally { rmSync(temp, { force: true }) }
}

export function stageHostFile(args: { sourcePath: string; targetName?: string; note?: string; claudeSafe?: boolean },
  ctx: HostContext & StageContext): StagedManifestEntry {
  const { bytes } = readHostBytes(args.sourcePath, ctx, 25 * MiB)
  if (!bytes.length) throw Error('host-empty-file')
  return stageBytes(args.targetName ?? basename(args.sourcePath), bytes, args.note, ctx, args.claudeSafe ? 'all' : 'non-claude')
}

export function stageNoteFile(args: { filename: string; content: string; note?: string; audience?: StagedAudience },
  ctx: StageContext): StagedManifestEntry {
  if (Buffer.byteLength(args.content, 'utf8') > 512 * 1024) throw Error('staged-note-too-large')
  return stageBytes(args.filename, Buffer.from(args.content, 'utf8'), args.note, ctx, args.audience ?? 'all')
}

// These receipts belong to the host. Only revision numbers go into MANIFEST.json.
export interface ManagedMaterial {
  inputsDir: string
  workId: string
  dirId: string
  name: string
  revision: number
  fileId: string
  sourceIds: string[]
}
export type MaterialChange = ManagedMaterial & (
  | { phase: 'pending'; temp: string; entry: StagedManifestEntry; previousId?: string }
  | { phase: 'committed' | 'removed' }
)
type PendingMaterial = Extract<MaterialChange, { phase: 'pending' }>
const changing = new Set<string>()
function serial<T>(dir: string, change: () => T): T {
  if (changing.has(dir)) throw Error('material-change-in-progress')
  changing.add(dir)
  try { return change() }
  finally { changing.delete(dir) }
}

function identity(path: string, directory = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return undefined
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) throw Error('material-ownership-conflict')
  return [stat.dev, stat.ino, stat.birthtimeNs, ...(directory ? [] : [stat.mtimeNs, stat.size])].join('-')
}

function checkedManifest(dir: string, workId: string) {
  if (canonicalPath(dir) !== dir || !identity(dir, true)) throw Error('invalid-inputs-dir')
  const manifest = readState(join(dir, 'MANIFEST.json'), manifestSchema, null)
  if (manifest && (manifest.inputsDir !== dir || manifest.workId !== workId)) throw Error('invalid-inputs-manifest')
  return manifest ?? manifestSchema.parse({ inputsDir: dir, workId, entries: [] })
}
function saveManifest(manifest: StagedManifest) {
  const dir = manifest.inputsDir
  writeAtomic(dir, join(dir, 'MANIFEST.json'), Buffer.from(JSON.stringify(manifest)), 0o644)
}
function materialPath(dir: string, name: string) {
  const path = join(dir, stagedName.parse(name))
  if (canonicalPath(path) !== path) throw Error('invalid-staged-path')
  return path
}
export function materialRevision(inputsDir: string) {
  const manifest = readInputsManifest(inputsDir)
  if (!manifest && lstatSync(join(inputsDir, 'MANIFEST.json'), { throwIfNoEntry: false }))
    throw Error('invalid-inputs-manifest')
  return manifest?.revision ?? 0
}

function replacement(prior: StagedManifest, entry: StagedManifestEntry) {
  const entries = prior.entries.filter(e => fold(e.name) !== fold(entry.name))
  return manifestSchema.parse({ ...prior, revision: entry.revision, entries: [...entries, entry] })
}

function finishReplacement(pending: PendingMaterial, notify?: StageContext['onMaterialChange']) {
  const { phase, temp, entry, previousId, ...owner } = pending
  const { inputsDir: dir, workId, name, revision, fileId } = owner
  const prior = checkedManifest(dir, workId)
  if (identity(dir, true) !== owner.dirId || entry.name !== name || entry.revision !== revision ||
    !/^\.[a-f0-9-]{36}$/.test(temp)) throw Error('material-ownership-conflict')
  const path = materialPath(dir, name), staged = join(dir, temp)
  const current = identity(path)
  if ((prior.revision ?? 0) === revision - 1) {
    const next = replacement(prior, entry)
    const ready = identity(staged)
    if (ready) {
      if (ready !== fileId || current !== previousId) throw Error('material-ownership-conflict')
      renameSync(staged, path)
    } else if (current !== fileId) throw Error('material-replacement-missing')
    saveManifest(next)
  } else if (current !== fileId || !prior.entries.some(e => e.name === name && e.revision === revision))
    throw Error('material-revision-conflict')
  notify?.({ ...owner, phase: 'committed' })
  return owner
}

/** Replay the host's pending receipt on either side of the file rename. */
export function recoverMaterialChange(pending: PendingMaterial, notify?: StageContext['onMaterialChange']) {
  return serial(pending.inputsDir, () => finishReplacement(pending, notify))
}

function stageBytes(name: string, bytes: Buffer, note: string | undefined, ctx: StageContext, audience?: StagedAudience): StagedManifestEntry {
  stagedName.parse(name)
  const dir = canonicalPath(ctx.inputsDir)
  if (dir !== expandRootPath(ctx.inputsDir)) throw Error('invalid-inputs-dir')
  return serial(dir, () => {
    const prior = checkedManifest(dir, ctx.workId)
    const old = prior.entries.find(e => fold(e.name) === fold(name))
    // Use the stored spelling on both case-sensitive and case-insensitive volumes.
    name = old?.name ?? name
    const revision = (prior.revision ?? 0) + 1
    const entry = { name, revision, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      stagedAt: new Date().toISOString(), ...(note !== undefined && { note }),
      ...(audience !== undefined && { audience }) }
    replacement(prior, entry)
    const path = materialPath(dir, name)
    const previousId = identity(path)
    const owned = ctx.ownership?.(name)
    if ((previousId && !old) || (owned && (owned.inputsDir !== dir || owned.workId !== ctx.workId ||
      owned.revision !== old?.revision || owned.fileId !== previousId || owned.dirId !== identity(dir, true))))
      throw Error('material-ownership-conflict')
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temp = '.' + randomUUID(), staged = join(dir, temp)
    let pending: PendingMaterial
    try {
      writeFileSync(staged, bytes, { flag: 'wx', mode: 0o444, flush: true })
      pending = { phase: 'pending', inputsDir: dir, dirId: identity(dir, true)!, workId: ctx.workId,
        name, revision, temp, entry, previousId, fileId: identity(staged)!, sourceIds: [...new Set(ctx.sourceIds)] }
      ctx.onMaterialChange?.(pending)
    } catch (error) { rmSync(staged, { force: true }); throw error }
    try { finishReplacement(pending, ctx.onMaterialChange) }
    finally { if (!ctx.onMaterialChange) rmSync(staged, { force: true }) }
    return entry
  })
}

export function removeManagedMaterial(owner: ManagedMaterial, notify?: StageContext['onMaterialChange']) {
  const { inputsDir: dir, name, revision } = owner
  return serial(dir, () => {
    const complete = (superseded = false) => {
      notify?.({ ...owner, phase: 'removed' })
      return { cleanup: 'complete' as const, revision, superseded }
    }
    if (!identity(dir, true)) return complete()
    if (identity(dir, true) !== owner.dirId) throw Error('material-ownership-conflict')
    const manifest = checkedManifest(dir, owner.workId)
    const entry = manifest.entries.find(e => e.name === name)
    const path = materialPath(dir, name)
    const current = identity(path)
    if (entry?.revision !== revision) {
      if (entry?.revision && entry.revision > revision && current !== owner.fileId) return complete(true)
      if (!entry && !current) return complete()
      throw Error('material-revision-conflict')
    }
    if (current && current !== owner.fileId) throw Error('material-ownership-conflict')
    if (current) rmSync(path)
    saveManifest({ ...manifest, revision: (manifest.revision ?? 0) + 1, entries: manifest.entries.filter(e => e !== entry) })
    return complete()
  })
}

export function freezeMaterials(ctx: StageContext) {
  const dir = canonicalPath(ctx.inputsDir)
  return serial(dir, () => {
    const manifest = checkedManifest(dir, ctx.workId)
    const sources = new Set(ctx.sourceIds)
    const files = manifest.entries.map(entry => {
      const path = materialPath(dir, entry.name)
      const owner = ctx.ownership?.(entry.name)
      const id = identity(path)
      if (!id || (owner && (owner.revision !== entry.revision || owner.fileId !== id ||
        owner.inputsDir !== dir || owner.workId !== ctx.workId || owner.dirId !== identity(dir, true))))
        throw Error('material-unavailable: ' + entry.name)
      const bytes = readFileSync(path)
      if (bytes.length !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256)
        throw Error('material-changed: ' + entry.name)
      for (const source of owner?.sourceIds ?? []) sources.add(source)
      return { entry, bytes }
    })
    return { revision: manifest.revision ?? 0, files, sourceIds: [...sources] }
  })
}

export interface ManagedInputsDir {
  inputsDir: string
  dirId: string
  runId: string
  revision: number
  sourceIds: string[]
}
type FrozenMaterials = ReturnType<typeof freezeMaterials>

/** Supply a fresh directory from ensureInputsDir, never the shared Work inputs directory. */
export function copyFrozenInputs(frozen: FrozenMaterials, runId: string, inputsDir: string,
  onManagedDir?: (owner: ManagedInputsDir) => void) {
  const dir = canonicalPath(inputsDir)
  if (dir !== inputsDir || basename(dir) !== internalId.parse(runId) || readdirSync(dir).length)
    throw Error('invalid-run-inputs-dir')
  const owner = { inputsDir: dir, dirId: identity(dir, true)!, runId, revision: frozen.revision,
    sourceIds: [...frozen.sourceIds] }
  try {
    onManagedDir?.(owner)
    for (const { entry, bytes } of frozen.files) {
      const path = materialPath(dir, entry.name)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeAtomic(dir, path, bytes, 0o444)
    }
    const names = frozen.files.map(f => f.entry.name)
    return { owner, workspaceRoot: dir, cwd: dir, readableRoots: [dir], files: names }
  } catch (error) { removeManagedInputsDir(owner); throw error }
}

export function stageRunInputs(frozen: FrozenMaterials, runId: string, externalWorkRoot: string,
  dataDir: string, onManagedDir?: (owner: ManagedInputsDir) => void) {
  if (lstatSync(inputsDirFor(externalWorkRoot, runId), { throwIfNoEntry: false })) throw Error('run-inputs-dir-exists')
  return copyFrozenInputs(frozen, runId, ensureInputsDir(externalWorkRoot, runId, dataDir), onManagedDir)
}

export function removeManagedInputsDir(owner: ManagedInputsDir) {
  const { inputsDir: dir, dirId, runId } = owner
  const current = identity(dir, true)
  if (current) {
    if (canonicalPath(dir) !== dir || current !== dirId || basename(dir) !== internalId.parse(runId))
      throw Error('run-inputs-ownership-conflict')
    rmSync(dir, { recursive: true })
  }
  return { cleanup: 'complete' as const, runId }
}

const CLAUDE_BINARY_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'docx', 'xlsx', 'pptx', 'zip'])
const CLAUDE_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const CLAUDE_WORKSPACE_SKIP_NAMES = new Set([
  '.git', 'node_modules', '.venv', '__pycache__', '.ds_store',
  'dist', 'build', '.next', '.cache', 'coverage',
  '.kin-context', 'swarm-state',
])
const CLAUDE_WORKSPACE_MAX_FILE_BYTES = 512 * 1024
const CLAUDE_WORKSPACE_DEFAULT_MAX_FILES = 200
const CLAUDE_WORKSPACE_DEFAULT_MAX_TOTAL_BYTES = 4 * MiB
const CLAUDE_WORKSPACE_MAX_WALK_ENTRIES = 20_000
const CLAUDE_WORKSPACE_MAX_COLLECT_FILE_BYTES = 25 * MiB
const CLAUDE_WORKSPACE_REVIEW_CONCURRENCY = 6
const CLAUDE_WORKSPACE_ROOT_CONFIG_FILES = [
  'package.json',
  'tsconfig.json',
  'jsconfig.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
] as const
const CLAUDE_WORKSPACE_ROOT_CONFIG_MAX_BYTES = 64 * 1024
const CLAUDE_BINARY_DOC_MAX_BYTES = 20 * MiB
const CLAUDE_BINARY_IMAGE_MAX_BYTES = 10 * MiB
const CLAUDE_BINARY_IMAGE_MIN_BYTES = 32
const CLAUDE_EXTRACTED_TEXT_MAX_CHARS = 60_000
const CLAUDE_BINARY_PREVIEW_MAX_CHARS = 1200
const CLAUDE_ZIP_MAX_ENTRY_BYTES = 8 * MiB
const CLAUDE_ZIP_MAX_TOTAL_DECOMPRESSED = 32 * MiB
const CLAUDE_PDF_TIMEOUT_MS = 15_000
const CLAUDE_PDF_MAX_BUFFER = 8 * MiB
const execFileAsync = promisify(execFile)

const PYPDF_EXTRACT_SCRIPT = [
  'import sys',
  'from pypdf import PdfReader',
  'reader = PdfReader(sys.argv[1])',
  'parts = []',
  'for idx, page in enumerate(reader.pages, 1):',
  '    txt = (page.extract_text() or "").strip()',
  '    if txt:',
  '        parts.append(f"## Page {idx}\\n{txt}")',
  'sys.stdout.write("\\n\\n".join(parts))',
].join('\n')

type ClaudeTextReviewResult = {
  allowed: boolean
  text: string
  modified?: boolean
  replacements?: ReadonlyArray<{ original: string; originalEn?: string }>
}

export type ClaudeExtractableDocType = 'pptx' | 'pdf' | 'docx' | 'xlsx' | 'image'
export type ClaudeImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface ClaudeBinarySummaryRequest {
  docType: ClaudeExtractableDocType
  origRelPath: string
  shadowBaseName: string
  extractedText?: string
  image?: { mediaType: ClaudeImageMediaType; base64: string }
  signal?: AbortSignal
}

export type ClaudeBinarySummarizer = (input: ClaudeBinarySummaryRequest) => Promise<ClaudeTextReviewResult>

export interface ClaudeBinaryDescription {
  orig: string
  shadow: string
  docType: ClaudeExtractableDocType
  preview: string
}

export interface ClaudeWorkspaceFileCacheEntry {
  origSha256: string
  shadowRelPath: string
  sanitizedText: string
  sanitizedSha256: string
}

export interface SyncClaudeWorkspaceResult {
  dir: string
  snapshot: Map<string, string>
  originalSnapshot: Map<string, string>
  shadowToOrig: Map<string, string>
  origToShadow: Map<string, string>
  syncedFiles: string[]
  skippedFiles: string[]
  generatedCompanions: Set<string>
  binaryDescriptions: ClaudeBinaryDescription[]
}

export interface SyncClaudeInputsResult {
  dir: string
  files: string[]
  skipped: string[]
  generatedCompanions: Set<string>
  binaryDescriptions: ClaudeBinaryDescription[]
}

export interface ClaudeWorkspaceChangedFile {
  shadowRelPath: string
  origRelPath: string
  isNew: boolean
  isBinary: boolean
  text?: string
  bytes: Buffer
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function fileExtensionLower(name: string): string {
  const base = basename(name)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

function hasClaudeBinaryExtension(name: string): boolean {
  return CLAUDE_BINARY_EXTENSIONS.has(fileExtensionLower(name))
}

export function isClaudeBinaryMaterial(name: string, bytes: Buffer): boolean {
  if (hasClaudeBinaryExtension(name)) return true
  return bytes.subarray(0, 8192).includes(0)
}

function extractableDocTypeFor(name: string): ClaudeExtractableDocType | undefined {
  const ext = fileExtensionLower(name)
  if (ext === 'pptx' || ext === 'pdf' || ext === 'docx' || ext === 'xlsx') return ext
  if (CLAUDE_IMAGE_EXTENSIONS.has(ext)) return 'image'
  return undefined
}

function detectValidImageMediaType(bytes: Buffer): ClaudeImageMediaType | undefined {
  if (bytes.length < CLAUDE_BINARY_IMAGE_MIN_BYTES || bytes.length > CLAUDE_BINARY_IMAGE_MAX_BYTES) return undefined
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  const gifSig = bytes.subarray(0, 6).toString('ascii')
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return 'image/gif'
  }
  return undefined
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (_, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    }
    if (dec) {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    }
    switch (named) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: return ''
    }
  })
}

function truncateExtractedText(raw: string): string {
  const cleaned = raw.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!cleaned) return ''
  if (cleaned.length <= CLAUDE_EXTRACTED_TEXT_MAX_CHARS) return cleaned
  return cleaned.slice(0, CLAUDE_EXTRACTED_TEXT_MAX_CHARS) +
    `\n\n[... truncated at ${CLAUDE_EXTRACTED_TEXT_MAX_CHARS} characters ...]`
}

function unzipXmlEntries(bytes: Buffer, matchEntry: (name: string) => boolean): Record<string, string> {
  let totalDecompressed = 0
  try {
    const unzipped = unzipSync(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      filter(file) {
        if (!matchEntry(file.name)) return false
        if (file.originalSize > CLAUDE_ZIP_MAX_ENTRY_BYTES) return false
        if (totalDecompressed + file.originalSize > CLAUDE_ZIP_MAX_TOTAL_DECOMPRESSED) return false
        totalDecompressed += file.originalSize
        return true
      },
    })
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const out: Record<string, string> = {}
    let actualTotal = 0
    for (const [name, data] of Object.entries(unzipped)) {
      if (data.byteLength > CLAUDE_ZIP_MAX_ENTRY_BYTES) continue
      if (actualTotal + data.byteLength > CLAUDE_ZIP_MAX_TOTAL_DECOMPRESSED) break
      actualTotal += data.byteLength
      out[name] = decoder.decode(data)
    }
    return out
  } catch {
    return {}
  }
}

function extractDrawingMlText(xml: string): string {
  const paras: string[] = []
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
  let pm: RegExpExecArray | null
  while ((pm = pRe.exec(xml)) !== null) {
    const body = pm[1]!
    let line = ''
    const tokenRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/?>|<a:tab\b[^>]*\/?>/g
    let tm: RegExpExecArray | null
    while ((tm = tokenRe.exec(body)) !== null) {
      if (tm[1] !== undefined) line += decodeXmlEntities(tm[1])
      else if (tm[0].startsWith('<a:br')) line += '\n'
      else line += '\t'
    }
    const trimmed = line.trim()
    if (trimmed) paras.push(trimmed)
  }
  if (!paras.length) {
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(xml)) !== null) {
      const txt = decodeXmlEntities(tm[1]!).trim()
      if (txt) paras.push(txt)
    }
  }
  return paras.join('\n')
}

function extractPptxText(bytes: Buffer): string {
  const entries = unzipXmlEntries(bytes, name =>
    /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
    /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(name) ||
    /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name),
  )
  const slides: Array<{ num: number; xml: string }> = []
  const relsBySlide = new Map<number, string>()
  const notesByNum = new Map<number, string>()

  for (const [name, xml] of Object.entries(entries)) {
    const sm = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name)
    if (sm) { slides.push({ num: Number(sm[1]), xml }); continue }
    const rm = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/i.exec(name)
    if (rm) { relsBySlide.set(Number(rm[1]), xml); continue }
    const nm = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i.exec(name)
    if (nm) { notesByNum.set(Number(nm[1]), xml) }
  }
  slides.sort((a, b) => a.num - b.num)

  const sections: string[] = []
  for (const { num, xml } of slides) {
    const slideText = extractDrawingMlText(xml)
    let notesXml: string | undefined
    const relXml = relsBySlide.get(num)
    if (relXml) {
      const targetMatch = /notesSlide(\d+)\.xml/i.exec(relXml)
      if (targetMatch) notesXml = notesByNum.get(Number(targetMatch[1]))
    }
    notesXml ??= notesByNum.get(num)
    const rawNotes = notesXml ? extractDrawingMlText(notesXml) : ''
    const notesText = rawNotes === String(num) ? '' : rawNotes
    if (!slideText && !notesText) continue
    const parts = [`## Slide ${num}`]
    if (slideText) parts.push(slideText)
    if (notesText) parts.push(`### Speaker Notes\n${notesText}`)
    sections.push(parts.join('\n\n'))
  }
  return truncateExtractedText(sections.join('\n\n'))
}

function extractWordMlText(xml: string): string {
  const paras: string[] = []
  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
  let pm: RegExpExecArray | null
  while ((pm = pRe.exec(xml)) !== null) {
    const body = pm[1]!
    let line = ''
    const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/?>|<w:(?:br|cr)\b[^>]*\/?>/g
    let tm: RegExpExecArray | null
    while ((tm = tokenRe.exec(body)) !== null) {
      if (tm[1] !== undefined) line += decodeXmlEntities(tm[1])
      else if (tm[0].startsWith('<w:tab')) line += '\t'
      else line += '\n'
    }
    const trimmed = line.trim()
    if (trimmed) paras.push(trimmed)
  }
  if (!paras.length) {
    const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(xml)) !== null) {
      const txt = decodeXmlEntities(tm[1]!).trim()
      if (txt) paras.push(txt)
    }
  }
  return paras.join('\n')
}

function extractDocxText(bytes: Buffer): string {
  const entries = unzipXmlEntries(bytes, name =>
    /^word\/(?:document|header\d+|footer\d+)\.xml$/i.test(name),
  )
  const headers: Array<{ num: number; xml: string }> = []
  const footers: Array<{ num: number; xml: string }> = []
  let bodyXml = ''
  for (const [name, xml] of Object.entries(entries)) {
    if (/^word\/document\.xml$/i.test(name)) { bodyXml = xml; continue }
    const hm = /^word\/header(\d+)\.xml$/i.exec(name)
    if (hm) { headers.push({ num: Number(hm[1]), xml }); continue }
    const fm = /^word\/footer(\d+)\.xml$/i.exec(name)
    if (fm) { footers.push({ num: Number(fm[1]), xml }) }
  }
  headers.sort((a, b) => a.num - b.num)
  footers.sort((a, b) => a.num - b.num)

  const sections: string[] = []
  for (const h of headers) {
    const t = extractWordMlText(h.xml)
    if (t) sections.push(`## Header\n${t}`)
  }
  if (bodyXml) {
    const t = extractWordMlText(bodyXml)
    if (t) sections.push(t)
  }
  for (const f of footers) {
    const t = extractWordMlText(f.xml)
    if (t) sections.push(`## Footer\n${t}`)
  }
  return truncateExtractedText(sections.join('\n\n'))
}

function extractXlsxText(bytes: Buffer): string {
  const entries = unzipXmlEntries(bytes, name =>
    /^xl\/(?:sharedStrings|workbook)\.xml$/i.test(name) ||
    /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  )
  const sharedStrings: string[] = []
  const sharedXml = Object.entries(entries).find(([k]) => /^xl\/sharedStrings\.xml$/i.test(k))?.[1]
  if (sharedXml) {
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
    let sm: RegExpExecArray | null
    while ((sm = siRe.exec(sharedXml)) !== null) {
      let str = ''
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
      let tm: RegExpExecArray | null
      while ((tm = tRe.exec(sm[1]!)) !== null) str += decodeXmlEntities(tm[1]!)
      sharedStrings.push(str)
    }
  }

  const sheetNames: string[] = []
  const wbXml = Object.entries(entries).find(([k]) => /^xl\/workbook\.xml$/i.test(k))?.[1]
  if (wbXml) {
    const shRe = /<sheet\b[^>]*\bname="([^"]+)"[^>]*>/g
    let shm: RegExpExecArray | null
    while ((shm = shRe.exec(wbXml)) !== null) sheetNames.push(decodeXmlEntities(shm[1]!))
  }

  const sheets: Array<{ num: number; xml: string }> = []
  for (const [name, xml] of Object.entries(entries)) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name)
    if (m) sheets.push({ num: Number(m[1]), xml })
  }
  sheets.sort((a, b) => a.num - b.num)

  const sections: string[] = []
  for (const { num, xml } of sheets) {
    const rows: string[] = []
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    let rm: RegExpExecArray | null
    while ((rm = rowRe.exec(xml)) !== null) {
      const cells: string[] = []
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g
      let cm: RegExpExecArray | null
      while ((cm = cellRe.exec(rm[1]!)) !== null) {
        const attrs = cm[1]!
        const inner = cm[2]!
        const typeMatch = /\bt="([^"]+)"/.exec(attrs)
        const cellType = typeMatch?.[1]
        let value = ''
        if (cellType === 's') {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
          if (vm) {
            const idx = Number(vm[1]!.trim())
            value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : ''
          }
        } else if (cellType === 'inlineStr') {
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
          let tm: RegExpExecArray | null
          while ((tm = tRe.exec(inner)) !== null) value += decodeXmlEntities(tm[1]!)
        } else if (cellType === 'b') {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
          if (vm) value = vm[1]!.trim() === '1' ? 'TRUE' : 'FALSE'
        } else {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
          if (vm) value = decodeXmlEntities(vm[1]!)
        }
        const cleanedCell = value.replace(/[\r\n\t]+/g, ' ').trim()
        if (cleanedCell) cells.push(cleanedCell)
      }
      if (cells.length) rows.push(cells.join(' | '))
    }
    if (!rows.length) continue
    const label = sheetNames[num - 1]
    const heading = label && label.toLowerCase() !== `sheet${num}` ? `## Sheet ${num}: ${label}` : `## Sheet ${num}`
    sections.push(`${heading}\n${rows.join('\n')}`)
  }
  return truncateExtractedText(sections.join('\n\n'))
}

function unescapePdfLiteral(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch
      continue
    }
    const next = raw[++i]!
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i++
    } else if (next >= '0' && next <= '7') {
      let oct = next
      if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') oct += raw[++i]!
      if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') oct += raw[++i]!
      out += String.fromCharCode(parseInt(oct, 8) & 0xff)
    } else {
      out += next
    }
  }
  return out
}

function scanPdfContentLiterals(content: string, out: string[]): void {
  const btRe = /BT\b([\s\S]*?)\bET\b/g
  let bm: RegExpExecArray | null
  while ((bm = btRe.exec(content)) !== null) {
    const block = bm[1]!
    const parts: string[] = []
    for (let i = 0; i < block.length; i++) {
      if (block[i] !== '(') continue
      let depth = 1
      let buf = ''
      i++
      while (i < block.length && depth > 0) {
        const ch = block[i]!
        if (ch === '\\' && i + 1 < block.length) {
          buf += ch + block[++i]!
        } else if (ch === '(') {
          depth++
          buf += ch
        } else if (ch === ')') {
          depth--
          if (depth > 0) buf += ch
        } else {
          buf += ch
        }
        i++
      }
      i--
      const decoded = unescapePdfLiteral(buf).replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, '').trim()
      if (decoded) parts.push(decoded)
    }
    if (parts.length) out.push(parts.join(' '))
  }
}

function extractPdfLiteralTextFallback(bytes: Buffer): string {
  const chunks: string[] = []
  const rawLatin1 = bytes.toString('latin1')
  scanPdfContentLiterals(rawLatin1, chunks)

  const streamRe = /stream\r?\n/g
  let sm: RegExpExecArray | null
  let totalInflated = 0
  while ((sm = streamRe.exec(rawLatin1)) !== null) {
    if (totalInflated >= CLAUDE_ZIP_MAX_TOTAL_DECOMPRESSED) break
    const start = sm.index + sm[0].length
    const end = rawLatin1.indexOf('endstream', start)
    if (end <= start) continue
    const slice = bytes.subarray(start, end)
    if (!slice.length || slice.length > CLAUDE_ZIP_MAX_ENTRY_BYTES) continue
    try {
      const inflated = inflateSync(slice, { maxOutputLength: CLAUDE_ZIP_MAX_ENTRY_BYTES })
      totalInflated += inflated.length
      scanPdfContentLiterals(inflated.toString('latin1'), chunks)
    } catch { /* non-Flate or image stream */ }
  }
  return truncateExtractedText(chunks.join('\n'))
}

function resolvePdfPythonBinaries(): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    if (!p || seen.has(p)) return
    seen.add(p)
    candidates.push(p)
  }
  let cur = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    const venvPy = join(cur, 'core', '.venv', 'bin', 'python')
    if (lstatSync(venvPy, { throwIfNoEntry: false })) {
      add(venvPy)
      break
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  for (const rel of ['core/.venv/bin/python', '../core/.venv/bin/python']) {
    const p = resolve(process.cwd(), rel)
    if (lstatSync(p, { throwIfNoEntry: false })) add(p)
  }
  add('python3')
  return candidates
}

async function extractPdfText(fullPath: string, bytes: Buffer, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  for (const py of resolvePdfPythonBinaries()) {
    try {
      const { stdout } = await execFileAsync(py, ['-c', PYPDF_EXTRACT_SCRIPT, fullPath], {
        timeout: CLAUDE_PDF_TIMEOUT_MS,
        maxBuffer: CLAUDE_PDF_MAX_BUFFER,
        signal,
      })
      return truncateExtractedText(stdout)
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }
  return extractPdfLiteralTextFallback(bytes)
}

export async function extractBinaryDocText(
  fullPath: string,
  bytes: Buffer,
  docType: Exclude<ClaudeExtractableDocType, 'image'>,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  switch (docType) {
    case 'pptx': return extractPptxText(bytes)
    case 'docx': return extractDocxText(bytes)
    case 'xlsx': return extractXlsxText(bytes)
    case 'pdf': return extractPdfText(fullPath, bytes, signal)
  }
}

function companionSuffixFor(docType: ClaudeExtractableDocType): string {
  return docType === 'image' ? '-img.summary.md' : `-${docType}.summary.md`
}

function stripFileExtension(relPath: string): string {
  const ext = extname(basename(relPath))
  return ext ? relPath.slice(0, -ext.length) : relPath
}

function defaultCompanionPath(origRelPath: string, docType: ClaudeExtractableDocType): string {
  return stripFileExtension(origRelPath) + companionSuffixFor(docType)
}

function displaySourceNameFromCompanion(
  companionPath: string,
  origRelPath: string,
  docType: ClaudeExtractableDocType,
): string {
  const suffix = companionSuffixFor(docType)
  const stem = companionPath.endsWith(suffix)
    ? companionPath.slice(0, -suffix.length)
    : stripFileExtension(companionPath)
  const sourceExt = docType === 'image' ? (safeAliasExtension(origRelPath) || '.png') : `.${docType}`
  return `${stem}${sourceExt}`
}

function formatCompanionBanner(displaySourceName: string): string {
  return `> [Read-only desensitized briefing extracted from ${displaySourceName}; do not edit this file.]\n\n`
}

const COMPANION_BANNER_RE = /^> \[Read-only desensitized briefing extracted from [^\]]+; do not edit this file\.\]\n\n/

function stripCompanionBanner(content: string): string {
  return content.replace(COMPANION_BANNER_RE, '')
}

function previewText(text: string): string {
  return text.length > CLAUDE_BINARY_PREVIEW_MAX_CHARS
    ? text.slice(0, CLAUDE_BINARY_PREVIEW_MAX_CHARS)
    : text
}

function allocateNeutralCompanion(
  prefix: 'doc' | 'material',
  origRelPath: string,
  docType: ClaudeExtractableDocType,
  usedFolded: Set<string>,
  counter: { next: number },
  isUnsafePath?: (relPath: string) => boolean,
): { companionPath: string; displaySourceName: string } {
  const suffix = companionSuffixFor(docType)
  const sourceExt = docType === 'image' ? (safeAliasExtension(origRelPath) || '.png') : `.${docType}`
  for (;;) {
    const stem = `${prefix}-${counter.next++}`
    const companionPath = `${stem}${suffix}`
    const key = fold(companionPath)
    if (usedFolded.has(key)) continue
    if (isUnsafePath?.(companionPath)) continue
    usedFolded.add(key)
    return { companionPath, displaySourceName: `${stem}${sourceExt}` }
  }
}

function safeAliasExtension(relPath: string): string {
  const ext = extname(basename(relPath))
  return /^\.[a-zA-Z0-9]{1,12}$/.test(ext) ? ext : ''
}

function allocateNeutralAlias(
  prefix: 'doc' | 'material',
  origRelPath: string,
  usedFolded: Set<string>,
  counter: { next: number },
  isUnsafePath?: (relPath: string) => boolean,
): string {
  const ext = safeAliasExtension(origRelPath)
  for (;;) {
    const candidate = `${prefix}-${counter.next++}${ext}`
    const key = fold(candidate)
    if (usedFolded.has(key)) continue
    if (isUnsafePath?.(candidate)) continue
    usedFolded.add(key)
    return candidate
  }
}

const HAS_CJK_RE = /[\u4e00-\u9fff]/
const PURE_ASCII_RE = /^[\x00-\x7f]+$/
const CN_ENTITY_TRAILING_SUFFIX_RE = /(?:集团|医药|制药|药业|医疗|生物|科技|股份|公司|控股|银行|汽车|先行区|示范区|健康频道|频道|新闻|医院|目录|平台|社区|官网|研究院|研究所|中心)$/
const CN_LEADING_PROVINCE_RE = /^(?:北京市?|上海市?|天津市?|重庆市?|河北省?|山西省?|辽宁省?|吉林省?|黑龙江省?|江苏省?|浙江省?|安徽省?|福建省?|江西省?|山东省?|河南省?|湖北省?|湖南省?|广东省?|海南省?|四川省?|贵州省?|云南省?|陕西省?|甘肃省?|青海省?|台湾省?|内蒙古(?:自治区)?|广西(?:壮族自治区)?|西藏(?:自治区)?|宁夏(?:回族自治区)?|新疆(?:维吾尔自治区)?)/
const GENERIC_EN_TOKENS = new Set([
  'national', 'state', 'people', 'peoples', 'central', 'general',
  'global', 'international', 'public', 'first', 'second', 'third', 'new', 'east', 'west',
  'south', 'north', 'group', 'corp', 'corporation', 'company', 'medical', 'medicine',
  'pharma', 'pharmaceutical', 'pharmaceuticals', 'health', 'healthcare', 'hospital',
  'institute', 'research', 'center', 'centre', 'technology', 'technologies', 'tech',
  'media', 'news', 'network', 'daily', 'channel', 'platform', 'cloud', 'digital',
  'bank', 'financial', 'capital', 'holdings', 'auto', 'motor', 'motors', 'energy',
  'system', 'systems', 'service', 'services', 'management', 'development', 'industry',
  'clinical', 'report', 'plan', 'data', 'drug', 'drugs', 'admin', 'administration',
  'the', 'for', 'and', 'with', 'from', 'zone', 'pilot', 'park', 'city', 'province',
])

function addCnEntityStems(target: Set<string>, raw: string): void {
  const clean = raw.trim()
  if (clean.length < 2) return
  target.add(fold(clean))

  const stripTrailing = (value: string) => {
    let cur = value
    for (let i = 0; i < 4; i++) {
      const next = cur.replace(CN_ENTITY_TRAILING_SUFFIX_RE, '').trim()
      if (next === cur || next.length < 2) break
      target.add(fold(next))
      cur = next
    }
    return cur
  }

  const stripped = stripTrailing(clean)
  const noProvOrig = clean.replace(CN_LEADING_PROVINCE_RE, '').trim()
  if (noProvOrig !== clean && noProvOrig.length >= 3) {
    target.add(fold(noProvOrig))
    stripTrailing(noProvOrig)
  }
  const noProvStripped = stripped.replace(CN_LEADING_PROVINCE_RE, '').trim()
  if (noProvStripped !== stripped && noProvStripped.length >= 3) {
    target.add(fold(noProvStripped))
  }
}

function collectReplacementOriginals(
  target: Set<string>,
  replacements?: ReadonlyArray<{ original: string; originalEn?: string }>,
): void {
  if (!replacements?.length) return
  for (const r of replacements) {
    const orig = r?.original?.trim()
    if (orig && orig.length >= 2) {
      addCnEntityStems(target, orig)
      const parenMatch = /^([^()（）]+)[(（]([^()（）]+)[)）]$/.exec(orig)
      if (parenMatch) {
        addCnEntityStems(target, parenMatch[1]!)
        const inner = parenMatch[2]!.trim()
        if (inner.length >= 3 || (inner.length >= 2 && HAS_CJK_RE.test(inner))) {
          addCnEntityStems(target, inner)
        }
      }
    }
    const origEn = r?.originalEn?.trim()
    if (origEn && origEn.length >= 4) {
      target.add(fold(origEn))
      const tokens = origEn.split(/[^a-zA-Z0-9]+/).filter(Boolean)
      const lead = tokens[0]?.toLowerCase()
      if (lead && lead.length >= 4 && !GENERIC_EN_TOKENS.has(lead)) {
        target.add(fold(lead))
      }
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function pathMatchesOriginals(origRelPath: string, foldedOriginals: ReadonlySet<string>): boolean {
  if (!foldedOriginals.size) return false
  const foldedPath = fold(origRelPath)
  for (const orig of foldedOriginals) {
    if (PURE_ASCII_RE.test(orig) && orig.length < 4) {
      if (new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(orig)}(?:$|[^a-z0-9])`).test(foldedPath)) return true
    } else if (foldedPath.includes(orig)) {
      return true
    }
  }
  return false
}

function shouldAliasCjkOutcome(
  origRelPath: string,
  reviewed: ClaudeTextReviewResult,
  isBinary: boolean,
): boolean {
  if (!HAS_CJK_RE.test(origRelPath)) return false
  if (reviewed.replacements && reviewed.replacements.length > 0) return true
  if (isBinary && reviewed.modified === true) return true
  return false
}

function pruneStaleClaudeFiles(root: string, dir: string, keep: ReadonlySet<string>, preserveRootManifest = true) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const rel = relative(root, full).split(sep).join('/')
    if (preserveRootManifest && dir === root && name === 'MANIFEST.json') continue
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      rmSync(full, { force: true })
    } else if (stat.isDirectory()) {
      pruneStaleClaudeFiles(root, full, keep, false)
      if (!readdirSync(full).length) rmSync(full, { recursive: true, force: true })
    } else if (!keep.has(fold(rel))) {
      rmSync(full, { force: true })
    }
  }
}

function readRegularFileSafe(
  fullPath: string,
  root: string,
  maxBytes: number,
): { status: 'ok'; bytes: Buffer } | { status: 'too-large' | 'unsafe' } {
  let stat
  try { stat = lstatSync(fullPath) } catch { return { status: 'unsafe' } }
  if (!stat.isFile() || stat.nlink !== 1) return { status: 'unsafe' }
  if (stat.size > maxBytes) return { status: 'too-large' }
  let fd: number
  try {
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return { status: 'unsafe' }
  }
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.dev !== stat.dev || file.ino !== stat.ino || file.nlink !== 1) {
      return { status: 'unsafe' }
    }
    const real = realpathSync(fullPath)
    if (real !== fullPath || !inside(real, root)) return { status: 'unsafe' }
    if (file.size > maxBytes) return { status: 'too-large' }
    const bytes = Buffer.alloc(file.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) return { status: 'unsafe' }
      offset += count
    }
    return { status: 'ok', bytes }
  } catch {
    return { status: 'unsafe' }
  } finally {
    closeSync(fd)
  }
}

function isWorkspaceSecretPath(
  fullPath: string,
  dataDir: string,
  sourceRoot: string,
  sourceInsideData: boolean,
  dataCanon: string,
): boolean {
  if (!dataDir.trim()) return true
  let real: string
  try { real = canonicalPath(fullPath) } catch { return true }
  if (!inside(real, sourceRoot) || real !== fullPath) return true
  if (!sourceInsideData) return isHostSecretPath(fullPath, dataDir)
  return secretPath(fullPath, []) || inside(real, join(dataCanon, 'swarm-state'))
}

export function prepareClaudeShadow(dir: string, incoming: string[], resumePaths?: Record<string, string>) {
  const snapshot = new Map<string, string>()
  const keep = new Set(incoming.map(fold))
  if (resumePaths) {
    // Prune withdrawn inputs, but baseline the seat's own drafts so they aren't published as new edits.
    const managed = new Set(Object.values(resumePaths).map(fold))
    for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) continue
      if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid-claude-workspace-dir')
      if (managed.has(fold(name)) || keep.has(fold(name))) continue
      const file = readRegularFileSafe(path, dir, CLAUDE_WORKSPACE_MAX_COLLECT_FILE_BYTES)
      if (file.status !== 'ok') throw Error('invalid-claude-workspace-file')
      snapshot.set(name, sha256Hex(file.bytes))
      keep.add(fold(name))
    }
  }
  pruneStaleClaudeFiles(dir, dir, keep, false)

  return snapshot
}

export async function syncClaudeWorkspaceDir(opts: {
  resumePaths?: Record<string, string>
  sourceWorkspaceRoot: string
  workId: string
  slotId?: string
  externalWorkRoot: string
  dataDir: string
  candidatePaths?: readonly string[]
  reviewText: (text: string, filename: string, signal?: AbortSignal) => Promise<ClaudeTextReviewResult>
  summarizeBinary?: ClaudeBinarySummarizer
  isUnsafePath?: (relPath: string) => boolean
  fileCache?: Map<string, ClaudeWorkspaceFileCacheEntry>
  maxFiles?: number
  maxTotalBytes?: number
  signal?: AbortSignal
}): Promise<SyncClaudeWorkspaceResult> {
  opts.signal?.throwIfAborted()
  const sourceRoot = canonicalPath(opts.sourceWorkspaceRoot)
  const dataCanon = canonicalPath(opts.dataDir)
  const rawShadowDir = claudeWorkspaceDirFor(opts.externalWorkRoot, opts.workId, opts.slotId)
  if (canonicalPath(rawShadowDir) !== rawShadowDir ||
    [opts.dataDir, '/tmp', tmpdir(), sourceRoot].some(root => intersects(rawShadowDir, canonicalPath(root)))) {
    throw Error('invalid-claude-workspace-dir')
  }

  const srcStat = lstatSync(sourceRoot, { throwIfNoEntry: false })
  if (srcStat && !srcStat.isDirectory()) throw Error('invalid-claude-workspace-source')

  const maxFiles = opts.maxFiles ?? CLAUDE_WORKSPACE_DEFAULT_MAX_FILES
  const maxTotalBytes = opts.maxTotalBytes ?? CLAUDE_WORKSPACE_DEFAULT_MAX_TOTAL_BYTES
  const sourceInsideData = inside(sourceRoot, dataCanon) && sourceRoot !== dataCanon

  const explicitCandidateFiles = new Set<string>()
  const explicitCandidateDirs: string[] = []
  const normalizedCandidates: Array<{ absPath: string; relPath: string }> = []
  const seenCandidateAbs = new Set<string>()
  for (const raw of opts.candidatePaths ?? []) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    let absPath: string
    try {
      absPath = isAbsolute(trimmed) ? canonicalPath(trimmed) : canonicalPath(resolve(sourceRoot, trimmed))
    } catch { continue }
    if (!inside(absPath, sourceRoot) || absPath === sourceRoot) continue
    const relPath = relative(sourceRoot, absPath).split(sep).join('/')
    const foldedRel = fold(relPath)
    explicitCandidateFiles.add(foldedRel)
    const candStat = lstatSync(absPath, { throwIfNoEntry: false })
    if (candStat?.isDirectory()) explicitCandidateDirs.push(foldedRel + '/')
    if (!seenCandidateAbs.has(absPath)) {
      seenCandidateAbs.add(absPath)
      normalizedCandidates.push({ absPath, relPath })
    }
  }
  const isExplicitCandidate = (relPath: string): boolean => {
    const foldedRel = fold(relPath)
    if (explicitCandidateFiles.has(foldedRel)) return true
    return explicitCandidateDirs.some(prefix => foldedRel.startsWith(prefix))
  }

  type ScannedWorkspaceFile =
    | { kind: 'text'; origRelPath: string; decoded: string; origSha256: string }
    | {
        kind: 'binary'
        origRelPath: string
        fullPath: string
        docType: ClaudeExtractableDocType
        bytes: Buffer
        origSha256: string
        mediaType?: ClaudeImageMediaType
      }

  const scan = (mode: 'full' | 'candidates'): {
    exceeded: boolean
    files: ScannedWorkspaceFile[]
    skipped: string[]
  } => {
    const files: ScannedWorkspaceFile[] = []
    const skipped: string[] = []
    const seenRel = new Set<string>()
    let totalBytes = 0
    let walkedEntries = 0

    const processFile = (full: string, origRelPath: string, optsFile?: { optional?: boolean; maxFileBytes?: number }): boolean => {
      const key = fold(origRelPath)
      if (seenRel.has(key)) return false
      seenRel.add(key)
      if (isWorkspaceSecretPath(full, opts.dataDir, sourceRoot, sourceInsideData, dataCanon)) {
        if (!optsFile?.optional) skipped.push(origRelPath)
        return false
      }
      const binaryDocType = opts.summarizeBinary && !optsFile?.optional ? extractableDocTypeFor(origRelPath) : undefined
      if (binaryDocType) {
        const maxBinBytes = binaryDocType === 'image' ? CLAUDE_BINARY_IMAGE_MAX_BYTES : CLAUDE_BINARY_DOC_MAX_BYTES
        const read = readRegularFileSafe(full, sourceRoot, maxBinBytes)
        if (read.status !== 'ok') {
          skipped.push(origRelPath)
          return false
        }
        let mediaType: ClaudeImageMediaType | undefined
        if (binaryDocType === 'image') {
          mediaType = detectValidImageMediaType(read.bytes)
          if (!mediaType) {
            skipped.push(origRelPath)
            return false
          }
        }
        if (files.length + 1 > maxFiles) return true
        files.push({
          kind: 'binary',
          origRelPath,
          fullPath: full,
          docType: binaryDocType,
          bytes: read.bytes,
          origSha256: sha256Hex(read.bytes),
          ...(mediaType ? { mediaType } : {}),
        })
        return false
      }
      if (hasClaudeBinaryExtension(origRelPath)) {
        if (!optsFile?.optional) skipped.push(origRelPath)
        return false
      }
      const read = readRegularFileSafe(full, sourceRoot, optsFile?.maxFileBytes ?? CLAUDE_WORKSPACE_MAX_FILE_BYTES)
      if (read.status !== 'ok' || isClaudeBinaryMaterial(origRelPath, read.bytes)) {
        if (!optsFile?.optional) skipped.push(origRelPath)
        return false
      }
      let decoded: string
      try {
        decoded = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(read.bytes)
      } catch {
        if (!optsFile?.optional) skipped.push(origRelPath)
        return false
      }
      if (files.length + 1 > maxFiles || totalBytes + read.bytes.length > maxTotalBytes) {
        return !optsFile?.optional
      }
      totalBytes += read.bytes.length
      files.push({ kind: 'text', origRelPath, decoded, origSha256: sha256Hex(read.bytes) })
      return false
    }

    const walkDir = (dir: string): boolean => {
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        opts.signal?.throwIfAborted()
        if (++walkedEntries > CLAUDE_WORKSPACE_MAX_WALK_ENTRIES) return true
        if (CLAUDE_WORKSPACE_SKIP_NAMES.has(entry.name.toLowerCase())) continue
        const full = join(dir, entry.name)
        const origRelPath = relative(sourceRoot, full).split(sep).join('/')
        if (entry.isSymbolicLink()) {
          if (!seenRel.has(fold(origRelPath))) {
            seenRel.add(fold(origRelPath))
            skipped.push(origRelPath)
          }
          continue
        }
        if (entry.isDirectory()) {
          if (isWorkspaceSecretPath(full, opts.dataDir, sourceRoot, sourceInsideData, dataCanon)) continue
          if (walkDir(full)) return true
          continue
        }
        if (!entry.isFile()) continue
        if (processFile(full, origRelPath)) return true
      }
      return false
    }

    if (!srcStat) return { exceeded: false, files, skipped }
    if (mode === 'full') {
      const exceeded = walkDir(sourceRoot)
      return { exceeded, files, skipped }
    }

    for (const { absPath, relPath } of normalizedCandidates) {
      opts.signal?.throwIfAborted()
      const segments = relPath.split('/')
      if (segments.some(seg => CLAUDE_WORKSPACE_SKIP_NAMES.has(seg.toLowerCase()))) continue
      const stat = lstatSync(absPath, { throwIfNoEntry: false })
      if (!stat) continue
      if (stat.isSymbolicLink()) {
        if (!seenRel.has(fold(relPath))) {
          seenRel.add(fold(relPath))
          skipped.push(relPath)
        }
        continue
      }
      if (stat.isDirectory()) {
        if (isWorkspaceSecretPath(absPath, opts.dataDir, sourceRoot, sourceInsideData, dataCanon)) continue
        if (walkDir(absPath)) return { exceeded: true, files, skipped }
        continue
      }
      if (!stat.isFile()) continue
      if (processFile(absPath, relPath)) return { exceeded: true, files, skipped }
    }
    for (const cfgName of CLAUDE_WORKSPACE_ROOT_CONFIG_FILES) {
      opts.signal?.throwIfAborted()
      const cfgAbs = join(sourceRoot, cfgName)
      const stat = lstatSync(cfgAbs, { throwIfNoEntry: false })
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue
      processFile(cfgAbs, cfgName, { optional: true, maxFileBytes: CLAUDE_WORKSPACE_ROOT_CONFIG_MAX_BYTES })
    }
    files.sort((a, b) => (a.origRelPath < b.origRelPath ? -1 : a.origRelPath > b.origRelPath ? 1 : 0))
    return { exceeded: false, files, skipped }
  }

  let scanned = scan('full')
  if (scanned.exceeded) {
    if (opts.candidatePaths?.length) {
      scanned = scan('candidates')
      if (scanned.exceeded) throw Error('claude-workspace-too-large-for-desensitization')
    } else {
      throw Error('claude-workspace-too-large-for-desensitization')
    }
  }

  const skippedFiles = [...scanned.skipped]
  const usedFolded = new Set<string>()
  const aliasCounter = { next: 1 }
  const initialShadowPaths = new Map<string, string>()

  const defaultShadowFor = (file: ScannedWorkspaceFile): string =>
    file.kind === 'binary' ? defaultCompanionPath(file.origRelPath, file.docType) : file.origRelPath

  // Pass 1a: reserve safe unaliased text files first.
  for (const file of scanned.files) {
    if (file.kind !== 'text') continue
    const cached = opts.fileCache?.get(file.origRelPath)
    const unsafeOrig = opts.isUnsafePath?.(file.origRelPath) === true
    const hasPriorAlias = Boolean(
      cached && cached.shadowRelPath !== file.origRelPath && !opts.isUnsafePath?.(cached.shadowRelPath),
    )
    if (!unsafeOrig && !hasPriorAlias) {
      usedFolded.add(fold(file.origRelPath))
      initialShadowPaths.set(file.origRelPath, file.origRelPath)
    }
  }
  // Pass 1b: reserve safe unaliased binary companion paths if collision-free.
  for (const file of scanned.files) {
    if (file.kind !== 'binary') continue
    const defPath = defaultShadowFor(file)
    const cached = opts.fileCache?.get(file.origRelPath)
    const unsafeOrig = opts.isUnsafePath?.(file.origRelPath) === true || opts.isUnsafePath?.(defPath) === true
    const hasPriorAlias = Boolean(
      cached && cached.shadowRelPath !== defPath && !opts.isUnsafePath?.(cached.shadowRelPath),
    )
    if (!unsafeOrig && !hasPriorAlias && !usedFolded.has(fold(defPath))) {
      usedFolded.add(fold(defPath))
      initialShadowPaths.set(file.origRelPath, defPath)
    }
  }
  // Pass 1c: reclaim prior cached aliases if safe and collision-free.
  for (const file of scanned.files) {
    if (initialShadowPaths.has(file.origRelPath)) continue
    const cached = opts.fileCache?.get(file.origRelPath)
    const defPath = defaultShadowFor(file)
    if (
      cached &&
      cached.shadowRelPath !== defPath &&
      !opts.isUnsafePath?.(cached.shadowRelPath) &&
      !usedFolded.has(fold(cached.shadowRelPath))
    ) {
      usedFolded.add(fold(cached.shadowRelPath))
      initialShadowPaths.set(file.origRelPath, cached.shadowRelPath)
    }
  }
  // Pass 1d: allocate fresh neutral aliases / neutral companion names.
  for (const file of scanned.files) {
    if (initialShadowPaths.has(file.origRelPath)) continue
    if (file.kind === 'binary') {
      const { companionPath } = allocateNeutralCompanion(
        'doc', file.origRelPath, file.docType, usedFolded, aliasCounter, opts.isUnsafePath,
      )
      initialShadowPaths.set(file.origRelPath, companionPath)
    } else {
      const alias = allocateNeutralAlias('doc', file.origRelPath, usedFolded, aliasCounter, opts.isUnsafePath)
      initialShadowPaths.set(file.origRelPath, alias)
    }
  }

  type ReviewSlotOutcome =
    | { kind: 'cached'; file: ScannedWorkspaceFile; cached: ClaudeWorkspaceFileCacheEntry; shadowRelPath: string }
    | { kind: 'reviewed'; file: ScannedWorkspaceFile; shadowRelPath: string; reviewed: ClaudeTextReviewResult }
    | { kind: 'skipped'; origRelPath: string }

  const outcomes: Array<ReviewSlotOutcome | undefined> = new Array(scanned.files.length)
  const missIndices: number[] = []

  for (let i = 0; i < scanned.files.length; i++) {
    const file = scanned.files[i]!
    const shadowRelPath = initialShadowPaths.get(file.origRelPath)!
    const cached = opts.fileCache?.get(file.origRelPath)
    if (cached && cached.origSha256 === file.origSha256 && !opts.isUnsafePath?.(cached.shadowRelPath)) {
      outcomes[i] = { kind: 'cached', file, cached, shadowRelPath }
    } else {
      missIndices.push(i)
    }
  }

  const processMiss = async (idx: number, signal?: AbortSignal): Promise<ReviewSlotOutcome> => {
    const file = scanned.files[idx]!
    const shadowRelPath = initialShadowPaths.get(file.origRelPath)!
    if (file.kind === 'text') {
      const reviewed = await opts.reviewText(file.decoded, shadowRelPath, signal)
      signal?.throwIfAborted()
      if (!reviewed.allowed) {
        if (isExplicitCandidate(file.origRelPath)) throw Error('claude-cn-desensitization-required')
        return { kind: 'skipped', origRelPath: file.origRelPath }
      }
      return { kind: 'reviewed', file, shadowRelPath, reviewed }
    }

    const summarizer = opts.summarizeBinary!
    const shadowBaseName = displaySourceNameFromCompanion(shadowRelPath, file.origRelPath, file.docType)
    let reviewed: ClaudeTextReviewResult
    if (file.docType === 'image') {
      reviewed = await summarizer({
        docType: 'image',
        origRelPath: file.origRelPath,
        shadowBaseName,
        image: { mediaType: file.mediaType!, base64: file.bytes.toString('base64') },
        signal,
      })
    } else {
      const extractedText = await extractBinaryDocText(file.fullPath, file.bytes, file.docType, signal)
      signal?.throwIfAborted()
      if (!extractedText.trim()) {
        return { kind: 'skipped', origRelPath: file.origRelPath }
      }
      reviewed = await summarizer({
        docType: file.docType,
        origRelPath: file.origRelPath,
        shadowBaseName,
        extractedText,
        signal,
      })
    }
    signal?.throwIfAborted()
    if (!reviewed.allowed) {
      if (isExplicitCandidate(file.origRelPath)) throw Error('claude-cn-desensitization-required')
      return { kind: 'skipped', origRelPath: file.origRelPath }
    }
    return { kind: 'reviewed', file, shadowRelPath, reviewed }
  }

  if (missIndices.length === 1) {
    opts.signal?.throwIfAborted()
    const idx = missIndices[0]!
    outcomes[idx] = await processMiss(idx, opts.signal)
  } else if (missIndices.length > 1) {
    // Seed the scope alias ledger sequentially from one config/text file first so concurrent
    // sibling files (and binary summaries) reuse consistent overseas aliases even when the
    // user prompt itself contained zero sensitive terms.
    const seedPos = (() => {
      const configHit = missIndices.findIndex(i => {
        const f = scanned.files[i]!
        return f.kind === 'text' && /(?:^|\/)(?:config|campaign|constants|brand|site|package)\b/i.test(f.origRelPath)
      })
      if (configHit >= 0) return configHit
      const textHit = missIndices.findIndex(i => scanned.files[i]!.kind === 'text')
      return textHit >= 0 ? textHit : 0
    })()
    opts.signal?.throwIfAborted()
    const seedIdx = missIndices[seedPos]!
    outcomes[seedIdx] = await processMiss(seedIdx, opts.signal)

    const remainingIndices = missIndices.filter((_, pos) => pos !== seedPos)
    const poolAbort = new AbortController()
    const workerSignal = opts.signal ? AbortSignal.any([opts.signal, poolAbort.signal]) : poolAbort.signal
    let cursor = 0
    let firstError: unknown
    const workerCount = Math.min(CLAUDE_WORKSPACE_REVIEW_CONCURRENCY, remainingIndices.length)

    const runWorker = async () => {
      for (;;) {
        if (firstError !== undefined || workerSignal.aborted) return
        const pos = cursor++
        if (pos >= remainingIndices.length) return
        const idx = remainingIndices[pos]!
        try {
          const res = await processMiss(idx, workerSignal)
          if (firstError !== undefined || workerSignal.aborted) return
          outcomes[idx] = res
        } catch (error) {
          if (firstError === undefined) {
            firstError = error
            poolAbort.abort(error)
          }
          return
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    opts.signal?.throwIfAborted()
    if (firstError !== undefined) throw firstError
  }

  const discoveredOriginals = new Set<string>()
  for (const outcome of outcomes) {
    if (outcome?.kind === 'reviewed') {
      collectReplacementOriginals(discoveredOriginals, outcome.reviewed.replacements)
    }
  }

  const pendingWrites: Array<{
    origRelPath: string
    origSha256: string
    shadowRelPath: string
    sanitizedText: string
    sanitizedSha256: string
    companionDocType?: ClaudeExtractableDocType
    preview?: string
  }> = []

  for (const outcome of outcomes) {
    if (!outcome) continue
    if (outcome.kind === 'skipped') {
      skippedFiles.push(outcome.origRelPath)
      continue
    }
    const { file } = outcome
    const defPath = defaultShadowFor(file)
    let shadowRelPath = outcome.shadowRelPath
    let reAliased = false
    const needsPostAlias = shadowRelPath === defPath && (
      pathMatchesOriginals(file.origRelPath, discoveredOriginals) ||
      (outcome.kind === 'reviewed' && shouldAliasCjkOutcome(file.origRelPath, outcome.reviewed, file.kind === 'binary'))
    )

    if (needsPostAlias) {
      reAliased = true
      if (file.kind === 'binary') {
        shadowRelPath = allocateNeutralCompanion(
          'doc', file.origRelPath, file.docType, usedFolded, aliasCounter, opts.isUnsafePath,
        ).companionPath
      } else {
        shadowRelPath = allocateNeutralAlias('doc', file.origRelPath, usedFolded, aliasCounter, opts.isUnsafePath)
      }
    }

    if (outcome.kind === 'cached') {
      let sanitizedText = outcome.cached.sanitizedText
      let sanitizedSha256 = outcome.cached.sanitizedSha256
      const body = file.kind === 'binary' ? stripCompanionBanner(sanitizedText) : sanitizedText
      if (file.kind === 'binary' && (reAliased || shadowRelPath !== outcome.cached.shadowRelPath)) {
        const displaySourceName = displaySourceNameFromCompanion(shadowRelPath, file.origRelPath, file.docType)
        sanitizedText = formatCompanionBanner(displaySourceName) + body
        sanitizedSha256 = sha256Hex(Buffer.from(sanitizedText, 'utf8'))
      }
      if (shadowRelPath !== outcome.cached.shadowRelPath || sanitizedText !== outcome.cached.sanitizedText) {
        opts.fileCache?.set(file.origRelPath, {
          origSha256: file.origSha256,
          shadowRelPath,
          sanitizedText,
          sanitizedSha256,
        })
      }
      pendingWrites.push({
        origRelPath: file.origRelPath,
        origSha256: file.origSha256,
        shadowRelPath,
        sanitizedText,
        sanitizedSha256,
        ...(file.kind === 'binary' ? { companionDocType: file.docType, preview: previewText(body) } : {}),
      })
      continue
    }

    let sanitizedText = outcome.reviewed.text
    if (file.kind === 'binary') {
      const displaySourceName = displaySourceNameFromCompanion(shadowRelPath, file.origRelPath, file.docType)
      sanitizedText = formatCompanionBanner(displaySourceName) + outcome.reviewed.text
    }
    const sanitizedSha256 = sha256Hex(Buffer.from(sanitizedText, 'utf8'))
    opts.fileCache?.set(file.origRelPath, {
      origSha256: file.origSha256,
      shadowRelPath,
      sanitizedText,
      sanitizedSha256,
    })
    pendingWrites.push({
      origRelPath: file.origRelPath,
      origSha256: file.origSha256,
      shadowRelPath,
      sanitizedText,
      sanitizedSha256,
      ...(file.kind === 'binary' ? { companionDocType: file.docType, preview: previewText(outcome.reviewed.text) } : {}),
    })
  }

  mkdirSync(rawShadowDir, { recursive: true, mode: 0o700 })
  const dir = canonicalPath(rawShadowDir)
  const originalSnapshot = new Map<string, string>()
  const snapshot = prepareClaudeShadow(dir, pendingWrites.map(w => w.shadowRelPath), opts.resumePaths)
  const shadowToOrig = new Map<string, string>()
  const origToShadow = new Map<string, string>()
  const syncedFiles: string[] = []
  const generatedCompanions = new Set<string>()
  const binaryDescriptions: ClaudeBinaryDescription[] = []

  for (const item of pendingWrites) {
    const outBytes = Buffer.from(item.sanitizedText, 'utf8')
    const writtenSha256 = sha256Hex(outBytes)
    const destPath = join(dir, ...item.shadowRelPath.split('/'))
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 })
    if (canonicalPath(destPath) !== destPath || !inside(destPath, dir)) {
      throw Error('invalid-claude-workspace-dir')
    }
    writeAtomic(dir, destPath, outBytes, item.companionDocType ? 0o444 : 0o600)
    snapshot.set(item.shadowRelPath, writtenSha256)
    originalSnapshot.set(item.shadowRelPath, item.origSha256)
    shadowToOrig.set(item.shadowRelPath, item.origRelPath)
    origToShadow.set(item.origRelPath, item.shadowRelPath)
    syncedFiles.push(item.origRelPath)
    if (item.companionDocType) {
      generatedCompanions.add(item.shadowRelPath)
      binaryDescriptions.push({
        orig: item.origRelPath,
        shadow: item.shadowRelPath,
        docType: item.companionDocType,
        preview: item.preview ?? '',
      })
    }
  }

  return {
    dir,
    snapshot,
    originalSnapshot,
    shadowToOrig,
    origToShadow,
    syncedFiles,
    skippedFiles,
    generatedCompanions,
    binaryDescriptions,
  }
}

export function collectClaudeWorkspaceChanges(opts: {
  shadowDir: string
  beforeSnapshot: ReadonlyMap<string, string>
  shadowToOrig: ReadonlyMap<string, string>
  generatedCompanions?: ReadonlySet<string>
}) {
  const changed: ClaudeWorkspaceChangedFile[] = []
  const deleted: Array<{ shadowRelPath: string; origRelPath: string }> = []
  const skipped: Array<{ shadowRelPath: string; origRelPath: string; reason: string }> = []
  let incomplete = false
  const seen = new Set<string>()
  const ignoredCompanions = opts.generatedCompanions?.size
    ? new Set([...opts.generatedCompanions].map(fold))
    : undefined
  function skip(shadowRelPath: string, reason: string, subtree = false) {
    seen.add(fold(shadowRelPath))
    skipped.push({ shadowRelPath, origRelPath: opts.shadowToOrig.get(shadowRelPath) ?? shadowRelPath, reason })
    if (subtree) incomplete = true
  }

  let root: string | undefined
  try {
    if (lstatSync(opts.shadowDir).isDirectory()) root = canonicalPath(opts.shadowDir)
  } catch { /* Report a missing or inaccessible root below. */ }
  if (!root) skip('.', 'unreadable', true)
  else {
    const walk = (dir: string) => {
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) }
      catch { return skip(relative(root, dir).split(sep).join('/') || '.', 'unreadable', true) }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        const lower = entry.name.toLowerCase()
        const full = join(dir, entry.name)
        const shadowRelPath = relative(root, full).split(sep).join('/')
        seen.add(fold(shadowRelPath))
        if (lower === '.git' || (lower === '.ds_store' && !opts.beforeSnapshot.has(shadowRelPath))) continue
        if (entry.isDirectory()) {
          let realDir: string
          try { realDir = canonicalPath(full) } catch { skip(shadowRelPath, 'unreadable', true); continue }
          if (realDir !== full || !inside(realDir, root)) { skip(shadowRelPath, 'unsafe', true); continue }
          walk(full)
          continue
        }
        if (!entry.isFile()) { skip(shadowRelPath, 'unsafe', entry.isSymbolicLink()); continue }
        if (ignoredCompanions?.has(fold(shadowRelPath))) continue
        const read = readRegularFileSafe(full, root, CLAUDE_WORKSPACE_MAX_COLLECT_FILE_BYTES)
        if (read.status !== 'ok') { skip(shadowRelPath, read.status); continue }
        const hash = sha256Hex(read.bytes)
        const priorHash = opts.beforeSnapshot.get(shadowRelPath)
        if (priorHash !== undefined && priorHash === hash) continue
        const origRelPath = opts.shadowToOrig.get(shadowRelPath) ?? shadowRelPath
        const isNew = priorHash === undefined
        let isBinary = isClaudeBinaryMaterial(shadowRelPath, read.bytes)
        let text: string | undefined
        if (!isBinary) {
          try {
            text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(read.bytes)
          } catch {
            isBinary = true
          }
        }
        changed.push({
          shadowRelPath,
          origRelPath,
          isNew,
          isBinary,
          ...(text !== undefined ? { text } : {}),
          bytes: read.bytes,
        })
      }
    }
    walk(root)
  }

  if (!incomplete) for (const shadowRelPath of opts.beforeSnapshot.keys()) {
    if (ignoredCompanions?.has(fold(shadowRelPath))) continue
    if (!seen.has(fold(shadowRelPath))) {
      deleted.push({
        shadowRelPath,
        origRelPath: opts.shadowToOrig.get(shadowRelPath) ?? shadowRelPath,
      })
    }
  }

  return { changed, deleted, skipped, incomplete }
}

export async function syncClaudeInputsDir(opts: {
  inputsDir: string
  workId: string
  externalWorkRoot: string
  dataDir: string
  reviewText: (text: string, filename: string, signal?: AbortSignal) => Promise<ClaudeTextReviewResult>
  summarizeBinary?: ClaudeBinarySummarizer
  isUnsafePath?: (name: string) => boolean
  signal?: AbortSignal
}): Promise<SyncClaudeInputsResult> {
  opts.signal?.throwIfAborted()
  const rawClaudeDir = claudeInputsDirFor(opts.externalWorkRoot, opts.workId)
  if (canonicalPath(rawClaudeDir) !== rawClaudeDir ||
    [opts.dataDir, '/tmp', tmpdir(), opts.inputsDir].some(root => intersects(rawClaudeDir, canonicalPath(root)))) {
    throw Error('invalid-claude-inputs-dir')
  }
  mkdirSync(rawClaudeDir, { recursive: true, mode: 0o700 })
  const dir = canonicalPath(rawClaudeDir)

  const manifest = readInputsManifest(opts.inputsDir)
  if (!manifest || !manifest.entries.length) {
    saveManifest(manifestSchema.parse({
      ...(manifest?.revision !== undefined ? { revision: manifest.revision } : {}),
      workId: opts.workId,
      inputsDir: dir,
      entries: [],
    }))
    pruneStaleClaudeFiles(dir, dir, new Set(), true)
    return { dir, files: [], skipped: [], generatedCompanions: new Set(), binaryDescriptions: [] }
  }

  const sourceDir = canonicalPath(opts.inputsDir)
  const usedFolded = new Set<string>()
  for (const entry of manifest.entries) {
    if (entry.audience === 'non-claude') continue
    const docType = opts.summarizeBinary ? extractableDocTypeFor(entry.name) : undefined
    if (!docType && !opts.isUnsafePath?.(entry.name)) {
      usedFolded.add(fold(entry.name))
    }
  }
  const aliasCounter = { next: 1 }
  const discoveredOriginals = new Set<string>()
  const skipped: string[] = []
  const pending: Array<{
    entry: StagedManifestEntry
    targetName: string
    bodyText: string
    sanitizedNote?: string
    companionDocType?: ClaudeExtractableDocType
  }> = []

  for (const entry of manifest.entries) {
    opts.signal?.throwIfAborted()
    if (entry.audience === 'non-claude') {
      skipped.push(entry.name)
      continue
    }
    let srcPath: string
    let bytes: Buffer
    try {
      srcPath = materialPath(sourceDir, entry.name)
      const stat = lstatSync(srcPath)
      if (!stat.isFile() || stat.nlink !== 1) {
        skipped.push(entry.name)
        continue
      }
      bytes = readFileSync(srcPath)
    } catch {
      skipped.push(entry.name)
      continue
    }

    const binaryDocType = opts.summarizeBinary ? extractableDocTypeFor(entry.name) : undefined
    if (binaryDocType) {
      const maxBinBytes = binaryDocType === 'image' ? CLAUDE_BINARY_IMAGE_MAX_BYTES : CLAUDE_BINARY_DOC_MAX_BYTES
      if (bytes.length > maxBinBytes) {
        skipped.push(entry.name)
        continue
      }
      let mediaType: ClaudeImageMediaType | undefined
      if (binaryDocType === 'image') {
        mediaType = detectValidImageMediaType(bytes)
        if (!mediaType) {
          skipped.push(entry.name)
          continue
        }
      }
      let extractedText: string | undefined
      if (binaryDocType !== 'image') {
        extractedText = await extractBinaryDocText(srcPath, bytes, binaryDocType, opts.signal)
        opts.signal?.throwIfAborted()
        if (!extractedText.trim()) {
          skipped.push(entry.name)
          continue
        }
      }
      const defComp = defaultCompanionPath(entry.name, binaryDocType)
      const needsAlias = opts.isUnsafePath?.(entry.name) === true || opts.isUnsafePath?.(defComp) === true ||
        usedFolded.has(fold(defComp))
      let targetName: string
      if (needsAlias) {
        targetName = allocateNeutralCompanion(
          'material', entry.name, binaryDocType, usedFolded, aliasCounter, opts.isUnsafePath,
        ).companionPath
      } else {
        usedFolded.add(fold(defComp))
        targetName = defComp
      }
      const shadowBaseName = displaySourceNameFromCompanion(targetName, entry.name, binaryDocType)
      const reviewed = await opts.summarizeBinary!({
        docType: binaryDocType,
        origRelPath: entry.name,
        shadowBaseName,
        ...(binaryDocType === 'image'
          ? { image: { mediaType: mediaType!, base64: bytes.toString('base64') } }
          : { extractedText }),
        signal: opts.signal,
      })
      opts.signal?.throwIfAborted()
      if (!reviewed.allowed) {
        skipped.push(entry.name)
        continue
      }
      collectReplacementOriginals(discoveredOriginals, reviewed.replacements)
      if (targetName === defComp && (
        pathMatchesOriginals(entry.name, discoveredOriginals) ||
        shouldAliasCjkOutcome(entry.name, reviewed, true)
      )) {
        targetName = allocateNeutralCompanion(
          'material', entry.name, binaryDocType, usedFolded, aliasCounter, opts.isUnsafePath,
        ).companionPath
      }
      let sanitizedNote: string | undefined
      if (entry.note !== undefined) {
        const noteReviewed = await opts.reviewText(entry.note, targetName, opts.signal)
        opts.signal?.throwIfAborted()
        if (noteReviewed.allowed) {
          sanitizedNote = noteReviewed.text
          collectReplacementOriginals(discoveredOriginals, noteReviewed.replacements)
          if (targetName === defComp && (
            pathMatchesOriginals(entry.name, discoveredOriginals) ||
            shouldAliasCjkOutcome(entry.name, noteReviewed, false)
          )) {
            targetName = allocateNeutralCompanion(
              'material', entry.name, binaryDocType, usedFolded, aliasCounter, opts.isUnsafePath,
            ).companionPath
          }
        }
      }
      pending.push({
        entry,
        targetName,
        bodyText: reviewed.text,
        ...(sanitizedNote !== undefined ? { sanitizedNote } : {}),
        companionDocType: binaryDocType,
      })
      continue
    }

    if (isClaudeBinaryMaterial(entry.name, bytes)) {
      skipped.push(entry.name)
      continue
    }
    let decoded: string
    try {
      decoded = new TextDecoder('utf8', { fatal: true }).decode(bytes)
    } catch {
      skipped.push(entry.name)
      continue
    }
    let targetName = opts.isUnsafePath?.(entry.name)
      ? allocateNeutralAlias('material', entry.name, usedFolded, aliasCounter, opts.isUnsafePath)
      : entry.name
    const reviewed = await opts.reviewText(decoded, targetName, opts.signal)
    opts.signal?.throwIfAborted()
    if (!reviewed.allowed) {
      skipped.push(entry.name)
      continue
    }
    collectReplacementOriginals(discoveredOriginals, reviewed.replacements)
    if (targetName === entry.name && (
      pathMatchesOriginals(entry.name, discoveredOriginals) ||
      shouldAliasCjkOutcome(entry.name, reviewed, false)
    )) {
      targetName = allocateNeutralAlias('material', entry.name, usedFolded, aliasCounter, opts.isUnsafePath)
    }
    let sanitizedNote: string | undefined
    if (entry.note !== undefined) {
      const noteReviewed = await opts.reviewText(entry.note, targetName, opts.signal)
      opts.signal?.throwIfAborted()
      if (noteReviewed.allowed) {
        sanitizedNote = noteReviewed.text
        collectReplacementOriginals(discoveredOriginals, noteReviewed.replacements)
        if (targetName === entry.name && (
          pathMatchesOriginals(entry.name, discoveredOriginals) ||
          shouldAliasCjkOutcome(entry.name, noteReviewed, false)
        )) {
          targetName = allocateNeutralAlias('material', entry.name, usedFolded, aliasCounter, opts.isUnsafePath)
        }
      }
    }
    pending.push({
      entry,
      targetName,
      bodyText: reviewed.text,
      ...(sanitizedNote !== undefined ? { sanitizedNote } : {}),
    })
  }

  if (discoveredOriginals.size) {
    for (const item of pending) {
      if (item.companionDocType) {
        const defComp = defaultCompanionPath(item.entry.name, item.companionDocType)
        if (item.targetName === defComp && pathMatchesOriginals(item.entry.name, discoveredOriginals)) {
          item.targetName = allocateNeutralCompanion(
            'material', item.entry.name, item.companionDocType, usedFolded, aliasCounter, opts.isUnsafePath,
          ).companionPath
        }
      } else if (item.targetName === item.entry.name && pathMatchesOriginals(item.entry.name, discoveredOriginals)) {
        item.targetName = allocateNeutralAlias('material', item.entry.name, usedFolded, aliasCounter, opts.isUnsafePath)
      }
    }
  }

  const files: string[] = []
  const syncedEntries: StagedManifestEntry[] = []
  const generatedCompanions = new Set<string>()
  const binaryDescriptions: ClaudeBinaryDescription[] = []
  pruneStaleClaudeFiles(dir, dir, new Set(pending.map(p => fold(p.targetName))), true)

  for (const item of pending) {
    const finalText = item.companionDocType
      ? formatCompanionBanner(displaySourceNameFromCompanion(item.targetName, item.entry.name, item.companionDocType)) + item.bodyText
      : item.bodyText
    const outBytes = Buffer.from(finalText, 'utf8')
    const destPath = materialPath(dir, item.targetName)
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 })
    writeAtomic(dir, destPath, outBytes, 0o444)
    syncedEntries.push({
      name: item.targetName,
      bytes: outBytes.length,
      sha256: sha256Hex(outBytes),
      ...(item.entry.revision !== undefined ? { revision: item.entry.revision } : {}),
      stagedAt: item.entry.stagedAt,
      ...(item.sanitizedNote !== undefined ? { note: item.sanitizedNote } : {}),
      audience: item.entry.audience ?? 'all',
    })
    files.push(item.targetName)
    if (item.companionDocType) {
      generatedCompanions.add(item.targetName)
      binaryDescriptions.push({
        orig: item.entry.name,
        shadow: item.targetName,
        docType: item.companionDocType,
        preview: previewText(item.bodyText),
      })
    }
  }

  saveManifest(manifestSchema.parse({
    ...(manifest.revision !== undefined ? { revision: manifest.revision } : {}),
    workId: opts.workId,
    inputsDir: dir,
    entries: syncedEntries,
  }))
  return { dir, files, skipped, generatedCompanions, binaryDescriptions }
}
