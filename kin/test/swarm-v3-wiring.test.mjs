import { homedir } from 'node:os'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
const base = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(base, '.test-wiring-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const entries = ['steward/orchestrator', 'steward/work', 'steward/skills', 'sensitive-refs', 'announced-next-step']
await build({ entryPoints: entries.map(e => join(base, 'src', e + '.ts')), outdir: tmp, platform: 'node',
  bundle: true, packages: 'external', format: 'esm', splitting: true })
const [{ createOrchestrator }, { work }, { scanKinSkills }, { SensitiveRefStore }, nudge] =
  await Promise.all(entries.map(e => import(pathToFileURL(join(tmp, e + '.js')))))
const ok = { health: 'completed', code: 0, stdout: 'done', stderr: '' }
const fail = stderr => ({ health: 'failed', code: 1, stdout: '', stderr, nativeId: 'native' })

function fixture(t, synthetic = async () => ok) {
  const root = mkdtempSync(join(tmp, 'case-'))
  const data = join(root, 'data'), folder = join(root, 'project')
  mkdirSync(data)
  mkdirSync(folder)
  const routes = {}, listeners = {}, store = {}, sent = [], events = [], runtime = [], prompts = [], replies = []
  const agent = { status: 'running', inbox: { nextTurn: [], nextStep: [] }, cancel() {}, model: { select() {} },
    session: { id: 'worker', header: {}, get seq() { return events.length }, eventAt: i => events[i] },
    followup(m) { sent.push(m) } }
  const ctx = {
    provide(k, v) { ctx[k] = v }, get: k => ctx[k], effect(fn) { const dispose = fn(); if (dispose) t.after(dispose) },
    on(k, f) { (listeners[k] ??= []).push(f); return () => {} },
    agents: new Map([['worker', agent]]),
    sessionController: { create: async () => ({ sessionId: 'worker' }), rename: async () => {},
      resolveAgent: async id => ({ agent: id === 'worker' ? agent : { followup() {}, session: {} } }) },
  }
  const externalWorkRoot = join(homedir(), 'Library', 'Caches', 'kin-swarm-test-' + crypto.randomUUID())
  t.after(() => rmSync(externalWorkRoot, { recursive: true, force: true }))
  store['orchestrator.json'] = { swarmEnabled: true, swarmSentinel: true, externalWorkRoot }
  const host = { ctx, config: { dataDir: data }, file: p => join(data, p), sensitiveRefs: new SensitiveRefStore(data),
    load: (file, fallback) => store[file] ?? fallback, save: (file, value) => { store[file] = structuredClone(value) },
    body: async r => r.body, route: (k, h) => { routes[k] = h }, ms: n => n, log: () => {}, ready: Promise.resolve(),
    model: { erased: new Set(), async *stream(req) {
      prompts.push(req)
      yield { type: 'text-delta', text: replies.shift() ?? '' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
    mind: { call: async (_, e) => { runtime.push(e); return {} } },
  }
  const orch = createOrchestrator(host, { synthetic })
  let lookup
  orch.registerMasterTools = (_, get) => { lookup = get }
  const { invalidate } = work(host, () => {}, undefined, orch)
  const launch = (opts = {}) => ctx.kinSteward.delegate({ folder, session: 'parent', task: 'inspect', label: 'test', ...opts })
  const get = (name, query = '') => routes['/api/kin/' + name].GET({ url: '/?workId=worker' + query })
  const post = (name, body) => routes['/api/kin/' + name].POST({ signal: new AbortController().signal, body: { workId: 'worker', ...body } })
  const complete = async (text, extra = [], kind = 'stop') => {
    events.push({ type: 'turn/start' }, ...extra, { type: 'assistant/message', data: {
      message: { content: [{ type: 'text', text }] }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind } } }] } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    agent.status = 'idle'
    listeners['agent/status'][0]({ agent, status: 'idle' })
    await tick()
  }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: folder })
  return { data, folder, orch, sent, runtime, prompts, replies, launch, complete, git, get, post, invalidate,
    run: args => orch.runSpecialistTool(lookup('worker'), { prompt: 'inspect', specialistId: 'astra', ...args }) }
}

test('room nickname and longest CJK mention resolve before native resume, with fixed neutral prompts', async t => {
  const calls = []
  const f = fixture(t, async req => {
    calls.push(req)
    return req.resume ? ok : { ...fail(''), stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'HTTP 503' } }) }
  })
  const cfg = f.orch.config()
  cfg.specialists[0].displayName = '小猫'
  cfg.specialists[1].displayName = '小猫老师🌙'
  f.orch.saveConfig(cfg)
  await f.launch()
  for (const specialistId of ['＠小猫老师检查', '@小猫老师🌙检查', '@小猫检查']) {
    assert.equal((await f.run({ specialistId })).health, 'completed')
  }
  assert.deepEqual(calls.filter(c => c.resume).map(c => [c.profile.id, c.resume, c.prompt]), [
    ['astra', 'native', '继续完成刚才中断的工作。'], ['astra', 'native', '继续完成刚才中断的工作。'],
    ['opus', 'native', 'Continue from where you stopped.'],
  ])
})

test('permanent CLI errors, audits, ephemeral sessions and missing handles never trigger automatic resume', async t => {
  let result, count = 0
  const f = fixture(t, async () => { count++; return result })
  await f.launch()
  for (const error of ['400', '401', '402', '403', '404', '413', '429', 'limit', 'login', 'region']) {
    result = fail(error + ' ECONNRESET')
    await f.run({ fallbackIds: ['neon'] })
  }
  result = fail('stream disconnected')
  await f.run({ ephemeral: true })
  await f.run({ purpose: 'gate-audit' })
  await f.run({})
  assert.equal(count, 18)
  delete result.nativeId
  await f.run({})
  assert.equal(count, 19)
})

test('real Git checkpoint before a write, diff, restore, undo and source erasure', async t => {
  const f = fixture(t, async req => {
    if (req.purpose === 'gate-audit') return { ...ok, stdout: '{"verdict":"passed"}' }
    writeFileSync(file, 'new\n')
    return ok
  })
  const file = join(f.folder, 'notes.md')
  f.git('init', '-q')
  writeFileSync(file, 'old\n')
  f.git('add', 'notes.md')
  const item = await f.launch({ sourceMessageId: 'origin' })
  assert.equal((await f.run({ write: true, candidatePaths: ['notes.md'] })).health, 'completed')
  const { checkpoints: [{ tree }] } = await f.get('steward/checkpoints')
  const { diff } = await f.get('steward/checkpoints', '&tree=' + tree)
  assert.deepEqual(diff.paths, ['notes.md'])
  assert.match(diff.patch, /-old\n\+new/)
  await assert.rejects(f.post('steward/checkpoints/restore', { tree }), { status: 409 })
  await f.complete('完成')
  for (let i = 0; i < 300 && item.state === 'running'; i++) await wait(10)
  assert.equal(item.state, 'done', item.failureReason)
  const afterGate = await f.get('steward/checkpoints')
  assert.equal(afterGate.checkpoints.length, 2)
  assert.notEqual(afterGate.checkpoints[1].tree, tree)
  const { before } = await f.post('steward/checkpoints/restore', { tree })
  assert.equal(readFileSync(file, 'utf8'), 'old\n')
  await f.post('steward/checkpoints/restore', { tree: before.tree })
  assert.equal(readFileSync(file, 'utf8'), 'new\n')
  await f.invalidate(['origin'])
  assert.deepEqual(await f.orch.listCheckpoints(f.folder), [])
})

test('an unavailable judge retries only the judge, then one worker turn, then confirmed completion', async t => {
  const f = fixture(t)
  const item = await f.launch({ sourceMessageId: 'origin' })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.replies.push('invalid', '{"met":false,"reason":"missing result"}', '{"met":true,"reason":"verified"}')
  await f.post('steward/goal', { condition: 'run checks' })
  await f.complete('ready')
  assert.equal(item.goal.evalFailures, 1)
  t.mock.timers.tick(29999)
  await tick()
  assert.equal(f.prompts.length, 1)
  assert.equal(f.sent.length, 1)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(f.prompts.length, 2)
  assert.equal(f.sent.length, 2)
  assert.match(f.sent[1].content[0].text, /missing result/)
  await f.complete('好的，**已完成核验**。')
  assert.ok(item.goal.achievedAt)
  assert.equal(item.state, 'done')
  assert.equal(f.runtime.find(e => e.kind === 'task-result').replyTo, 'origin')
  const view = await f.get('work')
  assert.equal(view.work[0].sourceMessageId, 'origin')
  assert.equal(view.notices[0].preview, '已完成核验')
})

test('only a tool-free stop is nudged, with a finite streak and startup alert suppression', async t => {
  const f = fixture(t)
  const item = await f.launch()
  for (let i = 0; i < nudge.MAX_ANNOUNCED_CONTINUES + 1; i++) await f.complete('Let me check the files.')
  assert.equal(f.sent.length, 1 + nudge.MAX_ANNOUNCED_CONTINUES)
  assert.equal(f.sent[1].content[0].text, nudge.ANNOUNCED_NUDGE)
  assert.equal(item.state, 'done')
  assert.equal((await f.get('work')).notices, undefined)
})

test('recipe discovery uses actual successful tools without a model, click writes a discoverable Skill', async t => {
  const f = fixture(t)
  const item = await f.launch()
  item.files = [join(f.folder, 'sample.ts')]
  writeFileSync(item.files[0], 'export {}')
  item.gateSkipped = true
  await f.complete('Let me check the files.', ['read', 'bash', 'mcp__repo__write'].flatMap(name => [
    { type: 'tool/call', data: { name, callId: name } },
    { type: 'tool/result', data: { message: { toolCallId: name, content: [] } } },
  ]))
  assert.equal(f.sent.length, 1)
  const { readyRecipes } = await f.get('skills/recipes')
  assert.equal(readyRecipes[0].id, 'tool-pipeline')
  assert.equal(f.prompts.length, 0)
  f.replies.push('---\nname: repo-check\ndescription: Review code\n---\nRun checks and read the result.')
  const result = await f.post('skills/recipes', { recipeId: readyRecipes[0].id })
  assert.equal(result.name, 'repo-check')
  assert.equal(scanKinSkills(join(f.data, 'KIN', 'skills'))[0].name, 'repo-check')
  assert.equal(f.prompts.length, 1)
})

test('settle runs background LLM correction check once, fixes regex false negatives/positives, and POST distills reusable_workflow rules only', async t => {
  // 1. False negative caught at settle() (no regex keywords) + cached on GET + filtered distillation on POST.
  const f = fixture(t)
  const item = await f.launch({
    task: '请根据附件汇总分析表，本地文件 /Users/demo/secret/raw.xlsx 密钥 sk-demo1234567890abcdef',
    label: '汇总复核 /Users/demo/secret/raw.xlsx',
  })
  item.launchSpec = { ...(item.launchSpec ?? { scratch: false, hasWechatQuery: false }), seedFiles: ['raw.xlsx'] }
  const outFile = join(f.folder, 'summary.md')
  writeFileSync(outFile, '# Summary\n')
  item.files = [outFile]
  item.gateSkipped = true

  const room = f.orch.room('worker')
  room.speak({ runId: 'spec_1', specialistId: 'astra', generation: 1, purpose: 'ordinary' }, '已按可评估人群 42 人生成汇总表。')
  room.speak(
    { runId: 'owner_2', specialistId: 'owner', generation: 1, purpose: 'ordinary' },
    '不能只算可评估人群，要核对全部入组人数和实际分析集；这次只排版原稿措辞和语气都别动，另外发给 alice.demo@example.invalid 审阅，以后汇报先给结论再给表。',
  )

  // Queue reply for the background settle() correction check (deterministic regex was 0!).
  f.replies.push('{"hasCorrection": true, "correctionCount": 1}')
  await f.complete('已按全入组与分析集口径更新并保留原稿措辞。')
  for (let i = 0; i < 20 && f.prompts.length < 1; i++) await tick()
  await tick()

  assert.equal(item.state, 'done')
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].provider, 'kin')
  assert.equal(f.prompts[0].model, 'task')
  const detectPromptText = f.prompts[0].messages[0].content[0].text
  assert.equal(detectPromptText.includes('/Users/demo/secret/raw.xlsx'), false)
  assert.equal(detectPromptText.includes('sk-demo1234567890abcdef'), false)
  assert.equal(detectPromptText.includes('alice.demo@example.invalid'), false)
  assert.equal(item.recipeSignals.corrections, 1)
  assert.equal(item.recipeRevision, 2)
  assert.equal((await f.get('work')).work[0].recipeRevision, 2)

  // GET /api/kin/skills/recipes reads cached signals without triggering any model calls.
  const firstGet = await f.get('skills/recipes')
  const secondGet = await f.get('skills/recipes')
  assert.ok(firstGet.readyRecipes.some(r => r.id === 'repeatable-doc-task'))
  assert.deepEqual(secondGet.readyRecipes, firstGet.readyRecipes)
  assert.equal(f.prompts.length, 1)

  // POST /api/kin/skills/recipes runs distillation -> 3-way filter -> SKILL.md generation (zero Core memory writes).
  const runtimeBeforePost = f.runtime.length
  f.replies.push(
    JSON.stringify({
      items: [
        {
          scenario: '数据统计汇总表复核',
          previousApproach: '只按可评估子集列分母',
          ownerCorrection: '同时核对全入组人数与实际分析集并注明缺失处理',
          reason: '分母口径变化影响结果解读',
          nextTimeRule: '核对全入组人数与实际分析集，标明 n/N 与缺失处理',
          boundary: '涉及多口径样本量汇总时适用',
          scope: 'reusable_workflow',
        },
        {
          scenario: '原稿版式整理',
          previousApproach: '在排版时顺手改写了原文',
          ownerCorrection: '只排版，保留原稿观点、语气与措辞',
          reason: '',
          nextTimeRule: '区分只排版与改写，保留原稿语气与措辞',
          boundary: '仅要求排版而非润色改写时适用',
          scope: 'reusable_workflow',
        },
        {
          scenario: '汇报顺序习惯',
          previousApproach: '先列细节再给结论',
          ownerCorrection: '以后汇报先给结论再给表',
          reason: '',
          nextTimeRule: '先给结论再给表',
          boundary: '',
          scope: 'personal_preference',
        },
        {
          scenario: '本次收件安排',
          previousApproach: '未标注交付对象',
          ownerCorrection: '本次发给指定联系人审阅',
          reason: '',
          nextTimeRule: '发给指定联系人',
          boundary: '仅本次任务',
          scope: 'one_off_task',
        },
      ],
    }),
    '---\nname: doc-audit-flow\ndescription: "可复用文档与口径复核流程"\n---\n\n## 操作与核对\n1. 核对全入组人数与实际分析集，标明 n/N 与缺失处理。\n2. 区分只排版与改写，保留原稿语气与措辞。',
  )

  const saved = await f.post('skills/recipes', { recipeId: 'repeatable-doc-task' })
  assert.equal(saved.name, 'doc-audit-flow')
  assert.equal(f.prompts.length, 3)
  assert.equal(f.prompts[1].provider, 'kin')
  assert.equal(f.prompts[1].model, 'task')
  assert.equal(f.prompts[2].provider, 'kin')
  assert.equal(f.prompts[2].model, 'task')

  const distillPromptText = f.prompts[1].messages[0].content[0].text
  assert.equal(distillPromptText.includes('/Users/demo/secret/raw.xlsx'), false)
  assert.equal(distillPromptText.includes('sk-demo1234567890abcdef'), false)
  assert.equal(distillPromptText.includes('alice.demo@example.invalid'), false)

  const skillPromptText = f.prompts[2].messages[0].content[0].text
  assert.match(skillPromptText, /<distilled_rules>/)
  assert.match(skillPromptText, /核对全入组人数与实际分析集，标明 n\/N 与缺失处理/)
  assert.match(skillPromptText, /区分只排版与改写，保留原稿语气与措辞/)
  assert.equal(skillPromptText.includes('以后汇报先给结论再给表'), false)
  assert.equal(skillPromptText.includes('发给指定联系人'), false)
  const embedded = JSON.parse(skillPromptText.match(/<distilled_rules>\n([\s\S]*?)\n<\/distilled_rules>/)[1])
  assert.equal(embedded.length, 2)
  assert.equal('reason' in embedded[1], false)

  assert.equal(f.runtime.length, runtimeBeforePost, 'POST /api/kin/skills/recipes must not write to Core memory/traits')
  const installed = scanKinSkills(join(f.data, 'KIN', 'skills'))
  assert.equal(installed.some(s => s.name === 'doc-audit-flow'), true)
  const content = readFileSync(installed.find(s => s.name === 'doc-audit-flow').path, 'utf8')
  assert.match(content, /核对全入组人数与实际分析集/)
})

test('settle rejects regex false positives and POST gracefully falls back on malformed or empty distillation JSON', async t => {
  // 1. Regex false positive ("辛苦了，注意休息") cleared to 0 by background model.
  const fp = fixture(t)
  const itemFp = await fp.launch({ task: '请整理会议纪要', label: '会议纪要' })
  itemFp.launchSpec = { ...(itemFp.launchSpec ?? { scratch: false, hasWechatQuery: false }), seedFiles: ['notes.md'] }
  const outA = join(fp.folder, 'minutes.md')
  writeFileSync(outA, '# Minutes\n')
  itemFp.files = [outA]
  itemFp.gateSkipped = true
  fp.orch.room('worker').speak({ runId: 'owner_2', specialistId: 'owner', generation: 1, purpose: 'ordinary' }, '辛苦了，注意休息')
  fp.replies.push('{"hasCorrection": false, "correctionCount": 0}')
  await fp.complete('整理好了。')
  for (let i = 0; i < 20 && fp.prompts.length < 1; i++) await tick()
  await tick()
  assert.equal(itemFp.recipeSignals.corrections, 0)
  assert.equal(itemFp.recipeRevision, 2)
  assert.equal((await fp.get('work')).work[0].recipeRevision, 2)
  assert.equal((await fp.get('skills/recipes')).readyRecipes.some(r => r.id === 'repeatable-doc-task'), false)

  // 2. Offline / malformed settle check falls back to deterministic count, and malformed distillation JSON falls back to structure-only SKILL.md.
  const fb = fixture(t)
  const itemFb = await fb.launch({ task: '根据表格写周报', label: '周报' })
  itemFb.launchSpec = { ...(itemFb.launchSpec ?? { scratch: false, hasWechatQuery: false }), seedFiles: ['input.csv'] }
  const outB = join(fb.folder, 'weekly.md')
  writeFileSync(outB, '# Weekly\n')
  itemFb.files = [outB]
  itemFb.gateSkipped = true
  fb.orch.room('worker').speak({ runId: 'owner_2', specialistId: 'owner', generation: 1, purpose: 'ordinary' }, '标题改成第 12 周汇总')
  fb.replies.push('not-valid-json-at-settle')
  await fb.complete('已按要求更新标题。')
  for (let i = 0; i < 20 && fb.prompts.length < 1; i++) await tick()
  await tick()
  assert.equal(itemFb.recipeSignals.corrections, 1, 'fallback preserves deterministic count when model reply is invalid')

  fb.replies.push(
    'not-valid-distill-json',
    '---\nname: weekly-summary\ndescription: "周报汇总流程"\n---\n\n按附件整理周报并核对标题。',
  )
  const savedMalformed = await fb.post('skills/recipes', { recipeId: 'repeatable-doc-task' })
  assert.equal(savedMalformed.name, 'weekly-summary')
  assert.equal(fb.prompts[2].messages[0].content[0].text.includes('<distilled_rules>'), false)

  // 3. Distillation returning only discarded scopes also falls back cleanly to structure-only SKILL.md.
  fb.replies.push(
    JSON.stringify({
      items: [
        {
          scenario: '语气偏好',
          previousApproach: '使用了感叹号',
          ownerCorrection: '平时少用感叹号',
          reason: '',
          nextTimeRule: '减少感叹号',
          boundary: '',
          scope: 'personal_preference',
        },
      ],
    }),
    '---\nname: weekly-summary-v2\ndescription: "周报汇总流程"\n---\n\n按结构模板输出周报。',
  )
  const savedDiscarded = await fb.post('skills/recipes', { recipeId: 'repeatable-doc-task' })
  assert.equal(savedDiscarded.name, 'weekly-summary-v2')
  assert.equal(fb.prompts[4].messages[0].content[0].text.includes('<distilled_rules>'), false)
  assert.equal(fb.prompts[4].messages[0].content[0].text.includes('减少感叹号'), false)
})

test('speaker provenance: Kin-only agent-message work never counts as owner correction, while mixed work tags owner vs kin cleanly', async t => {
  // 1. Kin-only work (no owner room messages, 2 agent-messages including "改成按周汇总") yields corrections=0 and skips owner detection & distillation.
  const kinOnly = fixture(t)
  kinOnly.orch.saveConfig({ ...kinOnly.orch.config(), swarmEnabled: false })
  const itemKin = await kinOnly.launch({ task: '先按日生成统计表', label: '后台统计', swarm: false })
  itemKin.launchSpec = { ...(itemKin.launchSpec ?? { scratch: false, hasWechatQuery: false }), seedFiles: ['raw.csv'] }
  const outKin = join(kinOnly.folder, 'weekly.md')
  writeFileSync(outKin, '# Weekly\n')
  itemKin.files = [outKin]
  itemKin.verifiedFiles = [outKin]
  itemKin.gateSkipped = true

  await kinOnly.complete('已按周输出汇总。', [
    { type: 'user/message', data: { content: [{ type: 'text', text: '先按日生成统计表' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已按日生成初版表格。' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '改成按周汇总' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' } } },
    ...['read', 'bash', 'mcp__sheet__export'].flatMap(name => [
      { type: 'tool/call', data: { name, callId: name } },
      { type: 'tool/result', data: { message: { toolCallId: name, content: [] } } },
    ]),
  ])
  for (let i = 0; i < 10; i++) await tick()

  assert.equal(itemKin.state, 'done')
  assert.equal(itemKin.recipeSignals.corrections, 0)
  assert.equal(itemKin.recipeSignals.userTurns, 0)
  assert.equal(itemKin.recipeRevision, 1)
  assert.equal((await kinOnly.get('work')).work[0].recipeRevision, 1)
  assert.equal(kinOnly.prompts.length, 0, 'Kin-only work must never trigger background owner correction check')
  const kinReady = (await kinOnly.get('skills/recipes')).readyRecipes.map(r => r.id)
  assert.equal(kinReady.includes('repeatable-doc-task'), false)
  assert.equal(kinReady.includes('tool-pipeline'), true)

  // Saving the structural tool-pipeline recipe skips owner-correction distillation completely (1 prompt = SKILL.md only).
  kinOnly.replies.push('---\nname: weekly-pipeline\ndescription: "工具流水线"\n---\n\n按步骤调用工具并生成文件。')
  const savedKin = await kinOnly.post('skills/recipes', { recipeId: 'tool-pipeline' })
  assert.equal(savedKin.name, 'weekly-pipeline')
  assert.equal(kinOnly.prompts.length, 1)
  const kinSkillPrompt = kinOnly.prompts[0].messages[0].content[0].text
  assert.equal(kinSkillPrompt.includes('<distilled_rules>'), false)
  assert.equal(kinSkillPrompt.includes('改成按周汇总'), false)

  // 2. Mixed non-swarm work (Kin agent-messages + real owner user message) tags speaker='owner' vs speaker='kin' cleanly
  //    and increments recipeRevision when async correction detection refines corrections.
  const mixed = fixture(t)
  mixed.orch.saveConfig({ ...mixed.orch.config(), swarmEnabled: false })
  const itemMixed = await mixed.launch({ task: '先整理原始表格', label: '表格核对', swarm: false })
  itemMixed.launchSpec = { ...(itemMixed.launchSpec ?? { scratch: false, hasWechatQuery: false }), seedFiles: ['input.csv'] }
  const outMixed = join(mixed.folder, 'report.md')
  writeFileSync(outMixed, '# Report\n')
  itemMixed.files = [outMixed]
  itemMixed.verifiedFiles = [outMixed]
  itemMixed.gateSkipped = true

  mixed.replies.push('{"hasCorrection": true, "correctionCount": 1}')
  await mixed.complete('已按最新口径更新汇总。', [
    { type: 'user/message', data: { content: [{ type: 'text', text: '先整理原始表格' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已生成初版汇总。' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '请按时间段分栏展示，不要合并在一起' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已按时间段分栏展示。' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '改成按周汇总' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' } } },
  ])
  for (let i = 0; i < 20 && mixed.prompts.length < 1; i++) await tick()
  await tick()

  assert.equal(itemMixed.state, 'done')
  assert.equal(itemMixed.recipeSignals.userTurns, 1, 'only verified user speech increments userTurns')
  assert.equal(itemMixed.recipeSignals.corrections, 1)
  assert.equal(itemMixed.recipeRevision, 2, 'recipeRevision increments when background correction check updates signals')
  assert.equal((await mixed.get('work')).work[0].recipeRevision, 2)
  assert.equal(mixed.prompts.length, 1)

  const mixedDetectPrompt = mixed.prompts[0].messages[0].content[0].text
  const detectPayload = JSON.parse(mixedDetectPrompt.match(/<session_excerpts>\n([\s\S]*?)\n<\/session_excerpts>/)[1])
  assert.deepEqual(
    detectPayload.excerpts.map(e => [e.speaker, e.text]),
    [
      ['kin', '先整理原始表格'],
      ['owner', '请按时间段分栏展示，不要合并在一起'],
      ['kin', '改成按周汇总'],
    ],
  )
  assert.ok((await mixed.get('skills/recipes')).readyRecipes.some(r => r.id === 'repeatable-doc-task'))

  mixed.replies.push(
    JSON.stringify({
      items: [
        {
          scenario: '周期报表汇总',
          previousApproach: '将不同周期记录合并展示',
          ownerCorrection: '按时间段分栏展示而不合并',
          reason: '',
          nextTimeRule: '输出周期汇总时按时间段独立分栏展示',
          boundary: '存在多个统计时间段时适用',
          scope: 'reusable_workflow',
        },
      ],
    }),
    '---\nname: period-report\ndescription: "周期分栏汇总流程"\n---\n\n按时间段独立分栏展示汇总结果。',
  )
  const savedMixed = await mixed.post('skills/recipes', { recipeId: 'repeatable-doc-task' })
  assert.equal(savedMixed.name, 'period-report')
  const distillPayload = JSON.parse(
    mixed.prompts[1].messages[0].content[0].text.match(/<session_excerpts>\n([\s\S]*?)\n<\/session_excerpts>/)[1],
  )
  assert.deepEqual(
    distillPayload.excerpts.map(e => e.speaker),
    ['kin', 'owner', 'kin'],
  )
})

test('opt-in idle cleanup retires only the clean idle worktree', async t => {
  const f = fixture(t)
  assert.equal(f.orch.config().autoCleanupWorktrees, false)
  f.git('init', '-q')
  writeFileSync(join(f.folder, 'sample'), 'original')
  f.git('add', 'sample')
  f.git('commit', '-qm', 'base')
  await f.orch.recover()
  await f.launch()
  for (const runId of ['clean', 'dirty', 'worker']) {
    const row = await f.orch.worktrees.create({ runId, workId: runId, generation: 1, slotOrder: 1, role: 'slot', kind: 'kin_delegate', folder: f.folder })
    if (runId === 'dirty') writeFileSync(join(row.wtDir, 'sample'), 'preserve')
  }
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() + 3600_001 })
  const manager = f.orch.worktrees
  const sweep = t.mock.method(manager, 'sweepIdle')
  f.orch.saveConfig({ ...f.orch.config(), autoCleanupWorktrees: true })
  t.mock.timers.tick(15 * 60_000)
  assert.equal(sweep.mock.callCount(), 1)
  const result = await sweep.mock.calls[0].result
  assert.deepEqual(result.removed, ['clean'])
  assert.deepEqual(result.skippedDirty, ['dirty'])
  assert.deepEqual(f.orch.worktrees.list().map(r => r.runId), ['dirty', 'worker'])
  f.orch.saveConfig({ ...f.orch.config(), autoCleanupWorktrees: false })
  t.mock.timers.tick(15 * 60_000)
  assert.equal(sweep.mock.callCount(), 1)
})
