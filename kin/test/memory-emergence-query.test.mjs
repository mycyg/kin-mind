import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { build } from 'esbuild'
import { createTestSession } from './helpers/session.mjs'

const root = join(import.meta.dirname, '..')
const outdir = mkdtempSync(join(root, '.test-memory-query-'))
after(() => rmSync(outdir, { recursive: true, force: true }))
await build({
  entryPoints: [join(root, 'src/preset.ts')],
  outdir, platform: 'node', format: 'esm', bundle: true, packages: 'external',
})
const { apply, buildRecallQuery, sanitizeRecallText } = await import(pathToFileURL(join(outdir, 'preset.js')))

const message = (text) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const append = (session, text) => session.append('user/message', message(text), { surfaceOp: 'append' })

test('speaker names are removed before phatic filtering and topic recall', () => {
  const agent = { session: createTestSession('speaker') }
  const query = (text) => buildRecallQuery(agent, [message(text)])
  assert.equal(sanitizeRecallText('好友甲：好嘞\nAlice: ok'), '好嘞\nok')
  assert.equal(query('好友甲：好嘞'), '')
  assert.equal(query('Alice: thanks'), '')
  assert.equal(query('好友甲：周末去爬山吗'), '周末去爬山吗')
  assert.equal(query('Alice: [图片] 明天去修车吗'), '明天去修车吗')
})

test('schemes, times, numeric labels, JSON and internal IDs are not speakers', () => {
  for (const text of [
    'https://example.com/a', 'http://example.com/a', 'ftp://example.com/a', 'file://example.com/a', 'mailto:Alice',
    '14:30 开会', '09:05', '2026: 周末安排', '{"k": "note"}',
    ...['mem', 'src', 'graph', 'work', 'share', 'art', 'desire'].map(prefix => `${prefix}_abc123: note`),
  ]) {
    assert.equal(sanitizeRecallText(text), text)
  }
})

test('short and pronoun follow-ups take three substantive snippets, at most 140 each and 280 together', () => {
  const session = createTestSession('followup')
  const history = ['更早的安排', '山'.repeat(150), 'Alice: thanks', '河'.repeat(90), '路'.repeat(80)]
  for (const [index, text] of history.entries()) {
    session.append('turn/start', { turn: index + 1 })
    append(session, text)
    session.append('turn/end', { turn: index + 1, reason: 'completed' })
  }
  session.append('turn/start', { turn: history.length + 1 })
  const prior = ['山'.repeat(140), '河'.repeat(90), '路'.repeat(48)].join('\n')
  for (const text of ['哪条路？', '那我们周末去爬山的时候应该从哪一个入口开始走比较方便？']) {
    assert.equal(buildRecallQuery({ session }, [message(text)]), `${text}\n${prior}`)
  }
})

async function preStepContext(session, memories) {
  let preStep
  apply({
    kin: {
      mind: {
        async call(action) {
          if (action === 'memory-context') {
            return { rendered_text: memories.map((text, i) => JSON.stringify({ id: `mem_${i}`, text })).join('\n') }
          }
          if (action === 'private-notes') return { notes: [] }
          if (action === 'ingest') return { source_id: 'src_current' }
          return {}
        },
      },
      nameOf: () => '小光', dimensions: () => ({}),
      scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a' }),
      timeline: { mark() {} }, seen: () => 0, lastSources: new Map(), async forget() {},
    },
    tools: { register() {} }, plugin() {}, effect() {}, get() {},
    on(event, listener) { if (event === 'agent/pre-step') preStep = listener },
    logger: () => ({ warn: (...args) => assert.fail(args.join(' ')) }),
  })
  session.append('turn/start', { turn: 2 })
  const decision = await preStep(
    { agent: { session }, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'continue', messages: [message('周末怎么安排？')] }),
  )
  return decision.messages.find(m => m.source.kind === 'kin-context').content[0].text
}

test('pre-step suppresses raw and stripped echoes across the last 16 spoken messages', async () => {
  const session = createTestSession('recent')
  append(session, '好友甲：周末去爬山吗')
  append(session, '好友甲：明天去修车吗？')
  append(session, 'Alice: Map ready!')
  append(session, '小光：🌄')
  for (let i = 0; i < 13; i++) append(session, '好嘞')
  const context = await preStepContext(session, [
    '周末去爬山吗', '好友甲：明天去修车吗？', '明天去修车吗', 'map ready', 'Alice: MAP READY', '🌄',
  ])
  assert.match(context, /周末去爬山吗/)
  assert.doesNotMatch(context, /修车|map ready|🌄/i)
})

test('pre-step does not suppress a memory from before the last successful compaction', async () => {
  const session = createTestSession('compacted')
  append(session, '好友甲：周末去爬山吗')
  session.append('compaction/end', { compactionId: 'cmp_ok', reason: 'auto' })
  append(session, '好友甲：明天去修车吗')
  const context = await preStepContext(session, ['周末去爬山吗', '明天去修车吗'])
  assert.match(context, /周末去爬山吗/)
  assert.doesNotMatch(context, /修车/)
})
