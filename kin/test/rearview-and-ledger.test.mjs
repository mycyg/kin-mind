import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = join(import.meta.dirname, '..');
const buildDir = mkdtempSync(join(root, '.test-rearview-and-ledger-'));
after(() => rmSync(buildDir, { recursive: true, force: true }));
const entries = ['health/rearview', 'client/threadLedger'];
await build({
  entryPoints: entries.map(name => join(root, 'src', name + '.ts')),
  outdir: buildDir, platform: 'node', format: 'esm', bundle: true, splitting: true, packages: 'external',
});
const [
  {
    RearviewLedger,
    WAYPOINTS,
    degradeReceipt,
    formatReceipt,
    normalizeWaypoint,
  },
  {
    ThreadStateLedger,
    isTurnCompletionEvent,
    sendKeyOf,
    shouldAnimateEntry,
  },
] = await Promise.all(entries.map(name => import(pathToFileURL(join(buildDir, name + '.js')))));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 6, 15, 9, 30, 42);

/** A ledger on a fresh directory with a hand-driven clock. */
function setup(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rearview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ledger');
  const clock = { ms: opts.start ?? T0 };
  const ledger = new RearviewLedger(dir, { now: () => clock.ms, staleMs: opts.staleMs });
  return { dir, clock, ledger };
}

const readMonth = (dir, month = '2026-07') => readFileSync(join(dir, `${month}.jsonl`), 'utf8');
const readRows = (dir, month) => readMonth(dir, month).trimEnd().split('\n').map((l) => JSON.parse(l));
const modeOf = (path) => statSync(path).mode & 0o777;

/** Runs a one-shot chain and returns its entry. */
function record(ledger, root = 'turn', receipt = 'ok', local = undefined) {
  return ledger.finish(ledger.startChain(root, local), receipt);
}

describe('waypoint vocabulary', () => {
  test('is exactly the closed enum', () => {
    assert.deepEqual(
      [...WAYPOINTS],
      [
        'turn', 'recall', 'tool', 'mcp', 'skill', 'model', 'compaction', 'heartbeat', 'appraisal',
        'proactive', 'delivery', 'swarm', 'specialist', 'gate', 'checkpoint', 'archive', 'health',
      ],
    );
  });

  test('accepts every member unchanged', () => {
    for (const waypoint of WAYPOINTS) assert.equal(normalizeWaypoint(waypoint), waypoint);
  });

  test('collapses dynamic capabilities to their prefix', () => {
    assert.equal(normalizeWaypoint('mcp:github.create_issue'), 'mcp');
    assert.equal(normalizeWaypoint('skill:/Users/me/private/skill.md'), 'skill');
    assert.equal(normalizeWaypoint('specialist:tax:2026'), 'specialist');
  });

  test('drops everything else', () => {
    const outside = [
      '', ' ', 'Turn', 'TOOL', ' tool', 'tool ', 'tool\n', 'tools', 'tool!', 'turn>tool',
      'tool:bash', 'model:opus', 'MCP:github', 'xmcp:github', 'mcpfoo', 'mcp/github',
      '/etc/passwd', 'Error: ENOENT', 'constructor', '__proto__', 'toString',
    ];
    for (const name of outside) assert.equal(normalizeWaypoint(name), null, JSON.stringify(name));
    for (const value of [undefined, null, 7, {}, ['turn']]) {
      assert.equal(normalizeWaypoint(value), null);
    }
  });
});

describe('receipts', () => {
  test('degradation keeps the worse of the two for all nine pairs', () => {
    const order = ['ok', 'unknown', 'fail'];
    for (const [i, current] of order.entries()) {
      for (const [j, incoming] of order.entries()) {
        assert.equal(degradeReceipt(current, incoming), order[Math.max(i, j)], `${current}+${incoming}`);
      }
    }
  });

  test('format as ✓ ? !', () => {
    assert.deepEqual(['ok', 'unknown', 'fail'].map(formatReceipt), ['✓', '?', '!']);
  });

  test('an unrecognised receipt never counts as success', () => {
    assert.equal(degradeReceipt('ok', 'success'), 'unknown');
    assert.equal(degradeReceipt('fail', 'success'), 'fail');
    assert.equal(formatReceipt('success'), '?');
  });
});

describe('RearviewLedger chains', () => {
  test('writes one JSONL line with separate public and local columns', (t) => {
    const { dir, ledger } = setup(t);
    const id = ledger.startChain('turn', { sessionId: 'sess-1', workId: 'work-1' });
    assert.match(id, /^rv_[0-9a-f]{8}$/);
    assert.equal(ledger.step(id, 'recall'), true);
    assert.equal(ledger.step(id, 'tool', 'fail'), true);
    assert.equal(ledger.step(id, 'model', 'ok'), true);
    assert.equal(existsSync(dir), false, 'nothing is written before the chain ends');

    const expected = {
      at: '2026-07-15T09:30Z',
      id,
      chain: 'turn>recall>tool!>model',
      receipt: '!',
      local: { sessionId: 'sess-1', workId: 'work-1' },
    };
    assert.deepEqual(ledger.finish(id, 'ok'), expected);
    assert.equal(readMonth(dir), `${JSON.stringify(expected)}\n`);
    assert.deepEqual(ledger.recent(), [expected]);
  });

  test('ignores unknown waypoints and leaves no trace of them', (t) => {
    const { dir, ledger } = setup(t);
    const id = ledger.startChain('turn');
    assert.equal(ledger.step(id, '/Users/me/secret-plan.txt', 'fail'), false);
    assert.equal(ledger.step(id, 'Error: token abc123'), false);
    assert.equal(ledger.step(id, 'mcp:secret-server'), true);
    assert.equal(ledger.step(id, 'skill:secret-skill', 'unknown'), true);
    assert.equal(ledger.finish(id, 'ok').chain, 'turn>mcp>skill?');
    assert.doesNotMatch(readMonth(dir), /secret|abc123|Users/);
  });

  test('a root outside the vocabulary opens nothing', (t) => {
    const { dir, ledger } = setup(t);
    const id = ledger.startChain('my secret prompt');
    assert.equal(id, '');
    assert.equal(ledger.step(id, 'tool'), false);
    assert.equal(ledger.finish(id, 'ok'), null);
    assert.equal(existsSync(dir), false);
  });

  test('persists only sessionId and workId from local', (t) => {
    const { ledger } = setup(t);
    const local = { sessionId: 'sess-1', workId: 42, prompt: 'private', path: '/private' };
    assert.deepEqual(record(ledger, 'turn', 'ok', local).local, { sessionId: 'sess-1' });
    assert.deepEqual(record(ledger).local, {});
  });

  test('steps and finish are refused once a chain is closed or was never opened', (t) => {
    const { dir, ledger } = setup(t);
    const id = ledger.startChain('turn');
    assert.ok(ledger.finish(id, 'ok'));
    assert.equal(ledger.step(id, 'tool'), false);
    assert.equal(ledger.finish(id, 'fail'), null);
    assert.equal(ledger.step('rv_00000000', 'tool'), false);
    assert.equal(ledger.finish('rv_00000000', 'ok'), null);
    assert.equal(readRows(dir).length, 1);
  });

  test('the final receipt is the worst of every step and the finish call', (t) => {
    const { ledger } = setup(t);
    const cases = [
      [[], 'ok', '✓'],
      [[], 'unknown', '?'],
      [[], 'fail', '!'],
      [['ok', 'ok'], 'ok', '✓'],
      [['ok', 'ok'], 'fail', '!'],
      [['unknown', 'ok'], 'ok', '?'],
      [['unknown'], 'fail', '!'],
      [['fail', 'ok'], 'ok', '!'],
      [['fail', 'unknown'], 'unknown', '!'],
    ];
    for (const [steps, finish, mark] of cases) {
      const id = ledger.startChain('turn');
      for (const receipt of steps) ledger.step(id, 'tool', receipt);
      assert.equal(ledger.finish(id, finish).receipt, mark, `${steps} then ${finish}`);
    }
  });

  test('a successful retry does not erase the failed attempt', (t) => {
    const { ledger } = setup(t);
    const id = ledger.startChain('turn');
    ledger.step(id, 'tool', 'fail');
    ledger.step(id, 'tool', 'ok');
    const entry = ledger.finish(id, 'ok');
    assert.equal(entry.chain, 'turn>tool!>tool');
    assert.equal(entry.receipt, '!');
  });

  test('a missing or misspelt receipt is recorded as unknown, not success', (t) => {
    const { ledger } = setup(t);
    assert.equal(ledger.finish(ledger.startChain('turn'), undefined).receipt, '?');
    const id = ledger.startChain('turn');
    ledger.step(id, 'tool', 'done');
    const entry = ledger.finish(id, 'ok');
    assert.equal(entry.chain, 'turn>tool?');
    assert.equal(entry.receipt, '?');
  });

  test('concurrent chains do not affect each other', (t) => {
    const { ledger } = setup(t);
    const a = ledger.startChain('turn', { sessionId: 'a' });
    const b = ledger.startChain('heartbeat', { sessionId: 'b' });
    ledger.step(a, 'tool', 'fail');
    ledger.step(b, 'health');
    assert.equal(ledger.finish(b, 'ok').receipt, '✓');
    const entry = ledger.finish(a, 'ok');
    assert.equal(entry.receipt, '!');
    assert.equal(entry.local.sessionId, 'a');
  });
});

describe('RearviewLedger.settleStale', () => {
  test('settles only chains older than staleMs, as unknown', (t) => {
    const { clock, ledger } = setup(t, { staleMs: 10 * MINUTE });
    const old = ledger.startChain('turn', { sessionId: 'sess-1' });
    ledger.step(old, 'tool', 'ok');
    clock.ms += 5 * MINUTE;
    const young = ledger.startChain('heartbeat');

    clock.ms = T0 + 10 * MINUTE;
    assert.deepEqual(ledger.settleStale(), [], 'exactly staleMs old is not older than staleMs');

    clock.ms += 1;
    const settled = ledger.settleStale();
    assert.deepEqual(settled.map(({ id, chain, receipt, at }) => ({ id, chain, receipt, at })), [
      { id: old, chain: 'turn>tool', receipt: '?', at: '2026-07-15T09:30Z' },
    ]);
    assert.deepEqual(ledger.recent(), settled);
    assert.equal(ledger.finish(old, 'ok'), null, 'a late success cannot reopen it');
    assert.equal(ledger.finish(young, 'ok').receipt, '✓');
    assert.deepEqual(ledger.settleStale(), []);
  });

  test('defaults to one hour and accepts an explicit now', (t) => {
    const { ledger } = setup(t);
    ledger.startChain('turn');
    assert.equal(ledger.settleStale(T0 + HOUR).length, 0);
    assert.equal(ledger.settleStale(T0 + HOUR + 1).length, 1);
  });

  test('does not soften a chain that already failed', (t) => {
    const { ledger } = setup(t);
    ledger.step(ledger.startChain('turn'), 'tool', 'fail');
    assert.equal(ledger.settleStale(T0 + 2 * HOUR)[0].receipt, '!');
  });
});

describe('RearviewLedger storage', () => {
  test('keeps one owner-only file per month', (t) => {
    const { dir, clock, ledger } = setup(t);
    record(ledger);
    clock.ms = Date.UTC(2026, 7, 1);
    record(ledger, 'heartbeat');
    assert.deepEqual(readdirSync(dir).sort(), ['2026-07.jsonl', '2026-08.jsonl']);
    assert.equal(modeOf(join(dir, '2026-07.jsonl')), 0o600);

    chmodSync(join(dir, '2026-08.jsonl'), 0o644);
    record(ledger);
    assert.equal(modeOf(join(dir, '2026-08.jsonl')), 0o600, 'loose permissions are tightened');
  });

  test('files a chain under the month it started in', (t) => {
    const { dir, clock, ledger } = setup(t, { start: Date.UTC(2026, 6, 31, 23, 59) });
    const id = ledger.startChain('turn');
    clock.ms += 5 * MINUTE;
    assert.equal(ledger.finish(id, 'ok').at, '2026-07-31T23:59Z');
    assert.deepEqual(readdirSync(dir), ['2026-07.jsonl']);
  });

  test('recent is newest first across months and honours the limit', (t) => {
    const { clock, ledger } = setup(t);
    const ids = [];
    for (let i = 0; i < 25; i += 1) {
      ids.unshift(record(ledger).id);
      clock.ms += 24 * HOUR;
    }
    const recentIds = (limit) => ledger.recent(limit).map((entry) => entry.id);
    assert.deepEqual(recentIds(undefined), ids.slice(0, 20));
    assert.deepEqual(recentIds(3), ids.slice(0, 3));
    assert.deepEqual(recentIds(Infinity), ids);
    assert.deepEqual(recentIds(0), []);
    assert.deepEqual(recentIds(-1), []);
  });

  test('recent orders by start time, not by finish order', (t) => {
    const { clock, ledger } = setup(t);
    const slow = ledger.startChain('turn');
    clock.ms += MINUTE;
    const quick = ledger.startChain('heartbeat');
    const sameMinute = ledger.startChain('health');
    ledger.finish(quick, 'ok');
    ledger.finish(sameMinute, 'ok');
    ledger.finish(slow, 'ok');
    assert.deepEqual(ledger.recent().map((entry) => entry.id), [sameMinute, quick, slow]);
  });

  test('stats counts persisted chains by receipt and root', (t) => {
    const { clock, ledger } = setup(t);
    assert.deepEqual(ledger.stats(), { total: 0, ok: 0, unknown: 0, fail: 0, byRoot: {} });
    record(ledger, 'turn', 'ok');
    record(ledger, 'turn', 'fail');
    clock.ms += 31 * 24 * HOUR;
    record(ledger, 'heartbeat', 'unknown');
    record(ledger, 'heartbeat', 'ok');
    ledger.startChain('swarm');
    assert.deepEqual(ledger.stats(), {
      total: 4, ok: 2, unknown: 1, fail: 1, byRoot: { turn: 2, heartbeat: 2 },
    });
  });

  test('a new instance reads what an earlier one wrote', (t) => {
    const { dir, ledger } = setup(t);
    const entry = record(ledger, 'turn', 'ok', { sessionId: 'sess-1' });
    assert.deepEqual(new RearviewLedger(dir).recent(), [entry]);
  });

  test('an interrupted write costs only its own line', (t) => {
    const { dir, ledger } = setup(t);
    const first = record(ledger);
    appendFileSync(join(dir, '2026-07.jsonl'), '{"at":"2026-07-15T09:3');
    const second = record(ledger);
    assert.deepEqual(ledger.recent().map((entry) => entry.id), [second.id, first.id]);
    assert.equal(ledger.stats().total, 2);
  });

  test('retrying a failed write keeps the original failure receipt', (t) => {
    const { dir, ledger } = setup(t);
    const id = ledger.startChain('turn');
    mkdirSync(join(dir, '2026-07.jsonl'), { recursive: true });
    assert.throws(() => ledger.finish(id, 'fail'), { code: 'EISDIR' });
    rmSync(join(dir, '2026-07.jsonl'), { recursive: true });
    assert.equal(ledger.finish(id, 'ok').receipt, '!');
    assert.deepEqual(ledger.recent().map((row) => row.id), [id]);
  });
});

describe('RearviewLedger.exportSanitizedSnapshot', () => {
  test('exports four public columns and no local field', (t) => {
    const { clock, ledger } = setup(t);
    const a = ledger.startChain('turn', { sessionId: 'sess-SECRET', workId: 'work-SECRET' });
    ledger.step(a, 'mcp:private-server');
    ledger.step(a, 'tool', 'fail');
    ledger.finish(a, 'ok');
    clock.ms += MINUTE;
    const b = record(ledger, 'heartbeat', 'ok', { sessionId: 'other-SECRET' }).id;

    const text = ledger.exportSanitizedSnapshot();
    assert.equal(
      text,
      `2026-07-15T09:31Z  ${b}  heartbeat  ✓\n2026-07-15T09:30Z  ${a}  turn>mcp>tool!  !`,
    );
    assert.doesNotMatch(text, /SECRET|sessionId|workId|local|private/);
    assert.equal(ledger.exportSanitizedSnapshot({ limit: 1 }), text.split('\n')[0]);
  });

  test('is empty when there is nothing to export', (t) => {
    assert.equal(setup(t).ledger.exportSanitizedSnapshot(), '');
  });

  test('stored lines that break the schema are not exported', (t) => {
    const { dir, ledger } = setup(t);
    const good = record(ledger);
    const tampered = [
      { ...good, chain: 'turn>sess-SECRET' },
      { ...good, chain: 'turn>tool\nSECRET' },
      { ...good, id: 'SECRET' },
      { ...good, id: `${good.id}\nSECRET` },
      { ...good, at: 'SECRET' },
      { ...good, receipt: 'SECRET' },
      { ...good, chain: ['turn'] },
      null,
      'SECRET',
      42,
    ];
    for (const row of tampered) {
      appendFileSync(join(dir, '2026-07.jsonl'), `${JSON.stringify(row)}\n`);
    }
    assert.equal(ledger.exportSanitizedSnapshot(), `${good.at}  ${good.id}  turn  ✓`);
    assert.equal(ledger.stats().total, 1);
  });
});

describe('RearviewLedger.redactLocalRefs', () => {
  test('clears matching ids in every month and keeps everything else', (t) => {
    const { dir, clock, ledger } = setup(t);
    const july = record(ledger, 'turn', 'ok', { sessionId: 'erase-me', workId: 'keep-work' });
    const other = record(ledger, 'turn', 'ok', { sessionId: 'erase-me-not' });
    clock.ms += 31 * 24 * HOUR;
    const august = record(ledger, 'heartbeat', 'fail', { sessionId: 'keep', workId: 'erase-work' });
    const both = record(ledger, 'turn', 'ok', { sessionId: 'erase-me', workId: 'erase-work' });
    const snapshot = ledger.exportSanitizedSnapshot();

    assert.equal(ledger.redactLocalRefs(new Set(['erase-me', 'erase-work'])), 3);
    assert.deepEqual(readRows(dir, '2026-07'), [{ ...july, local: { workId: 'keep-work' } }, other]);
    assert.deepEqual(readRows(dir, '2026-08'), [
      { ...august, local: { sessionId: 'keep' } },
      { ...both, local: {} },
    ]);
    assert.equal(ledger.exportSanitizedSnapshot(), snapshot, 'public columns are untouched');
    assert.deepEqual(readdirSync(dir).sort(), ['2026-07.jsonl', '2026-08.jsonl']);
    assert.equal(modeOf(join(dir, '2026-07.jsonl')), 0o600);
    assert.equal(ledger.redactLocalRefs(['erase-me', 'erase-work']), 0, 'idempotent');
  });

  test('replaces files by rename, and only those that change', (t) => {
    const { dir, clock, ledger } = setup(t);
    record(ledger, 'turn', 'ok', { sessionId: 'erase-me' });
    clock.ms += 31 * 24 * HOUR;
    record(ledger, 'turn', 'ok', { sessionId: 'keep' });
    const inode = (month) => statSync(join(dir, `${month}.jsonl`)).ino;
    const before = [inode('2026-07'), inode('2026-08')];
    ledger.redactLocalRefs(['erase-me']);
    assert.notEqual(inode('2026-07'), before[0]);
    assert.equal(inode('2026-08'), before[1]);
  });

  test('covers open chains, so finishing one cannot write the id back', (t) => {
    const { dir, ledger } = setup(t);
    const id = ledger.startChain('turn', { sessionId: 'erase-me', workId: 'keep' });
    assert.equal(ledger.redactLocalRefs(['erase-me']), 1);
    assert.deepEqual(ledger.finish(id, 'ok').local, { workId: 'keep' });
    assert.doesNotMatch(readMonth(dir), /erase-me/);
  });

  test('removes unparseable lines and leftover temp files, which may hold the id', (t) => {
    const { dir, ledger } = setup(t);
    const kept = record(ledger, 'turn', 'ok', { sessionId: 'keep' });
    const file = join(dir, '2026-07.jsonl');
    appendFileSync(file, '{"at":"2026-07-15T09:30Z","local":{"sessionId":"erase-m');
    writeFileSync(`${file}.tmp`, 'erase-me');

    assert.equal(ledger.redactLocalRefs([]), 0);
    assert.match(readMonth(dir), /erase-m/, 'erasing nothing changes nothing');

    ledger.redactLocalRefs(['erase-me']);
    assert.deepEqual(readRows(dir), [kept]);
    assert.deepEqual(readdirSync(dir), ['2026-07.jsonl']);
  });

  test('accepts any iterable and treats a bare string as one id', (t) => {
    const { ledger } = setup(t);
    record(ledger, 'turn', 'ok', { sessionId: 'a' });
    record(ledger, 'turn', 'ok', { sessionId: 'abc' });
    assert.equal(ledger.redactLocalRefs('abc'), 1);
    assert.equal(ledger.recent()[1].local.sessionId, 'a');
    assert.equal(ledger.redactLocalRefs((function* () { yield 'a'; })()), 1);
  });

  test('is a no-op without a ledger directory', (t) => {
    assert.equal(setup(t).ledger.redactLocalRefs(['x']), 0);
  });
});

const msg = (id, extra = {}) => ({ id, role: 'user', ...extra });
const ids = (rows) => rows.map((row) => row.id);
const threadLedger = (opts = {}) => new ThreadStateLedger({ now: () => 1000, ...opts });

describe('reconcileSnapshot: rows missing from the snapshot', () => {
  test('a stale snapshot does not drop a live message', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('live', 1000);
    const live = msg('live', { text: 'streaming…' });
    assert.deepEqual(ledger.reconcileSnapshot([msg('a'), live], [msg('a')], 900), [msg('a'), live]);
    assert.deepEqual(ledger.reconcileSnapshot([live], [], 900), [live]);
  });

  test('a snapshot requested after the last live write is authoritative', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('gone', 1000);
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('a'), msg('gone')], [msg('a')], 1001)), ['a']);
  });

  test('a late response cannot undo a newer removal, but a fresh snapshot can', () => {
    const ledger = threadLedger();
    const row = msg('a');
    ledger.markLiveWrite(row.id, 100);
    const removed = ledger.reconcileSnapshot([row], [], 300);
    assert.deepEqual(removed, []);
    assert.deepEqual(ledger.reconcileSnapshot(removed, [row], 200), []);
    assert.deepEqual(ledger.reconcileSnapshot(removed, [row], 400), [row]);
  });

  test('a tie keeps the live message', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('live', 1000);
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('live')], [], 1000)), ['live']);
  });

  test('live write times never move backwards', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('live', 1000);
    ledger.markLiveWrite('live', 500);
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('live')], [], 900)), ['live']);
  });

  test('markLiveWrite defaults to the injected clock', () => {
    const ledger = threadLedger({ now: () => 5000 });
    ledger.markLiveWrite('live');
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('live')], [], 4999)), ['live']);
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('live')], [], 5001)), []);
  });

  test('a message with no recorded write is kept', () => {
    assert.deepEqual(ids(threadLedger().reconcileSnapshot([msg('mystery')], [], 9999)), ['mystery']);
  });

  test('a snapshot sighting alone never authorizes deletion', () => {
    const ledger = threadLedger();
    const rows = ledger.reconcileSnapshot([], [msg('a'), msg('b')], 100);
    assert.deepEqual(ids(ledger.reconcileSnapshot(rows, [msg('a')], 50)), ['a', 'b']);
    assert.deepEqual(ids(ledger.reconcileSnapshot(rows, [msg('a')], 200)), ['a', 'b']);
    ledger.markLiveWrite('b', 210);
    assert.deepEqual(ids(ledger.reconcileSnapshot(rows, [msg('a')], 211)), ['a']);
  });

  test('a pending replacement may disappear until cleared or expired', () => {
    const clock = { ms: 1000 };
    const ledger = new ThreadStateLedger({ now: () => clock.ms, pendingReplacementTtlMs: 100 });
    ledger.markLiveWrite('draft', 1000);
    const reconcile = () => ids(ledger.reconcileSnapshot([msg('draft')], [], 900));

    ledger.markPendingReplacement('draft');
    assert.deepEqual(reconcile(), []);
    ledger.clearPendingReplacement('draft');
    assert.deepEqual(reconcile(), ['draft']);
    ledger.markPendingReplacement('draft');
    clock.ms += 99;
    assert.deepEqual(reconcile(), []);
    clock.ms += 1;
    assert.deepEqual(reconcile(), ['draft']);
  });

  test('pending replacement lasts five minutes by default', () => {
    const clock = { ms: 0 };
    const ledger = new ThreadStateLedger({ now: () => clock.ms });
    ledger.markLiveWrite('draft', 0);
    ledger.markPendingReplacement('draft');
    clock.ms = 5 * MINUTE - 1;
    assert.deepEqual(ledger.reconcileSnapshot([msg('draft')], [], 0), []);
    clock.ms = 5 * MINUTE;
    assert.equal(ledger.reconcileSnapshot([msg('draft')], [], 0).length, 1);
  });
});

describe('reconcileSnapshot: rows present in both', () => {
  test('a newer snapshot updates the row', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('a', 1000);
    const next = ledger.reconcileSnapshot(
      [msg('a', { text: 'partial', streaming: true })],
      [msg('a', { text: 'final' })],
      1001,
    );
    assert.deepEqual(next, [msg('a', { text: 'final' })], 'no leftover client-side fields');
  });

  test('a stale snapshot does not rewind live text', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('a', 1000);
    const live = msg('a', { text: 'hello world' });
    for (const requestedAt of [900, 1000]) {
      assert.deepEqual(ledger.reconcileSnapshot([live], [msg('a', { text: 'hel' })], requestedAt), [live]);
    }
  });

  test('snapshots that resolve out of order do not rewind each other', () => {
    const ledger = threadLedger();
    const rows = ledger.reconcileSnapshot([], [msg('a', { text: 'v2' })], 200);
    assert.equal(ledger.reconcileSnapshot(rows, [msg('a', { text: 'v1' })], 100)[0].text, 'v2');
    assert.equal(ledger.reconcileSnapshot(rows, [msg('a', { text: 'v3' })], 300)[0].text, 'v3');
  });

  test('inputs are not mutated', () => {
    const ledger = threadLedger();
    const prev = Object.freeze([Object.freeze(msg('opt-1'))]);
    const snapshot = Object.freeze([Object.freeze(msg('srv-1', { optimisticId: 'opt-1' }))]);
    const next = ledger.reconcileSnapshot(prev, snapshot, 2000);
    assert.notEqual(next, prev);
    assert.notEqual(next, snapshot);
  });
});

describe('reconcileSnapshot: tombstones', () => {
  test('a deleted message is dropped and never resurrected', () => {
    const ledger = threadLedger();
    assert.equal(ledger.isTombstoned('dead'), false);
    ledger.markLiveWrite('dead', 5000);
    ledger.addTombstone('dead', 1000);
    assert.equal(ledger.isTombstoned('dead'), true);
    for (const requestedAt of [500, 1000, 9999]) {
      assert.deepEqual(
        ids(ledger.reconcileSnapshot([msg('a'), msg('dead')], [msg('a'), msg('dead')], requestedAt)),
        ['a'],
      );
      assert.deepEqual(ledger.reconcileSnapshot([], [msg('dead')], requestedAt), []);
      assert.deepEqual(ledger.reconcileSnapshot([msg('dead')], [], requestedAt), []);
    }
  });

  test('deleting an optimistic message also covers its persisted row', () => {
    const ledger = threadLedger();
    ledger.addTombstone('opt-1');
    assert.deepEqual(ledger.reconcileSnapshot([], [msg('srv-1', { optimisticId: 'opt-1' })], 2000), []);
    assert.equal(ledger.isTombstoned('srv-1'), true);
    assert.deepEqual(
      ledger.reconcileSnapshot([], [msg('srv-1')], 3000),
      [],
      'still dead when the server stops echoing optimisticId',
    );
  });

  test('deleting the persisted row also removes its leftover optimistic twin', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('opt-1', 5000);
    ledger.addTombstone('srv-1');
    const snapshot = [msg('srv-1', { optimisticId: 'opt-1' })];
    assert.deepEqual(ledger.reconcileSnapshot([msg('opt-1'), ...snapshot], [], 2000), []);
    assert.deepEqual(ledger.reconcileSnapshot([msg('opt-1')], snapshot, 2000), []);
    assert.deepEqual(ledger.reconcileSnapshot([], [msg('opt-1')], 1500), []);
  });
});

describe('reconcileSnapshot: optimistic to persisted', () => {
  const server = msg('srv-1', { optimisticId: 'opt-1', text: 'hi', status: 'sent' });

  test('replaces the optimistic row in place and keeps its send key', () => {
    for (const optimistic of [
      msg('opt-1', { text: 'hi', status: 'sending' }),
      msg('local-7', { optimisticId: 'opt-1', text: 'hi', status: 'sending' }),
    ]) {
      const ledger = threadLedger();
      ledger.markLiveWrite(optimistic.id, 1000);
      ledger.markLiveWrite('live', 5000);
      const prev = [msg('a'), optimistic, msg('live')];
      const next = ledger.reconcileSnapshot(prev, [msg('a'), server], 2000);
      assert.deepEqual(next, [msg('a'), server, msg('live')]);
      assert.equal(sendKeyOf(next[1]), sendKeyOf(optimistic));
    }
  });

  test('replaces it even when the snapshot was requested before the send', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('opt-1', 1000);
    const next = ledger.reconcileSnapshot([msg('opt-1', { text: 'hi', status: 'sending' })], [server], 900);
    assert.deepEqual(next, [server]);
  });

  test('keeps live text that is ahead of the server row', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('opt-1', 1000);
    const next = ledger.reconcileSnapshot([msg('opt-1', { text: 'hi there' })], [server], 900);
    assert.deepEqual(next, [{ ...server, text: 'hi there' }]);
  });

  test('collapses an optimistic row and a persisted row that are both present', () => {
    for (const prev of [[msg('opt-1'), msg('srv-1')], [msg('srv-1'), msg('opt-1')]]) {
      assert.deepEqual(threadLedger().reconcileSnapshot(prev, [server], 2000), [server]);
    }
  });

  test('duplicate echoes share one bubble and keep the latest live text in either order', () => {
    const live = msg('opt-1', { text: 'hi there' });
    for (const prev of [[server, live], [live, server]]) {
      const ledger = threadLedger();
      ledger.markLiveWrite(live.id, 1000);
      assert.deepEqual(ledger.reconcileSnapshot(prev, [server], 900), [{ ...server, text: live.text }]);
    }
    const echoes = [server, { ...server, id: 'srv-2' }];
    assert.deepEqual(threadLedger().reconcileSnapshot([live], echoes, 2000).map(sendKeyOf), ['opt-1']);
  });

  test('a distinct local id stays protected across successive stale responses', () => {
    const ledger = threadLedger();
    const live = msg('local-7', { optimisticId: 'opt-1', text: 'hi there' });
    ledger.markLiveWrite(live.id, 1000);
    const swapped = ledger.reconcileSnapshot([live], [server], 900);
    assert.deepEqual(swapped, [{ ...server, text: live.text }]);
    assert.deepEqual(ledger.reconcileSnapshot(swapped, [server], 950), swapped);
    assert.deepEqual(ledger.reconcileSnapshot(swapped, [], 1000), swapped);
    assert.deepEqual(ledger.reconcileSnapshot(swapped, [], 1001), []);
  });

  test('an older echo of the same send cannot roll back the server id or text', () => {
    const ledger = threadLedger();
    const rows = ledger.reconcileSnapshot([msg('opt-1')], [server], 300);
    const older = { ...server, id: 'srv-old', text: 'h' };
    assert.deepEqual(ledger.reconcileSnapshot(rows, [older], 200), [server]);
  });

  test('the send key survives when the server later omits optimisticId', () => {
    const ledger = threadLedger();
    const swapped = ledger.reconcileSnapshot([msg('opt-1')], [server], 2000);
    const later = ledger.reconcileSnapshot(swapped, [msg('srv-1', { text: 'edited' })], 3000);
    assert.deepEqual(later, [msg('srv-1', { text: 'edited', optimisticId: 'opt-1' })]);
  });

  test('live writes recorded under the optimistic id still protect the persisted row', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('opt-1', 1000);
    const swapped = ledger.reconcileSnapshot([msg('opt-1')], [server], 900);
    assert.deepEqual(ids(ledger.reconcileSnapshot(swapped, [], 950)), ['srv-1']);
    assert.deepEqual(ids(ledger.reconcileSnapshot(swapped, [], 1001)), []);
  });
});

describe('reconcileSnapshot: ordering', () => {
  test('new rows go next to their snapshot neighbours', () => {
    const next = threadLedger().reconcileSnapshot(
      [msg('b'), msg('d')],
      ['a', 'b', 'c', 'd', 'e'].map((id) => msg(id)),
      2000,
    );
    assert.deepEqual(ids(next), ['a', 'b', 'c', 'd', 'e']);
  });

  test('history loaded late goes above a message sent meanwhile', () => {
    const ledger = threadLedger();
    ledger.markLiveWrite('opt-1', 1000);
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('opt-1')], [msg('h1'), msg('h2')], 900)), [
      'h1', 'h2', 'opt-1',
    ]);
    assert.deepEqual(
      ids(ledger.reconcileSnapshot([msg('h1'), msg('opt-1')], [msg('h1'), msg('h2')], 900)),
      ['h1', 'h2', 'opt-1'],
    );
  });

  test('a repeated id appears once', () => {
    const ledger = threadLedger();
    const rows = [msg('a', { text: 'old' }), msg('a', { text: 'new' })];
    assert.deepEqual(ledger.reconcileSnapshot([], rows, 2000), [msg('a', { text: 'new' })]);
  });
});

describe('ThreadStateLedger bounds', () => {
  test('forgets the oldest entries past maxEntries', () => {
    const ledger = threadLedger({ maxEntries: 2 });
    ledger.addTombstone('b', 2);
    ledger.addTombstone('a', 1);
    ledger.addTombstone('c', 3);
    assert.deepEqual(['a', 'b', 'c'].map((id) => ledger.isTombstoned(id)), [false, true, true]);
  });

  test('defaults to 1000 entries', () => {
    const ledger = threadLedger();
    for (let i = 0; i <= 1000; i += 1) ledger.addTombstone(`m${i}`);
    assert.equal(ledger.isTombstoned('m0'), false);
    assert.equal(ledger.isTombstoned('m1'), true);
  });

  test('forgetting a live write does not expose the message to stale snapshots', () => {
    const ledger = threadLedger({ maxEntries: 1 });
    ledger.markLiveWrite('a', 1000);
    ledger.markLiveWrite('b', 1001);
    assert.deepEqual(ids(ledger.reconcileSnapshot([msg('a'), msg('b')], [], 900)), ['a', 'b']);
  });
});

test('reconcileSnapshot invariants hold over random histories', () => {
  // Deterministic generator, so a failure reproduces from its round number.
  let seed = 0x2f6e2b1;
  const random = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const pick = (names) => names.filter(() => random(2) === 0);
  const names = ['a', 'b', 'c', 'd', 'e'];

  for (let round = 0; round < 5000; round += 1) {
    const ledger = threadLedger();
    const requestedAt = 500;
    const liveAt = new Map(pick(names).map((name) => [name, 490 + random(20)]));
    const dead = new Set(pick(names).filter(() => random(3) === 0));
    const pending = new Set(pick(names).filter(() => random(3) === 0));
    for (const [name, at] of liveAt) ledger.markLiveWrite(`opt-${name}`, at);
    for (const name of dead) ledger.addTombstone(`opt-${name}`);
    for (const name of pending) ledger.markPendingReplacement(`opt-${name}`);

    const prev = pick(names).map((name) => msg(`opt-${name}`, { text: `live ${name}` }));
    const snapshot = pick(names)
      .sort(() => random(3) - 1)
      .map((name) => msg(`srv-${name}`, { optimisticId: `opt-${name}`, text: `server ${name}` }));
    const next = ledger.reconcileSnapshot(prev, snapshot, requestedAt);

    const nameOf = (row) => sendKeyOf(row).slice(4);
    const inPrev = new Set(prev.map(nameOf));
    const inSnapshot = new Set(snapshot.map(nameOf));
    const expected = names.filter((name) => {
      if (dead.has(name)) return false;
      if (inSnapshot.has(name)) return true;
      if (!inPrev.has(name) || pending.has(name)) return false;
      return !(requestedAt > (liveAt.get(name) ?? Infinity));
    });
    assert.deepEqual(next.map(nameOf).sort(), expected, `round ${round}: membership`);

    for (const row of next) {
      const name = nameOf(row);
      const live = inPrev.has(name) && (!inSnapshot.has(name) || (liveAt.get(name) ?? 0) >= requestedAt);
      assert.equal(row.id, `${inSnapshot.has(name) ? 'srv' : 'opt'}-${name}`, `round ${round}: id`);
      assert.equal(row.text, `${live ? 'live' : 'server'} ${name}`, `round ${round}: text`);
    }

    const survivors = prev.map(nameOf).filter((name) => expected.includes(name));
    assert.deepEqual(
      next.map(nameOf).filter((name) => inPrev.has(name)),
      survivors,
      `round ${round}: existing rows keep their order`,
    );
  }
});

describe('pure helpers', () => {
  test('sendKeyOf is stable across the optimistic to persisted swap', () => {
    assert.equal(sendKeyOf({ id: 'opt-1' }), 'opt-1');
    assert.equal(sendKeyOf({ id: 'srv-1', optimisticId: 'opt-1' }), 'opt-1');
    assert.equal(sendKeyOf({ id: 'srv-1', optimisticId: '' }), 'srv-1');
  });

  test('isTurnCompletionEvent ignores reconnects and turns still running', () => {
    for (const event of [
      {},
      { type: 'message' },
      { type: 'heartbeat', generating: false },
      { type: 'turn', reason: 'started' },
      { type: 'turn', generating: false, reason: 'reset' },
      { type: 'turn', generating: false, reason: 'sync' },
      { reason: 'reset' },
      { reason: 'sync' },
      { type: 'turn', generating: true },
      { type: 'turn', generating: true, reason: 'started' },
      null,
      undefined,
    ]) {
      assert.equal(isTurnCompletionEvent(event), false, JSON.stringify(event));
    }
    for (const event of [
      { type: 'turn', generating: false },
      { type: 'turn', generating: false, reason: 'completed' },
      { reason: 'stop' },
    ]) {
      assert.equal(isTurnCompletionEvent(event), true, JSON.stringify(event));
    }
  });

  test('shouldAnimateEntry plays once, and only when an event earned it', () => {
    const earned = new Set();
    const animated = new Set();
    assert.equal(shouldAnimateEntry('opt-1', earned, animated), false, 'first render earns nothing');
    assert.equal(animated.size, 0, 'a refusal does not use up the animation');

    earned.add('opt-1');
    assert.equal(shouldAnimateEntry('opt-1', earned, animated), true);
    assert.equal(shouldAnimateEntry('opt-1', earned, animated), false);
    assert.deepEqual([...animated], ['opt-1']);
  });

  test('a bubble animates once across the optimistic to persisted swap', () => {
    const ledger = threadLedger();
    const earned = new Set(['opt-1']);
    const animated = new Set();
    const before = [msg('opt-1', { text: 'hi' })];
    const after = ledger.reconcileSnapshot(before, [msg('srv-1', { optimisticId: 'opt-1' })], 2000);
    const plays = [before, after, after].map((rows) =>
      shouldAnimateEntry(sendKeyOf(rows[0]), earned, animated),
    );
    assert.deepEqual(plays, [true, false, false]);
  });
});
