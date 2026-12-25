/**
 * Safe clean-up of idle worktrees, and landed/clean/conflict checks for branches that write nothing
 * to the repository.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const GIT_TIMEOUT_MS = 30_000;
const DAY_MS = 24 * 3600_000;

// ---------------------------------------------------------------------------------------------------
// Idle worktrees

export interface IdleWorktreeCandidate {
  id: string;
  path: string;
  parentPath: string;
  createdAt: number;
  lastActiveAt: number;
  active: boolean;
}

export interface WorktreeCleanupStore {
  candidates(): IdleWorktreeCandidate[];
  exists(path: string): boolean;
  /** Usually `gitRemoveWorktreeSafe`. Must reject when the worktree holds work that would be lost. */
  removeWorktree(parentPath: string, worktreePath: string): Promise<void>;
  /** Forgets a worktree that is no longer on disk. */
  retire(id: string): void;
}

/** Thrown instead of removing a worktree that holds work found nowhere else. */
export class DirtyWorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirtyWorktreeError';
  }
}

export function isWorktreeIdleEnough(c: IdleWorktreeCandidate, now: number, quietMs = 3_600_000): boolean {
  return !c.active && now - c.createdAt >= quietMs && now - c.lastActiveAt >= quietMs;
}

/** Removes the idle worktrees that are safe to remove. Every list in the result holds candidate ids. */
export async function sweepIdleWorktrees(
  store: WorktreeCleanupStore,
  now = Date.now(),
  quietMs = 3_600_000,
): Promise<{ removed: string[]; skippedDirty: string[]; errors: Array<{ id: string; error: string }> }> {
  const removed: string[] = [];
  const skippedDirty: string[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const candidate of store.candidates()) {
    if (!isWorktreeIdleEnough(candidate, now, quietMs)) continue;
    const { id } = candidate;
    try {
      if (store.exists(candidate.path)) {
        await store.removeWorktree(candidate.parentPath, candidate.path);
        removed.push(id);
      }
      store.retire(id);
    } catch (error) {
      if (isDirtyRefusal(error)) skippedDirty.push(id);
      else errors.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { removed, skippedDirty, errors };
}

/**
 * Removes a worktree and leaves its branch alone. Never forces: modified or untracked files make git
 * refuse, which surfaces as a `DirtyWorktreeError`. Ignored files go with the worktree.
 */
export async function gitRemoveWorktreeSafe(parentPath: string, worktreePath: string): Promise<void> {
  worktreePath = path.resolve(parentPath, worktreePath);
  if (await hasUnreachableHead(worktreePath)) {
    throw new DirtyWorktreeError(`${worktreePath} has a detached HEAD with commits that are on no branch`);
  }
  await checkHiddenEdits(worktreePath);
  // Git decides through `git status`, so a user who hides untracked files there would lose them here.
  const args = ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', '--', worktreePath];
  const { exitCode, stderr } = await git(parentPath, args);
  if (exitCode === 0) return;
  if (DIRTY_REFUSAL.test(stderr)) throw new DirtyWorktreeError(stderr.trim());
  throw new Error(`git worktree remove failed: ${stderr.trim()}`);
}

const DIRTY_REFUSAL = /contains modified or untracked files/;

/** Git's removal check trusts assume-unchanged and skip-worktree, even for modified files. */
async function checkHiddenEdits(root: string): Promise<void> {
  const entries = await gitOutput(root, ['ls-files', '-v', '--stage', '-z']);
  for (const entry of records(entries)) {
    if (!/^[hSs] /.test(entry)) continue;
    const [flag, mode, oid] = entry.split(' ', 3);
    const file = entry.slice(entry.indexOf('\t') + 1);
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (!stat && flag !== 'h') continue; // Absent by design in a sparse checkout.
    if (stat?.isFile() && mode === (stat.mode & 0o100 ? '100755' : '100644')) {
      const hash = await gitOutput(root, ['hash-object', '--', file]);
      if (hash.trim() === oid) continue;
    }
    throw new DirtyWorktreeError(`${root} has a hidden change to ${file}`);
  }
}

/** Also recognises git's own message, for stores that run `git worktree remove` themselves. */
function isDirtyRefusal(error: unknown): boolean {
  if (error instanceof DirtyWorktreeError) return true;
  const { message, stderr } = Object(error) as { message?: unknown; stderr?: unknown };
  return DIRTY_REFUSAL.test(`${message}\n${stderr}`);
}

/** Commits made on a detached HEAD are only held by the worktree itself, and vanish along with it. */
async function hasUnreachableHead(worktreePath: string): Promise<boolean> {
  if ((await git(worktreePath, ['symbolic-ref', '--quiet', 'HEAD'])).exitCode !== 1) return false;
  const { exitCode, stdout } = await git(worktreePath, ['for-each-ref', '--count=1', '--contains=HEAD']);
  return exitCode === 0 && stdout === '';
}

// ---------------------------------------------------------------------------------------------------
// Branch status cache

export interface BranchConflictCacheEntry {
  baseSha: string;
  branchSha: string;
  status: 'landed' | 'clean' | 'conflict';
  conflictPaths: string[];
  checkedAt: number;
}

// A deletion or rename can be resolved under a different path as the base advances.
type CachedStatus = BranchConflictCacheEntry & { baseOrigins?: string[] };

const MAX_CACHE_ENTRIES = 256;
const CACHE_TTL_MS = 30 * DAY_MS;

/** Remembers the most recently used results, optionally in a JSON file that outlives the process. */
export class BranchStatusCache {
  /** Least recently used first. */
  private readonly entries = new Map<string, CachedStatus>();

  constructor(private readonly file?: string) {
    for (const entry of file === undefined ? [] : readEntries(file)) this.remember(entry);
  }

  get size(): number {
    return this.entries.size;
  }

  get(baseSha: string, branchSha: string): BranchConflictCacheEntry | undefined {
    const entry = this.entries.get(cacheKey(baseSha, branchSha));
    if (!entry || isExpired(entry)) return undefined;
    this.remember(entry);
    const { baseOrigins, ...result } = structuredClone(entry);
    return result;
  }

  /** The latest conflict recorded for a branch against any base, with the paths that prove it. */
  findConflict(branchSha: string): CachedStatus | undefined {
    const conflicts = [...this.entries.values()].filter(
      (entry) => entry.branchSha === branchSha && entry.status === 'conflict' && entry.conflictPaths.length > 0 && !isExpired(entry),
    );
    const latest = conflicts.at(-1);
    return latest && structuredClone(latest);
  }

  /** Stores a result, dropping the outdated one that it `replaces`. */
  set(entry: CachedStatus, replaces?: BranchConflictCacheEntry): void {
    if (replaces) this.entries.delete(cacheKey(replaces.baseSha, replaces.branchSha));
    this.remember(structuredClone(entry));
    this.save();
  }

  private remember(entry: CachedStatus): void {
    const key = cacheKey(entry.baseSha, entry.branchSha);
    this.entries.delete(key);
    this.entries.set(key, entry);
    for (const [oldKey, old] of this.entries) {
      if (isExpired(old) || this.entries.size > MAX_CACHE_ENTRIES) this.entries.delete(oldKey);
    }
  }

  private save(): void {
    if (this.file === undefined) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify([...this.entries.values()]));
      fs.renameSync(temporary, this.file);
    } catch {
      // Losing the file only costs a recheck, which is no reason to fail the check that just succeeded.
    }
  }
}

function readEntries(file: string): CachedStatus[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

function isEntry(value: unknown): value is CachedStatus {
  const { baseSha, branchSha, status, conflictPaths, baseOrigins, checkedAt } = Object(value) as Record<string, unknown>;
  return (
    typeof baseSha === 'string' &&
    typeof branchSha === 'string' &&
    (status === 'landed' || status === 'clean' || status === 'conflict') &&
    Array.isArray(conflictPaths) &&
    conflictPaths.every((file) => typeof file === 'string') &&
    (baseOrigins === undefined || (Array.isArray(baseOrigins) && baseOrigins.length === conflictPaths.length)) &&
    typeof checkedAt === 'number'
  );
}

function isExpired(entry: BranchConflictCacheEntry): boolean {
  return Date.now() - entry.checkedAt > CACHE_TTL_MS;
}

function cacheKey(baseSha: string, branchSha: string): string {
  return `${baseSha}:${branchSha}`;
}

// ---------------------------------------------------------------------------------------------------
// Branch status

const MAX_MERGED_FILES = 16;
const MAX_CONFLICT_PATHS = 4;

/**
 * Tells whether a branch has landed in its base, would merge cleanly, or conflicts, without writing
 * any object. Only the first 16 files changed on both sides have their contents merged, so `clean`
 * is a strong hint rather than a guarantee for branches that share more than that with their base.
 */
export async function checkBranchStatus(
  repoRoot: string,
  baseRef: string,
  branchRef: string,
  cache?: BranchStatusCache,
): Promise<BranchConflictCacheEntry> {
  const [baseSha, branchSha] = await Promise.all([resolveCommit(repoRoot, baseRef), resolveCommit(repoRoot, branchRef)]);
  const cached = cache?.get(baseSha, branchSha);
  if (cached) return cached;

  const mergeBases = await findMergeBases(repoRoot, baseSha, branchSha);
  const finish = (
    status: BranchConflictCacheEntry['status'],
    { conflictPaths, baseOrigins }: Pick<CachedStatus, 'conflictPaths' | 'baseOrigins'> = { conflictPaths: [] },
    replaces?: BranchConflictCacheEntry,
  ) => {
    const entry: BranchConflictCacheEntry = { baseSha, branchSha, status, conflictPaths, checkedAt: Date.now() };
    cache?.set(baseOrigins ? { ...entry, baseOrigins } : entry, replaces);
    return entry;
  };

  // A branch is its own merge base exactly when the base already contains it.
  const isAncestor = mergeBases.includes(branchSha);
  const known = isAncestor ? undefined : cache?.findConflict(branchSha);
  if (known && (await stillConflicts(repoRoot, known, baseSha, mergeBases))) return finish('conflict', known, known);

  if (isAncestor || (await haveSameContent(repoRoot, baseSha, branchSha))) return finish('landed');
  const [mergeBase] = mergeBases;
  if (mergeBase === undefined) return finish('conflict'); // Git refuses to merge unrelated histories.
  const result = await findConflicts(repoRoot, mergeBase, baseSha, branchSha);
  return finish(result.conflictPaths.length > 0 ? 'conflict' : 'clean', result);
}

/**
 * Whether a conflict found against an older base must still be there: the same merge base and the same
 * contents on both sides give the same result, unless the attributes that steer merging have changed.
 */
async function stillConflicts(
  repoRoot: string,
  known: CachedStatus,
  baseSha: string,
  mergeBases: string[],
): Promise<boolean> {
  const advance = await git(repoRoot, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', known.baseSha, baseSha]);
  if (advance.exitCode !== 0) return false; // The older base is gone, for example after a force-push.
  const evidence = new Set(known.conflictPaths);
  const touched = records(advance.stdout);
  if (touched.some((file) => evidence.has(file) || path.posix.basename(file) === '.gitattributes')) return false;
  const oldMergeBases = await findMergeBases(repoRoot, known.baseSha, known.branchSha);
  if (oldMergeBases.join() !== mergeBases.join()) return false;
  if (!known.baseOrigins) return true;
  // Only structural conflicts need a fresh rename check. No file contents are merged here.
  const changes = await changesSince(repoRoot, mergeBases[0], baseSha);
  return known.baseOrigins.every((origin, i) => origin === baseOrigin(changes, known.conflictPaths[i]));
}

/** One side's version of a file, compared with the merge base. */
interface Change {
  /** Where the file is now. */
  path: string;
  mode: string;
  oid: string;
  /** The version in the merge base, unless the file was added. */
  origin?: { path: string; mode: string; oid: string };
  /** For the new name of a renamed file: the old name, under which the rename itself is listed. */
  renamedFrom?: string;
}

const DELETED = '000000';

function baseOrigin(changes: Map<string, Change>, file: string): string {
  const change = changes.get(file);
  // An addition or deletion can become a rename when another path changes.
  if (change?.mode === DELETED) return '';
  return change?.renamedFrom ?? change?.origin?.path ?? '';
}

/** Up to four paths, as named in the base, on which merging the branch would conflict. */
async function findConflicts(repoRoot: string, mergeBase: string, baseSha: string, branchSha: string) {
  const [ours, theirs] = await Promise.all([
    changesSince(repoRoot, mergeBase, baseSha),
    changesSince(repoRoot, mergeBase, branchSha),
  ]);
  const conflicts: string[] = [];
  const mergeable: Array<{ our: Change; their: Change }> = [];
  for (const [name, our] of ours) {
    const their = theirs.get(name);
    if (!their) continue;
    const verdict = compareChanges(our, their);
    if (verdict === 'conflict') conflicts.push(our.path);
    if (verdict === 'merge') mergeable.push({ our, their });
  }

  const tested = mergeable.slice(0, MAX_MERGED_FILES);
  if (conflicts.length < MAX_CONFLICT_PATHS && tested.length > 0) {
    const drivers = await mergeDrivers(repoRoot, baseSha, tested.map(({ our }) => our.path));
    for (const { our, their } of tested) {
      if (conflicts.length >= MAX_CONFLICT_PATHS) break;
      if (await contentsConflict(repoRoot, our, their, drivers.get(our.path))) conflicts.push(our.path);
    }
  }
  const conflictPaths = [...new Set(conflicts)].slice(0, MAX_CONFLICT_PATHS);
  const origins = conflictPaths.map((file) => baseOrigin(ours, file));
  const baseOrigins = origins.some((origin, i) => origin !== conflictPaths[i]) ? origins : undefined;
  return { conflictPaths, baseOrigins };
}

/** Settles whatever can be settled without looking inside the files. */
function compareChanges(our: Change, their: Change): 'clean' | 'conflict' | 'merge' {
  // Both sides renamed the same file to this name; it is compared under its old name.
  if (our.renamedFrom !== undefined && our.renamedFrom === their.renamedFrom) return 'clean';
  const origin = our.origin;
  const movedApart = our.path !== their.path && our.path !== origin?.path && their.path !== origin?.path;
  if (movedApart) return 'conflict';
  if (our.oid === their.oid) return 'clean';
  if (our.mode === DELETED || their.mode === DELETED) return 'conflict';
  if (origin && (our.oid === origin.oid || their.oid === origin.oid)) return 'clean';
  const allRegular = [our.mode, their.mode, origin?.mode ?? '100644'].every((mode) => mode.startsWith('100'));
  return allRegular ? 'merge' : 'conflict'; // Symlinks and submodules have no contents to merge.
}

/** Merges three blobs in memory. The order is ours, ancestor, theirs, as `git merge-file` expects it. */
async function contentsConflict(repoRoot: string, our: Change, their: Change, driver = 'unspecified'): Promise<boolean> {
  if (driver === 'unset' || driver === 'binary') return true;
  const ancestor = our.origin?.oid ?? '0'.repeat(our.oid.length); // The null id reads as an empty file.
  const union = driver === 'union' ? ['--union'] : [];
  const { exitCode } = await git(repoRoot, ['merge-file', '-p', ...union, '--object-id', our.oid, ancestor, their.oid]);
  return exitCode > 0;
}

/** The `merge` attribute of each file, as set by the base's own .gitattributes. */
async function mergeDrivers(repoRoot: string, baseSha: string, files: string[]): Promise<Map<string, string>> {
  const output = await gitOutput(repoRoot, ['check-attr', '-z', `--source=${baseSha}`, 'merge', '--', ...files]);
  const drivers = new Map<string, string>();
  const fields = output.split('\0');
  for (let i = 0; i + 2 < fields.length; i += 3) drivers.set(fields[i], fields[i + 2]);
  return drivers;
}

/** Everything that changed between two commits, by its name in the older one, or its own if it is new. */
async function changesSince(repoRoot: string, from: string, to: string): Promise<Map<string, Change>> {
  const fields = records(await gitOutput(repoRoot, ['diff-tree', '-r', '-z', '--raw', '--find-renames', from, to]));
  const changes = new Map<string, Change>();
  for (let i = 0; i < fields.length; ) {
    const [oldMode, mode, oldOid, oid, status] = fields[i++].slice(1).split(' ');
    const name = fields[i++];
    const renamed = status.startsWith('R');
    const current = renamed ? fields[i++] : name;
    const origin = status === 'A' ? undefined : { path: name, mode: oldMode, oid: oldOid };
    changes.set(name, { path: current, mode, oid, origin });
    if (renamed) changes.set(current, { path: current, mode, oid, renamedFrom: name });
  }
  return changes;
}

async function haveSameContent(repoRoot: string, a: string, b: string): Promise<boolean> {
  const { exitCode, stderr } = await git(repoRoot, ['diff-tree', '--quiet', a, b]);
  if (exitCode > 1) throw new Error(`git diff-tree failed: ${stderr.trim()}`);
  return exitCode === 0;
}

async function findMergeBases(repoRoot: string, a: string, b: string): Promise<string[]> {
  const { exitCode, stdout, stderr } = await git(repoRoot, ['merge-base', '--all', a, b]);
  if (exitCode > 1) throw new Error(`git merge-base failed: ${stderr.trim()}`);
  return stdout.split('\n').filter((line) => line !== '');
}

async function resolveCommit(repoRoot: string, ref: string): Promise<string> {
  const { exitCode, stdout, stderr } = await git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  if (exitCode !== 0) throw new Error(`Cannot resolve ${ref} to a commit in ${repoRoot}: ${stderr.trim()}`);
  return stdout.trim();
}

// ---------------------------------------------------------------------------------------------------
// Running git

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs git and reports how it exited. Rejects only when it could not run to completion. */
function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: gitEnv(), maxBuffer: Infinity, timeout: GIT_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(new Error(`git ${args.join(' ')} did not finish in ${cwd}: ${error.message}`));
      else resolve({ exitCode: Number(error?.code ?? 0), stdout, stderr });
    });
  });
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await git(cwd, args);
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  return stdout;
}

/**
 * Our environment without the variables that would point git elsewhere, as set inside a git hook.
 * Messages stay in English because some are matched above, and partial clones may not download
 * missing objects, because a check has to leave the object store as it found it.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const keep = /^GIT_(?:CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|EXEC_PATH|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/;
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') || keep.test(name));
  return {
    ...Object.fromEntries(inherited),
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
  };
}

function records(output: string): string[] {
  return output.split('\0').filter((record) => record !== '');
}
