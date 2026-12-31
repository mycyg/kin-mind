import { Context } from '@deepseek-ai/cordis'
import Loader, { Group, interpolate } from '@deepseek-ai/cordis-plugin-loader'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { parse } from 'yaml'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const kin = join(root, 'kin')
const manifest = name => JSON.parse(readFileSync(join(kin, name ? 'node_modules/@deepseek-ai/' + name : '', 'package.json'), 'utf8'))
assert.equal(manifest().engines.dsh, '0.4.0-rc.2')
assert.equal(manifest('dsh').version, '0.4.0-rc.2')
assert.match(manifest('cordis').version, /^4\.3\./)
assert.match(manifest('schemastery').version, /^3\.21\./)

async function checkPresets() {
  const ctx = new Context()
  const path = join(kin, 'cordis.patch.yml')
  ctx.baseUrl = pathToFileURL(path).href
  const patch = parse(readFileSync(path, 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: __jsExpr => ({ __jsExpr }) }],
  })
  const host = id => patch.find(entry => entry.id === id)
  for (const id of ['session-search-sqlite', 'session-environment', 'session-title-llm']) assert.equal(host(id).disabled, true)
  assert.deepEqual(host('session-query-sqlite').config, { path: ':memory:', openAt: 'never' })
  assert.deepEqual(host('auxiliary-model-session-title').config.model, { provider: 'kin', model: 'summary' })
  const flatten = rows => rows.flatMap(row => [row, ...(Array.isArray(row.config) ? flatten(row.config) : [])])
  const sections = []
  try {
    await ctx.plugin(Loader, { name: 'cordis' }).await()
    ctx.loader.builtins.group = { default: Group }
    ctx.provide('kin', {})
    for (const service of ['fs', 'workingDirectory', 'web', 'llm', 'sessions', 'shell', 'shellEnv',
      'subprocess', 'goals', 'userQuestions', 'cordisInspect', 'sessionPersistence',
      'terminalController', 'sandboxPolicy']) ctx.provide(service, {})
    ctx.provide('jobs', { attachController: () => {}, events: { subscribe: () => () => {} } })
    ctx.provide('skills', { registerProvider: () => () => {} })
    ctx.provide('subagents', { getProvider: () => undefined })
    ctx.provide('tokenMeter', { measure: () => ({ nodes: [] }) })
    ctx.provide('commands', { register: () => () => {} })
    ctx.provide('agents', { list: () => [], get: () => undefined })
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
    ctx.provide('tools', { register: () => () => {}, include: () => () => {}, restrict: () => () => {} })
    ctx.provide('systemPrompt', {
      section: section => { sections.push(section); return () => {} },
      context: () => () => {}, variable: () => () => {}, getSectionOrder: () => 1700, getContextOrder: () => 100,
    })
    await ctx.plugin(AgentPresetRegistry, { default: 'kin' }).await()
    for (const id of ['kin', 'kin-crew', 'kin-swarm-master', 'kin-swarm-isolated']) {
      const row = patch[0].insert.find(entry => entry.id === 'preset-' + id)
      assert.equal(row?.config.id, id)
      const config = interpolate({ ctx, baseUrl: ctx.baseUrl, process }, row.config)
      const plugins = flatten(config.plugins)
      assert.ok(!plugins.some(p => p.isolate?.workflowEngine !== undefined ||
        ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow'].includes(p.name)))
      const basic = plugins.find(p => p.id === 'compaction-basic').config
      assert.equal(basic.retainTail, true)
      assert.equal(basic.retainTokens, 20000)
      assert.equal(basic.maxSummaryOmissions, 0)
      assert.equal(plugins.some(p => p.name === '@deepseek-ai/dsh-progress-updates'), ['kin-crew', 'kin-swarm-master'].includes(id))
      await ctx.agentPresets.register(config)
      const resolved = await ctx.agentPresets.resolve(id)
      assert.equal(resolved.broken, undefined, id + ': ' + resolved.broken)
    }
    assert.equal(sections.find(section => section.name === 'kin-reply-envelope')?.order, 9900)
    console.log('PASS: RC2 host policy, four preset compositions and Kin reply envelope')
  } finally {
    await ctx.fiber.dispose()
  }
}
await checkPresets()

const output = root + '/kin/.regression'
await build({
  entryPoints: [
    root + '/kin/src/models.ts',
    root + '/kin/src/render.ts',
    root + '/kin/src/model-output.ts',
    root + '/kin/src/model-budget.ts',
    root + '/kin/src/health/checks.ts',
    root + '/kin/src/steward/create.ts',
    root + '/kin/src/contact/rules.ts',
    root + '/kin/src/contact/look.ts',
    root + '/kin/src/turn.ts',
  ],
  outdir: output, format: 'esm', platform: 'node', bundle: true, packages: 'external',
})
try {
  const { KinModel, probe } = await import(output + '/models.js')
  const { renderContext } = await import(output + '/render.js')
  const { modelOutput, answerText } = await import(output + '/model-output.js')
  const { requestThreshold } = await import(output + '/model-budget.js')
  const { watch } = await import(output + '/health/checks.js')
  const { CREATION_SCHEMA, inspectCreationOutput } = await import(output + '/steward/create.js')
  const { hold } = await import(output + '/contact/rules.js')
  const { look } = await import(output + '/contact/look.js')
  const { typed } = await import(output + '/turn.js')
  const { memoriesOf } = await import(output + '/render.js')
  const expected = '你好呀\n\n今天过得怎么样？'
  const envelopes = [
    '🧠\nPrivate test reasoning.\n🪒' + expected,
    '💭 Private test reasoning.\n\n' + expected,
  ]
  async function* streamText(text, split) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    for (const part of [text.slice(0, split), text.slice(split)]) yield { type: 'text-delta', index: 0, text: part }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  async function checkedText(text, split, expected) {
    const chunks = []
    for await (const chunk of modelOutput(streamText(text, split))) chunks.push(chunk)
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), expected)
    assert.equal(chunks.find(c => c.type === 'block-end').block.text, expected)
    assert.ok(!JSON.stringify(chunks).includes('Private test reasoning'))
  }
  for (const wrapped of envelopes) {
    assert.equal(answerText(wrapped), expected)
    for (let split = 0; split <= wrapped.length; split++) await checkedText(wrapped, split, expected)
    // The live stream must stay private even when every UTF-16 code unit arrives separately.
    async function* characterStream() {
      for (let i = 0; i < wrapped.length; i++) yield { type: 'text-delta', index: 0, text: wrapped[i] }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: wrapped } }
    }
    const chunks = []
    for await (const chunk of modelOutput(characterStream())) chunks.push(chunk)
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), expected)
    assert.ok(!JSON.stringify(chunks).includes('Private test reasoning'))
  }
  for (const normal of ['🧠', '💭', '🧠 很聪明', '正文里的🪒是剃刀', '正文里的💭是表情', 'hello']) {
    for (let split = 0; split <= normal.length; split++) await checkedText(normal, split, normal)
  }
  for (const unfinished of ['🧠\nPrivate test reasoning', '💭 Private test reasoning', '💭 Private test reasoning\n']) {
    assert.equal(answerText(unfinished), '')
    for (let split = 0; split <= unfinished.length; split++) await checkedText(unfinished, split, '')
  }
  // Independent text blocks may reuse indices after completion; tool/reasoning blocks pass through unchanged.
  async function* mixedStream() {
    yield* streamText(envelopes[1], 3)
    yield* streamText('ordinary reply', 2)
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'test', name: 'test_tool', arguments: {} } }
  }
  const mixed = []
  for await (const chunk of modelOutput(mixedStream())) mixed.push(chunk)
  assert.equal(mixed.filter(c => c.type === 'text-delta').map(c => c.text).join(''), expected + 'ordinary reply')
  assert.equal(mixed.at(-1).block.name, 'test_tool')
  let replayed
  const replayModel = new KinModel({ llm: { async *stream(options) {
    replayed = options.messages
    yield* streamText(envelopes[1], 1)
  } } }, () => [{ provider: 'test', model: 'wrapped', effort: 'low' }])
  const user = { role: 'user', content: [{ type: 'text', text: envelopes[1] }] }
  const replayChunks = []
  for await (const chunk of replayModel.stream({ model: 'chat', messages: [user,
    { role: 'assistant', content: [{ type: 'text', text: envelopes[1] }], source: { replayState: { raw: true } } },
  ] })) replayChunks.push(chunk)
  assert.equal(replayed[0], user, 'never rewrite user-authored text')
  assert.equal(replayed[1].content[0].text, expected)
  assert.equal(replayed[1].source.replayState, undefined, 'discard stale provider replay data after cleaning')
  assert.ok(!JSON.stringify(replayChunks).includes('Private test reasoning'))
  console.log('PASS: both relay thinking envelopes stay private at every split, character-by-character and when unfinished; ordinary emoji and tools retained')
  const tried = []
  const ctx = { llm: { async *stream(options) {
    tried.push(options.model)
    if (options.model === 'throws') throw Error('network down')
    if (options.model === 'empty') return
    if (options.model === 'invalid-tool') {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'uncommitted thought' }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'BAD_JSON', message: 'invalid tool JSON' } } }
      return
    }
    if (options.model === 'finish') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'text-delta', text: 'ready' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } }
  const routes = ['throws', 'empty', 'finish', 'invalid-tool', 'ready'].map(model => ({ provider: 'test', model, effort: 'max' }))
  const model = new KinModel(ctx, () => routes)
  const chunks = []
  for await (const chunk of model.stream({ model: 'chat', messages: [] })) chunks.push(chunk)
  assert.deepEqual(tried, routes.map(route => route.model))
  assert.equal(model.last.chat.answered.model, 'ready')
  assert.equal(model.last.chat.failed.length, 4)
  assert.ok(!JSON.stringify(chunks).includes('uncommitted thought'))
  assert.equal((await probe(ctx, { provider: 'test', model: 'finish' })).ok, false)
  assert.equal((await probe(ctx, { provider: 'test', model: 'ready' })).ok, true)

  const moment = '此刻的状态：很想念用户甲。'
  const shown = renderContext({ moment, rendered_text: '' }, {}, id => id === 'person:person_a' ? '主人' : id)
  assert.match(shown.text, /很想念主人/)
  assert.equal(renderContext({ moment }, {}, () => '主人', { shown: shown.feeling }).text, '')

  // Small-window request threshold remains usable (>= 50%) while preserving large-window reserve behavior.
  assert.equal(requestThreshold(128_000, 128_000), 76_800)
  assert.equal(requestThreshold(200_000, 128_000), 120_000)
  assert.ok(requestThreshold(648_000, 128_000) > 400_000)

  // Health watch suppresses false route-fallback warnings when failed and answered resolved to the same provider/model.
  const sameRouteFindings = await watch({
    mind: { call: async () => ({}), memoryWorker: { pid: process.pid, ends: [] }, modelFile: '' },
    heartbeat: { frozen: true, beats: {}, rounds: new Map() },
    model: {
      last: {
        chat: {
          answered: { provider: 'p1', model: 'm1', effort: 'high' },
          failed: [{ route: { provider: 'p1', model: 'm1', effort: 'low' }, reason: 'retry' }],
        },
        task: undefined,
      },
    },
    config: { dataDir: output },
    ctx: { get: () => undefined },
  })
  assert.equal(sameRouteFindings.some(f => f.key === 'model:chat'), false)

  const fallbackFindings = await watch({
    mind: { call: async () => ({}), memoryWorker: { pid: process.pid, ends: [] }, modelFile: '' },
    heartbeat: { frozen: true, beats: {}, rounds: new Map() },
    model: {
      last: {
        chat: {
          answered: { provider: 'p2', model: 'm2', effort: 'high' },
          failed: [{ route: { provider: 'p1', model: 'm1', effort: 'high' }, reason: 'timeout' }],
        },
        task: undefined,
      },
    },
    config: { dataDir: output },
    ctx: { get: () => undefined },
  })
  assert.equal(fallbackFindings.find(f => f.key === 'model:chat')?.level, 'warn')

  // Creator schema complies with DSH object-root subset and classifies empty artifacts distinctly.
  assertObjectJsonSchema(CREATION_SCHEMA)
  const ws = join(output, 'creator-ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'sketch.txt'), '..\n##\n')
  assert.deepEqual(
    inspectCreationOutput({ summary: 'text only', artifacts: [], verification: [], remaining: [] }, ws, 'r1', {}),
    { ok: false, reason: 'empty-artifacts' },
  )
  assert.deepEqual(
    inspectCreationOutput({ artifacts: ['sketch.txt'] }, ws, 'r1', {}),
    { ok: false, reason: 'invalid-result-shape' },
  )
  const validCreated = inspectCreationOutput({ summary: 'cat sketch', artifacts: ['sketch.txt'], verification: [], remaining: [] }, ws, 'r1', {})
  assert.equal(validCreated.ok, true)
  assert.equal(validCreated.result.artifacts[0].relative, 'sketch.txt')

  // Proactive contact gap applies full minGapMinutes between outreach sends and only a 5-min buffer after normal chat replies.
  const gapRules = { enabled: true, quietStart: 0, quietEnd: 0, minGapMinutes: 30, maxPerDay: 10, waitForReply: false, timeZone: 'UTC' }
  const heardAt = '2026-01-01T12:00:00Z'
  assert.equal(hold(gapRules, { heard: heardAt, answered: heardAt }, new Date('2026-01-01T12:04:00Z')), 'just-talked')
  assert.equal(hold(gapRules, { heard: heardAt, answered: heardAt }, new Date('2026-01-01T12:10:00Z')), undefined)
  assert.equal(hold(gapRules, { heard: '2026-01-01T10:00:00Z', reached: [heardAt] }, new Date('2026-01-01T12:10:00Z')), 'just-talked')

  // File paths surface in typed desktop inputs, rendered recall items, and full-history kin_conversations searches.
  const mockStore = {
    imageHostPath: att => `/synthetic/${att.id}.png`,
    fileHostPath: att => `/synthetic/${att.id}.txt`,
  }
  const typedText = typed({
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: 'Synthetic caption' },
      { type: 'image', attachment: { id: 'desk-img' } },
      { type: 'file', attachment: { id: 'desk-doc', name: 'note.txt' } },
    ],
  }, mockStore)
  assert.match(typedText, /\[图片\] \/synthetic\/desk-img\.png/)
  assert.match(typedText, /\[文件：note\.txt\] \/synthetic\/desk-doc\.txt/)

  const renderedMems = memoriesOf({
    rendered_text: JSON.stringify({
      id: 'mem_1',
      text: '小美： Synthetic photo discussion',
      basis: 'explicit',
      facts: { artifact_paths: ['/synthetic/sample.jpg'], sources: [{ source_at: '2026-11-20T01:00:00Z', speaker_person_id: 'person:mei', recipient_person_id: 'person:mei' }] },
    }),
  }, id => (id === 'person:mei' ? '小美' : id))
  assert.match(renderedMems[0].text, /文件路径：\/synthetic\/sample\.jpg/)

  const baseTime = Date.parse('2026-11-20T01:00:00Z')
  const fakeEvents = [
    { type: 'user/message', time: baseTime, data: { source: { kind: 'kin-channel', speaker: 'person:mei' }, content: [{ type: 'text', text: '小美：[图片] /synthetic/in-sample.jpg' }] } },
    { type: 'user/message', time: baseTime + 20_000, data: { source: { kind: 'kin-channel', speaker: 'person:mei' }, content: [{ type: 'text', text: '小美：能帮忙修一下示例照片吗' }] } },
    { type: 'tool/result', time: baseTime + 40_000, data: { message: { isError: false, content: [{ type: 'image', attachment: { id: 'tool-edit' } }] } } },
    ...Array.from({ length: 24 }, (_, idx) => ({
      type: 'user/message', time: baseTime + (idx + 2) * 60_000,
      data: { source: { kind: 'kin-channel', speaker: 'person:mei' }, content: [{ type: 'text', text: `小美：闲聊第 ${idx} 句` }] },
    })),
  ]
  const fakeSession = { id: 's-mei', get seq() { return fakeEvents.length }, eventAt: seq => fakeEvents[seq] }
  const lookHost = {
    conversations: () => ({
      'feishu:mei': { sessionId: 's-mei', channel: 'feishu', recipient: 'person:mei', address: { chat: 'mei', kind: 'direct' } },
      'wechat:owner': { sessionId: 's-owner', channel: 'wechat', recipient: 'person:person_a', address: { chat: 'owner', kind: 'direct' } },
    }),
    ctx: {
      get: name => name === 'attachments' ? mockStore
        : name === 'kin' ? { scopeOf: s => ({ conversation_key: s === 's-mei' ? 'feishu:mei' : 'wechat:owner' }) }
        : name === 'sessionController' ? { resolveAgent: async () => ({ agent: { session: fakeSession } }) }
        : undefined,
    },
  }
  const fakeDeliveries = [
    {
      id: 'file:s-mei:c1', kind: 'relay', key: 'wechat:owner', fromSession: 's-mei',
      recipient: 'person:person_a', transport: 'wechat', to: { chat: 'owner', kind: 'direct' },
      parts: [{ file: '/synthetic/relay-sample.png', kind: 'image' }], sent: [], state: 'cancelled', at: '2026-11-20T01:05:00Z',
    },
  ]
  const lookRes = await look(
    lookHost,
    { people: [{ id: 'person:person_a', name: '主人', accounts: {} }, { id: 'person:mei', name: '小美', accounts: {} }], groups: [] },
    's-owner', '小美', fakeDeliveries, '示例照片', 20,
  )
  assert.match(lookRes, /最近的话/)
  assert.match(lookRes, /能帮忙修一下示例照片吗/)
  assert.match(lookRes, /收到图片 \/synthetic\/in-sample\.jpg（备注：能帮忙修一下示例照片吗）/)
  assert.match(lookRes, /生成附件 \/synthetic\/tool-edit\.png/)
  assert.match(lookRes, /转给主人的图片 \/synthetic\/relay-sample\.png（发送失败）/)

  console.log('PASS: fallback before usable output; abandoned reasoning discarded; Core moment retained and deduplicated; budget thresholds, health route, creation schema & contact gap checks verified')
} finally {
  rmSync(output, { recursive: true, force: true })
}
