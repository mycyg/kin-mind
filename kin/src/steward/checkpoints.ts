/**
 * Zero-intrusion working-tree checkpoints for Git worktrees.
 *
 * Every worktree gets a private "shadow" git directory that borrows the real repository's objects
 * through `objects/info/alternates` and keeps its own index. Staging, tree writing and checkouts all
 * run against the shadow, so the real index, HEAD, refs and stash are never written. Only repository
 * discovery runs outside the shadow.
 *
 * A checkpoint holds every tracked file present on disk plus every untracked, non-ignored file up to
 * `BIG_FILE`. Anything else (ignored, oversized or unreadable files, submodules, nested repositories)
 * is invisible to checkpoints, and `restore` never overwrites or deletes it.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Untracked files larger than this are left out of checkpoints. */
export const BIG_FILE = 8 * 1024 * 1024;
/** Worktrees with more untracked files than this are not checkpointed at all. */
export const MAX_UNTRACKED = 20_000;
/** How many checkpoints the log keeps per worktree. */
export const KEEP = 200;
/** How long the log keeps a checkpoint. */
export const KEEP_MS = 30 * 24 * 3600_000;
/** Snapshots requested this soon after the previous one return the previous one. */
export const COALESCE_MS = 1_500;
/** Every git process is killed after this long. */
export const GIT_TIMEOUT_MS = 30_000;

export interface Checkpoint {
  at: number;
  tree: string;
  label?: string;
}

/**
 * What changed between a checkpoint and a later state of the worktree: insertions are lines added
 * since the checkpoint. For a restore, these are the changes being undone.
 */
export interface CheckpointChanges {
  files: number;
  insertions: number;
  deletions: number;
  paths: string[];
  patch?: string;
}

interface Repo {
  /** Real path of the worktree. */
  root: string;
  /** This worktree's own git directory, which holds its index. */
  gitDir: string;
  /** The directory shared by all linked worktrees, which holds objects and config. */
  commonDir: string;
  objectFormat: string;
  shadow: string;
}

/** Pending work per shadow directory, shared by every `ShadowCheckpoints` in this process. */
const queues = new Map<string, Promise<unknown>>();

export class ShadowCheckpoints {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly coalesceMs: number;
  /** The last checkpoint per shadow that still describes the worktree well enough to be reused. */
  private readonly recent = new Map<string, Checkpoint>();

  constructor(dir: string, opts: { now?: () => number; coalesceMs?: number } = {}) {
    this.dir = path.resolve(dir);
    this.now = opts.now ?? Date.now;
    this.coalesceMs = opts.coalesceMs ?? COALESCE_MS;
  }

  /** Records the working tree. Null when `cwd` is not in a git worktree or has too many untracked files. */
  async snapshot(cwd: string, label?: string, fresh = false): Promise<Checkpoint | null> {
    const requestedAt = this.now();
    const repo = await this.locate(cwd);
    if (!repo) return null;
    return exclusive(repo.shadow, async () => {
      const last = this.recent.get(repo.shadow);
      if (!fresh && last && Math.abs(requestedAt - last.at) < this.coalesceMs) return { ...last };
      await openShadow(repo);
      const checkpoint = await this.record(repo, label);
      if (checkpoint) this.recent.set(repo.shadow, { ...checkpoint });
      return checkpoint;
    });
  }

  /** The recorded checkpoints, oldest first. */
  async list(cwd: string): Promise<Checkpoint[]> {
    const repo = await this.locate(cwd);
    if (!repo) return [];
    return exclusive(repo.shadow, async () => (await readLog(repo.shadow)).entries);
  }

  /** What changed since `tree`. Null when the worktree cannot be checkpointed or `tree` is unknown. */
  async changes(cwd: string, tree: string, preview = false): Promise<CheckpointChanges | null> {
    const repo = await this.locate(cwd);
    if (!repo) return null;
    return exclusive(repo.shadow, async () => {
      await openShadow(repo);
      if (!(await hasTree(repo, tree))) return null;
      const current = await this.writeTree(repo);
      if (current === null) return null;
      const { counts, exposed } = await compare(repo, tree, current);
      const result = summarize(counts, exposed);
      if (preview && result.files && !exposed.size) {
        const patch = await shadowGit(repo, ['diff-tree', '-r', '-p', '--no-ext-diff', '--no-textconv', '--no-renames', tree, current]);
        result.patch = toText(patch.slice(0, 64_000)) + (patch.length > 64_000 ? '\n…' : '');
      }
      return result;
    });
  }

  /**
   * Puts the working tree back to `tree`. The state being replaced is recorded first and returned as
   * `before`, so `restore(cwd, before.tree)` undoes this. Throws before touching any file if that
   * state cannot be recorded or if `tree` cannot be read back in full.
   *
   * Checkpoints cannot tell an ignored file from an absent one. So when undoing also brings back the
   * ignore rules that hide a file which the restore had recreated, that file stays on disk.
   */
  async restore(cwd: string, tree: string): Promise<{ changes: CheckpointChanges; before: Checkpoint }> {
    const repo = await this.locate(cwd);
    if (!repo) throw new Error(`Cannot restore: ${cwd} is not inside a git worktree`);
    return exclusive(repo.shadow, async () => {
      await openShadow(repo);
      if (!(await hasTree(repo, tree))) throw new Error(`Cannot restore: unknown checkpoint tree ${tree}`);
      const before = await this.record(repo, 'before restore');
      if (!before) {
        throw new Error(`Cannot restore: ${repo.root} has more than ${MAX_UNTRACKED} untracked files, so it could not be undone`);
      }
      const comparison = await compare(repo, tree, before.tree);
      const { counts, exposed } = comparison;
      const target = exposed.size > 0 ? await treeWithout(repo, tree, exposed) : tree;
      this.recent.delete(repo.shadow);
      const hidden = await this.applyIgnoreRules(repo, target, comparison);
      if (hidden.size > 0) await shadowGit(repo, ['update-index', '-z', '--force-remove', '--stdin'], hidden);
      await shadowGit(repo, ['read-tree', '--reset', '-u', target]);
      return { changes: summarize(counts, new Set([...exposed, ...hidden])), before };
    });
  }

  /** Erases everything stored for a worktree, which may itself already be gone. */
  async purgeRepo(cwd: string, exactRoot = false): Promise<boolean> {
    const exact = this.shadowOf(exactRoot ? path.resolve(cwd) : await canonicalPath(cwd));
    const shadow = exactRoot || (await lstat(exact)) ? exact : (await this.locate(cwd))?.shadow;
    if (!shadow) return false;
    return exclusive(shadow, async () => {
      this.recent.delete(shadow);
      if (!(await lstat(shadow))) return false;
      await fs.rm(shadow, { recursive: true, force: true });
      return true;
    });
  }

  private shadowOf(root: string): string {
    return path.join(this.dir, createHash('sha256').update(root).digest('hex').slice(0, 16));
  }

  private async locate(cwd: string): Promise<Repo | null> {
    const fields = ['--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--show-object-format'];
    const resolve = async (...args: string[]) =>
      toText(await git(['rev-parse', '--path-format=absolute', ...args], cwd)).slice(0, -1);
    let values: string[];
    try {
      values = (await resolve(...fields)).split('\n');
      // rev-parse prints paths verbatim, even when a path itself spans lines.
      if (values.length > fields.length) values = await Promise.all(fields.map((field) => resolve(field)));
    } catch (error) {
      const refused = error instanceof GitError && error.exitCode !== null;
      if (refused || !(await lstat(cwd))) return null;
      throw error;
    }
    const [topLevel, gitDir, commonDir, objectFormat] = values;
    if (!topLevel || !gitDir || !commonDir || !objectFormat) return null;
    const root = await fs.realpath(topLevel);
    return { root, gitDir, commonDir, objectFormat, shadow: this.shadowOf(root) };
  }

  private async record(repo: Repo, label?: string): Promise<Checkpoint | null> {
    const at = this.now();
    const tree = await this.writeTree(repo);
    if (tree === null) return null;
    const checkpoint: Checkpoint = label === undefined ? { at, tree } : { at, tree, label };
    await appendLog(repo.shadow, checkpoint);
    return checkpoint;
  }

  /** Brings the shadow index in line with the disk and writes it out as a tree. */
  private async writeTree(repo: Repo): Promise<string | null> {
    // Read the current tracking flags from a private copy, including files just untracked by rm --cached.
    await seedIndex(repo);
    const [entries, others, dirty] = await Promise.all([
      shadowGit(repo, ['ls-files', '-z', '-v', '--stage']),
      shadowGit(repo, ['ls-files', '-z', '--others', '--exclude-standard']),
      shadowGit(repo, ['diff-files', '-z', '--name-only']),
    ]);
    const storage = `${toBytes(await this.storageWithin(repo))}/`;
    // A trailing slash marks a nested repository, which looks after its own files.
    const loose = new Set(records(others).filter((file) => !file.endsWith('/') && !file.startsWith(storage)));
    if (loose.size > MAX_UNTRACKED) return null;

    const suspects = new Set([...loose, ...records(dirty)]);
    const remove: string[] = [];
    for (const entry of records(entries)) {
      const file = entry.slice(entry.indexOf('\t') + 1);
      if (entry.startsWith(GITLINK, 2)) {
        remove.push(file);
        suspects.delete(file);
      } else if (!entry.startsWith('H ')) {
        // Rebuild conflicted, assume-unchanged and skip-worktree entries from disk.
        remove.push(file);
        suspects.add(file);
      }
    }

    const add: string[] = [];
    const disk = new Disk(repo.root);
    await eachLimit(suspects, async (file) => {
      if (await disk.isStorable(file, loose.has(file) ? BIG_FILE : Infinity)) add.push(file);
      else if (!loose.has(file)) remove.push(file);
    });

    if (remove.length > 0) await shadowGit(repo, ['update-index', '-z', '--force-remove', '--stdin'], remove);
    if (add.length > 0) await shadowGit(repo, ['update-index', '-z', '--add', '--remove', '--replace', '--stdin'], add);
    return (await shadowGit(repo, ['write-tree'])).trim();
  }

  /**
   * Puts the checkpoint's ignore files in place and returns the added files that they hide. Such files
   * may well have existed when the checkpoint was made, so their absence from it is no reason to
   * delete them.
   */
  private async applyIgnoreRules(repo: Repo, tree: string, { counts, added, exposed }: Comparison): Promise<Set<string>> {
    const foreign = added.filter(isIgnoreFile);
    const own = counts.map(({ file }) => file).filter((file) => isIgnoreFile(file) && !exposed.has(file) && !foreign.includes(file));
    let hidden = new Set<string>();
    // The checkpoint's own rules go first, since they may hide some of the ignore files that it lacks.
    for (const files of [own, foreign]) {
      const rules = new Set(files.filter((file) => !hidden.has(file)));
      if (rules.size === 0 || added.length === 0) continue;
      const options = ['--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'];
      await shadowGit(repo, ['--literal-pathspecs', 'restore', `--source=${tree}`, ...options], rules);
      // Check the new rules against the original tracking flags, not against the staged snapshot.
      const visible = await withTemporaryIndex(repo, async () => {
        await seedIndex(repo);
        return new Set(records(await shadowGit(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])));
      });
      hidden = new Set(added.filter((file) => !visible.has(file) && !rules.has(file)));
    }
    return hidden;
  }

  /** Our own storage relative to the worktree, so that a store kept inside it never records itself. */
  private async storageWithin(repo: Repo): Promise<string> {
    const storage = path.relative(repo.root, await canonicalPath(this.dir));
    return (storage || path.basename(repo.shadow)).split(path.sep).join('/');
  }
}

// ---------------------------------------------------------------------------------------------------
// Shadow repository

const GITLINK = '160000 ';

/** Creates the shadow, or repairs whatever is missing or out of date in an existing one. */
async function openShadow(repo: Repo): Promise<void> {
  const { shadow, commonDir } = repo;
  const objects = path.join(commonDir, 'objects');
  for (const dir of ['objects/info', 'refs', 'info']) {
    // Private, because checkpoints hold copies of files that were never meant to be shared.
    await fs.mkdir(path.join(shadow, dir), { recursive: true, mode: 0o700 });
  }
  const [attributes, exclude] = await Promise.all([
    readIfPresent(path.join(commonDir, 'info', 'attributes')),
    readIfPresent(path.join(commonDir, 'info', 'exclude')),
  ]);
  await Promise.all([
    writeIfChanged(path.join(shadow, 'HEAD'), 'ref: refs/heads/checkpoints\n'),
    writeIfChanged(path.join(shadow, 'objects', 'info', 'alternates'), `${objects.includes('\n') ? quote(objects) : objects}\n`),
    writeIfChanged(path.join(shadow, 'info', 'attributes'), attributes ?? ''),
    writeIfChanged(path.join(shadow, 'info', 'exclude'), exclude ?? ''),
    writeIfChanged(path.join(shadow, 'config'), shadowConfig(repo)),
  ]);
  const lock = await lstat(path.join(shadow, 'index.lock'));
  // No git process of ours outlives its timeout, so an older lock was left behind by a crash.
  if (lock && Date.now() - lock.mtimeMs > 2 * GIT_TIMEOUT_MS) await fs.rm(path.join(shadow, 'index.lock'), { force: true });
}

/** Inherits the repository's settings (line endings, filters, file modes), minus those that assume its own index. */
function shadowConfig(repo: Repo): string {
  return `[include]
	path = ${quote(path.join(repo.commonDir, 'config'))}
	path = ${quote(path.join(repo.gitDir, 'config.worktree'))}
[core]
	repositoryFormatVersion = 1
	bare = false
	splitIndex = false
	untrackedCache = false
	sparseCheckout = false
	safecrlf = false
[submodule]
	recurse = false
[extensions]
	objectFormat = ${repo.objectFormat}
`;
}

/** Starts the shadow index from the real one, which saves hashing every file that has not changed. */
async function seedIndex(repo: Repo): Promise<void> {
  const index = path.join(repo.shadow, 'index');
  await fs.rm(index, { force: true });
  for (const name of await fs.readdir(repo.gitDir)) {
    if (name.startsWith('sharedindex.')) await fs.copyFile(path.join(repo.gitDir, name), path.join(repo.shadow, name));
  }
  const source = path.join(repo.gitDir, 'index');
  const stats = await lstat(source);
  if (!stats) {
    await shadowGit(repo, ['read-tree', '--empty']);
    return;
  }
  await fs.copyFile(source, `${index}.seed`);
  // Git re-reads files that changed in the same second as the index was written. With a newer
  // timestamp on the copy it would trust their stale entries and miss the edits.
  const writtenAt = Math.floor(stats.mtimeMs / 1000);
  await fs.utimes(`${index}.seed`, writtenAt, writtenAt);
  await fs.rename(`${index}.seed`, index);
}

async function hasTree(repo: Repo, tree: string): Promise<boolean> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) return false;
  try {
    await shadowGit(repo, ['cat-file', '-e', `${tree}^{tree}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError && error.exitCode !== null) return false;
    throw error;
  }
}

interface LineCount {
  file: string;
  insertions: number;
  deletions: number;
}

interface Comparison {
  counts: LineCount[];
  /** Files that only the current tree has. */
  added: string[];
  /**
   * Files of the checkpoint whose place on disk is taken by something the current tree does not hold,
   * such as a version that has since become ignored or too big. Restoring them would destroy the only
   * copy of that, so they are left alone.
   */
  exposed: Set<string>;
}

/**
 * Compares a checkpoint with the current tree. The line counts make git read every differing blob, so
 * this also proves that a restore has all the content it needs before any file is touched.
 */
async function compare(repo: Repo, tree: string, current: string): Promise<Comparison> {
  const output = await shadowGit(repo, ['diff-tree', '-r', '-z', '--raw', '--numstat', '--no-renames', tree, current]);
  const counts: LineCount[] = [];
  const added: string[] = [];
  const missing: string[] = [];
  const fields = records(output).values();
  for (const field of fields) {
    if (field.startsWith(':')) {
      const file = fields.next().value ?? '';
      if (field.endsWith('A')) added.push(file);
      if (field.endsWith('D')) missing.push(file);
    } else {
      const [insertions = '', deletions = '', ...file] = field.split('\t');
      // Binary files report "-" for both counts.
      counts.push({ file: file.join('\t'), insertions: Number(insertions) || 0, deletions: Number(deletions) || 0 });
    }
  }

  const disk = new Disk(repo.root);
  const captured = new CapturedFiles(added, disk);
  const exposed = new Set<string>();
  await eachLimit(missing, async (file) => {
    if (await disk.wouldLose(file, captured)) exposed.add(file);
  });
  return { counts, added, exposed };
}

function isIgnoreFile(file: string): boolean {
  return path.posix.basename(file) === '.gitignore';
}

function summarize(counts: LineCount[], except: ReadonlySet<string>): CheckpointChanges {
  const changes: CheckpointChanges = { files: 0, insertions: 0, deletions: 0, paths: [] };
  for (const { file, insertions, deletions } of counts) {
    if (except.has(file)) continue;
    changes.files += 1;
    changes.insertions += insertions;
    changes.deletions += deletions;
    changes.paths.push(toText(file));
  }
  return changes;
}

/** Writes a copy of `tree` that lacks `files`, borrowing the shadow index to build it. */
async function treeWithout(repo: Repo, tree: string, files: Set<string>): Promise<string> {
  return withTemporaryIndex(repo, async () => {
    await shadowGit(repo, ['read-tree', tree]);
    await shadowGit(repo, ['update-index', '-z', '--force-remove', '--stdin'], files);
    return (await shadowGit(repo, ['write-tree'])).trim();
  });
}

async function withTemporaryIndex<T>(repo: Repo, task: () => Promise<T>): Promise<T> {
  const index = path.join(repo.shadow, 'index');
  await fs.rename(index, `${index}.parked`);
  try {
    return await task();
  } finally {
    await fs.rename(`${index}.parked`, index);
  }
}

// ---------------------------------------------------------------------------------------------------
// Checkpoint log

async function readLog(shadow: string): Promise<{ entries: Checkpoint[]; intact: boolean }> {
  const text = (await readIfPresent(path.join(shadow, 'log.jsonl')))?.toString('utf8') ?? '';
  const entries: Checkpoint[] = [];
  let intact = text === '' || text.endsWith('\n');
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      const { at, tree, label } = JSON.parse(line) as Checkpoint;
      if (typeof at !== 'number' || typeof tree !== 'string') throw new TypeError('not a checkpoint');
      entries.push(typeof label === 'string' ? { at, tree, label } : { at, tree });
    } catch {
      intact = false; // A crash cut this line short; the rest of the log is still good.
    }
  }
  return { entries, intact };
}

async function appendLog(shadow: string, checkpoint: Checkpoint): Promise<void> {
  const file = path.join(shadow, 'log.jsonl');
  const { entries, intact } = await readLog(shadow);
  const all = [...entries, checkpoint];
  const kept = all.filter((entry) => checkpoint.at - entry.at <= KEEP_MS).slice(-KEEP);
  if (intact && kept.length === all.length) {
    await fs.appendFile(file, `${JSON.stringify(checkpoint)}\n`, { mode: 0o600 });
  } else {
    await writeAtomically(file, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  }
}

// ---------------------------------------------------------------------------------------------------
// What is on disk

/** Cached look-ups in a worktree that never follow symbolic links, not even in parent directories. */
class Disk {
  private readonly seen = new Map<string, Promise<Stats | null>>();

  constructor(private readonly root: string) {}

  stat(file: string): Promise<Stats | null> {
    let stats = this.seen.get(file);
    if (!stats) {
      stats = lstat(this.absolute(file));
      this.seen.set(file, stats);
    }
    return stats;
  }

  /** Whether `file` can go into a checkpoint: a symlink, or a readable file of at most `limit` bytes. */
  async isStorable(file: string, limit: number): Promise<boolean> {
    try {
      const found = await this.find(file);
      if (found?.file !== file) return false;
      if (found.stats.isSymbolicLink()) return true;
      if (!found.stats.isFile() || found.stats.size > limit) return false;
      await fs.access(this.absolute(file), constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether writing `file` would destroy anything that is not in `captured`. */
  async wouldLose(file: string, captured: CapturedFiles): Promise<boolean> {
    try {
      const found = await this.find(file);
      if (!found) return false;
      return found.stats.isDirectory() ? await this.holdsOthers(file, captured) : !(await captured.has(found.file));
    } catch {
      return true; // Cannot tell, so assume the worst.
    }
  }

  /** The first thing on the way to `file` that is not a directory, or `file` itself. */
  private async find(file: string): Promise<{ file: string; stats: Stats } | null> {
    for (let end = file.indexOf('/'); ; end = file.indexOf('/', end + 1)) {
      const step = end === -1 ? file : file.slice(0, end);
      const stats = await this.stat(step);
      if (!stats) return null;
      if (end === -1 || !stats.isDirectory()) return { file: step, stats };
    }
  }

  private async holdsOthers(dir: string, captured: CapturedFiles): Promise<boolean> {
    for (const entry of await fs.readdir(this.absolute(dir), { withFileTypes: true, encoding: 'buffer' })) {
      const file = `${dir}/${entry.name.toString('latin1')}`;
      if (entry.isDirectory() ? await this.holdsOthers(file, captured) : !(await captured.has(file))) return true;
    }
    return false;
  }

  private absolute(file: string): Buffer {
    return Buffer.from(`${toBytes(this.root)}/${file}`, 'latin1');
  }
}

/** The files a tree holds, recognised on case-insensitive filesystems under any spelling of their name. */
class CapturedFiles {
  private readonly exact: Set<string>;
  private readonly folded: Map<string, string>;

  constructor(files: string[], private readonly disk: Disk) {
    this.exact = new Set(files);
    this.folded = new Map(files.map((file) => [fold(file), file]));
  }

  async has(file: string): Promise<boolean> {
    if (this.exact.has(file)) return true;
    const twin = this.folded.get(fold(file));
    if (twin === undefined) return false;
    const [a, b] = await Promise.all([this.disk.stat(file), this.disk.stat(twin)]);
    return a !== null && b !== null && a.ino === b.ino && a.dev === b.dev;
  }
}

function fold(file: string): string {
  return toText(file).normalize('NFC').toLowerCase();
}

// ---------------------------------------------------------------------------------------------------
// Running git

class GitError extends Error {
  /** `exitCode` is null when git did not finish by itself: it could not start, or it timed out. */
  constructor(args: string[], readonly exitCode: number | null, detail: string) {
    super(`git ${args[0]} failed (${exitCode === null ? 'did not finish' : `exit ${exitCode}`}): ${detail.trim()}`);
    this.name = 'GitError';
  }
}

/** Runs git in the shadow repository, with the real worktree as its working tree. */
function shadowGit(repo: Repo, args: string[], files: Iterable<string> = []): Promise<string> {
  return git(args, repo.root, {
    env: { GIT_DIR: repo.shadow, GIT_WORK_TREE: repo.root, GIT_INDEX_FILE: path.join(repo.shadow, 'index') },
    input: Array.from(files, (file) => `${file}\0`).join(''),
  });
}

/**
 * Runs git and returns its output as a latin1 string, one character per byte. File names on Linux are
 * arbitrary bytes, and decoding them as UTF-8 would lose the ones that are not valid text.
 */
function git(args: string[], cwd: string, opts: { env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        env: { ...inheritedEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', ...opts.env },
        encoding: 'latin1',
        maxBuffer: Infinity,
        timeout: GIT_TIMEOUT_MS,
      },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else reject(new GitError(args, typeof error.code === 'number' ? error.code : null, toText(stderr) || error.message));
      },
    );
    // Git may exit before reading everything; its exit code tells us what went wrong.
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '', 'latin1');
  });
}

/** Our environment without the variables that would point git elsewhere, as set inside a git hook. */
function inheritedEnv(): NodeJS.ProcessEnv {
  const keep = /^GIT_(?:CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|EXEC_PATH|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/;
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') || keep.test(name)));
}

function records(output: string): string[] {
  return output.split('\0').filter((record) => record !== '');
}

function toText(bytes: string): string {
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

function toBytes(text: string): string {
  return Buffer.from(text, 'utf8').toString('latin1');
}

/** Quotes a path for a git config value or an alternates file, which share these escapes. */
function quote(file: string): string {
  return `"${file.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
}

// ---------------------------------------------------------------------------------------------------
// Files and scheduling

/** Runs `task` once everything queued earlier under `key` has settled. */
async function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  queues.set(key, run);
  try {
    return await run;
  } finally {
    if (queues.get(key) === run) queues.delete(key);
  }
}

async function eachLimit<T>(items: Iterable<T>, visit: (item: T) => Promise<void>, limit = 32): Promise<void> {
  const queue = items[Symbol.iterator]();
  const worker = async (): Promise<void> => {
    for (let next = queue.next(); !next.done; next = queue.next()) await visit(next.value);
  };
  await Promise.all(Array.from({ length: limit }, worker));
}

/** Like `fs.lstat`, but null when nothing is there. */
async function lstat(file: string | Buffer): Promise<Stats | null> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readIfPresent(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function writeIfChanged(file: string, content: string | Buffer): Promise<void> {
  const wanted = Buffer.from(content);
  if (!(await readIfPresent(file))?.equals(wanted)) await writeAtomically(file, wanted);
}

async function writeAtomically(file: string, content: string | Buffer): Promise<void> {
  await fs.writeFile(`${file}.tmp`, content, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

/** Resolves symlinks like `fs.realpath`, but also for paths whose last parts no longer exist. */
async function canonicalPath(target: string): Promise<string> {
  const full = path.resolve(target);
  try {
    return await fs.realpath(full);
  } catch {
    const parent = path.dirname(full);
    return parent === full ? full : path.join(await canonicalPath(parent), path.basename(full));
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
