import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import {
  capRenderedMemoryText,
  filterOmittedRecallIds,
  isNoiseMemoryText,
  describeSleepNoise,
  stripLeadingSpeakerPrefix,
} from '../src/recall-clean.ts';

const OBJECT_PATH = 'attachments/v1/objects/abcdef0123456789';

describe('stripLeadingSpeakerPrefix', () => {
  const strips = (line, speaker, body, options) =>
    assert.deepEqual(stripLeadingSpeakerPrefix(line, options), { speaker, body }, line);
  const keeps = (line, options) => strips(line, null, line.trim(), options);

  test('returns an empty body for empty or whitespace-only input', () => {
    strips('', null, '');
    strips(' \t\n ', null, '');
  });

  test('strips an ASCII-colon label with or without following whitespace', () => {
    strips('alice: likes tea', 'alice', 'likes tea');
    strips('alice:likes tea', 'alice', 'likes tea');
  });

  test('strips a full-width-colon label', () => {
    strips('alice\uFF1Alikes tea', 'alice', 'likes tea');
    strips('\u7528\u6237\uFF1A \u4F60\u597D', '\u7528\u6237', '\u4F60\u597D');
  });

  test('trims around the line, the label and the body', () => {
    strips('  alice  :   likes tea  ', 'alice', 'likes tea');
  });

  test('accepts labels with spaces, digits and sentence punctuation', () => {
    strips('Dr. Alice B-2: hello', 'Dr. Alice B-2', 'hello');
    strips('Agent 7: ready', 'Agent 7', 'ready');
    strips('Step 2: 30 minutes', 'Step 2', '30 minutes');
  });

  test('returns the speaker even when nothing follows the colon', () => {
    strips('Alice:', 'Alice', '');
    strips('Alice\uFF1A  ', 'Alice', '');
  });

  test('strips only the first label', () => {
    strips('alice: bob: hello', 'alice', 'bob: hello');
    strips('alice: see https://example.invalid/a', 'alice', 'see https://example.invalid/a');
    strips('alice: 14:30 works', 'alice', '14:30 works');
  });

  test('keeps lines without a colon or without a label', () => {
    keeps('alice likes tea');
    keeps('  alice likes tea  ');
    keeps('  14:30 standup \n');
    keeps(': no label');
    keeps('\uFF1A no label');
  });

  test('keeps URLs and mailto links at the start or after leading words', () => {
    keeps('http://example.invalid');
    keeps('https://example.invalid/a?b=c');
    keeps('ftp://example.invalid/file');
    keeps('file:///tmp/item-001');
    keeps('custom+scheme.v1-x://thing');
    keeps('HTTPS://EXAMPLE.INVALID');
    keeps('mailto:alice@example.invalid');
    keeps('MAILTO:alice@example.invalid');
    keeps('See https://example.invalid');
    keeps('Write to mailto:alice@example.invalid');
  });

  test('keeps ports and ratios without losing spaced or full-width numeric messages', () => {
    keeps('localhost:3000');
    keeps('host:8080');
    keeps('127.0.0.1:8080/api');
    keeps('127.0.0.1:80 is up');
    keeps('host2:8080 is up');
    keeps('See localhost:3000 for details');
    keeps('Weekly 1:1 with bob');
    keeps('Aspect ratio 16:9 landscape');
    strips('Alice: 3000', 'Alice', '3000');
    strips('Alice\uFF1A3000', 'Alice', '3000');
    strips('\u5C0F\u5149\uFF1A14:30', '\u5C0F\u5149', '14:30');
  });

  test('keeps clock times, dates and purely numeric labels', () => {
    keeps('14:30');
    keeps('9:05 standup');
    keeps('09:05:12 started');
    keeps('2026: a plan');
    keeps('2026-01-02: a plan');
    keeps('10 - 12: a slot');
    keeps('\uFF11\uFF14\uFF1A\uFF13\uFF10');
    keeps('Meeting at 14:30');
    keeps('\u4E0B\u534814\uFF1A30');
    keeps('2026-01-02T14:30:00Z started');
    keeps('Standup is 9-10:30 daily');
    keeps('Alice is in UTC-05:00');
    keeps('\u4F1A\u8B70\u306F\uFF11\uFF14\uFF1A\uFF13\uFF10\u304B\u3089');
  });

  test('does not mistake a numbered label for a clock time', () => {
    strips('alice7:42 items', 'alice7', '42 items');
    strips('item-07:42 items', 'item-07', '42 items');
    strips('Room 12:345 items', 'Room 12', '345 items');
    strips('Agent 2:80 items', 'Agent 2', '80 items');
    strips('Agent \uFF11\uFF12\uFF13\uFF1A30', 'Agent \uFF11\uFF12\uFF13', '30');
  });

  test('keeps JSON-like lines', () => {
    keeps('{"alice": 1}');
    keeps('{alice: 1}');
    keeps('["alice: hi"]');
    keeps('"alice": "hi"');
    keeps("'alice': 'hi'");
  });

  test('keeps structured internal IDs', () => {
    for (const prefix of ['mem', 'src', 'graph', 'work', 'share', 'art', 'desire', 'evt']) {
      keeps(`${prefix}_abc123: a record`);
      keeps(`- ${prefix}_001: a record`);
    }
    strips('art: a topic', 'art', 'a topic');
    strips('smart_alice: hi', 'smart_alice', 'hi');
  });

  test('keeps labels containing structural punctuation or a line break', () => {
    for (const char of '/?#={}[]\n\r') keeps(`al${char}ice: hi`);
    for (const char of '\uFF0F\uFF1F\uFF03\uFF1D\uFF5B\uFF5D\uFF3B\uFF3D') keeps(`al${char}ice\uFF1Ahi`);
    strips('alice:/tmp/item-001 is ready', 'alice', '/tmp/item-001 is ready');
  });

  test('limits the trimmed label to maxSpeakerChars', () => {
    strips(`${'a'.repeat(24)} : hi`, 'a'.repeat(24), 'hi');
    keeps(`${'a'.repeat(25)}: hi`);
    strips('alice: hi', 'alice', 'hi', { maxSpeakerChars: 5 });
    keeps('alice: hi', { maxSpeakerChars: 4 });
    strips(`${'a'.repeat(25)}: hi`, 'a'.repeat(25), 'hi', { maxSpeakerChars: 25 });
    keeps(`${'a'.repeat(25)}: hi`, {});
  });
});

describe('isNoiseMemoryText', () => {
  const noise = (text, options) => assert.equal(isNoiseMemoryText(text, options), true, text);
  const kept = (text, options) => assert.equal(isNoiseMemoryText(text, options), false, text);

  test('treats empty and whitespace-only text as noise', () => {
    noise('');
    noise(' \t\n ');
  });

  test('keeps ordinary human sentences', () => {
    kept('alice prefers oolong tea.');
    kept('ok');
    kept('\u7528\u6237\u559C\u6B22\u8336');
    kept('The receipt is in the attachments folder.');
  });

  test('sleep labels cover only whole machine rows at the threshold', () => {
    for (const text of ['\u54c8\u54c8\u54c8\u54c8', '\u54c8'.repeat(25), 'Python', 'OK', 'Bash', '\u4eca\u5929\u7528 Python \u6253\u5f00 report.txt',
      '\u5173\u4e8e view_image \u7684\u7528\u6cd5', '\u8d44\u6599\u89c1 https://example.invalid/' + 'a'.repeat(130) + ' \u3002',
      'A'.repeat(24), 'Ab12+/'.repeat(19)+'abcde', '{"text":null,"message":"\u6709\u5185\u5bb9"}']) {
      kept(text)
      assert.equal(describeSleepNoise(text), null)
    }
    for (const text of ['A'.repeat(25), 'Ab12+/'.repeat(20), 'data:image/png;base64,'+'Ab12+/'.repeat(20)]) {
      noise(text)
      assert.equal(describeSleepNoise(text), '\u65e0\u6548\u56fe\u7247/\u7f16\u7801\u7f13\u5b58')
    }
    for (const text of ['view_image', 'image_genimagegen', 'read_file']) {
      noise(text)
      assert.equal(describeSleepNoise(text), '\u5185\u90e8\u5de5\u5177\u8bb0\u5f55')
    }
    assert.equal(describeSleepNoise('{"text":null}'), '\u7a7a\u767d\u6d88\u606f\u8bb0\u5f55')
  })

  test('flags bare object paths, nested or repeated', () => {
    noise(OBJECT_PATH);
    noise(`  ${OBJECT_PATH}\n`);
    noise(`.data/store-1/${OBJECT_PATH}.png`);
    noise(OBJECT_PATH.toUpperCase());
    noise('attachments/v1/objects/abcdef012345');
    noise('attachments/v12/objects/abcdef01-2345_6789');
    noise(`${OBJECT_PATH} ${OBJECT_PATH}\n${OBJECT_PATH}`);
    noise(`${OBJECT_PATH}, ${OBJECT_PATH};`);
  });

  test('ignores wrapper labels, brackets and punctuation around a path', () => {
    noise(`file: ${OBJECT_PATH}`);
    noise(`Path: ${OBJECT_PATH}`);
    noise(`files\uFF1A ${OBJECT_PATH}`);
    noise(`attachment: (${OBJECT_PATH})`);
    noise(`[ ${OBJECT_PATH} ]`);
    noise(`- ${OBJECT_PATH} --`);
  });

  test('keeps a path accompanied by four or more word characters', () => {
    kept(`alice shared the garden photo ${OBJECT_PATH}`);
    kept(`file: ${OBJECT_PATH} is the garden photo`);
    noise(`abc ${OBJECT_PATH}`);
    kept(`abcd ${OBJECT_PATH}`);
    kept(`2026 ${OBJECT_PATH}`);
    kept(`\u092E\u0947\u0930\u0940 \u092E\u093E\u0901 ${OBJECT_PATH}`); // vowel signs count
    noise(`\u82B1\u56ED\u7167 ${OBJECT_PATH}`);
    kept(`\u82B1\u56ED\u7167\u7247 ${OBJECT_PATH}`);
  });

  test('counts a wrapper word used as prose', () => {
    kept(`profile: ${OBJECT_PATH}`);
    kept(`file ${OBJECT_PATH}`);
  });

  test('recognises compact path wrappers and file cues from rendered Chinese recall', () => {
    const path = '.dsh/attachments/v1/objects/' + '0123456789abcdef'.repeat(4);
    noise(path);
    noise('file:' + path);
    noise('[' + path + ']');
    noise('/home/user/' + path);
    noise('\u6587\u4EF6\u8DEF\u5F84\uFF1A' + path + '\uFF1B' + path);
    const cue = '\uFF08\u6587\u4EF6\u8DEF\u5F84\uFF1A' + path + '\uFF09';
    const speaker = '\u5C0F\u5149\uFF1A';
    const body = (caption) => stripLeadingSpeakerPrefix(speaker + caption + cue).body;
    noise(stripLeadingSpeakerPrefix(speaker + path).body);
    noise(body('\u82B1\u56ED\u7167'));
    kept(body('\u82B1\u56ED\u7167\u7247'));
    const excerpt = capRenderedMemoryText(body('\u8336'.repeat(500)), {
      preserveSuffixPattern: /\uFF08\u6587\u4EF6\u8DEF\u5F84\uFF1A[^\uFF09]+\uFF09$/,
    });
    assert.ok(excerpt.truncated && excerpt.text.endsWith('...' + cue) && excerpt.text.length <= 450);
    kept('https://example.invalid/' + path);
  });

  test('keeps near-miss paths', () => {
    kept('attachments/v1/objects/short');
    kept('attachments/v1/objects/abcdef01234');
    kept('attachments/vx/objects/abcdef0123456789');
    kept('attachments/v1/items/abcdef0123456789');
    kept(`x${OBJECT_PATH}`);
    kept(`${OBJECT_PATH}!`);
  });

  test('honours a custom pattern, global or not, without moving its lastIndex', () => {
    noise('blob-1 blob-2', { internalPathPattern: /blob-\d/ });
    kept(OBJECT_PATH, { internalPathPattern: /blob-\d/ });
    const pattern = /blob-\d/g;
    pattern.lastIndex = 5;
    noise('blob-1', { internalPathPattern: pattern });
    assert.equal(pattern.lastIndex, 5);
  });

  test('gives stable answers across repeated calls', () => {
    for (let i = 0; i < 3; i++) noise(OBJECT_PATH);
  });

  test('stays fast on dotted near-miss paths', () => {
    const started = performance.now();
    kept(`${'.a/'.repeat(25)}${OBJECT_PATH}!`);
    kept('.a/'.repeat(100_000) + '.dsh/' + OBJECT_PATH + '!');
    assert.ok(performance.now() - started < 1000);
  });

  test('flags receipt JSON for every receipt key', () => {
    for (const key of [
      'account_basis',
      'delivery_receipt',
      'model_requests',
      'cache_hit',
      'usage_strength',
      'receipt_id',
      'receipt',
      'provider_receipt',
    ]) {
      noise(JSON.stringify({ [key]: null, other: 1 }));
    }
    noise(` \n${JSON.stringify({ receipt_id: 'item-001', nested: { ok: true } }, null, 2)}\n`);
  });

  test('keeps receipt JSON that carries human content', () => {
    for (const key of ['summary', 'text', 'content', 'message', 'title']) {
      kept(JSON.stringify({ receipt_id: 'item-001', [key]: 'alice likes tea' }));
      noise(JSON.stringify({ receipt_id: 'item-001', [key]: '  ' }));
      noise(JSON.stringify({ receipt_id: 'item-001', [key]: 7 }));
    }
  });

  test('keeps JSON without a top-level receipt key, and non-object JSON', () => {
    kept('{}');
    kept('{"name":"alice"}');
    kept('{"receipt_note":"alice returned the kettle"}');
    kept('{"nested":{"receipt_id":"item-001"}}');
    kept('[{"receipt_id":"item-001"}]');
    kept('null');
  });

  test('keeps invalid JSON and JSON surrounded by prose', () => {
    kept('{receipt_id: item-001}');
    kept('{"receipt_id":"item-001"} and {"receipt_id":"item-002"}');
    kept('alice sent {"receipt_id":"item-001"}');
    kept('{"receipt_id":"item-001"} from alice');
  });
});

describe('capRenderedMemoryText', () => {
  const words = 'word '.repeat(200).trimEnd();
  const annotation = ' [file: notes/item-001.md]';
  const annotationPattern = /\s*\[file: [^\]]+\]$/;
  const unchanged = (text, options) =>
    assert.deepEqual(capRenderedMemoryText(text, options), { text, truncated: false });

  test('returns text within the limit unchanged', () => {
    unchanged('');
    unchanged('alice likes tea');
    unchanged('x'.repeat(450));
    unchanged('x'.repeat(60), { maxChars: 60 });
  });

  test('treats a zero or negative limit as no cap', () => {
    unchanged(words, { maxChars: 0 });
    unchanged(words, { maxChars: -1 });
  });

  test('caps at 450 characters by default', () => {
    const result = capRenderedMemoryText('x'.repeat(451));
    assert.deepEqual(result, { text: `${'x'.repeat(447)}...`, truncated: true });
  });

  test('names the item in the default suffix when an ID is given', () => {
    const suffix = '... [excerpted; id=item-001]';
    const { text } = capRenderedMemoryText('x'.repeat(500), { itemId: 'item-001' });
    assert.equal(text, 'x'.repeat(450 - suffix.length) + suffix);
    for (const itemId of [null, '']) {
      assert.equal(capRenderedMemoryText('x'.repeat(500), { itemId }).text.slice(-4), 'x...');
    }
  });

  test('passes the item ID to a custom suffix and budgets for its length', () => {
    const excerptSuffix = (id) => `<cut ${id}>`;
    const cap = (itemId) => capRenderedMemoryText('x'.repeat(200), { maxChars: 100, itemId, excerptSuffix });
    assert.equal(cap('item-001').text, `${'x'.repeat(86)}<cut item-001>`);
    assert.equal(cap(undefined).text, `${'x'.repeat(90)}<cut null>`);
  });

  test('snaps to whitespace instead of splitting a word', () => {
    const { text } = capRenderedMemoryText(words, { maxChars: 100 });
    assert.equal(text, `${'word '.repeat(19).trimEnd()}...`);
  });

  test('keeps a word that ends exactly at the limit', () => {
    const body = `${'x'.repeat(57)} ${'y'.repeat(39)} tail`;
    assert.equal(capRenderedMemoryText(body, { maxChars: 100 }).text, `${body.slice(0, 97)}...`);
  });

  test('prefers a sentence end over a clause end over whitespace', () => {
    const cap = (body) => capRenderedMemoryText(body, { maxChars: 103 }).text;
    const head = 'a'.repeat(59);
    const tail = `${'b'.repeat(9)} ${'c'.repeat(60)}`;
    assert.equal(cap(`${head}. ddd, ${tail}`), `${head}....`);
    assert.equal(cap(`${head}! ddd, ${tail}`), `${head}!...`);
    assert.equal(cap(`${head}? ddd, ${tail}`), `${head}?...`);
    assert.equal(cap(`${head}\nddd, ${tail}`), `${head}...`);
    for (const mark of ',;:') {
      assert.equal(cap(`${head} ddd${mark} ${tail}`), `${head} ddd${mark}...`);
    }
    assert.equal(cap(`${head} ddd ${tail}`), `${head} ddd ${'b'.repeat(9)}...`);
  });

  test('snaps to full-width punctuation without whitespace', () => {
    const cap = (mark) =>
      capRenderedMemoryText(`${'\u8336'.repeat(59)}${mark}${'\u8336'.repeat(80)}`, { maxChars: 103 }).text;
    for (const mark of ['\u3002', '\uFF01', '\uFF1F', '\uFF0C', '\uFF1B', '\u3001', '\uFF1A']) {
      assert.equal(cap(mark), `${'\u8336'.repeat(59)}${mark}...`);
    }
  });

  test('does not treat a dot inside a token as a sentence end', () => {
    const body = `see ${'a'.repeat(50)}.example.invalid/${'b'.repeat(80)}`;
    assert.equal(capRenderedMemoryText(body, { maxChars: 103 }).text, `${body.slice(0, 100)}...`);
  });

  test('looks back exactly 60 characters for a boundary', () => {
    const cap = (at) =>
      capRenderedMemoryText(`${'a'.repeat(at)} ${'b'.repeat(150)}`, { maxChars: 103 }).text;
    assert.equal(cap(40), `${'a'.repeat(40)}...`);
    assert.equal(cap(39), `${'a'.repeat(39)} ${'b'.repeat(60)}...`);
  });

  test('does not collapse to a short opening sentence under a small limit', () => {
    const { text } = capRenderedMemoryText(`Ok. ${'word '.repeat(40)}`, { maxChars: 53 });
    assert.equal(text, `Ok. ${'word '.repeat(9).trimEnd()}...`);
  });

  test('never splits a surrogate pair', () => {
    const emoji = '\u{1F600}';
    for (const pad of ['', 'x']) {
      const { text } = capRenderedMemoryText(pad + emoji.repeat(100), { maxChars: 103 });
      assert.ok(text.isWellFormed());
      assert.equal(text, `${pad}${emoji.repeat(pad ? 49 : 50)}...`);
    }
  });

  test('preserves the entire final emoji when a non-Unicode suffix pattern matches half', () => {
    const emoji = '\u{1F600}';
    const { text } = capRenderedMemoryText('x'.repeat(120) + emoji, {
      maxChars: 100, preserveSuffixPattern: /.$/,
    });
    assert.equal(text, 'x'.repeat(95) + '...' + emoji);
  });

  test('keeps a trailing annotation after the excerpt suffix', () => {
    const result = capRenderedMemoryText(words + annotation, {
      maxChars: 120,
      itemId: 'item-001',
      preserveSuffixPattern: annotationPattern,
    });
    assert.equal(result.truncated, true);
    assert.equal(
      result.text,
      `${'word '.repeat(13).trimEnd()}... [excerpted; id=item-001]${annotation}`,
    );
    assert.ok(result.text.length <= 120);
  });

  test('drops the annotation when no pattern is given', () => {
    const { text } = capRenderedMemoryText(words + annotation, { maxChars: 120 });
    assert.ok(!text.includes('[file:'));
  });

  test('uses only a match that reaches the end of the text', () => {
    const options = { maxChars: 120, preserveSuffixPattern: /\s*\[file: [^\]]+\]/ };
    const first = ' [file: notes/item-000.md]';
    assert.ok(capRenderedMemoryText(first + words + annotation, options).text.endsWith(`...${annotation}`));
    assert.ok(capRenderedMemoryText(words + annotation + words, options).text.endsWith('word...'));
  });

  test('keeps an annotation followed only by whitespace', () => {
    for (const preserveSuffixPattern of [/\s*\[file: [^\]]+\]/, /\s*\[file: [^\]]+\]$/m]) {
      const { text } = capRenderedMemoryText(`${words}${annotation}\n`, { maxChars: 120, preserveSuffixPattern });
      assert.ok(text.endsWith(`word...${annotation}\n`) && text.length <= 120);
    }
  });

  test('ignores a pattern that only matches the empty string at the end', () => {
    const options = { maxChars: 100, preserveSuffixPattern: /(?:\s*\[file: [^\]]+\])*$/ };
    assert.equal(
      capRenderedMemoryText(words, options).text,
      capRenderedMemoryText(words, { maxChars: 100 }).text,
    );
    assert.ok(capRenderedMemoryText(words + annotation, options).text.endsWith(annotation));
    const optional = { maxChars: 100, preserveSuffixPattern: /(?:\[file: [^\]]+\])?/ };
    assert.ok(capRenderedMemoryText(`${words} \n`, optional).text.endsWith('word...'));
  });

  test('accepts a global pattern without moving its lastIndex', () => {
    const pattern = new RegExp(annotationPattern, 'g');
    pattern.lastIndex = 7;
    const options = { maxChars: 120, preserveSuffixPattern: pattern };
    for (let i = 0; i < 2; i++) {
      assert.ok(capRenderedMemoryText(words + annotation, options).text.endsWith(annotation));
    }
    assert.equal(pattern.lastIndex, 7);
  });

  test('returns the text unchanged when the body already fits its budget', () => {
    unchanged(`short body${annotation}`, { maxChars: 20, preserveSuffixPattern: annotationPattern });
    unchanged(annotation, { maxChars: 5, preserveSuffixPattern: annotationPattern });
    unchanged('x'.repeat(40), { maxChars: 10 });
  });

  test('ignores whitespace before the annotation when checking the budget', () => {
    const text = `${'x'.repeat(40)}${' '.repeat(30)}${annotation.trim()}`;
    unchanged(text, { maxChars: 50, preserveSuffixPattern: /\[file: [^\]]+\]$/ });
  });

  test('leaves no trailing whitespace when the whole window is blank', () => {
    const { text } = capRenderedMemoryText(`alice${' '.repeat(120)}tail`, { maxChars: 103 });
    assert.equal(text, 'alice...');
  });

  test('always allows at least 40 body characters', () => {
    assert.equal(capRenderedMemoryText('x'.repeat(41), { maxChars: 10 }).text, `${'x'.repeat(40)}...`);
    const { text } = capRenderedMemoryText('x'.repeat(100) + annotation, {
      maxChars: 50,
      preserveSuffixPattern: annotationPattern,
    });
    assert.equal(text, `${'x'.repeat(40)}...${annotation}`);
  });

  test('stays within the limit, on a prefix, across many limits', () => {
    const body = 'alice likes tea, and bob likes 3.14 pies. \u{1F600}\u{1F600} See item-001! '.repeat(12);
    for (let maxChars = 43; maxChars < body.length; maxChars++) {
      const { text, truncated } = capRenderedMemoryText(body, { maxChars });
      const kept = text.slice(0, -3);
      assert.equal(truncated, true);
      assert.ok(text.length <= maxChars && text.endsWith('...') && text.isWellFormed());
      assert.ok(body.startsWith(kept) && kept === kept.trimEnd());
      assert.ok(maxChars - text.length <= 60);
      assert.match(body[kept.length], /\s/);
    }
  });
});

describe('filterOmittedRecallIds', () => {
  const standingIds = new Set();

  test('deduplicates in first-seen order', () => {
    const ids = ['item-002', 'item-001', 'item-002', 'item-003', 'item-001'];
    assert.deepEqual(filterOmittedRecallIds(ids, { standingIds }), ['item-002', 'item-001', 'item-003']);
  });

  test('returns an empty list for no IDs and drops falsy IDs', () => {
    assert.deepEqual(filterOmittedRecallIds([], { standingIds }), []);
    assert.deepEqual(filterOmittedRecallIds(['', 'item-001', undefined, null], { standingIds }), ['item-001']);
    assert.deepEqual(filterOmittedRecallIds([' ', 0, false, 'item-001', '\t'], { standingIds }), ['item-001']);
  });

  test('applies each exclusion on its own', () => {
    const ids = ['item-001', 'item-002'];
    const only = new Set(['item-001']);
    const empty = new Set();
    assert.deepEqual(filterOmittedRecallIds(ids, { standingIds: only }), ['item-002']);
    assert.deepEqual(filterOmittedRecallIds(ids, { standingIds: empty, shownOmitted: only }), ['item-002']);
    assert.deepEqual(filterOmittedRecallIds(ids, { standingIds: empty, excludeSources: only }), ['item-002']);
  });

  test('suppresses by prefix, not by substring', () => {
    const ids = ['tmp-001', 'item-tmp-001', 'log-001', 'item-001'];
    const suppressedPrefixes = ['tmp-', 'log-'];
    assert.deepEqual(filterOmittedRecallIds(ids, { standingIds, suppressedPrefixes }), [
      'item-tmp-001',
      'item-001',
    ]);
    assert.deepEqual(filterOmittedRecallIds(ids, { standingIds, suppressedPrefixes: [] }), ids);
  });

  test('combines every exclusion and leaves its inputs alone', () => {
    const ids = Object.freeze(['a-1', 'b-1', 'c-1', 'd-1', 'e-1', 'e-1']);
    const options = {
      standingIds: new Set(['a-1']),
      shownOmitted: new Set(['b-1']),
      excludeSources: new Set(['c-1']),
      suppressedPrefixes: Object.freeze(['d-']),
    };
    assert.deepEqual(filterOmittedRecallIds(ids, options), ['e-1']);
    assert.deepEqual([options.standingIds.size, options.shownOmitted.size, options.excludeSources.size], [1, 1, 1]);
  });
});

test('source files are strictly ASCII', () => {
  for (const [label, rel] of [
    ['recall-clean.ts', '../src/recall-clean.ts'],
    ['recall-clean.test.mjs', 'recall-clean.test.mjs'],
  ]) {
    assert.doesNotMatch(readFileSync(new URL(rel, import.meta.url), 'utf8'), /[^\x00-\x7F]/, label);
  }
});
