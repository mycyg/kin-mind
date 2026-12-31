import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'

const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.test-ephemeral-env-')))
after(() => rmSync(root, { recursive: true, force: true }))
const outfile = join(root, 'ephemeral-chat.mjs')
await build({
  entryPoints: [join(import.meta.dirname, '../src/ephemeral-chat.ts')],
  outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external',
})
const { publicDeltas } = await import(outfile)

test('publicDeltas streams plain whisper prose immediately with zero buffering delay', () => {
  const filter = publicDeltas()
  assert.equal(filter('听，湖面的风'), '听，湖面的风')
  assert.equal(filter('变温柔了。'), '变温柔了。')
  assert.equal(filter('', true), '')
})

test('publicDeltas unwraps accidental structured reply JSON envelope and hides private_note across arbitrary chunks', () => {
  const raw = '{"private_note":"心里悄悄开心","action":"send","bubbles":[{"text":"第一句"},{"text":"第二句"}]}'
  for (const step of [1, 3, 7, 25, raw.length]) {
    const filter = publicDeltas()
    let out = ''
    for (let i = 0; i < raw.length; i += step) out += filter(raw.slice(i, i + step), false)
    out += filter('', true)
    assert.equal(out, '第一句\n\n第二句')
    assert.doesNotMatch(out, /private_note|bubbles|action/)
  }
})

test('publicDeltas unwraps fenced JSON reply envelope and handles silent action cleanly', () => {
  const fenced = '```json\n{"private_note":"先不回","action":"send","bubbles":[{"text":"晚点看星星"}]}\n```'
  const f1 = publicDeltas()
  assert.equal(f1(fenced, false) + f1('', true), '晚点看星星')

  const silent = '{"private_note":"不想说话","action":"silent","bubbles":[]}'
  const f2 = publicDeltas()
  assert.equal(f2(silent, false) + f2('', true), '')
})

test('publicDeltas preserves ordinary non-envelope JSON snippets requested by user', () => {
  const sample = '{"city":"Tokyo","temp":12}'
  const filter = publicDeltas()
  const out = filter(sample.slice(0, 10), false) + filter(sample.slice(10), false) + filter('', true)
  assert.equal(out, sample)
})

test('whispers never stream a private fragment, including after prose and on truncation', () => {
  const raw = '{"version":1,"private_note":"隐藏内容","action":"send","bubbles":[{"text":"公开内容"}]}'
  for (const [body, expected] of [
    [raw, '公开内容'], ['```JSON\n' + raw + '\n```', '公开内容'], [raw + '。', '公开内容'],
    [raw.slice(0, -1), ''], ['```json\n' + raw.slice(0, 38), ''], ['{"private_note":"隐藏内容"}', ''],
  ]) {
    for (let split = 0; split <= body.length; split++) {
      const filter = publicDeltas()
      assert.equal(filter('你好。' + body.slice(0, split)), '你好。')
      assert.equal(filter(body.slice(split)), '')
      assert.equal(filter('', true), expected)
    }
  }
})

test('truncating a fenced reply anywhere never displays an unfinished key or raw JSON', () => {
  const raw = '```json\n{"private_note":"隐藏内容","action":"send","bubbles":[{"text":"公开内容"}]}\n```'
  for (let end = 1; end <= raw.length; end++) {
    const filter = publicDeltas()
    assert.equal(filter(raw.slice(0, end)), '')
    assert.equal(filter('', true), end > raw.lastIndexOf('}') ? '公开内容' : '')
  }
})

test('whispers preserve ordinary JSON, whitespace and prose around snippets', () => {
  for (const sample of ['{"city":"Tokyo"}', '{"action":"open"}', '{"bubbles":3}', '```json\n{"city":"Tokyo"}\n```', '例子 {"city":"Tokyo"}。']) {
    const filter = publicDeltas()
    assert.equal([...sample].map(char => filter(char)).join('') + filter('', true), sample)
  }
  const plain = publicDeltas()
  for (const chunk of [' ', '早上好', '，', '今天怎么样？', '\n']) assert.equal(plain(chunk), chunk)
})
