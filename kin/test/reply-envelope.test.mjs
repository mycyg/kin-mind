import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const kinRoot = resolve(__dirname, '..')

let outDir
let replyMod
let modelsMod
let checksMod
let presetMod

const envelope = (note = '心里记一句。', texts = ['好呀。']) =>
  JSON.stringify({ private_note: note, action: texts.length ? 'send' : 'silent', bubbles: texts.map(text => ({ text })) })
const textChunks = value => [
  { type: 'text-delta', index: 0, text: value },
  { type: 'block-end', index: 0, block: { type: 'text', text: value } },
]
const stop = { type: 'finish', reason: { kind: 'stop' } }

before(async () => {
  outDir = mkdtempSync(join(kinRoot, '.test-reply-envelope-'))
  await build({
    entryPoints: [
      join(kinRoot, 'src/reply-output.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/health/checks.ts'),
      join(kinRoot, 'src/preset.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  replyMod = await import(pathToFileURL(join(outDir, 'reply-output.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  checksMod = await import(pathToFileURL(join(outDir, 'health/checks.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
})

after(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true })
})

describe('Reply envelope classification, repair, preset order, and health reporting', () => {
  it('classifies invalid output shapes using metadata only without leaking raw text', () => {
    assert.deepEqual(replyMod.describeReplyShape(''), { shape: 'empty', chars: 0, lines: 0 })
    assert.deepEqual(replyMod.describeReplyShape('   \n\t  '), { shape: 'empty', chars: 7, lines: 0 })
    assert.deepEqual(replyMod.describeReplyShape('  </invoke>\n'), { shape: 'tag_fragment', chars: 12, lines: 1 })
    assert.deepEqual(replyMod.describeReplyShape('普通第一行\n普通第二行\n普通第三行'), { shape: 'plain_text', chars: 17, lines: 3 })
    assert.deepEqual(replyMod.describeReplyShape('```json\n' + envelope() + '\n```').shape, 'fenced_json')
    assert.deepEqual(replyMod.describeReplyShape('Thinking\n' + envelope()).shape, 'extra_text')
    assert.deepEqual(replyMod.describeReplyShape(envelope() + '\n旁白').shape, 'extra_text')
    assert.deepEqual(replyMod.describeReplyShape(envelope().slice(0, -1)).shape, 'malformed_json')
    assert.deepEqual(replyMod.describeReplyShape('{"private_note":"","action":"send","bubbles":[]}').shape, 'schema_mismatch')

    for (const bad of ['普通文本回复', '  </invoke>\n', '```json\n' + envelope() + '\n```']) {
      let caught
      try { replyMod.parseReply(bad) } catch (error) { caught = error }
      assert.equal(caught?.code, 'INVALID_REPLY_ENVELOPE')
      assert.match(caught?.message, /^回复格式错误/)
      assert.ok(replyMod.replyRejectDiagnostic(caught))
    }
  })

  it('recovers from plain text and stray closing tag on single route with valid JSON examples and lifted auto-low effort', async () => {
    const requests = []
    const warns = []
    const notes = []
    const completedTool = { role: 'tool', toolCallId: 'done_1', name: 'kin_recall', content: [{ type: 'text', text: 'prior result' }] }
    const ctx = {
      logger: () => ({ warn: (...args) => warns.push(args) }),
      kin: { scopeOf: () => ({}), mind: { call: async (_action, data) => { notes.push(data); return { state: 'saved' } } } },
      llm: {
        resolveModelInfo: async (provider, id) => ({ provider, id, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) { yield* textChunks('纯文本第一行\n纯文本第二行\n纯文本第三行'); yield stop }
          else if (requests.length === 2) { yield* textChunks('  </invoke>\n'); yield stop }
          else { yield* textChunks(envelope('私密心绪。', ['收到了，这就回你。'])); yield stop }
        },
      },
    }
    const model = new modelsMod.KinModel(ctx, () => [{ provider: 'deepseek-account', model: 'deepseek-flash' }])
    model.replyTargets.set('s1', { id: 'note:s1:1:1', sessionId: 's1' })

    const out = []
    for await (const chunk of model.stream({ provider: 'kin', model: 'chat', sessionId: 's1', messages: [completedTool] })) out.push(chunk)

    assert.equal(requests.length, 3)
    assert.equal(requests[0].reasoningEffort, 'low')
    assert.equal(requests[1].reasoningEffort, undefined)
    assert.equal(requests[2].reasoningEffort, undefined)
    assert.deepEqual(requests[1].messages[0], completedTool)
    assert.deepEqual(requests[2].messages[0], completedTool)

    const fb1 = requests[1].messages.at(-1).content[0].text
    const fb2 = requests[2].messages.at(-1).content[0].text
    assert.match(fb1, /普通纯文本/)
    assert.match(fb2, /无效标签片段/)
    assert.match(fb1, /不要重做历史中已经完成的工具/)
    assert.doesNotThrow(() => replyMod.parseReply(fb1.match(/开口说话示例：(\{[^\n]+\})/)[1]))
    assert.doesNotThrow(() => replyMod.parseReply(fb1.match(/已读不回示例：(\{[^\n]+\})/)[1]))
    assert.ok(!JSON.stringify(requests).includes('纯文本第一行'))
    assert.ok(!JSON.stringify(requests).includes('</invoke>'))
    assert.ok(!JSON.stringify(out).includes('私密心绪'))
    assert.equal(out.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '收到了，这就回你。')
    assert.equal(notes.length, 1)
    assert.equal(notes[0].text, '私密心绪。')
    assert.equal(warns.length, 2)
    assert.ok(!JSON.stringify(warns).includes('纯文本第一行'))
    assert.ok(!JSON.stringify(warns).includes('</invoke>'))
    assert.equal(model.last.chat.answered.model, 'deepseek-flash')
    assert.equal(model.last.chat.failed.length, 1)
  })

  it('distinguishes format errors from connectivity/auth outages in Health watch', async () => {
    const baseHost = (chatLast) => ({
      mind: { call: async () => ({}), memoryWorker: { pid: process.pid, ends: [] }, modelFile: '' },
      heartbeat: { frozen: true, beats: {}, rounds: new Map() },
      model: { last: { chat: chatLast, task: undefined } },
      config: { dataDir: outDir },
      ctx: { get: () => undefined },
    })

    const exhausted = await checksMod.watch(baseHost({
      at: new Date().toISOString(),
      answered: null,
      failed: [{
        route: { provider: 'deepseek-account', model: 'deepseek-flash' },
        code: 'INVALID_REPLY_ENVELOPE',
        reason: 'INVALID_REPLY_ENVELOPE (plain_text, chars=140, lines=3): 回复格式错误（公开回复封套无效）：必须是完整 JSON，且没有额外文字',
      }],
    }))
    const chatErr = exhausted.find(f => f.key === 'model:chat')
    assert.equal(chatErr?.level, 'error')
    assert.equal(chatErr?.title, '聊天线回复格式错误')
    assert.ok(!chatErr?.title.includes('接不上模型'))
    assert.ok(!chatErr?.todo.includes('密钥'))

    const failover = await checksMod.watch(baseHost({
      at: new Date().toISOString(),
      answered: { provider: 'backup', model: 'm2' },
      failed: [{
        route: { provider: 'deepseek-account', model: 'deepseek-flash' },
        code: 'INVALID_REPLY_ENVELOPE',
        reason: 'INVALID_REPLY_ENVELOPE (tag_fragment, chars=11, lines=1): 回复格式错误（公开回复封套无效）：必须是完整 JSON，且没有额外文字',
      }],
    }))
    const chatWarn = failover.find(f => f.key === 'model:chat')
    assert.equal(chatWarn?.level, 'warn')
    assert.equal(chatWarn?.title, '聊天线前面的路线回复格式错误')

    const recovered = await checksMod.watch(baseHost({
      at: new Date().toISOString(),
      answered: { provider: 'deepseek-account', model: 'deepseek-flash' },
      failed: [{
        route: { provider: 'deepseek-account', model: 'deepseek-flash' },
        code: 'INVALID_REPLY_ENVELOPE',
        reason: 'INVALID_REPLY_ENVELOPE (plain_text, chars=102, lines=1): 回复格式错误',
      }],
    }))
    assert.equal(recovered.some(f => f.key === 'model:chat'), false)
  })

  it('registers kin-reply-envelope at STRUCTURED_OUTPUT section order', () => {
    const sections = []
    const orders = { TOOL_SUBAGENT: 2800, STRUCTURED_OUTPUT: 9900 }
    const ctx = {
      kin: {
        persona: () => 'test persona',
        replyTargets: new Map(),
        erased: new Map(),
        restsOf: () => new Set(),
        forget: async () => {},
        scopeOf: () => ({ channel: 'app', conversation_key: 'app', recipient_person_id: 'owner' }),
        channelOf: () => 'app',
        recorded: () => 0,
        markRecorded: () => {},
        replying: () => {},
        nudge: () => {},
        timeline: { mark: () => {}, rest: () => {}, begin: () => {} },
        seen: () => 0,
        lastSources: new Map(),
        nameOf: id => id,
        dimensions: () => ({}),
        mind: { call: async () => ({}) },
      },
      plugin: () => {},
      effect: fn => fn(),
      on: () => {},
      get: () => undefined,
      logger: () => ({ warn: () => {} }),
      tools: { register: () => {} },
      systemPrompt: {
        variable: () => () => {},
        section: def => { sections.push(def); return () => {} },
        getSectionOrder: name => orders[name] ?? 0,
      },
    }
    presetMod.apply(ctx)
    const envelopeSection = sections.find(s => s.name === 'kin-reply-envelope')
    assert.ok(envelopeSection, 'kin-reply-envelope must be registered')
    assert.equal(envelopeSection.order, 9900)
  })
})
