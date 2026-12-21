import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const KIN_REF_PREFIX = '@kin-ref:'
export const WITHDRAWN = '（内容已撤回）'
const idPattern = /^[A-Za-z0-9_-]+$/
const refs = /@kin-ref:([A-Za-z0-9_-]+)/g
export function isKinRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(KIN_REF_PREFIX) && idPattern.test(value.slice(KIN_REF_PREFIX.length))
}
export function extractKinRefIds(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(refs), match => match[1]))]
}

export interface SensitiveRefRecord { id: string; sourceIds: string[]; sensitiveSourceIds?: string[]; text: string; createdAt: string; kind?: string }
type Hydrated = (allSourceIds: string[], sensitiveSourceIds: string[]) => void
interface CreationSources {
  sensitive?: boolean
  sensitiveSourceIds?: readonly string[]
}
interface CreationLocation {
  root: string
  planId: string
  stepId: string
}
export interface SensitiveFileEntry extends CreationSources {
  runId?: string
  revision?: string
  relativePath: string
  absPath: string
  sourceIds: string[]
  displayName?: string
  originalRelative?: string
}
export interface SensitiveDirEntry extends CreationSources, Partial<CreationLocation> {
  pending?: { runId: string; before: Record<string, string>; sourceIds: string[]; sensitiveSourceIds: string[] }
  dirPath: string
  dirSourceIds: string[]
  files: Record<string, SensitiveFileEntry>
  runId?: string
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('敏感来源记录格式或路径无效')
}
function ids(value: unknown): string[] {
  check(Array.isArray(value) && value.every(id => typeof id === 'string' && id.trim()))
  return [...new Set<string>(value)]
}
function subset(all: readonly string[], protectedIds: readonly string[] | undefined): string[] {
  const selected = ids(protectedIds ?? all)
  check(selected.every(id => all.includes(id)))
  return selected
}

function protectedSources(entry: CreationSources, all: string[]) {
  return subset(all, entry.sensitiveSourceIds ?? (entry.sensitive === false ? [] : all))
}

function protectedFileSources(dir: SensitiveDirEntry, file: SensitiveFileEntry) {
  if (file.sensitiveSourceIds !== undefined || file.sensitive !== undefined)
    return protectedSources(file, file.sourceIds)
  return file.sourceIds.filter(id => dir.sensitiveSourceIds?.includes(id) ||
    (dir.sensitive !== false && (!dir.sensitiveSourceIds || !dir.dirSourceIds.includes(id))))
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function read(path: string): unknown {
  check(lstatSync(path).isFile())
  return JSON.parse(readFileSync(path, 'utf8'))
}
function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}
function checkFile(root: string, entry: SensitiveFileEntry) {
  const { relativePath, absPath } = entry
  check(typeof relativePath === 'string' && relativePath && typeof absPath === 'string'
    && !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith('..' + sep)
    && relative(root, absPath) === relativePath && resolve(root, relativePath) === absPath
    && (entry.displayName === undefined || typeof entry.displayName === 'string')
    && (entry.originalRelative === undefined || typeof entry.originalRelative === 'string'))
  check(ids(entry.sourceIds).length || (entry.runId && entry.revision))
  check(entry.revision === undefined || typeof entry.revision === 'string')
  protectedSources(entry, entry.sourceIds)
}
function checkParents(root: string, path: string) {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    check(!stat || stat.isDirectory())
    if (dir === root) return
    check(dirname(dir) !== dir)
  }
}

// File identity distinguishes even a same-name, byte-for-byte replacement.
export function creationRevision(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1n) return undefined
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join('-')
}

function snapshot(root: string) {
  const files: Record<string, string> = Object.create(null)
  const scan = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) scan(path)
      if (!entry.isFile()) continue
      const revision = creationRevision(path)
      if (revision) files[relative(root, path)] = revision
    }
  }
  if (existsSync(root)) {
    check(realpathSync(root) === root)
    scan(root)
  }
  return files
}

export class SensitiveRefStore {
  private readonly root: string
  private readonly records: string
  private readonly index: string
  private readonly known = new Set<string>()
  private readonly sensitive = new Set<string>()
  private readonly erased = new Set<string>()

  constructor(dataDir: string) {
    this.root = resolve(existsSync(dataDir) ? realpathSync(dataDir) : dataDir, 'swarm-state')
    if (existsSync(this.root)) check(lstatSync(this.root).isDirectory())
    this.records = join(this.root, 'sensitive-refs')
    this.index = join(this.root, 'sensitive-creation-index.json')
    for (const record of this.allRefs()) this.remember(record.sourceIds, record.sensitiveSourceIds)
    for (const dir of this.listCreationEntries()) this.rememberDir(dir)
  }

  private *allRefs() {
    if (!existsSync(this.records)) return
    check(lstatSync(this.records).isDirectory())
    for (const file of readdirSync(this.records)) {
      if (!file.endsWith('.json')) continue
      check(idPattern.test(file.slice(0, -5)))
      const record = this.readRecord(file.slice(0, -5))
      check(record)
      yield record
    }
  }

  trackedSources() {
    return [...this.known]
  }

  markErased(sources: Iterable<string>) {
    for (const id of sources) {
      this.erased.add(id)
      this.known.delete(id)
      this.sensitive.delete(id)
    }
  }

  track(sources: readonly string[]) {
    this.remember(sources)
  }

  private remember(sources: readonly string[], sensitive: readonly string[] = sources) {
    for (const id of sources) if (!this.erased.has(id)) this.known.add(id)
    for (const id of sensitive) if (!this.erased.has(id)) this.sensitive.add(id)
  }

  private rememberDir(dir: SensitiveDirEntry) {
    this.remember(dir.dirSourceIds, protectedSources(dir, dir.dirSourceIds))
    for (const file of Object.values(dir.files)) {
      this.remember(file.sourceIds, protectedFileSources(dir, file))
    }
  }

  sourceIdsIn(value: unknown): string[] {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    if (!text?.includes(KIN_REF_PREFIX)) return []
    return [...new Set(extractKinRefIds(text).flatMap(id => this.readRecord(id)?.sourceIds ?? []))]
  }

  isErased(sources: readonly string[]) {
    return sources.some(id => this.erased.has(id))
  }

  isSensitive(sources: readonly string[]) {
    return sources.some(id => this.sensitive.has(id) || this.erased.has(id))
  }

  put(text: string, sourceIds: readonly string[], kind?: string, opts?: { sensitiveSourceIds?: readonly string[] }): string {
    const sources = new Set(ids(sourceIds))
    const sensitive = new Set(subset([...sources], opts?.sensitiveSourceIds))
    check(typeof text === 'string' && (kind === undefined || typeof kind === 'string'))
    if (text.includes(KIN_REF_PREFIX)) {
      text = this.expand(text, (all, protectedIds) => {
        all.forEach(id => sources.add(id))
        protectedIds.forEach(id => sensitive.add(id))
      }, true)
    }
    check(sources.size)
    if (this.isErased([...sources])) throw new Error('来源已撤回')
    const id = randomUUID().replaceAll('-', '')
    const record: SensitiveRefRecord = { id, sourceIds: [...sources], sensitiveSourceIds: [...sensitive],
      text, createdAt: new Date().toISOString(), kind }
    write(join(this.records, id + '.json'), record)
    this.remember(record.sourceIds, record.sensitiveSourceIds)
    return KIN_REF_PREFIX + id
  }

  get(refOrId: string): SensitiveRefRecord | null {
    const id = refOrId.startsWith(KIN_REF_PREFIX) ? refOrId.slice(KIN_REF_PREFIX.length) : refOrId
    const record = this.readRecord(id)
    if (!record || this.isErased(record.sourceIds)) return null
    this.remember(record.sourceIds, record.sensitiveSourceIds)
    return record
  }

  private readRecord(id: string): SensitiveRefRecord | null {
    if (!idPattern.test(id) || id.length > 128) return null
    const path = join(this.records, id + '.json')
    if (!existsSync(path)) return null
    const record = read(path)
    check(object(record) && record.id === id && typeof record.text === 'string'
      && typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt))
      && (record.kind === undefined || typeof record.kind === 'string'))
    const sourceIds = ids(record.sourceIds)
    check(sourceIds.length)
    const sensitiveSourceIds = record.sensitiveSourceIds === undefined ? sourceIds : subset(sourceIds, ids(record.sensitiveSourceIds))
    return { id, text: record.text, sourceIds, sensitiveSourceIds, createdAt: record.createdAt, ...(record.kind ? { kind: record.kind } : {}) }
  }

  resolveText(text: string, onHydrated?: Hydrated) {
    const sources = new Set<string>()
    let hadErased = false
    const expanded = text.replace(refs, (_, id: string) => {
      const record = this.get(id)
      if (!record) {
        hadErased = true
        return WITHDRAWN
      }
      for (const source of record.sourceIds) sources.add(source)
      onHydrated?.(record.sourceIds, record.sensitiveSourceIds ?? record.sourceIds)
      return record.text
    })
    return { text: expanded, hydratedSourceIds: [...sources], hadErased }
  }

  resolveAllRefsInObject<T>(val: T, onHydrated?: Hydrated): T {
    return this.expand(val, onHydrated, false)
  }

  private expand<T>(val: T, onHydrated: Hydrated | undefined, writing: boolean): T {
    const plain = (value: string) => {
      const resolved = this.resolveText(value, onHydrated)
      if (writing && resolved.hadErased) throw new Error('来源已撤回')
      return resolved.text
    }
    const walk = (value: unknown, inJson = false): unknown => {
      if (typeof value === 'string' && value.includes(KIN_REF_PREFIX)) {
        if (inJson && isKinRef(value)) {
          const record = this.get(value)
          if (!record) {
            if (writing) throw new Error('来源已撤回')
            return WITHDRAWN
          }
          onHydrated?.(record.sourceIds, record.sensitiveSourceIds ?? record.sourceIds)
          return record.kind === 'wechat-row' ? JSON.parse(record.text) : record.text
        }
        // Tool arguments and MCP results are serialized JSON. Escape hydrated quotes and newlines.
        if (/^\s*[{[]/.test(value)) {
          let parsed: unknown
          try { parsed = JSON.parse(value) } catch { return plain(value) }
          return JSON.stringify(walk(parsed, true))
        }
        return plain(value)
      }
      if (Array.isArray(value)) return value.map(v => walk(v, inJson))
      if (object(value) && Object.getPrototypeOf(value) === Object.prototype) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, inJson)]))
      }
      return value
    }
    return walk(val) as T
  }

  creationSources(target: string): string[] {
    const sensitivePath = target.split(sep).some(part => part.toLowerCase() === '.kin-sensitive')
    const dir = this.listCreationEntries().find(entry => target.startsWith(entry.dirPath + sep))
    const file = dir?.files[relative(dir.dirPath, target)]
    if (sensitivePath && (!dir || dir.sensitive === false || !file?.sourceIds.length ||
        file.sourceIds.some(id => !dir.dirSourceIds.includes(id)))) throw new Error('作品已撤回')
    if (!dir) return []
    if (dir.pending?.sensitiveSourceIds.length || (dir.pending && dir.sensitive !== false)) {
      throw new Error('作品正在整理，暂时无法预览')
    }
    const sources = [...new Set([...(file?.sourceIds ?? dir.dirSourceIds), ...dir.pending?.sourceIds ?? []])]
    if (this.isErased(sources)) throw new Error('作品来源已撤回')
    return sources
  }

  listSensitiveCreationEntries(): SensitiveDirEntry[] {
    return this.listCreationEntries().filter(dir => dir.sensitive !== false)
  }

  listCreationEntries(): SensitiveDirEntry[] {
    if (!existsSync(this.index)) return []
    const entries = read(this.index)
    check(Array.isArray(entries))
    const seen = new Set<string>()
    for (const dir of entries) {
      check(object(dir) && typeof dir.dirPath === 'string' && resolve(dir.dirPath) === dir.dirPath
        && !seen.has(dir.dirPath) && object(dir.files) && (dir.runId === undefined || typeof dir.runId === 'string'))
      seen.add(dir.dirPath)
      const all = ids(dir.dirSourceIds)
      check(dir.sensitive === undefined || typeof dir.sensitive === 'boolean')
      if (dir.sensitiveSourceIds !== undefined) subset(all, ids(dir.sensitiveSourceIds))
      if (dir.root !== undefined) {
        check(typeof dir.root === 'string' && typeof dir.planId === 'string' && typeof dir.stepId === 'string'
          && dirname(dirname(dir.dirPath)) === (dir.sensitive === false ? dir.root : join(dir.root, '.kin-sensitive')))
      }
      if (dir.pending !== undefined) {
        check(object(dir.pending) && typeof dir.pending.runId === 'string' && object(dir.pending.before) && dir.root)
        subset(ids(dir.pending.sourceIds), ids(dir.pending.sensitiveSourceIds))
      }
      for (const [key, file] of Object.entries(dir.files)) {
        check(object(file) && key === file.relativePath)
        checkFile(dir.dirPath, file as unknown as SensitiveFileEntry)
      }
    }
    return entries
  }

  // A verified legacy receipt can predate both the index and a persisted tombstone.
  // Keep even withdrawn dependencies here so the startup purge can finish its work.
  restoreCreation(dirPath: string, location: CreationLocation, runId: string, sensitive: boolean, files: SensitiveFileEntry[]) {
    const entries = this.listCreationEntries()
    let dir = entries.find(d => d.dirPath === dirPath)
    if (!dir) entries.push(dir = { dirPath, dirSourceIds: [], files: {}, sensitive })
    check(!dir.root && !dir.pending && (dir.sensitive !== false) === sensitive)
    Object.assign(dir, location, { runId })
    for (const file of files) {
      checkFile(dirPath, file)
      check(file.revision && creationRevision(file.absPath) === file.revision)
      dir.files = { ...dir.files, [file.relativePath]: file }
      dir.dirSourceIds = ids([...dir.dirSourceIds, ...file.sourceIds])
    }
    write(this.index, entries)
    this.rememberDir(dir)
  }

  registerCreationDir(dirPath: string, sourceIds: readonly string[], runId?: string,
    opts: CreationSources & { location?: CreationLocation; begin?: boolean } = {}): void {
    check(isAbsolute(dirPath) && resolve(dirPath) === dirPath && (runId === undefined || typeof runId === 'string'))
    const entries = this.listCreationEntries()
    let dir = entries.find(d => d.dirPath === dirPath)
    if (!dir) entries.push(dir = { dirPath, dirSourceIds: [], files: {}, sensitive: opts.sensitive ?? true })
    if (opts.sensitive !== undefined) check((dir.sensitive !== false) === opts.sensitive)
    if (opts.location) {
      check(!dir.root || (dir.root === opts.location.root && dir.planId === opts.location.planId && dir.stepId === opts.location.stepId))
      Object.assign(dir, opts.location)
    }
    const all = ids(sourceIds)
    const sensitive = protectedSources({ sensitive: dir.sensitive, ...opts }, all)
    check(!this.isErased(all))
    if (opts.begin) {
      check(runId && dir.root && !dir.pending)
      dir.pending = { runId, before: snapshot(dirPath), sourceIds: all, sensitiveSourceIds: sensitive }
    } else if (dir.pending) {
      dir.pending.sourceIds = ids([...dir.pending.sourceIds, ...all])
      dir.pending.sensitiveSourceIds = ids([...dir.pending.sensitiveSourceIds, ...sensitive])
    }
    dir.runId = dir.pending?.runId ?? runId ?? dir.runId
    dir.sensitiveSourceIds = ids([...protectedSources(dir, dir.dirSourceIds), ...sensitive])
    dir.dirSourceIds = ids([...dir.dirSourceIds, ...all])
    write(this.index, entries)
    this.rememberDir(dir)
  }

  registerCreationFile(dirPath: string, entry: SensitiveFileEntry): void {
    const entries = this.listCreationEntries()
    const dir = entries.find(d => d.dirPath === dirPath)
    check(dir)
    checkFile(dirPath, entry)
    checkParents(dirPath, entry.absPath)
    check(!this.isErased(entry.sourceIds))
    const sensitiveSourceIds = protectedFileSources(dir, entry)
    const revision = entry.revision ?? (entry.runId ? undefined : creationRevision(entry.absPath))
    dir.files = { ...dir.files, [entry.relativePath]: { ...entry, sensitiveSourceIds, revision } }
    dir.sensitiveSourceIds = ids([...protectedSources(dir, dir.dirSourceIds), ...sensitiveSourceIds])
    dir.dirSourceIds = ids([...dir.dirSourceIds, ...entry.sourceIds])
    write(this.index, entries)
    this.rememberDir(dir)
  }

  // Ordinary helpers can write through the shell, including before a failed return.
  // The managed writer records the narrower dependency set at each write.
  finishCreation(dirPath: string, runId: string) {
    const entries = this.listCreationEntries()
    const dir = entries.find(d => d.dirPath === dirPath)
    check(dir?.pending && dir.pending.runId === runId)
    const { before, sourceIds, sensitiveSourceIds } = dir.pending
    const after = snapshot(dirPath)
    dir.files = Object.assign(Object.create(null), dir.files)
    for (const [key, file] of Object.entries(dir.files)) {
      if (!after[key] || (file.revision && file.revision !== after[key])) delete dir.files[key]
    }
    for (const [key, revision] of Object.entries(after)) {
      if (before[key] === revision) continue
      if (dir.sensitive !== false) {
        const file = dir.files[key]
        if (file && !file.revision) file.revision = revision
        continue
      }
      dir.files[key] = { relativePath: key, absPath: join(dirPath, key), runId, revision, sourceIds, sensitiveSourceIds }
    }
    delete dir.pending
    write(this.index, entries)
    const withdrawn = dir.dirSourceIds.filter(id => this.erased.has(id))
    if (withdrawn.length) this.purgeBySources(withdrawn)
  }

  recoverCreationWrites() {
    for (const dir of this.listCreationEntries()) {
      if (dir.pending) this.finishCreation(dir.dirPath, dir.pending.runId)
    }
  }

  appendCreationDirSources(dirPath: string, sourceIds: readonly string[], opts?: CreationSources): void {
    this.registerCreationDir(dirPath, sourceIds, undefined, opts)
  }

  getCreationDirSources(dirPath: string): string[] {
    return this.listCreationEntries().find(d => d.dirPath === dirPath)?.dirSourceIds ?? []
  }

  purgeBySources(erasedIds: Iterable<string>) {
    return this.purge(new Set(erasedIds))
  }

  purgeAll(): void {
    this.purge()
  }

  private purge(erased?: Set<string>) {
    const removedRefs: string[] = [], removedFiles: string[] = [], removedDirs: string[] = []
    const hit = (sources: string[]) => !erased || sources.some(id => erased.has(id))
    const remove = (path: string) => {
      if (!lstatSync(path, { throwIfNoEntry: false })) return
      rmSync(path)
      removedFiles.push(path)
    }
    const empty = (path: string) => {
      if (!existsSync(path)) return true
      check(lstatSync(path).isDirectory())
      if (readdirSync(path).length) return false
      rmdirSync(path)
      removedDirs.push(path)
      return true
    }
    if (erased && !erased.size) return { removedRefs, removedFiles, removedDirs }
    if (erased) this.markErased(erased)
    for (const record of this.allRefs()) {
      if (!hit(record.sourceIds)) continue
      rmSync(join(this.records, record.id + '.json'))
      removedRefs.push(record.id)
    }
    const entries = this.listCreationEntries()
    // Indexed artifacts (including .json works) are user content, never source manifests.
    const indexed = new Set(entries.map(dir => existsSync(dir.dirPath) ? realpathSync(dir.dirPath) : dir.dirPath))
    for (const dir of [...entries]) {
      // Another forgot handler can reach purge before the helper has drained.
      if (dir.pending) continue
      let changed = hit(dir.dirSourceIds)
      const local = !existsSync(dir.dirPath) || realpathSync(dir.dirPath) === dir.dirPath
      // An old managed creation needs a verified receipt before reclaiming its bytes.
      const requiresRevision = !!dir.root || basename(dirname(dirname(dir.dirPath))) === '.kin-sensitive'
      dir.sensitiveSourceIds = protectedSources(dir, dir.dirSourceIds).filter(id => !this.erased.has(id))
      dir.dirSourceIds = dir.dirSourceIds.filter(id => !this.erased.has(id))
      for (const [key, file] of Object.entries(dir.files)) {
        if (!hit(file.sourceIds)) continue
        if (local && (file.revision ? creationRevision(file.absPath) === file.revision : !requiresRevision)) {
          checkParents(dir.dirPath, file.absPath)
          remove(file.absPath)
          for (let parent = dirname(file.absPath); parent !== dir.dirPath && empty(parent); parent = dirname(parent)) {}
        }
        delete dir.files[key]
        changed = true
      }
      if (changed && !Object.keys(dir.files).length && (!local || empty(dir.dirPath))) entries.splice(entries.indexOf(dir), 1)
    }
    if (entries.length) write(this.index, entries)
    else rmSync(this.index, { force: true })

    // Managed records are self-describing JSON or a <filename>.meta.json sidecar.
    const scan = (path: string) => {
      if (!existsSync(path) || indexed.has(path)) return
      check(lstatSync(path).isDirectory())
      for (const file of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, file.name)
        if (file.isDirectory()) scan(child)
        else if (!erased) remove(child)
        else if (file.isFile() && child.endsWith('.json') && existsSync(child)) {
          const record = read(child)
          if (!object(record) || !('sourceIds' in record || 'source_ids' in record)) continue
          if (!hit(ids(record.sourceIds ?? record.source_ids))) continue
          if (child.endsWith('.meta.json')) remove(child.slice(0, -10))
          remove(child)
        }
      }
      empty(path)
    }
    scan(join(this.root, 'sensitive-store'))
    scan(join(this.root, 'sensitive-outputs'))
    if (!erased) {
      this.known.clear()
      this.sensitive.clear()
      empty(this.records)
    }
    return { removedRefs, removedFiles, removedDirs }
  }
}
