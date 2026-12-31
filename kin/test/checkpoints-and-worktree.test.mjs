import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'checkpoints-test-')));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const entries = ['checkpoints', 'worktree-hygiene'];
await build({
  entryPoints: entries.map(name => path.resolve(import.meta.dirname, '../src/steward', name + '.ts')),
  outdir: scratch, outExtension: { '.js': '.mjs' },
  platform: 'node', format: 'esm', bundle: true, packages: 'external',
});
const [
  { BIG_FILE, KEEP, KEEP_MS, MAX_UNTRACKED, ShadowCheckpoints },
  { BranchStatusCache, checkBranchStatus, gitRemoveWorktreeSafe, isWorktreeIdleEnough, sweepIdleWorktrees },
] = await Promise.all(entries.map(name => import(pathToFileURL(path.join(scratch, name + '.mjs')))));

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const testEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
// The modules have to cope with running inside a git hook, where these point at another repository.
process.env.GIT_DIR = '/nonexistent/hook-repo/.git';
process.env.GIT_INDEX_FILE = '/nonexistent/hook-repo/.git/index';
process.env.GIT_WORK_TREE = '/nonexistent/hook-repo';

// Asynchronous, so that tests which run concurrently do not hold each other up.
const run = promisify(execFile);
const git = async (cwd, ...args) => (await run('git', args, { cwd, env: testEnv })).stdout;
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const exists = (...parts) => fs.existsSync(path.join(...parts));

function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

async function commit(root, files, message = 'change') {
  write(root, files);
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', message);
  return (await git(root, 'rev-parse', 'HEAD')).trim();
}

async function makeRepo(files = { 'a.txt': 'one\ntwo\nthree\n' }) {
  const home = fs.mkdtempSync(path.join(scratch, 'case-'));
  const root = path.join(home, 'repo');
  await git(home, 'init', '-q', '-b', 'main', root);
  if (Object.keys(files).length > 0) await commit(root, files, 'initial');
  const store = path.join(home, 'store');
  return { home, root, store, checkpoints: new ShadowCheckpoints(store, { coalesceMs: 0 }) };
}

const sha1 = (file) => createHash('sha1').update(fs.readFileSync(file)).digest('hex');
const shadowOf = (store, root) => path.join(store, createHash('sha256').update(root).digest('hex').slice(0, 16));

function listFiles(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

/** Everything in the worktree except .git, as a comparable value. */
function worktree(root) {
  return Object.fromEntries(
    listFiles(root)
      .filter((name) => name !== '.git' && !name.startsWith('.git/'))
      .map((name) => {
        const file = path.join(root, name);
        const stats = fs.lstatSync(file);
        if (stats.isSymbolicLink()) return [name, `-> ${fs.readlinkSync(file)}`];
        const content = stats.size > 1000 ? `${stats.size} bytes, ${sha1(file)}` : fs.readFileSync(file, 'latin1');
        return [name, `${stats.mode & 0o100 ? 'x' : '-'} ${content}`];
      }),
  );
}

/** Everything in .git by content, so that any write to the repository shows up. */
function gitDirContents(root) {
  const dir = path.join(root, '.git');
  return Object.fromEntries(listFiles(dir).map((name) => [name, sha1(path.join(dir, name))]));
}

describe('ShadowCheckpoints', { concurrency: true }, () => {
  test('restore, undo and undo of the undo leave the real index, HEAD, refs and stash untouched', async () => {
    const { root, checkpoints } = await makeRepo({ 'a.txt': 'one\ntwo\nthree\n', 'dir/b.txt': 'b\n', 'gone.txt': 'gone\n', 'run.sh': '#!/bin/sh\n' });
    write(root, { 'a.txt': 'stashed\n' });
    await git(root, 'stash', 'push', '-q', '-m', 'keep me');
    write(root, { 'a.txt': 'one\nstaged\nthree\n', 'new-staged.txt': 'staged\n' });
    await git(root, 'add', 'a.txt', 'new-staged.txt');
    write(root, { 'a.txt': 'one\nstaged\nthree\nunstaged\n', 'untracked ünï.txt': 'untracked\n' });
    fs.symlinkSync('a.txt', path.join(root, 'link'));

    const observe = async () => ({
      cached: await git(root, 'diff', '--cached'),
      head: await git(root, 'rev-parse', 'HEAD') + await git(root, 'symbolic-ref', 'HEAD'),
      stash: await git(root, 'stash', 'list'),
      raw: gitDirContents(root),
    });
    const real = await observe();
    assert.match(real.cached, /\+staged/);
    assert.match(real.stash, /keep me/);

    const first = worktree(root);
    const one = await checkpoints.snapshot(root, 'first');
    assert.equal(one.label, 'first');

    write(root, { 'a.txt': 'rewritten\n', 'later/new.txt': 'new\n' });
    fs.rmSync(path.join(root, 'gone.txt'));
    fs.rmSync(path.join(root, 'dir'), { recursive: true });
    write(root, { dir: 'a file where a directory was\n' });
    fs.rmSync(path.join(root, 'link'));
    fs.chmodSync(path.join(root, 'run.sh'), 0o755);
    const second = worktree(root);

    const undo = await checkpoints.restore(root, one.tree);
    assert.deepEqual(worktree(root), first);
    assert.equal(exists(root, 'later'), false);
    assert.deepEqual(undo.changes.paths.toSorted(), ['a.txt', 'dir', 'dir/b.txt', 'gone.txt', 'later/new.txt', 'link', 'run.sh']);

    const redo = await checkpoints.restore(root, undo.before.tree);
    assert.deepEqual(worktree(root), second);

    await checkpoints.restore(root, redo.before.tree);
    assert.deepEqual(worktree(root), first);

    assert.deepEqual(await observe(), real);
    assert.equal((await checkpoints.list(root)).length, 4);
  });

  test('ignored files and files over BIG_FILE survive a restore and stay out of checkpoints', async () => {
    const { root, store, checkpoints } = await makeRepo({ '.gitignore': '*.log\n/build/\n', 'a.txt': 'a\n' });
    const big = Buffer.alloc(BIG_FILE + 1, 'x');
    write(root, { 'debug.log': 'log 1', 'build/out.js': 'out 1', 'big.bin': big, 'limit.bin': big.subarray(1), 'small.txt': 's' });
    await git(root, 'config', 'core.excludesFile', path.join(root, '..', 'global-ignore'));
    write(path.dirname(root), { 'global-ignore': 'secret\n' });
    write(root, { secret: 'hidden by core.excludesFile', '.git/info/exclude': 'private\n', private: 'hidden by info/exclude' });

    const { tree } = await checkpoints.snapshot(root);
    const shadow = shadowOf(store, root);
    const held = await git(root, `--git-dir=${shadow}`, 'ls-tree', '-r', '--name-only', tree);
    assert.deepEqual(held.trim().split('\n'), ['.gitignore', 'a.txt', 'limit.bin', 'small.txt']);

    write(root, { 'debug.log': 'log 2', 'build/out.js': 'out 2', 'a.txt': 'changed\n' });
    const { changes } = await checkpoints.restore(root, tree);
    assert.deepEqual(changes.paths, ['a.txt']);
    assert.equal(read(root, 'a.txt'), 'a\n');
    assert.equal(read(root, 'debug.log'), 'log 2');
    assert.equal(read(root, 'build/out.js'), 'out 2');
    assert.equal(read(root, 'secret'), 'hidden by core.excludesFile');
    assert.equal(read(root, 'private'), 'hidden by info/exclude');
    assert.ok(fs.readFileSync(path.join(root, 'big.bin')).equals(big));
  });

  test('restore never destroys content that the "before" checkpoint could not hold', async () => {
    const { root, checkpoints } = await makeRepo();
    write(root, { 'grows.db': 'small', 'config.env': 'v1', 'cache/x': 'x', slot: 'a file\n', 'plain.txt': 'v1\n' });
    const { tree } = await checkpoints.snapshot(root);

    const grown = Buffer.alloc(BIG_FILE + 1, 'g');
    fs.rmSync(path.join(root, 'slot'));
    write(root, {
      'grows.db': grown, // now too big
      '.gitignore': 'config.env\ncache/\n*.ign\n', // now ignored
      'config.env': 'v2 - only copy',
      'cache/x': 'x2 - only copy',
      'slot/captured.txt': 'captured\n', // a directory where the checkpoint has a file
      'slot/only-copy.ign': 'ignored',
      'plain.txt': 'v2\n',
    });
    const beforeRestore = worktree(root);
    assert.deepEqual((await checkpoints.changes(root, tree)).paths, ['.gitignore', 'plain.txt', 'slot/captured.txt']);

    const { before } = await checkpoints.restore(root, tree);
    assert.equal(read(root, 'plain.txt'), 'v1\n');
    assert.equal(read(root, 'config.env'), 'v2 - only copy');
    assert.equal(read(root, 'cache/x'), 'x2 - only copy');
    assert.equal(read(root, 'slot/only-copy.ign'), 'ignored');
    assert.ok(fs.readFileSync(path.join(root, 'grows.db')).equals(grown));

    await checkpoints.restore(root, before.tree);
    assert.deepEqual(worktree(root), beforeRestore);
  });

  test('undoing a restore leaves alone what the returning ignore rules hide', async () => {
    const { root, checkpoints } = await makeRepo();
    const { tree } = await checkpoints.snapshot(root);
    write(root, { '.gitignore': '.env\n/data/\n', '.env': 'secret', 'data/.gitignore': 'tmp\n', 'data/db': 'rows' });
    const ignored = worktree(root);
    const { before, changes } = await checkpoints.restore(root, tree);
    assert.deepEqual(changes.paths, ['.gitignore']);
    // Without .gitignore these are now plain untracked files, which the next checkpoint does record.
    const undone = await checkpoints.restore(root, before.tree);
    assert.deepEqual(undone.changes.paths, ['.gitignore']);
    assert.deepEqual(worktree(root), ignored);
  });

  test('big files that git tracks are captured like any other', async () => {
    const { root, checkpoints } = await makeRepo({ 'asset.bin': Buffer.alloc(BIG_FILE + 10, 'a') });
    write(root, { 'asset.bin': Buffer.alloc(BIG_FILE + 10, 'b') });
    const { tree } = await checkpoints.snapshot(root);
    write(root, { 'asset.bin': 'truncated' });
    await checkpoints.restore(root, tree);
    assert.equal(fs.readFileSync(path.join(root, 'asset.bin')).equals(Buffer.alloc(BIG_FILE + 10, 'b')), true);
  });

  test('a large file stops participating as soon as it becomes untracked', async () => {
    const { root, checkpoints } = await makeRepo();
    const original = await checkpoints.snapshot(root);
    const big = Buffer.alloc(BIG_FILE + 1);
    write(root, { 'asset.bin': big });
    await git(root, 'add', 'asset.bin');
    assert.notEqual((await checkpoints.snapshot(root)).tree, original.tree);
    await git(root, 'rm', '--cached', 'asset.bin');
    const { before } = await checkpoints.restore(root, original.tree);
    assert.equal(before.tree, original.tree);
    assert.deepEqual(fs.readFileSync(path.join(root, 'asset.bin')), big);
  });

  test('sees edits made in the same second as the index it starts from', async () => {
    for (let i = 0; i < 5; i++) {
      const { root, checkpoints } = await makeRepo({ 'a.txt': 'before' });
      write(root, { 'a.txt': 'edited' }); // same size, same second
      const { tree } = await checkpoints.snapshot(root);
      write(root, { 'a.txt': 'something else' });
      await checkpoints.restore(root, tree);
      assert.equal(read(root, 'a.txt'), 'edited');
    }
  });

  test('captures tracked files that are ignored, assume-unchanged or skip-worktree', async () => {
    const { root, checkpoints } = await makeRepo({ 'assumed.txt': '1\n', 'skipped.txt': '1\n' });
    await checkpoints.snapshot(root);
    write(root, { '.gitignore': 'forced.txt\n', 'forced.txt': '1\n' });
    await git(root, 'add', '-f', 'forced.txt');
    await git(root, 'update-index', '--assume-unchanged', 'assumed.txt');
    await git(root, 'update-index', '--skip-worktree', 'skipped.txt');
    const files = ['assumed.txt', 'skipped.txt', 'forced.txt'];
    // Both an existing store and a new one must see the local edits.
    for (const store of [checkpoints, new ShadowCheckpoints(path.join(root, '..', 'other-store'), { coalesceMs: 0 })]) {
      write(root, Object.fromEntries(files.map((file) => [file, 'local\n'])));
      const { tree } = await store.snapshot(root);
      write(root, Object.fromEntries(files.map((file) => [file, 'lost\n'])));
      await store.restore(root, tree);
      for (const file of files) assert.equal(read(root, file), 'local\n', file);
    }
  });

  test('borrows objects from the repository and writes nothing for a clean worktree', async () => {
    const { root, store, checkpoints } = await makeRepo({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
    const { tree } = await checkpoints.snapshot(root);
    const shadow = shadowOf(store, root);
    assert.equal(tree, (await git(root, 'rev-parse', 'HEAD^{tree}')).trim());
    assert.deepEqual(listFiles(path.join(shadow, 'objects')), ['info/alternates']);
    assert.equal(read(shadow, 'objects/info/alternates'), `${root}/.git/objects\n`);
    assert.ok(exists(shadow, 'index'));
  });

  test('quotes alternates only when the object directory contains a newline', async () => {
    const { home, root, store, checkpoints } = await makeRepo();
    const renamed = path.join(home, 'two\nlines');
    fs.renameSync(root, renamed);
    const { tree } = await checkpoints.snapshot(renamed);
    const shadow = shadowOf(store, renamed);
    assert.equal(read(shadow, 'objects/info/alternates'), `${JSON.stringify(renamed + '/.git/objects')}\n`);
    assert.equal(await git(renamed, `--git-dir=${shadow}`, 'show', `${tree}:a.txt`), read(renamed, 'a.txt'));
  });

  test('keeps linked worktrees apart and accepts any directory inside them', async () => {
    const { home, root, store, checkpoints } = await makeRepo({ 'sub/a.txt': 'main\n' });
    const linked = path.join(home, 'linked');
    await git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
    write(linked, { 'sub/a.txt': 'side\n' });
    const { tree } = await checkpoints.snapshot(path.join(linked, 'sub'));
    assert.ok(exists(shadowOf(store, linked), 'log.jsonl'));
    assert.equal(exists(shadowOf(store, root)), false);
    write(linked, { 'sub/a.txt': 'broken\n' });
    await checkpoints.restore(linked, tree);
    assert.equal(read(linked, 'sub/a.txt'), 'side\n');
    assert.equal(read(root, 'sub/a.txt'), 'main\n');
  });

  test('works before the first commit, and down to an empty worktree', async () => {
    const { root, checkpoints } = await makeRepo({});
    const empty = await checkpoints.snapshot(root);
    write(root, { 'a.txt': 'a\n' });
    const { before } = await checkpoints.restore(root, empty.tree);
    assert.deepEqual(worktree(root), {});
    await checkpoints.restore(root, before.tree);
    assert.equal(read(root, 'a.txt'), 'a\n');
  });

  test('coalesces quick snapshots, but never the one that protects a restore', async () => {
    const { root, store } = await makeRepo({ 'a.txt': '0\n' });
    let time = 1_000_000;
    const checkpoints = new ShadowCheckpoints(store, { now: () => time, coalesceMs: 1_500 });
    const first = await checkpoints.snapshot(root, 'first');
    write(root, { 'a.txt': '1\n' });
    time += 1_499;
    assert.deepEqual(await checkpoints.snapshot(root, 'second'), first);

    const { before } = await checkpoints.restore(root, first.tree);
    assert.notEqual(before.tree, first.tree);
    write(root, { 'a.txt': '2\n' });
    const afterRestore = await checkpoints.snapshot(root);
    assert.ok(![first.tree, before.tree].includes(afterRestore.tree));

    time += 1_500;
    assert.notEqual((await checkpoints.snapshot(root)).at, afterRestore.at);
    assert.deepEqual((await checkpoints.list(root)).map(({ label }) => label), ['first', 'before restore', undefined, undefined]);
  });

  test('trims the log by count and age, and survives a line cut short by a crash', async () => {
    const { root, store } = await makeRepo();
    let time = KEEP_MS * 2;
    const checkpoints = new ShadowCheckpoints(store, { now: () => time, coalesceMs: 0 });
    const { tree } = await checkpoints.snapshot(root, 'seed');
    const log = path.join(shadowOf(store, root), 'log.jsonl');
    const line = (at) => `${JSON.stringify({ at, tree })}\n`;

    fs.writeFileSync(log, line(time - KEEP_MS - 1) + line(time - KEEP_MS) + '{"at":12,"tr');
    await checkpoints.snapshot(root, 'after crash');
    assert.deepEqual((await checkpoints.list(root)).map(({ at }) => at), [time - KEEP_MS, time]);

    fs.writeFileSync(log, Array.from({ length: KEEP }, (_, i) => line(time - KEEP + i)).join(''));
    await checkpoints.snapshot(root, 'newest');
    const entries = await checkpoints.list(root);
    assert.equal(entries.length, KEEP);
    assert.equal(entries[0].at, time - KEEP + 1);
    assert.equal(entries.at(-1).label, 'newest');
  });

  test('reports changes since a checkpoint without recording one', async () => {
    const { root, checkpoints } = await makeRepo({ 'a.txt': '1\n2\n3\n', 'b.txt': 'b\n' });
    const { tree } = await checkpoints.snapshot(root);
    write(root, { 'a.txt': '1\ntwo\n3\n4\n', 'image.bin': Buffer.from([0, 1, 2]) });
    fs.rmSync(path.join(root, 'b.txt'));
    assert.deepEqual(await checkpoints.changes(root, tree), { files: 3, insertions: 2, deletions: 2, paths: ['a.txt', 'b.txt', 'image.bin'] });
    assert.equal((await checkpoints.list(root)).length, 1);
    assert.equal(await checkpoints.changes(root, 'f'.repeat(40)), null);
    assert.equal(await checkpoints.changes(root, '--help'), null);
  });

  test('refuses a restore it cannot complete or undo, before touching any file', async () => {
    const { root, checkpoints } = await makeRepo();
    write(root, { 'a.txt': 'staged then forgotten\n' });
    await git(root, 'add', 'a.txt');
    const blob = (await git(root, 'rev-parse', ':a.txt')).trim();
    const { tree } = await checkpoints.snapshot(root);
    write(root, { 'a.txt': 'current\n', 'b.txt': 'current\n' });
    await git(root, 'add', 'a.txt');
    fs.rmSync(path.join(root, '.git/objects', blob.slice(0, 2), blob.slice(2))); // as `git gc` eventually would
    const current = worktree(root);
    await assert.rejects(checkpoints.restore(root, tree), /diff-tree/);
    await assert.rejects(checkpoints.restore(root, 'f'.repeat(40)), /unknown checkpoint/);
    await assert.rejects(checkpoints.restore(path.dirname(root), tree), /not inside a git worktree/);
    assert.deepEqual(worktree(root), current);
  });

  test('returns null outside git and for too many untracked files, and then refuses to restore', async () => {
    const { home, root, checkpoints } = await makeRepo();
    assert.equal(await checkpoints.snapshot(home), null);
    assert.equal(await checkpoints.snapshot(path.join(home, 'missing')), null);
    assert.deepEqual(await checkpoints.list(home), []);
    const { tree } = await checkpoints.snapshot(root);
    fs.mkdirSync(path.join(root, 'many'));
    for (let i = 0; i <= MAX_UNTRACKED; i++) fs.writeFileSync(path.join(root, 'many', `${i}`), '');
    assert.equal(await checkpoints.snapshot(root), null);
    assert.equal(await checkpoints.changes(root, tree), null);
    await assert.rejects(checkpoints.restore(root, tree), /untracked files/);
    assert.ok(exists(root, 'many', `${MAX_UNTRACKED}`));
  });

  test('serializes concurrent work on one worktree, across instances', async () => {
    const { root, store, checkpoints } = await makeRepo();
    const other = new ShadowCheckpoints(store, { coalesceMs: 0 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => {
        write(root, { [`file-${i}.txt`]: `${i}\n` });
        return (i % 2 ? checkpoints : other).snapshot(root, `${i}`);
      }),
    );
    assert.ok(results.every(Boolean));
    assert.equal((await checkpoints.list(root)).length, 12);
  });

  test('recovers from a damaged shadow index and a lock left by a crash', async () => {
    const { root, store, checkpoints } = await makeRepo();
    await checkpoints.snapshot(root);
    const index = path.join(shadowOf(store, root), 'index');
    fs.writeFileSync(index, 'garbage');
    fs.writeFileSync(`${index}.lock`, '');
    fs.utimesSync(`${index}.lock`, 1, 1);
    write(root, { 'a.txt': 'new\n' });
    const { tree } = await checkpoints.snapshot(root);
    write(root, { 'a.txt': 'newer\n' });
    await checkpoints.restore(root, tree);
    assert.equal(read(root, 'a.txt'), 'new\n');
  });

  test('never records its own storage when that is kept inside the worktree', async () => {
    const { root } = await makeRepo();
    const checkpoints = new ShadowCheckpoints(path.join(root, '.steward'), { coalesceMs: 0 });
    write(root, { 'b.txt': 'b\n' });
    const one = await checkpoints.snapshot(root);
    assert.equal((await checkpoints.snapshot(root)).tree, one.tree);
    write(root, { 'b.txt': 'c\n' });
    assert.deepEqual((await checkpoints.restore(root, one.tree)).changes.paths, ['b.txt']);
    assert.equal((await checkpoints.list(root)).length, 3);
  });

  test('purgeRepo erases one worktree\'s checkpoints, even after the worktree is gone', async () => {
    const { home, root, store, checkpoints } = await makeRepo();
    const linked = path.join(home, 'linked');
    await git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
    await checkpoints.snapshot(root);
    await checkpoints.snapshot(linked);
    await git(root, 'worktree', 'remove', linked);
    assert.equal(await checkpoints.purgeRepo(linked), true);
    assert.equal(await checkpoints.purgeRepo(linked), false);
    assert.equal(exists(shadowOf(store, linked)), false);
    assert.equal((await checkpoints.list(root)).length, 1);
    assert.equal(await checkpoints.purgeRepo(root), true);
    assert.deepEqual(await checkpoints.list(root), []);
  });
});

describe('sweepIdleWorktrees', { concurrency: true }, () => {
  const HOUR = 3_600_000;
  const NOW = 100 * HOUR;

  async function makeStore(root, home, names) {
    const retired = [];
    const candidates = [];
    for (const name of names) {
      const worktreePath = path.join(home, name);
      await git(root, 'worktree', 'add', '-q', '-b', name, worktreePath);
      candidates.push({ id: `id-${name}`, path: worktreePath, parentPath: root, createdAt: 0, lastActiveAt: 0, active: false });
    }
    return { retired, list: candidates, candidates: () => candidates, exists: fs.existsSync, removeWorktree: gitRemoveWorktreeSafe, retire: (id) => retired.push(id) };
  }
  const branches = async (root) => (await git(root, 'branch', '--format=%(refname:short)')).trim().split('\n');

  test('isWorktreeIdleEnough needs an inactive worktree that has been quiet long enough', () => {
    const quiet = { id: '', path: '', parentPath: '', createdAt: NOW - HOUR, lastActiveAt: NOW - HOUR, active: false };
    assert.equal(isWorktreeIdleEnough(quiet, NOW), true);
    assert.equal(isWorktreeIdleEnough({ ...quiet, active: true }, NOW), false);
    assert.equal(isWorktreeIdleEnough({ ...quiet, createdAt: NOW - HOUR + 1 }, NOW), false);
    assert.equal(isWorktreeIdleEnough({ ...quiet, lastActiveAt: NOW - HOUR + 1 }, NOW), false);
    assert.equal(isWorktreeIdleEnough({ ...quiet, lastActiveAt: NOW - 5 }, NOW, 5), true);
  });

  test('removes clean worktrees, keeps their branches, and refuses those with user changes', async () => {
    const { home, root } = await makeRepo();
    const store = await makeStore(root, home, ['clean', 'modified', 'untracked', 'busy', 'vanished', 'locked']);
    await commit(path.join(home, 'clean'), { 'work.txt': 'committed work\n' });
    const workSha = await git(root, 'rev-parse', 'clean');
    write(path.join(home, 'modified'), { 'a.txt': 'unsaved\n' });
    write(path.join(home, 'untracked'), { 'notes.txt': 'unsaved\n' });
    await git(root, 'config', 'status.showUntrackedFiles', 'no'); // would make git consider "untracked" clean
    store.list.find(({ id }) => id === 'id-busy').active = true;
    fs.rmSync(path.join(home, 'vanished'), { recursive: true });
    await git(root, 'worktree', 'lock', path.join(home, 'locked'));

    const result = await sweepIdleWorktrees(store, NOW);
    assert.deepEqual(result.removed, ['id-clean']);
    assert.deepEqual(result.skippedDirty, ['id-modified', 'id-untracked']);
    assert.deepEqual(result.errors.map(({ id }) => id), ['id-locked']);
    assert.match(result.errors[0].error, /locked/);
    assert.deepEqual(store.retired, ['id-clean', 'id-vanished']);

    assert.equal(exists(home, 'clean'), false);
    assert.equal(await git(root, 'rev-parse', 'clean'), workSha);
    assert.equal(read(home, 'modified/a.txt'), 'unsaved\n');
    assert.equal(read(home, 'untracked/notes.txt'), 'unsaved\n');
    assert.ok(exists(home, 'busy') && exists(home, 'locked'));
    assert.deepEqual(await branches(root), ['busy', 'clean', 'locked', 'main', 'modified', 'untracked', 'vanished']);
  });

  test('protects edits hidden from git status by index flags', async () => {
    const { home, root } = await makeRepo();
    const store = await makeStore(root, home, ['assumed', 'skipped', 'unchanged']);
    for (const name of ['assumed', 'skipped', 'unchanged']) {
      const dir = path.join(home, name);
      await git(dir, 'update-index', name === 'assumed' ? '--assume-unchanged' : '--skip-worktree', 'a.txt');
      if (name !== 'unchanged') write(dir, { 'a.txt': 'local edit\n' });
    }
    assert.deepEqual(await sweepIdleWorktrees(store, NOW), {
      removed: ['id-unchanged'], skippedDirty: ['id-assumed', 'id-skipped'], errors: [],
    });
    for (const name of ['assumed', 'skipped']) assert.equal(read(home, name, 'a.txt'), 'local edit\n');
  });

  test('refuses a detached worktree whose commits exist nowhere else', async () => {
    const { home, root } = await makeRepo();
    const store = await makeStore(root, home, ['orphan', 'parked']);
    await git(path.join(home, 'orphan'), 'switch', '-q', '--detach');
    await git(path.join(home, 'parked'), 'switch', '-q', '--detach');
    await commit(path.join(home, 'orphan'), { 'a.txt': 'on no branch\n' });
    const result = await sweepIdleWorktrees(store, NOW);
    assert.deepEqual(result, { removed: ['id-parked'], skippedDirty: ['id-orphan'], errors: [] });
    assert.equal(read(home, 'orphan/a.txt'), 'on no branch\n');
  });

  test('recognises a dirty refusal from a store that runs git itself, and keeps going after errors', async () => {
    const candidate = { parentPath: '/', createdAt: 0, lastActiveAt: 0, active: false };
    const failures = {
      dirty: Object.assign(new Error('Command failed'), { stderr: "fatal: '/x' contains modified or untracked files, use --force to delete it" }),
      broken: new Error('disk on fire'),
      odd: undefined,
    };
    const store = {
      candidates: () => [...Object.keys(failures), 'fine'].map((id) => ({ ...candidate, id, path: id })),
      exists: () => true,
      removeWorktree: async (_, id) => { if (id in failures) throw failures[id]; },
      retire: () => {},
    };
    const result = await sweepIdleWorktrees(store, NOW);
    assert.deepEqual(result, { removed: ['fine'], skippedDirty: ['dirty'], errors: [{ id: 'broken', error: 'disk on fire' }, { id: 'odd', error: 'undefined' }] });
  });
});

describe('checkBranchStatus', { concurrency: true }, () => {
  const lines = (...changes) => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    for (const [index, value] of changes) text[index] = value;
    return `${text.join('\n')}\n`;
  };

  /** A repository where `main` and `work` have each changed `lines()` files in their own way. */
  async function diverge(base, onMain, onWork, prepare = () => {}) {
    const repo = await makeRepo(base);
    await git(repo.root, 'switch', '-q', '-c', 'work');
    await prepare(repo.root, 'work');
    if (onWork) await commit(repo.root, onWork);
    await git(repo.root, 'switch', '-q', 'main');
    await prepare(repo.root, 'main');
    if (onMain) await commit(repo.root, onMain);
    return repo.root;
  }

  test('detects landed, clean and conflicting branches without writing to the repository', async () => {
    const root = await diverge(
      { 'shared.txt': lines(), 'other.txt': lines() },
      { 'shared.txt': lines([0, 'main']), 'main-only.txt': 'm\n' },
      { 'shared.txt': lines([19, 'work']), 'work-only.txt': 'w\n' },
    );
    await git(root, 'branch', 'merged', 'main~1');
    await git(root, 'switch', '-q', '-c', 'clash', 'main~1');
    const clashSha = await commit(root, { 'shared.txt': lines([0, 'clash']) });
    await git(root, 'switch', '-q', '--detach', 'main');
    await git(root, 'commit', '-q', '--allow-empty', '-m', 'same content, different history');
    await git(root, 'branch', 'squashed');
    await git(root, 'switch', '-q', 'main');
    await git(root, 'branch', 'plain', 'main');

    const objects = listFiles(path.join(root, '.git', 'objects'));
    const before = gitDirContents(root);
    const status = async (branch) => {
      const { status, conflictPaths } = await checkBranchStatus(root, 'main', branch);
      return [status, conflictPaths];
    };
    assert.deepEqual(await status('merged'), ['landed', []]);
    assert.deepEqual(await status('squashed'), ['landed', []]);
    assert.deepEqual(await status('plain'), ['landed', []]);
    assert.deepEqual(await status('work'), ['clean', []]);
    assert.deepEqual(await status('clash'), ['conflict', ['shared.txt']]);
    const entry = await checkBranchStatus(root, 'main', 'clash');
    assert.equal(entry.branchSha, clashSha);
    assert.equal(entry.baseSha, (await git(root, 'rev-parse', 'main')).trim());
    await assert.rejects(checkBranchStatus(root, 'main', 'no-such-branch'), /no-such-branch/);

    assert.deepEqual(listFiles(path.join(root, '.git', 'objects')), objects);
    assert.deepEqual(gitDirContents(root), before);
  });

  test('reuses conflict evidence only while the base leaves it alone', async () => {
    const root = await diverge({ 'f.txt': lines(), 'g.txt': lines() }, { 'f.txt': lines([3, 'main']) }, { 'f.txt': lines([3, 'work']) });
    const cache = new BranchStatusCache();
    const found = await checkBranchStatus(root, 'main', 'work', cache);
    assert.deepEqual(found.conflictPaths, ['f.txt']);
    assert.deepEqual(await checkBranchStatus(root, 'main', 'work', cache), found);

    // A path that only this made-up evidence can produce shows that no merge was attempted.
    cache.set({ ...found, conflictPaths: ['made-up'] }, found);
    const advanced = await commit(root, { 'g.txt': 'unrelated\n' });
    const objects = listFiles(path.join(root, '.git', 'objects'));
    const reused = await checkBranchStatus(root, 'main', 'work', cache);
    assert.deepEqual([reused.status, reused.conflictPaths, reused.baseSha], ['conflict', ['made-up'], advanced]);
    assert.equal(cache.size, 1);
    assert.deepEqual(listFiles(path.join(root, '.git', 'objects')), objects);

    // Attributes can change how files merge, so the evidence no longer counts.
    await commit(root, { 'sub/.gitattributes': '*.md text\n' });
    const rechecked = await checkBranchStatus(root, 'main', 'work', cache);
    assert.deepEqual([rechecked.status, rechecked.conflictPaths], ['conflict', ['f.txt']]);

    await commit(root, { 'f.txt': lines() }); // the base withdraws its side of the conflict
    assert.equal((await checkBranchStatus(root, 'main', 'work', cache)).status, 'clean');
  });

  test('rechecks a delete/modify conflict when the base brings the file back under a new name', async () => {
    const root = await diverge({ 'f.txt': lines() }, null, { 'f.txt': lines([1, 'work']) });
    await git(root, 'rm', '-q', 'f.txt');
    await git(root, 'commit', '-qm', 'remove f');
    const file = path.join(root, '..', 'cache.json');
    const first = await checkBranchStatus(root, 'main', 'work', new BranchStatusCache(file));
    assert.equal(first.status, 'conflict');
    const cache = new BranchStatusCache(file);
    assert.deepEqual(await checkBranchStatus(root, 'main', 'work', cache), first);
    await commit(root, { 'renamed.txt': lines() });
    assert.equal((await checkBranchStatus(root, 'main', 'work', cache)).status, 'clean');
  });

  test('does not reuse evidence once the branch has landed or shares newer history with the base', async () => {
    const root = await diverge({ 'f.txt': lines() }, { 'f.txt': lines([3, 'main']) }, { 'f.txt': lines([3, 'work']) });
    await git(root, 'switch', '-q', 'work');
    await commit(root, { 'extra.txt': 'more\n' });
    await git(root, 'switch', '-q', 'main');
    const cache = new BranchStatusCache();
    assert.equal((await checkBranchStatus(root, 'main', 'work', cache)).status, 'conflict');
    // Settles the conflict in favour of main, so f.txt does not change on main at all.
    await git(root, 'merge', '-q', '-s', 'ours', '--no-edit', 'work~1');
    assert.equal((await checkBranchStatus(root, 'main', 'work', cache)).status, 'clean');
    await git(root, 'merge', '-q', '-s', 'ours', '--no-edit', 'work');
    assert.equal((await checkBranchStatus(root, 'main', 'work', cache)).status, 'landed');
  });

  test('judges deletions, renames, additions, binaries and merge attributes as git merge would', async () => {
    const binary = (n) => Buffer.from([0, n, 0, n]);
    const base = { 'f.txt': lines(), 'bin.dat': binary(0) };
    const move = (branches) => async (root, branch) => { if (branches[branch]) { await git(root, 'mv', 'f.txt', branches[branch]); await git(root, 'commit', '-q', '-m', 'move'); } };
    const remove = (on) => async (root, branch) => { if (branch === on) { await git(root, 'rm', '-q', 'f.txt'); await git(root, 'commit', '-q', '-m', 'remove'); } };
    const edit = (index, value) => lines([index, value]);
    const cases = {
      'deleted by main, edited by work': [base, null, { 'f.txt': edit(1, 'w') }, remove('main')],
      'edited by main, deleted by work': [base, { 'f.txt': edit(1, 'm') }, null, remove('work')],
      'renamed by main, edited by work': [base, null, { 'f.txt': edit(1, 'w') }, move({ main: 'moved.txt' })],
      'renamed and edited by main, same line edited by work': [base, { 'moved.txt': edit(1, 'm') }, { 'f.txt': edit(1, 'w') }, move({ main: 'moved.txt' })],
      'renamed to different names': [base, null, null, move({ main: 'x.txt', work: 'y.txt' })],
      'renamed to the same name, edited apart': [base, { 'x.txt': edit(1, 'm') }, { 'x.txt': edit(18, 'w') }, move({ main: 'x.txt', work: 'x.txt' })],
      'added on both sides, different': [base, { 'n.txt': 'main\n' }, { 'n.txt': 'work\n' }],
      'added on both sides, identical': [base, { 'n.txt': 'same\n' }, { 'n.txt': 'same\n', 'more.txt': 'w\n' }],
      'binary edited on both sides': [base, { 'bin.dat': binary(1) }, { 'bin.dat': binary(2) }],
      'union merge': [{ ...base, '.gitattributes': 'f.txt merge=union\n' }, { 'f.txt': edit(1, 'm') }, { 'f.txt': edit(1, 'w') }],
      'merge disabled': [{ ...base, '.gitattributes': 'f.txt -merge\n' }, { 'f.txt': edit(1, 'm') }, { 'f.txt': edit(18, 'w') }],
    };
    await Promise.all(Object.entries(cases).map(async ([name, args]) => {
      const root = await diverge(...args);
      const { status } = await checkBranchStatus(root, 'main', 'work');
      let merged = 'clean';
      try {
        await git(root, 'merge', '-q', '--no-commit', '--no-ff', 'work');
      } catch (error) {
        if (error.code !== 1 || !(await git(root, 'ls-files', '-u')).trim()) throw error;
        merged = 'conflict';
      }
      assert.equal(status, merged, name);
    }));
  });

  test('reports at most four conflicting paths', async () => {
    const files = (value) => Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, value]));
    const root = await diverge(files('base\n'), files('main\n'), files('work\n'));
    const { conflictPaths } = await checkBranchStatus(root, 'main', 'work');
    assert.deepEqual(conflictPaths, ['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt']);
  });
});

describe('BranchStatusCache', () => {
  const entry = (n, checkedAt = Date.now()) => ({ baseSha: `base${n}`, branchSha: `branch${n}`, status: 'conflict', conflictPaths: ['f'], checkedAt });

  test('keeps the 256 most recently used entries', () => {
    const cache = new BranchStatusCache();
    for (let i = 0; i < 256; i++) cache.set(entry(i));
    assert.ok(cache.get('base0', 'branch0'));
    cache.set(entry(256));
    assert.equal(cache.size, 256);
    assert.ok(cache.get('base0', 'branch0'));
    assert.equal(cache.get('base1', 'branch1'), undefined);
  });

  test('forgets entries after 30 days and hands out copies', () => {
    const cache = new BranchStatusCache();
    const day = 24 * 3600_000;
    cache.set(entry(1, Date.now() - 31 * day));
    cache.set(entry(2, Date.now() - 29 * day));
    assert.equal(cache.get('base1', 'branch1'), undefined);
    assert.equal(cache.findConflict('branch1'), undefined);
    cache.get('base2', 'branch2').conflictPaths.push('mine');
    assert.deepEqual(cache.get('base2', 'branch2').conflictPaths, ['f']);
  });

  test('persists to a file and shrugs off a damaged or unwritable one', () => {
    const file = path.join(fs.mkdtempSync(path.join(scratch, 'cache-')), 'nested', 'status.json');
    new BranchStatusCache(file).set(entry(1));
    assert.deepEqual(new BranchStatusCache(file).get('base1', 'branch1')?.conflictPaths, ['f']);
    fs.writeFileSync(file, '[{"baseSha":1},null,');
    assert.equal(new BranchStatusCache(file).size, 0);
    fs.writeFileSync(file, JSON.stringify([{ baseSha: 1 }, null, entry(3)]));
    assert.equal(new BranchStatusCache(file).size, 1);
    assert.doesNotThrow(() => new BranchStatusCache(path.join(file, 'not-a-directory')).set(entry(4)));
  });
});
