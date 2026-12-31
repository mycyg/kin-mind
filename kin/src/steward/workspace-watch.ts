/**
 * Local workspace awareness & path containment guard for KIN's autonomous exploration.
 *
 * Scans owner-configured whitelisted folders for recently changed work files and git commits,
 * and supplies the single path-containment guard used by local computer exploration helpers
 * (strict read-only by default, or read/edit/create when `allowWrite` is explicitly enabled;
 * always blocks sensitive files, credentials, database internals, deletions, and symlink escapes,
 * and tolerates macOS TCC / permission errors gracefully).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface WorkspaceWatchConfig {
  enabled: boolean
  roots: string[]
  windowHours: number
  /** Allow background computer exploration helpers to edit or create files inside whitelisted roots (never delete/shell). */
  allowWrite?: boolean
}

export interface RecentWorkspaceFile {
  root: string
  rel: string
  path: string
  mtime: string
  bytes: number
}

export interface RecentWorkspaceCommit {
  repo: string
  hash: string
  subject: string
  at: string
}

export interface WorkspaceActivity {
  roots: string[]
  scanned_at: string
  window_hours: number
  writable?: boolean
  recent_files: RecentWorkspaceFile[]
  recent_commits: RecentWorkspaceCommit[]
  unreadable_roots?: string[]
}

export const DEFAULT_WORKSPACE_WATCH: WorkspaceWatchConfig = {
  enabled: false,
  roots: [],
  windowHours: 48,
  allowWrite: false,
}

export const WORKSPACE_WATCH_FILE = 'explore-workspace.json'

const SKIP_DIRS = new Set([
  '.git', '.kin-sensitive', 'swarm-state', '.kin-context', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  'dist', 'build', '.next', '.nuxt', '.turbo', '.cache', 'Cache', 'cache', 'Caches',
  'temp', 'tmp', 'Temp', 'db_storage', 'wechat-shadow', 'wechat-vectors', 'wechat-tmp', 'Thumb', 'thumb', 'avatar', 'Avatar', 'video', 'Video',
  '.Trash', 'DerivedData', 'Pods', 'target', '.gradle',
])

const SENSITIVE_SEGMENTS = new Set(['.kin-sensitive', 'swarm-state', '.kin-context', 'db_storage', 'wechat-shadow', 'wechat-vectors', 'wechat-tmp', '.ssh', '.gnupg', '.aws', '.kube', 'keychains'])

const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|\.DS_Store|id_(?:rsa|ed25519|ecdsa|dsa).*|kin-bridge\.env|mind-config\.json|mcp-bridges\.json|wechat-archive\.json(?:\..*)?|wechat-archive\.sqlite3?(?:-wal|-shm)?|\.kin-wechat-cli\.mjs|channels\.json|models\.json|credentials\.env|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.kdbx|.*\.db(?:-wal|-shm)?|.*\.sqlite3?(?:-wal|-shm)?|.*\.dat|.*(?:secret|token|credential|password|passwd|private[_-]?key).*)$/i

const WORK_EXTENSIONS = new Set([
  '.md', '.txt', '.rst', '.org', '.adoc', '.tex',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.tsv', '.pages', '.numbers', '.key',
  '.json', '.yaml', '.yml', '.toml', '.xml', '.ini', '.conf',
  '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.html', '.css', '.scss', '.vue', '.svelte',
  '.go', '.rs', '.java', '.kt', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php',
  '.sh', '.zsh', '.bash', '.command', '.sql', '.r', '.ipynb',
  '.png', '.jpg', '.jpeg', '.webp', '.svg',
])

export function expandRootPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return resolve(homedir(), trimmed.slice(2))
  return resolve(trimmed)
}

export function normalizeWorkspaceConfig(raw: Partial<WorkspaceWatchConfig> | null | undefined): WorkspaceWatchConfig {
  const enabled = raw?.enabled === true
  const rawRoots = Array.isArray(raw?.roots) ? raw!.roots : []
  const roots = [...new Set(rawRoots.filter((r): r is string => typeof r === 'string').map(expandRootPath).filter(Boolean))].slice(0, 16)
  const hours = typeof raw?.windowHours === 'number' && Number.isFinite(raw.windowHours)
    ? Math.max(1, Math.min(336, Math.round(raw.windowHours)))
    : DEFAULT_WORKSPACE_WATCH.windowHours
  const allowWrite = raw?.allowWrite === true
  return { enabled, roots, windowHours: hours, allowWrite }
}

export function isSensitiveFilename(name: string): boolean {
  return SENSITIVE_FILE_RE.test(name)
}

export function hasSensitiveSegment(path: string): boolean {
  return path.toLowerCase().split(sep).includes('.kin-sensitive')
}

function insideRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep)
}

/** Resolve an existing path or walk up to its nearest existing ancestor so new files/subdirs stay symlink-safe. */
function resolveNearestRealpath(expanded: string): string | null {
  const suffix: string[] = []
  let cursor = expanded
  while (true) {
    try {
      if (lstatSync(cursor, { throwIfNoEntry: false })) return join(realpathSync(cursor), ...suffix)
    } catch { return null } // EPERM and dangling symlinks are not prospective files.
    const parent = dirname(cursor)
    if (parent === cursor) return null
    suffix.unshift(basename(cursor))
    cursor = parent
  }
}

export interface SafePathOptions {
  /** Only the current managed creation workspace may opt in to sensitive reads. */
  allowKinSensitiveUnder?: string
  /** Directories explicitly off-limits even if nested under an allowed root (e.g. Kin's own dataDir). */
  blockedDirs?: readonly string[]
  /** Subdirectories exempted from `blockedDirs` (e.g. the helper's own temporary exploration cwd). */
  exemptDirs?: readonly string[]
}

/**
 * Verify that `targetPath` resolves cleanly inside one of `allowedRoots` (following symlinks
 * on existing ancestors) and does not point at a sensitive credential/database file or blocked directory.
 */
export function isSafeReadablePath(
  targetPath: string,
  allowedRoots: readonly string[],
  options: SafePathOptions = {},
): { ok: boolean; realPath?: string; reason?: string } {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, reason: 'empty-path' }
  }
  const expanded = expandRootPath(targetPath)
  if (!isAbsolute(expanded)) {
    return { ok: false, reason: 'relative-path-not-allowed' }
  }
  const realRoots: string[] = []
  let unavailable = false
  for (const r of allowedRoots) {
    try {
      const rr = realpathSync(expandRootPath(r))
      realRoots.push(rr)
    } catch { if (insideRoot(expanded, expandRootPath(r))) unavailable = true }
  }
  if (unavailable || !realRoots.length) {
    return { ok: false, reason: allowedRoots.length ? 'unreadable' : 'no-readable-roots' }
  }
  const realTarget = resolveNearestRealpath(expanded)
  if (!realTarget) {
    return { ok: false, reason: 'unreadable' }
  }
  const segments = [expanded, realTarget].flatMap(p => p.toLowerCase().split(sep))
  if (segments.some(part => part !== '.kin-sensitive' && SENSITIVE_SEGMENTS.has(part))) {
    return { ok: false, reason: 'sensitive-directory-blocked' }
  }
  if (segments.includes('.kin-sensitive')) {
    const allowed = options.allowKinSensitiveUnder && expandRootPath(options.allowKinSensitiveUnder)
    const realAllowed = allowed && resolveNearestRealpath(allowed)
    if (!allowed || !realAllowed || !hasSensitiveSegment(realAllowed) ||
        !insideRoot(realTarget, realAllowed) || hasSensitiveSegment(relative(realAllowed, realTarget)) ||
        !insideRoot(expanded, allowed) || hasSensitiveSegment(relative(allowed, expanded))) {
      return { ok: false, reason: 'sensitive-directory-blocked' }
    }
  }
  const matchedRoot = realRoots.find((root) => insideRoot(realTarget, root))
  if (!matchedRoot) {
    return { ok: false, reason: 'outside-whitelisted-roots' }
  }
  const realExempts: string[] = []
  for (const d of options.exemptDirs ?? []) {
    const resolved = resolveNearestRealpath(expandRootPath(d))
    if (resolved) realExempts.push(resolved)
  }
  for (const d of options.blockedDirs ?? []) {
    const realBlocked = resolveNearestRealpath(expandRootPath(d))
    if (!realBlocked || !insideRoot(realTarget, realBlocked)) continue
    const exempted = realExempts.some((ex) => ex !== realBlocked && insideRoot(ex, realBlocked) && insideRoot(realTarget, ex))
    if (!exempted) return { ok: false, reason: 'protected-runtime-directory-blocked' }
  }
  if (isSensitiveFilename(basename(realTarget))) {
    return { ok: false, reason: 'sensitive-file-blocked' }
  }
  return { ok: true, realPath: realTarget }
}

function collectGitCommits(dir: string, repoLabel: string, windowHours: number): RecentWorkspaceCommit[] {
  try {
    if (!existsSync(join(dir, '.git'))) return []
    const out = execFileSync(
      'git',
      ['-C', dir, 'log', '-n', '3', `--since=${windowHours} hours ago`, '--pretty=format:%h\t%s\t%cI'],
      { timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    if (!out) return []
    const commits: RecentWorkspaceCommit[] = []
    for (const line of out.split('\n')) {
      const [hash, subject, at] = line.split('\t')
      if (hash && subject) {
        commits.push({ repo: repoLabel, hash: hash.slice(0, 12), subject: subject.slice(0, 120), at: at || '' })
      }
    }
    return commits
  } catch {
    return []
  }
}

/**
 * Scan configured whitelisted roots (read-only, bounded depth & entry cap) for recently modified
 * work files and git commits within `config.windowHours`. Returns `null` when disabled or empty.
 */
export function scanWorkspaceActivity(
  config: WorkspaceWatchConfig,
  options: { blockedDirs?: readonly string[]; nowMs?: number; maxFiles?: number; maxCommits?: number; maxEntriesPerRoot?: number; maxDepth?: number } = {},
): WorkspaceActivity | null {
  if (!config.enabled || !config.roots.length) return null
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = nowMs - config.windowHours * 3_600_000
  const maxFiles = options.maxFiles ?? 16
  const maxCommits = options.maxCommits ?? 8
  const maxEntriesPerRoot = options.maxEntriesPerRoot ?? 2500
  const maxDepth = options.maxDepth ?? 5

  const readableRoots: string[] = []
  const unreadableRoots: string[] = []
  const files: (RecentWorkspaceFile & { mtimeMs: number })[] = []
  const commits: RecentWorkspaceCommit[] = []
  const gitChecked = new Set<string>()

  for (const rawRoot of config.roots) {
    const expanded = expandRootPath(rawRoot)
    let realRoot: string
    try {
      realRoot = realpathSync(expanded)
      if (options.blockedDirs?.some(dir => insideRoot(realRoot, dir))) continue
      if ([expanded, realRoot].flatMap(p => p.split(sep)).some((part) => SENSITIVE_SEGMENTS.has(part.toLowerCase()))) continue
      // Verify directory readability upfront (catches macOS TCC EPERM cleanly).
      readdirSync(realRoot)
    } catch {
      unreadableRoots.push(expanded)
      continue
    }
    readableRoots.push(realRoot)
    const rootName = basename(realRoot) || realRoot

    if (!gitChecked.has(realRoot)) {
      gitChecked.add(realRoot)
      commits.push(...collectGitCommits(realRoot, rootName, config.windowHours))
    }

    let visited = 0
    const queue: { dir: string; depth: number }[] = [{ dir: realRoot, depth: 0 }]
    while (queue.length && visited < maxEntriesPerRoot) {
      const current = queue.shift()!
      let entries
      try {
        entries = readdirSync(current.dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (visited >= maxEntriesPerRoot) break
        visited++
        const name = entry.name
        if (!name || name.startsWith('.')) continue
        if (SENSITIVE_SEGMENTS.has(name.toLowerCase())) continue
        const full = join(current.dir, name)
        if (entry.isSymbolicLink() || options.blockedDirs?.some(dir => insideRoot(full, dir))) continue
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(name)) continue
          if (current.depth === 0 && !gitChecked.has(full)) {
            gitChecked.add(full)
            commits.push(...collectGitCommits(full, `${rootName}/${name}`, config.windowHours))
          }
          if (current.depth + 1 < maxDepth) {
            queue.push({ dir: full, depth: current.depth + 1 })
          }
          continue
        }
        if (!entry.isFile()) continue
        if (isSensitiveFilename(name)) continue
        const ext = extname(name).toLowerCase()
        if (ext && !WORK_EXTENSIONS.has(ext)) continue
        let st
        try {
          st = lstatSync(full)
          if (!st.isFile() || st.nlink !== 1 || st.size > 50 * 1024 * 1024) continue
        } catch {
          continue
        }
        if (st.mtimeMs < cutoffMs) continue
        files.push({
          root: rootName,
          rel: relative(realRoot, full),
          path: full,
          mtime: new Date(st.mtimeMs).toISOString(),
          bytes: st.size,
          mtimeMs: st.mtimeMs,
        })
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  commits.sort((a, b) => (b.at || '').localeCompare(a.at || ''))

  return {
    roots: readableRoots,
    scanned_at: new Date(nowMs).toISOString(),
    window_hours: config.windowHours,
    ...(config.allowWrite ? { writable: true } : {}),
    recent_files: files.slice(0, maxFiles).map(({ mtimeMs: _m, ...rest }) => rest),
    recent_commits: commits.slice(0, maxCommits),
    unreadable_roots: unreadableRoots,
  }
}

/** Check whether a directory currently exists and is readable. */
export function rootStatus(rawRoot: string): { path: string; exists: boolean; readable: boolean } {
  const expanded = expandRootPath(rawRoot)
  try {
    const st = statSync(expanded)
    if (!st.isDirectory()) return { path: expanded, exists: true, readable: false }
    readdirSync(expanded)
    return { path: expanded, exists: true, readable: true }
  } catch {
    return { path: expanded, exists: existsSync(expanded), readable: false }
  }
}
