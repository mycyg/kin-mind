import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = join(import.meta.dirname, '..');
const buildDir = mkdtempSync(join(root, '.test-compaction-resilience-'));
after(() => rmSync(buildDir, { recursive: true, force: true }));
const entries = ['compaction-archive', 'compaction-audit', 'compaction-identifiers', 'compaction-markers'];
await build({
  entryPoints: entries.map(name => join(root, 'src', name + '.ts')),
  outdir: buildDir, platform: 'node', format: 'esm', bundle: true, splitting: true, packages: 'external',
});
const [
  {
    ARCHIVES_TAG,
    CompactionArchiveStore,
    formatArchivePointerBlock,
    mergeArchiveRefs,
    parseArchivePointerBlock,
    stripArchivePointerBlock,
  },
  { auditCheckpointHandles, buildPostCompactionResumeReminder },
  {
    MAX_IDENTIFIERS,
    extractIdentifierAtoms,
    extractIdentifiers,
    identifierChecklist,
    looksLikeHandle,
  },
  { reconcileTruncatedReceipt, stripInternalMarkers },
] = await Promise.all(entries.map(name => import(pathToFileURL(join(buildDir, name + '.js')))));

const TARGET = '## 在办的事、文件与技术细节';

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'compaction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function readIndex(root) {
  return JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'));
}

function occurrences(text, needle) {
  return text.split(needle).length - 1;
}

describe('identifiers', () => {
  test('looksLikeHandle separates handles from prose', () => {
    const handles = [
      'abc1234', 'abcdef1', '0123456789abcdef0123456789abcdef01234567', 'src/index.ts', 'src/', 'https://a.dev/x',
      'localhost:3000', 'task12345', 'package.json', 'feature-login', 'snake_case_name', '文档/设计.md',
    ];
    const prose = [
      '', 'x', 'hello', 'deadbeef', 'two words', 'src/a b.ts', 'note:', '//', '::', 'and/or', 'N/A', 'T1',
      `a/${'b'.repeat(200)}`,
    ];
    for (const value of handles) assert.equal(looksLikeHandle(value), true, value);
    for (const value of prose) assert.equal(looksLikeHandle(value), false, value);
  });

  test('extracts code spans and bare URLs, latest mention wins, oldest first', () => {
    const text = [
      'start with `src/a.ts` and `plain`',
      '  see [docs](https://a.dev/wiki/Foo_(bar)), then `src/b.ts`.  ',
      'back to `src/a.ts`',
    ].join('\n');
    assert.deepEqual(extractIdentifiers(text), [
      { value: 'https://a.dev/wiki/Foo_(bar)', line: 'see [docs](https://a.dev/wiki/Foo_(bar)), then `src/b.ts`.' },
      { value: 'src/b.ts', line: 'see [docs](https://a.dev/wiki/Foo_(bar)), then `src/b.ts`.' },
      { value: 'src/a.ts', line: 'back to `src/a.ts`' },
    ]);
  });

  test('URLs end at CJK punctuation and are found inside command spans', () => {
    const values = extractIdentifiers('见 https://a.dev/x，再跑 `curl https://b.dev/y`。').map(({ value }) => value);
    assert.deepEqual(values, ['https://a.dev/x', 'https://b.dev/y']);
  });

  test('keeps the latest `max` handles and caps lines by code point', () => {
    const text = Array.from({ length: MAX_IDENTIFIERS + 50 }, (_, i) => `use \`file-${i}\``).join('\n');
    const all = extractIdentifiers(text);
    assert.equal(all.length, MAX_IDENTIFIERS);
    assert.equal(all[0].value, 'file-50');
    assert.equal(all.at(-1).value, `file-${MAX_IDENTIFIERS + 49}`);
    assert.deepEqual(extractIdentifiers(text, 2).map(({ value }) => value), ['file-248', 'file-249']);
    assert.deepEqual(extractIdentifiers(text, 0), []);

    const [{ line }] = extractIdentifiers(`\`a/b\` ${'😀'.repeat(300)}`);
    assert.equal([...line].length, 160);
    assert.ok(line.isWellFormed());
  });

  test('checklist has a stable format and does not nest when re-extracted', () => {
    assert.equal(identifierChecklist('nothing here'), '');
    const checklist = identifierChecklist('fix `src/a.ts` now');
    assert.equal(checklist, '\n\n<identifiers>\n- `src/a.ts` — fix `src/a.ts` now\n</identifiers>');
    assert.equal(identifierChecklist(checklist), checklist);
    const pair = identifierChecklist('move `a/b` to `c/d`');
    assert.equal(identifierChecklist(pair), pair);
  });

  test('atoms cover spans, URLs, paths and ids but not counts', () => {
    assert.deepEqual(
      extractIdentifierAtoms('- 修复src/a.ts:12的 `runTask`，见 https://a.dev/p/1. commit abc1234, KIN-42, #7'),
      ['runTask', 'https://a.dev/p/1', 'src/a.ts:12', 'abc1234', 'KIN-42', '#7'],
    );
    assert.deepEqual(extractIdentifierAtoms('run `git checkout feature/x-1` then `npm test`'), ['feature/x-1', 'npm test']);
    assert.deepEqual(extractIdentifierAtoms('312 tests, 3/5 done at 12:30, 0.95 ratio, and/or </identifiers>'), []);
  });
});

describe('checkpoint audit', () => {
  const handles = [
    'src/compaction-audit.ts', 'src/compaction-archive.ts', 'test/compaction-resilience.test.mjs', 'a1b2c3d',
    '9f8e7d6c5b4a', 'https://github.com/acme/kin/pull/481', 'https://ci.acme.dev/runs/99120', 'KIN-1', 'KIN-12',
    'KIN-123', 'feature/anti-amnesia', 'localhost:4317', 'session_01HX9', 'v2.4.1', 'v2.4.10', 'max-file-bytes',
    'db.sessions.idx_created', '/var/log/kin/worker.log',
  ];

  test('three rounds keep every handle exactly once, whatever the summariser drops or rewords', () => {
    const transcripts = [0, 6, 12].map((from) =>
      handles.slice(from, from + 6).map((handle) => `working on \`${handle}\` next`).join('\n'),
    );
    const summaries = [
      () => `# 摘要\n\n${TARGET}\n- 刚开始\n\n## 已完成的事\n- 无\n`,
      // Rewords everything it was given.
      (prior) => prior.replaceAll(/^- `(.+?)` — .*$/gm, '- 仍在处理（$1），稍后继续'),
      // Forgets everything.
      () => `# 摘要\n\n${TARGET}\n- 继续\n\n## 已完成的事\n- 无\n`,
    ];

    let previous = null;
    transcripts.forEach((transcript, round) => {
      const nextCheckpoint = summaries[round](previous);
      const inputs = { previousCheckpoint: previous, transcript, nextCheckpoint };
      const { checkpoint, appended } = auditCheckpointHandles(inputs);

      const expected = handles.slice(0, (round + 1) * 6);
      for (const handle of expected) {
        const owners = checkpoint.split('\n').filter((line) => extractIdentifierAtoms(line).includes(handle));
        assert.equal(owners.length, 1, `round ${round + 1}: ${handle} on ${owners.length} lines`);
      }
      assert.equal(appended.length, [6, 6, 18][round]);
      assert.ok(checkpoint.indexOf(appended[0]) < checkpoint.indexOf('## 已完成的事'), 'inserted in the target section');
      assert.deepEqual(auditCheckpointHandles({ ...inputs, nextCheckpoint: checkpoint }), { checkpoint, appended: [] });
      previous = checkpoint;
    });
  });

  test('a shorter handle is not hidden by a longer one that contains it', () => {
    const { appended } = auditCheckpointHandles({
      previousCheckpoint: `${TARGET}\n- \`KIN-1\`\n- \`src/a.ts\`\n- \`v1.2\`\n- \`src/lib/\``,
      transcript: '',
      nextCheckpoint: `${TARGET}\n- KIN-12, src/a.tsx, pkg/src/a.ts, v1.2.3 和 src/lib`,
    });
    assert.deepEqual(appended, ['- `KIN-1`', '- `src/a.ts`', '- `v1.2`']);
  });

  test('bare handles survive rewording followed by a round that drops them', () => {
    const handles = ['package.json', 'max-file-bytes', 'db_idx', 'T1', '文档/设计.md'];
    const previousCheckpoint = handles.map((h) => `- edit \`${h}\``).join('\n');
    const nextCheckpoint = handles.map((h) => `- check ${h}`).join('\n');
    const reworded = auditCheckpointHandles({ previousCheckpoint, transcript: '', nextCheckpoint });
    assert.deepEqual(reworded.appended, []);
    const restored = auditCheckpointHandles({ previousCheckpoint: reworded.checkpoint, transcript: '', nextCheckpoint: TARGET });
    assert.deepEqual(restored.appended.flatMap(extractIdentifierAtoms), handles);
  });

  test('longer paths, qualified ids and URL parameters do not cover distinct handles', () => {
    const { appended } = auditCheckpointHandles({
      previousCheckpoint: '- `src/a.ts`\n- `job:123`\n- `T-1`',
      transcript: '',
      nextCheckpoint: '- /src/a.ts and queue:job:123 and https://example.org/?tag=T-1',
    });
    assert.deepEqual(appended, ['- `src/a.ts`', '- `job:123`', '- `T-1`']);
  });

  test('rephrasing hyphenated prose does not resurrect a covered line', () => {
    const nextCheckpoint = '- inspect `src/a.ts` on feature-login';
    const { appended } = auditCheckpointHandles({
      previousCheckpoint: '- re-check src/a.ts\n- `feature-login`',
      transcript: '',
      nextCheckpoint,
    });
    assert.deepEqual(appended, []);
    const restored = auditCheckpointHandles({ previousCheckpoint: nextCheckpoint, transcript: '', nextCheckpoint: '- check src/a.ts' });
    assert.deepEqual(restored.appended, [nextCheckpoint]);
  });

  test('a generated checklist keeps completion markers and groups shared context', () => {
    const transcript = identifierChecklist('- [x] `old/file.ts`\n- move `a/b` to `c/d`');
    const { checkpoint, appended } = auditCheckpointHandles({ transcript, nextCheckpoint: TARGET });
    assert.equal(appended.length, 1);
    assert.deepEqual(extractIdentifierAtoms(appended[0]).sort(), ['a/b', 'c/d']);
    assert.deepEqual(auditCheckpointHandles({ transcript, nextCheckpoint: checkpoint }).appended, []);
  });

  test('finished work is not brought back', () => {
    const previousCheckpoint = [
      TARGET,
      '- [x] `done/checkbox.ts`',
      '  - detail in `done/nested.ts`',
      '  - [ ] follow-up in `open/nested.ts`',
      '- ✅ `done/emoji.ts`',
      '- ~~`done/struck.ts`~~',
      '- `done/suffix.ts`（已完成）',
      '- 确认 `open/question.ts` 是否已完成',
      '- [ ] `open/task.ts`',
      '```sh',
      '# 已完成 is a comment here, not a heading',
      '```',
      '- `open/after-fence.ts`',
      '## 已完成的事',
      '- `done/section.ts`',
      '### 细节',
      '- `done/subsection.ts`',
      '## 未完成',
      '- `open/other-section.ts`',
      `<${ARCHIVES_TAG}>`,
      '{"path":"/archives/s/c1.md","compactionId":"c1","messageCount":9}',
      `</${ARCHIVES_TAG}>`,
    ].join('\n');
    const { appended } = auditCheckpointHandles({ previousCheckpoint, transcript: '', nextCheckpoint: TARGET });
    assert.deepEqual(appended.flatMap(extractIdentifierAtoms), [
      'open/nested.ts', 'open/question.ts', 'open/task.ts', 'open/after-fence.ts', 'open/other-section.ts',
    ]);
  });

  test('custom headings, fallback section, line cap and untouched output', () => {
    const custom = auditCheckpointHandles({
      previousCheckpoint: '## Shipped\n- `old/x.ts`\n## Work\n- `new/y.ts`',
      transcript: '',
      nextCheckpoint: '## Work\n- tidy\n\n## Shipped\n- things\n',
      targetHeading: 'Work',
      doneHeading: 'Shipped',
    });
    assert.equal(custom.checkpoint, '## Work\n- tidy\n- `new/y.ts`\n\n## Shipped\n- things\n');

    const transcript = Array.from({ length: 30 }, (_, i) => `see \`mod/${i}.ts\``).join('\n');
    const first = auditCheckpointHandles({ transcript, nextCheckpoint: '# Summary' });
    assert.equal(first.appended.length, 24);
    assert.match(first.appended[0], /mod\/29\.ts/, 'newest handles win the budget');
    const second = auditCheckpointHandles({ transcript, nextCheckpoint: first.checkpoint });
    assert.equal(second.appended.length, 6);
    assert.equal(occurrences(second.checkpoint, '## Active Handles'), 1);
    assert.equal(auditCheckpointHandles({ transcript, nextCheckpoint: 'x', maxAppendedLines: 0 }).checkpoint, 'x');

    const nextCheckpoint = 'keeps `a/b`  \r\n\r\n\r\n';
    assert.equal(auditCheckpointHandles({ transcript: '`a/b`', nextCheckpoint }).checkpoint, nextCheckpoint);
  });
});

describe('resume reminder', () => {
  test('lists unfinished work only', () => {
    const reminder = buildPostCompactionResumeReminder(
      `# 摘要\n\n## 背景\n- 背景信息\n\n${TARGET}\n- 修 \`src/a.ts\`\n- [x] 写文档\n\n## Next Steps\n1. run the suite\n\n## 已完成\n- 发布`,
    );
    assert.match(reminder, /在办的事、文件与技术细节\n- 修 `src\/a\.ts`\n/);
    assert.match(reminder, /Next Steps\n1\. run the suite\n/);
    assert.doesNotMatch(reminder, /写文档|背景信息|发布/);
  });

  test('is empty when nothing is left, and honours custom headings', () => {
    const finished = `${TARGET}\n- [x] all of it\n\n## 待办\n- 无\n\n## Pending\nNone.\n\n## Inactive\n- old idea\n`;
    assert.equal(buildPostCompactionResumeReminder(finished), '');
    assert.equal(buildPostCompactionResumeReminder('## Pending\n- [ ] None\n## 待办\n- 暂无'), '');
    assert.equal(buildPostCompactionResumeReminder(finished + identifierChecklist('`a/b`')), '');
    assert.equal(buildPostCompactionResumeReminder(''), '');
    assert.match(buildPostCompactionResumeReminder('## Queue\n- ship it', ['Queue']), /Queue\n- ship it/);
    assert.equal(buildPostCompactionResumeReminder('## 待办\n- ship it', ['Queue']), '');
  });

  test('stays concise', () => {
    const items = Array.from({ length: 50 }, (_, i) => `- item ${i} ${'x'.repeat(500)}`).join('\n');
    const reminder = buildPostCompactionResumeReminder(`## TODO\n${items}`);
    assert.match(reminder, /\(30 more lines in the checkpoint\)/);
    assert.ok(reminder.length < 6000);
  });
});

describe('archive store', () => {
  test('writes greppable Markdown with raw text blocks and no binary', (t) => {
    const root = tempRoot(t);
    const store = new CompactionArchiveStore(root);
    const png = 'iVBORw0KGgo'.repeat(500);
    const hashes = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(40, 'a')).join('\n');
    const circular = { name: 'loop' };
    circular.self = circular;
    const ref = store.writeArchive({
      sessionId: 'session-1',
      compactionId: 'c1',
      messages: [
        { id: 'm1', role: 'user', text: 'first line\nsecond line', timestamp: '2026-01-01T00:00:00Z' },
        {
          id: 'm2',
          role: 'assistant',
          toolName: 'edit',
          toolArgs: {
            path: 'src/a.ts',
            strict: true,
            edits: [{ new_string: 'const a = "1";\n```\nconst b = 2;' }],
            command: 'grep "needle" src/a.ts',
            long: 'word '.repeat(60),
          },
        },
        {
          id: 'm3',
          role: 'tool',
          toolName: 'shot',
          isError: true,
          toolResult: { png, url: `data:image/png;base64,${png}`, raw: Buffer.alloc(9), hashes, circular },
        },
      ],
    });

    assert.deepEqual(ref, { path: join(root, 'session-1', 'c1.md'), compactionId: 'c1', messageCount: 3 });
    const text = readFileSync(ref.path, 'utf8');
    assert.ok(text.includes('first line\nsecond line'));
    assert.ok(text.includes('````text\nconst a = "1";\n```\nconst b = 2;\n````'));
    assert.ok(text.includes('\ngrep "needle" src/a.ts\n'));
    assert.ok(text.includes(`\n${'word '.repeat(60)}\n`));
    assert.ok(text.includes('"strict": true'));
    assert.ok(!text.includes('\\n'));
    assert.ok(text.includes(`[binary omitted: ${png.length} chars]`));
    assert.ok(text.includes(`[binary omitted: ${png.length + 22} chars]`));
    assert.ok(text.includes('[binary omitted: 9 bytes]'));
    assert.ok(!text.includes(png));
    assert.ok(text.includes(hashes), 'a list of commit hashes is not base64');
    assert.ok(text.includes('[circular]'));

    assert.equal(statSync(ref.path).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'index.json')).mode & 0o777, 0o600);
    const { createdAt, ...entry } = readIndex(root)[ref.path];
    assert.ok(Number.isInteger(createdAt));
    assert.deepEqual(entry, {
      sessionId: 'session-1',
      compactionId: 'c1',
      sourceIds: ['m1', 'm2', 'm3'],
      bytes: statSync(ref.path).size,
    });
    assert.deepEqual(readdirSync(dirname(ref.path)), ['c1.md'], 'no temp files left');
  });

  test('hostile or colliding ids stay inside the root and apart', (t) => {
    const root = tempRoot(t);
    const store = new CompactionArchiveStore(root);
    const paths = ['../../x', 'a/b', 'a_b', '', '.', 'index.json', '会话'].map((sessionId) => {
      const { path } = store.writeArchive({ sessionId, compactionId: '../c', messages: [{ role: 'user', text: sessionId }] });
      assert.equal(dirname(dirname(path)), root);
      return path;
    });
    assert.equal(new Set(paths).size, paths.length);
    assert.equal(Object.keys(readIndex(root)).length, paths.length);
  });

  test('enforces the file cap on a character boundary and prunes the oldest archives', (t) => {
    const root = tempRoot(t);
    const capped = new CompactionArchiveStore(root, { maxFileBytes: 1000 });
    const { path } = capped.writeArchive({
      sessionId: 's',
      compactionId: 'big',
      messages: [{ role: 'user', text: '好'.repeat(2000) }],
    });
    const text = readFileSync(path, 'utf8');
    assert.ok(statSync(path).size <= 1000);
    assert.match(text, /好\n\[TRUNCATED for storage: .+\]\n$/);
    assert.ok(!text.includes('\ufffd'));

    const small = new CompactionArchiveStore(root, { maxStoreBytes: 2500 });
    const write = (sessionId, compactionId, size = 800) =>
      small.writeArchive({ sessionId, compactionId, messages: [{ role: 'user', text: 'word '.repeat(size / 5) }] }).path;
    const [a, b, c] = [write('s1', 'a'), write('s1', 'b'), write('s2', 'c')];
    assert.deepEqual([path, a, b, c].map(existsSync), [false, false, true, true]);
    assert.ok(!existsSync(dirname(path)), 'emptied session directory is removed');
    assert.deepEqual(Object.keys(readIndex(root)), [b, c]);
    const huge = write('s3', 'huge', 5000);
    assert.deepEqual(Object.keys(readIndex(root)), [huge], 'the archive just written always survives');
    assert.ok(statSync(huge).size <= 2500, 'a single archive must also fit within the store');
  });

  test('reading an archive keeps it ahead of less recently used archives across sessions', (t) => {
    const root = tempRoot(t);
    const store = new CompactionArchiveStore(root, { maxStoreBytes: 1000 });
    const write = (id) => store.writeArchive({
      sessionId: id, compactionId: id, messages: [{ role: 'user', text: 'word '.repeat(80) }],
    }).path;
    const a = write('a');
    const b = write('b');
    store.readArchive({ path: a });
    const c = write('c');
    assert.deepEqual([a, b, c].map(existsSync), [true, false, true]);
  });

  test('reads by page or by grep and refuses paths outside the store', (t) => {
    const root = tempRoot(t);
    const store = new CompactionArchiveStore(root);
    const body = Array.from({ length: 500 }, (_, i) => `row ${i}${i % 100 ? '' : ' Needle(x)'}`).join('\n');
    const { path } = store.writeArchive({ sessionId: 's', compactionId: 'c', messages: [{ role: 'user', text: body }] });

    const page = store.readArchive({ path });
    assert.equal(page.lines.length, 200);
    assert.equal(page.truncated, true);
    assert.equal(page.totalLines, readFileSync(path, 'utf8').split('\n').length - 1);
    const at = page.lines.indexOf('row 0 Needle(x)');
    assert.deepEqual(store.readArchive({ path, offset: at + 498, limit: 10 }), {
      path,
      totalLines: page.totalLines,
      lines: ['row 498', 'row 499'],
      truncated: false,
    });

    const grep = (pattern, limit) => store.readArchive({ path, grep: pattern, limit });
    assert.equal(grep('needle').lines.length, 5);
    assert.equal(grep('needle(x)').lines.length, 5, 'literal text that is also a regex');
    assert.equal(grep('needle(').lines.length, 5, 'invalid regex falls back to literal');
    assert.deepEqual(grep('^ROW 49[89]$').lines, ['row 498', 'row 499']);
    assert.deepEqual([grep('needle', 2).lines.length, grep('needle', 2).truncated], [2, true]);

    const outside = join(dirname(root), 'outside.md');
    symlinkSync('/etc', join(root, 'link'));
    for (const bad of ['../../etc/passwd', '/etc/passwd', outside, `${root}-sibling/c.md`, '.', '', 'link/hosts']) {
      assert.throws(() => store.readArchive({ path: bad }), /outside the archive store/, bad);
    }
  });

  test('purgeBySources deletes every archive touching an erased id', (t) => {
    const root = tempRoot(t);
    const store = new CompactionArchiveStore(root);
    const write = (sessionId, compactionId, sourceIds, id) =>
      store.writeArchive({ sessionId, compactionId, sourceIds, messages: [{ id, role: 'user', text: 'secret' }] }).path;
    const a = write('s1', 'a', ['m1', 'm2']);
    const b = write('s1', 'b', ['m3']);
    const c = write('s2', 'c', ['m2', 'm4']);
    const d = write('s3', 'd', ['m5'], 'm1');
    writeFileSync(`${a}.crashed.tmp`, 'secret');

    assert.deepEqual(store.purgeBySources(['nope']), { removedPaths: [], remaining: 4 });
    assert.deepEqual(store.purgeBySources(new Set(['m2'])), { removedPaths: [a, c], remaining: 2 });
    assert.deepEqual([a, b, c, d].map(existsSync), [false, true, false, true]);
    assert.deepEqual(readdirSync(join(root, 's1')), ['b.md'], 'crash leftovers go too');
    assert.ok(!existsSync(join(root, 's2')));
    assert.deepEqual(Object.keys(readIndex(root)), [b, d]);

    rmSync(b);
    assert.deepEqual(store.purgeBySources(['m1', 'm3']), { removedPaths: [b, d], remaining: 0 });

    writeFileSync(join(root, 'index.json'), '{broken');
    assert.throws(() => store.purgeBySources(['m1']), 'a corrupt index must not look like a clean purge');
  });

  test('pointer block round-trips and merges by path', () => {
    const refs = [
      { path: '/a/s 1/c1.md', compactionId: 'c1', messageCount: 3 },
      { path: `/a/</${ARCHIVES_TAG}>/"c2".md`, compactionId: 'c|2', messageCount: 0 },
    ];
    const block = formatArchivePointerBlock(refs);
    assert.deepEqual(parseArchivePointerBlock(`before\n\n${block}\n\nafter`), refs);
    assert.equal(stripArchivePointerBlock(`before\n\n${block}\n\nafter`), 'before\n\nafter');
    assert.equal(stripArchivePointerBlock(`before\n\n${block}`), 'before');
    assert.equal(formatArchivePointerBlock([]), '');
    assert.deepEqual(parseArchivePointerBlock(`<${ARCHIVES_TAG}>\n{oops\n{"path":1}\n</${ARCHIVES_TAG}>`), []);

    const newer = { ...refs[0], messageCount: 9 };
    assert.deepEqual(mergeArchiveRefs(refs, newer), [refs[1], newer]);
    assert.deepEqual(mergeArchiveRefs(refs, null), refs);
  });
});

describe('markers', () => {
  test('stripInternalMarkers removes bookkeeping and nothing else', () => {
    const block = formatArchivePointerBlock([{ path: '/a/c.md', compactionId: 'c', messageCount: 1 }]);
    const cases = [
      [`Hello\n\n${block}\n\nWorld`, 'Hello\n\nWorld'],
      [`${block}\n\nWorld`, 'World'],
      ['head\n[TRUNCATED for storage: kept 10 of 99 chars [sha 1a]]', 'head'],
      ['head\n...[compacted 1200 chars of output]...\ntail', 'head\ntail'],
      ['a...[compacted 12 chars]...b', 'ab'],
      ['one...[compacted 12 chars]...\n...[compacted 5 chars]...two', 'one\ntwo'],
      ['one...[compacted 12 chars from [tool]]...two', 'onetwo'],
      [`a\n[TRUNCATED for storage: x]\n...[compacted 1 chars]...\n${block}\nb`, 'a\nb'],
      [`Unclosed <${ARCHIVES_TAG}> mention.\n\nBody\n\n${block}`, `Unclosed <${ARCHIVES_TAG}> mention.\n\nBody`],
    ];
    for (const [input, expected] of cases) assert.equal(stripInternalMarkers(input), expected);

    const normal = [
      '  spaced\r\n\r\n\r\ntext  \n', 'wait... [see note]...', '[TRUNCATED] table', '...[compacted soil]...',
      `use \`<${ARCHIVES_TAG}>…</${ARCHIVES_TAG}>\` and \`[TRUNCATED for storage: why]\``,
    ];
    for (const text of normal) assert.equal(stripInternalMarkers(text), text);
  });

  test('reconcileTruncatedReceipt corrects flags only when content changed', () => {
    const receipt = {
      complete: true, outputComplete: true, stderrComplete: false, truncated: false, outputTruncated: false,
      isIncomplete: true, bodyComplete: 'yes', exitCode: 0,
    };
    const snapshot = { ...receipt };
    assert.deepEqual(reconcileTruncatedReceipt(receipt, 'full output', 'full'), {
      ...receipt, complete: false, outputComplete: false, truncated: true, outputTruncated: true,
    });
    assert.deepEqual(receipt, snapshot, 'input is not mutated');

    const ansiOnly = reconcileTruncatedReceipt(receipt, '\x1b[31mred\x1b[0m\r\nline\r\n', 'red\nline\n');
    assert.deepEqual(ansiOnly, receipt);

    const incomplete = { outputComplete: false };
    assert.deepEqual(reconcileTruncatedReceipt(incomplete, 'same', 'same'), { outputComplete: false });
    assert.deepEqual(reconcileTruncatedReceipt(incomplete, 'long', 'l'), { outputComplete: false });
    assert.deepEqual(reconcileTruncatedReceipt({ exitCode: 1 }, 'long', 'l'), { exitCode: 1 });
  });
});
