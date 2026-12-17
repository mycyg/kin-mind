import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type {} from '@deepseek-ai/dsh-host-directory-picker'
import { z } from 'zod'
import { BadRequestError, type Host } from './index.js'
import { resolveFfmpeg } from './channels/voice.js'
import { cordisService } from './steward/backends.js'
import { canonicalPath, inside, intersects } from './steward/workspace.js'
import { expandRootPath, isSensitiveFilename, normalizeWorkspaceConfig, WORKSPACE_WATCH_FILE } from './steward/workspace-watch.js'
import type { Work } from './steward/work.js'

export interface FsPickerDeps {
  externalWorkRoot?: string | (() => string | undefined)
}

const Purpose = z.enum(['browse-dir', 'project-folder', 'wechat-db', 'audio', 'binary'])
type Purpose = z.infer<typeof Purpose>
const Kind = z.enum(['directory', 'file'])
const PickRequest = z.strictObject({
  kind: Kind, purpose: Purpose.optional(), extensions: z.array(z.string()).optional(),
})
const extensions = {
  'wechat-db': ['db', 'sqlite', 'sqlite3'],
  audio: ['wav', 'mp3', 'm4a', 'flac', 'ogg'],
}
const run = promisify(execFile)

function checkRaw(path: string) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0') || !isAbsolute(path)) {
    throw new BadRequestError('请提供非空的绝对路径，路径中不能含空字节。')
  }
}

// Keep the workspace-watch credential rules even when selecting an archive database.
const protectedDirs = new Set(['.kin-sensitive', 'swarm-state', '.kin-context', 'wechat-shadow', 'wechat-vectors',
  'wechat-tmp', '.ssh', '.gnupg', '.aws', '.kube', 'keychains'])
function sensitive(path: string, purpose: Purpose, gitMarker = false) {
  const parts = path.toLowerCase().split(sep)
  return parts.some((part, index) => {
    if (protectedDirs.has(part) || part.startsWith('.env')) return true
    if (part === '.git') return !gitMarker || index !== parts.length - 1
    if (part === 'db_storage') return purpose !== 'wechat-db'
    if (purpose === 'wechat-db' && index === parts.length - 1 && /\.(db|sqlite3?)$/.test(part)) {
      return isSensitiveFilename(basename(part, extname(part)))
    }
    return isSensitiveFilename(part)
  })
}

export function validateExploreWorkspaceRoot(rawPath: string, dataDir: string, allowOffline = false): string {
  checkRaw(rawPath)
  let path: string
  try {
    const offline = allowOffline && !lstatSync(rawPath, { throwIfNoEntry: false })
    path = offline ? canonicalPath(rawPath) : realpathSync(rawPath)
    if (!offline && !lstatSync(path).isDirectory()) throw new BadRequestError('探索路径必须是目录。')
    if (intersects(path, canonicalPath(dataDir)) || intersects(rawPath, resolve(dataDir))) {
      throw new BadRequestError('探索目录不能与 Kin 数据目录重叠。')
    }
  } catch (error) {
    if (error instanceof BadRequestError) throw error
    throw new BadRequestError('目录不存在或无法访问。')
  }
  if (sensitive(rawPath, 'browse-dir') || sensitive(path, 'browse-dir')) {
    throw new BadRequestError('不能将敏感目录加入探索白名单。')
  }
  return path
}

export function sanitizeExploreRoots(roots: readonly string[], dataDir: string): string[] {
  return roots.flatMap(root => {
    try {
      const valid = validateExploreWorkspaceRoot(root, dataDir)
      // Saved roots are stored as canonical real paths; reject if later replaced by a symlink to another directory.
      if (valid !== resolve(root)) return []
      return [valid]
    } catch { return [] } // Offline or no longer authorized.
  })
}

function executable(path: string) {
  try {
    if (!lstatSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

function fileAllowed(path: string, purpose: Purpose, allowed?: string[]) {
  if (purpose === 'binary') return executable(path)
  if (purpose !== 'wechat-db' && purpose !== 'audio') return false
  return (allowed ?? extensions[purpose]).includes(extname(path).slice(1).toLowerCase())
}

const SYSTEM_BINARY_ROOTS = ['/Applications', '/opt/homebrew', '/usr/local']

function pickerScope(host: Host, deps: FsPickerDeps, purpose: Purpose) {
  const home = realpathSync(homedir())
  const data = canonicalPath(host.config.dataDir)
  const rawData = resolve(host.config.dataDir)
  const external = typeof deps.externalWorkRoot === 'function' ? deps.externalWorkRoot()
    : deps.externalWorkRoot ?? host.load<{ externalWorkRoot?: string }>('orchestrator.json', {}).externalWorkRoot
  const { roots } = normalizeWorkspaceConfig(host.load(WORKSPACE_WATCH_FILE, {}))
  const allowed = new Set([home])
  const aliases = new Set([homedir()])
  for (const root of sanitizeExploreRoots(roots, host.config.dataDir)) {
    allowed.add(root)
    aliases.add(root)
  }
  if (typeof external === 'string' && (isAbsolute(external) || external.startsWith('~/'))) {
    try {
      const expanded = expandRootPath(external)
      const valid = validateExploreWorkspaceRoot(expanded, host.config.dataDir)
      if (valid === resolve(expanded)) {
        allowed.add(valid)
        aliases.add(expanded)
      }
    } catch {} // External work root may not exist yet or may be offline.
  }
  const systemTargets: string[] = []
  const systemAliases: string[] = []
  if (purpose === 'binary') {
    for (const root of SYSTEM_BINARY_ROOTS) {
      try {
        const real = realpathSync(root)
        if (lstatSync(real).isDirectory() && !intersects(real, data)) {
          systemTargets.push(real)
          systemAliases.push(root)
        }
      } catch { continue }
    }
  }
  const targets = [...allowed, ...systemTargets]
  const inputs = [...aliases, ...targets, ...systemAliases]

  function inspect(raw: string, use: 'entry' | 'start' | 'git' = 'entry') {
    try {
      checkRaw(raw)
      if (!inputs.some(root => inside(raw, root)) || sensitive(raw, purpose, use === 'git')) return
      const path = realpathSync(raw)
      if (!targets.some(root => inside(path, root)) || sensitive(path, purpose, use === 'git')) return
      // The default data directory lives below home. Home itself is only a navigation origin in that case.
      const origin = use === 'start' && raw === home && path === home && !inside(home, data)
      if (!origin && (intersects(path, data) || intersects(raw, rawData) || intersects(raw, data))) return
      const stat = lstatSync(path)
      if (stat.isDirectory()) return { path, kind: 'directory' as const }
      if (stat.isFile() && stat.nlink === 1) return { path, kind: 'file' as const }
    } catch { return undefined } // Hide inaccessible entries and broken links.
  }
  function directory(raw: string) {
    const entry = inspect(raw)
    return entry?.kind === 'directory' ? entry.path : null
  }
  function isGit(path: string) {
    return Boolean(inspect(join(path, '.git'), 'git'))
  }
  function shortcuts() {
    const items = new Map<string, string>()
    function add(raw: string, label?: string) {
      const path = directory(raw)
      if (path && !items.has(path)) items.set(path, label ?? basename(path))
    }
    add(home, '主目录')
    add(join(home, 'Desktop'), '桌面')
    add(join(home, 'Documents'), '文稿')
    add(join(home, 'Downloads'), '下载')
    for (const root of allowed) add(root)
    const recent = Object.values(host.load<Record<string, Work>>('work.json', {}))
      .filter(w => w.folder && !w.scratch && !w.tainted)
      .sort((a, b) => (b.started ?? '').localeCompare(a.started ?? ''))
    for (const work of recent) add(work.folder)
    for (const root of systemAliases) {
      const path = root === '/Applications' ? root : join(root, 'bin')
      add(path, path)
    }
    return Array.from(items, ([path, label]) => ({ path, label, isGit: isGit(path) }))
  }
  return { home, inspect, directory, isGit, shortcuts }
}

const FIXED_FILE_PICKER_JXA = `
ObjC.import('AppKit');
function run(argv) {
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = true;
  panel.canChooseDirectories = false;
  panel.allowsMultipleSelection = false;
  panel.message = argv[0];
  if (argv.length > 1) panel.allowedFileTypes = $(argv.slice(1));
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function () {
    app.activateIgnoringOtherApps(true);
  });
  if (panel.runModal !== $.NSModalResponseOK) return '';
  return ObjC.unwrap(panel.URL.path);
}`

interface Candidate { path: string; label: string; isDefault?: boolean }
function detectTools(host: Host) {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const fromPath = (name: string) => dirs.map(dir => join(dir, name))
  function candidates(options: [string | undefined, string][], preferred?: string) {
    const found = new Map<string, Candidate>()
    for (const [name, label] of options) {
      if (!name) continue
      for (const path of isAbsolute(name) ? [name] : fromPath(name)) {
        try {
          const real = realpathSync(path)
          if (found.has(real) || !executable(real) || sensitive(real, 'binary') || sensitive(path, 'binary')) continue
          // Preserve the invocation path: resolving a venv symlink would lose its Python environment.
          found.set(real, { path, label, ...(name === preferred && !found.size ? { isDefault: true } : {}) })
        } catch { continue }
      }
    }
    return [...found.values()]
  }
  const { python, coreSource } = host.config
  const accounts = host.load<{ voice?: { ffmpeg?: string }; hearing?: { ffmpeg?: string } }>('channels.json', {})
  const configured = accounts.voice?.ffmpeg || accounts.hearing?.ffmpeg
  const bundled = coreSource && join(coreSource, '../../runtime/ffmpeg')
  const preferred = resolveFfmpeg(configured, bundled ? [bundled] : [])
  return {
    python: candidates([[python, 'Kin Python'], ['python3', 'PATH'], ['/opt/homebrew/bin/python3', 'Homebrew'],
      ['/usr/local/bin/python3', '本地 Python']], python),
    ffmpeg: candidates([[configured && isAbsolute(configured) ? configured : undefined, '当前配置'],
      [bundled, 'Kin ffmpeg'], ['/opt/homebrew/bin/ffmpeg', 'Homebrew'], ['/usr/local/bin/ffmpeg', '本地 ffmpeg'],
      [configured && !isAbsolute(configured) ? configured : undefined, '当前配置'], ['ffmpeg', 'PATH']], preferred),
  }
}

export function registerFsPickerRoutes(host: Host, deps: FsPickerDeps = {}): void {
  const capability = () => cordisService(host.ctx, 'directoryPicker')?.capability()
  host.route('/api/kin/fs/pick', { POST: async request => {
    const cap = capability()
    if (cap?.kind !== 'native') return { unsupported: true, mode: 'browse' }
    const parsed = PickRequest.safeParse(await host.body(request))
    if (!parsed.success) throw new BadRequestError('选择类型或用途不正确。')
    const { kind, purpose = 'browse-dir', extensions: requested } = parsed.data
    let raw: string | null
    let allowed: string[] | undefined
    if (kind === 'directory') {
      raw = await cap.pick(request.signal)
    } else {
      if (process.platform !== 'darwin') return { unsupported: true, mode: 'browse' }
      if (purpose === 'wechat-db' || purpose === 'audio') {
        const subset = requested?.map(ext => ext.toLowerCase().replace(/^\./, ''))
        allowed = extensions[purpose].filter(ext => !subset?.length || subset.includes(ext))
        if (!allowed.length) throw new BadRequestError('这些扩展名不符合文件用途。')
      } else if (purpose !== 'binary') throw new BadRequestError('请指定文件用途。')
      const argv = ['选择文件', ...(allowed ?? [])]
      const { stdout } = await run('osascript', ['-l', 'JavaScript', '-e', FIXED_FILE_PICKER_JXA, ...argv], { signal: request.signal })
      raw = stdout.replace(/\r?\n$/, '')
    }
    if (!raw) return { cancelled: true, mode: 'native' }
    const scope = pickerScope(host, deps, purpose)
    const entry = scope.inspect(raw)
    if (!entry || entry.kind !== kind || (kind === 'file' && !fileAllowed(entry.path, purpose, allowed))) {
      throw new BadRequestError('所选路径超出允许范围、含敏感信息或不符合用途。')
    }
    return { cancelled: false, mode: 'native', path: entry.path,
      isGitRepo: kind === 'directory' && scope.isGit(entry.path), overlapsDataDir: false }
  } })

  host.route('/api/kin/fs/list', { GET: async request => {
    const params = new URL(request?.url || '/', 'http://localhost').searchParams
    const purpose = Purpose.safeParse(params.get('purpose') ?? 'browse-dir')
    const kind = Kind.safeParse(params.get('kind') ?? 'directory')
    if (!purpose.success || !kind.success) throw new BadRequestError('选择类型或用途不正确。')
    const scope = pickerScope(host, deps, purpose.data)
    const start = scope.inspect(params.get('path') ?? scope.home, 'start')
    if (start?.kind !== 'directory') throw new BadRequestError('目录不存在、不可访问或超出允许范围。')
    const current = start.path
    let names: string[]
    try { names = readdirSync(current) }
    catch { throw new BadRequestError('无法读取该目录。') }
    const entries = []
    for (const name of names) {
      const entry = scope.inspect(join(current, name))
      if (entry?.kind === 'directory') entries.push({ name, ...entry, isGit: scope.isGit(entry.path) })
      else if (entry && kind.data === 'file' && fileAllowed(entry.path, purpose.data)) entries.push({ name, ...entry })
    }
    const parent = dirname(current)
    return { current, parent: parent === current ? null : scope.directory(parent), home: scope.home,
      hostLabel: hostname(), shortcuts: scope.shortcuts(), entries }
  } })

  host.route('/api/kin/fs/detect-tools', { GET: async () => detectTools(host) })
  host.route('/api/kin/fs/reveal', { POST: async request => {
    if (capability()?.kind !== 'native' || process.platform !== 'darwin') return { unsupported: true }
    const { path } = await host.body<{ path: string }>(request)
    let entry = path ? pickerScope(host, deps, 'browse-dir').inspect(path) : undefined
    if (!entry && path) {
      const candidate = pickerScope(host, deps, 'binary').inspect(path)
      if (candidate?.kind === 'file' && executable(candidate.path)) entry = candidate
    }
    if (!entry) throw new BadRequestError('无法定位该路径，请选择允许范围内的目录或文件。')
    await run('open', ['-R', entry.path], { signal: request.signal })
    return { ok: true }
  } })
}
