import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync,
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
type StageContext = { inputsDir: string; workId: string }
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
const entrySchema = z.strictObject({
  name: stagedName, bytes: z.number().int().nonnegative().max(25 * MiB), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  stagedAt: z.iso.datetime(), note: z.string().optional(),
})
const manifestSchema = z.strictObject({
  workId: internalId, inputsDir: z.string().startsWith('/'), entries: z.array(entrySchema).max(64),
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

function stageBytes(name: string, bytes: Buffer, note: string | undefined, ctx: StageContext): StagedManifestEntry {
  stagedName.parse(name)
  const dir = canonicalPath(ctx.inputsDir)
  if (dir !== expandRootPath(ctx.inputsDir) || !lstatSync(dir).isDirectory()) throw Error('invalid-inputs-dir')
  const file = join(dir, 'MANIFEST.json')
  const prior = readInputsManifest(dir)
  if (prior ? prior.workId !== ctx.workId : lstatSync(file, { throwIfNoEntry: false }))
    throw Error('invalid-inputs-manifest')
  const entry = { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    stagedAt: new Date().toISOString(), ...(note !== undefined && { note }) }
  const entries = (prior?.entries ?? []).filter(e => fold(e.name) !== fold(name))
  const manifest = manifestSchema.parse({ inputsDir: dir, workId: ctx.workId, entries: [...entries, entry] })
  const path = join(dir, name)
  if (canonicalPath(path) !== path) throw Error('invalid-staged-path')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeAtomic(dir, path, bytes, 0o444)
  writeAtomic(dir, file, Buffer.from(JSON.stringify(manifest)), 0o644)
  return entry
}

export function stageHostFile(args: { sourcePath: string; targetName?: string; note?: string },
  ctx: HostContext & StageContext): StagedManifestEntry {
  const { bytes } = readHostBytes(args.sourcePath, ctx, 25 * MiB)
  if (!bytes.length) throw Error('host-empty-file')
  return stageBytes(args.targetName ?? basename(args.sourcePath), bytes, args.note, ctx)
}

export function stageNoteFile(args: { filename: string; content: string; note?: string }, ctx: StageContext): StagedManifestEntry {
  if (Buffer.byteLength(args.content, 'utf8') > 512 * 1024) throw Error('staged-note-too-large')
  return stageBytes(args.filename, Buffer.from(args.content, 'utf8'), args.note, ctx)
}
