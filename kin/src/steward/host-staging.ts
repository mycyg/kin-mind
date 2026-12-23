import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync,
  readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, matchesGlob, relative, sep } from 'node:path'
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

function secretPath(path: string, dataRoots: string[]) {
  const normalized = fold(path)
  return normalized.split(sep).some(part => secretNames.has(part) || secretPattern.test(part)) ||
    secretLocation.test(normalized) || systemSecret.test(normalized) || dataRoots.some(root => inside(normalized, root))
}

// Resolve the data directory once per scan, and use the same checked path for access.
function hostPathGuard(dataDir: string) {
  let data: string[]
  try { data = [...new Set([fold(expandRootPath(dataDir)), fold(canonicalPath(dataDir))])] }
  catch { return () => null }
  return (candidate: string) => {
    try {
      const lexical = expandRootPath(candidate)
      if (!lexical || !dataDir.trim() || secretPath(lexical, data)) return null
      const real = canonicalPath(lexical)
      return real !== lexical && secretPath(real, data) ? null : real
    } catch { return null } // Inaccessible ancestors and dangling links fail closed.
  }
}

export function isHostSecretPath(candidatePath: string, dataDir: string): boolean {
  return !hostPathGuard(dataDir)(candidatePath)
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

function isClaudeBinaryMaterial(name: string, bytes: Buffer): boolean {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  if (CLAUDE_BINARY_EXTENSIONS.has(ext)) return true
  return bytes.subarray(0, 8192).includes(0)
}

function pruneStaleClaudeFiles(root: string, dir: string, keep: ReadonlySet<string>) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const rel = relative(root, full).split(sep).join('/')
    if (dir === root && name === 'MANIFEST.json') continue
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isDirectory()) {
      pruneStaleClaudeFiles(root, full, keep)
      if (!readdirSync(full).length) rmSync(full, { recursive: true, force: true })
    } else if (!keep.has(fold(rel))) {
      rmSync(full, { force: true })
    }
  }
}

export async function syncClaudeInputsDir(opts: {
  inputsDir: string
  workId: string
  externalWorkRoot: string
  dataDir: string
  reviewText: (text: string, filename: string, signal?: AbortSignal) => Promise<{ allowed: boolean; text: string }>
  signal?: AbortSignal
}): Promise<{ dir: string; files: string[]; skipped: string[] }> {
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
    pruneStaleClaudeFiles(dir, dir, new Set())
    return { dir, files: [], skipped: [] }
  }

  const sourceDir = canonicalPath(opts.inputsDir)
  const files: string[] = []
  const skipped: string[] = []
  const syncedEntries: StagedManifestEntry[] = []

  for (const entry of manifest.entries) {
    opts.signal?.throwIfAborted()
    if (entry.audience === 'non-claude') {
      skipped.push(entry.name)
      continue
    }
    let bytes: Buffer
    try {
      const srcPath = materialPath(sourceDir, entry.name)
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
    const reviewed = await opts.reviewText(decoded, entry.name, opts.signal)
    opts.signal?.throwIfAborted()
    if (!reviewed.allowed) {
      skipped.push(entry.name)
      continue
    }
    let sanitizedNote: string | undefined
    if (entry.note !== undefined) {
      const noteReviewed = await opts.reviewText(entry.note, entry.name, opts.signal)
      opts.signal?.throwIfAborted()
      if (noteReviewed.allowed) sanitizedNote = noteReviewed.text
    }
    const outBytes = Buffer.from(reviewed.text, 'utf8')
    const destPath = materialPath(dir, entry.name)
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 })
    writeAtomic(dir, destPath, outBytes, 0o444)
    syncedEntries.push({
      name: entry.name,
      bytes: outBytes.length,
      sha256: createHash('sha256').update(outBytes).digest('hex'),
      ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
      stagedAt: entry.stagedAt,
      ...(sanitizedNote !== undefined ? { note: sanitizedNote } : {}),
      audience: entry.audience ?? 'all',
    })
    files.push(entry.name)
  }

  saveManifest(manifestSchema.parse({
    ...(manifest.revision !== undefined ? { revision: manifest.revision } : {}),
    workId: opts.workId,
    inputsDir: dir,
    entries: syncedEntries,
  }))
  pruneStaleClaudeFiles(dir, dir, new Set(files.map(fold)))
  return { dir, files, skipped }
}
