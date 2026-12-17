import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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

export interface SensitiveRefRecord { id: string; sourceIds: string[]; text: string; createdAt: string; kind?: string }
export interface SensitiveFileEntry {
  relativePath: string
  absPath: string
  sourceIds: string[]
  displayName?: string
  originalRelative?: string
}
export interface SensitiveDirEntry {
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
  check(ids(entry.sourceIds).length)
}
function checkParents(root: string, path: string) {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    check(!stat || stat.isDirectory())
    if (dir === root) return
    check(dirname(dir) !== dir)
  }
}

export class SensitiveRefStore {
  private readonly root: string
  private readonly records: string
  private readonly index: string
  private readonly known = new Set<string>()
  private readonly erased = new Set<string>()

  constructor(dataDir: string) {
    this.root = resolve(existsSync(dataDir) ? realpathSync(dataDir) : dataDir, 'swarm-state')
    if (existsSync(this.root)) check(lstatSync(this.root).isDirectory())
    this.records = join(this.root, 'sensitive-refs')
    this.index = join(this.root, 'sensitive-creation-index.json')
    for (const record of this.allRefs()) this.track(record.sourceIds)
    for (const dir of this.listSensitiveCreationEntries()) this.track(dir.dirSourceIds)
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
    }
  }

  track(sources: string[]) {
    for (const id of sources) if (!this.erased.has(id)) this.known.add(id)
  }

  sourceIdsIn(value: unknown): string[] {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    if (!text?.includes(KIN_REF_PREFIX)) return []
    return [...new Set(extractKinRefIds(text).flatMap(id => this.readRecord(id)?.sourceIds ?? []))]
  }

  isSensitive(sources: readonly string[]) {
    return sources.some(id => this.known.has(id) || this.erased.has(id))
  }

  put(text: string, sourceIds: string[], kind?: string): string {
    const sources = ids(sourceIds)
    check(sources.length && typeof text === 'string' && (kind === undefined || typeof kind === 'string'))
    if (text.includes(KIN_REF_PREFIX)) {
      const nested = this.resolveText(text)
      text = nested.text
      for (const id of nested.hydratedSourceIds) if (!sources.includes(id)) sources.push(id)
    }
    if (sources.some(id => this.erased.has(id))) throw new Error('来源已撤回')
    const id = randomUUID().replaceAll('-', '')
    const record: SensitiveRefRecord = { id, sourceIds: sources, text, createdAt: new Date().toISOString(), kind }
    write(join(this.records, id + '.json'), record)
    this.track(sources)
    return KIN_REF_PREFIX + id
  }

  get(refOrId: string): SensitiveRefRecord | null {
    const id = refOrId.startsWith(KIN_REF_PREFIX) ? refOrId.slice(KIN_REF_PREFIX.length) : refOrId
    const record = this.readRecord(id)
    if (!record || record.sourceIds.some(source => this.erased.has(source))) return null
    this.track(record.sourceIds)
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
    return { id, text: record.text, sourceIds, createdAt: record.createdAt, ...(record.kind ? { kind: record.kind } : {}) }
  }

  resolveText(text: string, onHydrated?: (sourceIds: string[]) => void) {
    const sources = new Set<string>()
    let hadErased = false
    const expanded = text.replace(refs, (_, id: string) => {
      const record = this.get(id)
      if (!record) {
        hadErased = true
        return WITHDRAWN
      }
      for (const source of record.sourceIds) sources.add(source)
      onHydrated?.(record.sourceIds)
      return record.text
    })
    return { text: expanded, hydratedSourceIds: [...sources], hadErased }
  }

  resolveAllRefsInObject<T>(val: T, onHydrated?: (sourceIds: string[]) => void): T {
    const walk = (value: unknown, inJson = false): unknown => {
      if (typeof value === 'string' && value.includes(KIN_REF_PREFIX)) {
        if (inJson && isKinRef(value)) {
          const record = this.get(value)
          if (!record) return WITHDRAWN
          onHydrated?.(record.sourceIds)
          return record.kind === 'wechat-row' ? JSON.parse(record.text) : record.text
        }
        // Tool arguments and MCP results are serialized JSON. Escape hydrated quotes and newlines.
        if (/^\s*[{[]/.test(value)) {
          let parsed: unknown
          try { parsed = JSON.parse(value) } catch { return this.resolveText(value, onHydrated).text }
          return JSON.stringify(walk(parsed, true))
        }
        return this.resolveText(value, onHydrated).text
      }
      if (Array.isArray(value)) return value.map(v => walk(v, inJson))
      if (object(value) && Object.getPrototypeOf(value) === Object.prototype) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, inJson)]))
      }
      return value
    }
    return walk(val) as T
  }

  listSensitiveCreationEntries(): SensitiveDirEntry[] {
    if (!existsSync(this.index)) return []
    const entries = read(this.index)
    check(Array.isArray(entries))
    const seen = new Set<string>()
    for (const dir of entries) {
      check(object(dir) && typeof dir.dirPath === 'string' && resolve(dir.dirPath) === dir.dirPath
        && !seen.has(dir.dirPath) && object(dir.files) && (dir.runId === undefined || typeof dir.runId === 'string'))
      seen.add(dir.dirPath)
      ids(dir.dirSourceIds)
      for (const [key, file] of Object.entries(dir.files)) {
        check(object(file) && key === file.relativePath)
        checkFile(dir.dirPath, file as unknown as SensitiveFileEntry)
      }
    }
    return entries
  }

  registerCreationDir(dirPath: string, sourceIds: string[], runId?: string): void {
    check(isAbsolute(dirPath) && resolve(dirPath) === dirPath && (runId === undefined || typeof runId === 'string'))
    const entries = this.listSensitiveCreationEntries()
    let dir = entries.find(d => d.dirPath === dirPath)
    if (!dir) entries.push(dir = { dirPath, dirSourceIds: [], files: {} })
    if (runId !== undefined) dir.runId = runId
    dir.dirSourceIds = ids([...dir.dirSourceIds, ...ids(sourceIds)])
    check(!dir.dirSourceIds.some(id => this.erased.has(id)))
    write(this.index, entries)
    this.track(dir.dirSourceIds)
  }

  registerCreationFile(dirPath: string, entry: SensitiveFileEntry): void {
    const entries = this.listSensitiveCreationEntries()
    const dir = entries.find(d => d.dirPath === dirPath)
    check(dir)
    checkFile(dirPath, entry)
    checkParents(dirPath, entry.absPath)
    check(!entry.sourceIds.some(id => this.erased.has(id)))
    dir.files = { ...dir.files, [entry.relativePath]: entry }
    dir.dirSourceIds = ids([...dir.dirSourceIds, ...entry.sourceIds])
    write(this.index, entries)
    this.track(entry.sourceIds)
  }

  appendCreationDirSources(dirPath: string, sourceIds: string[]): void {
    this.registerCreationDir(dirPath, sourceIds)
  }

  getCreationDirSources(dirPath: string): string[] {
    return this.listSensitiveCreationEntries().find(d => d.dirPath === dirPath)?.dirSourceIds ?? []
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
    const entries = this.listSensitiveCreationEntries()
    // Indexed artifacts (including .json works) are user content, never source manifests.
    const indexed = new Set(entries.map(dir => existsSync(dir.dirPath) ? realpathSync(dir.dirPath) : dir.dirPath))
    for (const dir of [...entries]) {
      let changed = hit(dir.dirSourceIds)
      dir.dirSourceIds = dir.dirSourceIds.filter(id => !this.erased.has(id))
      for (const [key, file] of Object.entries(dir.files)) {
        if (!hit(file.sourceIds)) continue
        checkParents(dir.dirPath, file.absPath)
        remove(file.absPath)
        for (let parent = dirname(file.absPath); parent !== dir.dirPath && empty(parent); parent = dirname(parent)) {}
        delete dir.files[key]
        changed = true
      }
      if (changed && !Object.keys(dir.files).length && empty(dir.dirPath)) entries.splice(entries.indexOf(dir), 1)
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
      empty(this.records)
    }
    return { removedRefs, removedFiles, removedDirs }
  }
}
