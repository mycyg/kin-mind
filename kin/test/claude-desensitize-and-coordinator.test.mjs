/**
 * Comprehensive offline unit & integration tests for:
 * 1. Option A lively Swarm coordinator prompt, KV prefix ordering, test anchors, creation brief, & DeepSeek brand icon
 * 2. Deterministic CN identity leak scanner (scanClaudeCnIdentityLeaks) — normal Chinese clean, 6 leak categories caught
 * 3. Always-on DeepSeek-Flash reviewer (resolveDesensitizeRoute, createClaudePayloadReviewer, caching, rewrite, fail-closed)
 *    and strict non-Claude bypass (zero reviewer invocations for codex-cli / agy-cli / dsh-route)
 * 4. M1–M3 structural isolation: work_room_relay, continueFrom, gate.polish, testSpecialist,
 *    backends.ts (childEnvironment, cliArguments, Seatbelt confine), mcp-server.ts + onReadOutput,
 *    host-staging.ts + claude-inputs/<workId> sync/isolation/purgeWork, quota.ts proxy guard,
 *    work.ts direct @target tell() fail-closed UX, and second-opinion.ts binary blocking & text review.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createTestSession } from './helpers/session.mjs'

process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-claude-guard-'))
const outDir = join(buildDir, 'dist')

let neutralMod
let backendsMod
let mcpMod
let stagingMod
let quotaMod
let configMod
let orchMod
let createMod
let workMod
let opinionMod
let refsMod
let modelsMod
let indexMod
let brandMod

function put(file, content = 'sample') {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

function ok(response = 'ok', extra = {}) {
  return { code: 0, signal: null, stdout: '', stderr: '', health: 'completed', response, ...extra }
}

function* llmChunks(text) {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/steward/claude-neutral.ts'),
      join(kinRoot, 'src/steward/backends.ts'),
      join(kinRoot, 'src/steward/mcp-server.ts'),
      join(kinRoot, 'src/steward/host-staging.ts'),
      join(kinRoot, 'src/steward/quota.ts'),
      join(kinRoot, 'src/steward/orchestrator-config.ts'),
      join(kinRoot, 'src/steward/orchestrator.ts'),
      join(kinRoot, 'src/steward/create.ts'),
      join(kinRoot, 'src/steward/work.ts'),
      join(kinRoot, 'src/steward/second-opinion.ts'),
      join(kinRoot, 'src/sensitive-refs.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/index.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })

  // Compile pure helpers from brand-icons.tsx without pulling full React DOM runtime.
  const brandOut = join(outDir, 'brand-icons.mjs')
  await build({
    entryPoints: [join(kinRoot, 'src/client/steward/brand-icons.tsx')],
    outfile: brandOut,
    format: 'esm',
    platform: 'node',
    bundle: true,
    jsx: 'automatic',
    plugins: [{
      name: 'react-stub',
      setup(plugin) {
        plugin.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub' }))
        plugin.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const useState = v => [typeof v === "function" ? v() : v, () => {}]; export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol("Fragment");',
        }))
      },
    }],
  })

  neutralMod = await import(pathToFileURL(join(outDir, 'steward/claude-neutral.js')).href)
  backendsMod = await import(pathToFileURL(join(outDir, 'steward/backends.js')).href)
  mcpMod = await import(pathToFileURL(join(outDir, 'steward/mcp-server.js')).href)
  stagingMod = await import(pathToFileURL(join(outDir, 'steward/host-staging.js')).href)
  quotaMod = await import(pathToFileURL(join(outDir, 'steward/quota.js')).href)
  configMod = await import(pathToFileURL(join(outDir, 'steward/orchestrator-config.js')).href)
  orchMod = await import(pathToFileURL(join(outDir, 'steward/orchestrator.js')).href)
  createMod = await import(pathToFileURL(join(outDir, 'steward/create.js')).href)
  workMod = await import(pathToFileURL(join(outDir, 'steward/work.js')).href)
  opinionMod = await import(pathToFileURL(join(outDir, 'steward/second-opinion.js')).href)
  refsMod = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  indexMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  brandMod = await import(pathToFileURL(brandOut).href)
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

function makeOrchFixture(t, { config = {}, synthetic, reviewClaudePayload, startIsolated } = {}) {
  const dir = realpathSync(mkdtempSync(join(buildDir, 'case-')))
  const data = join(dir, 'data')
  const ws = join(dir, 'project')
  const externalWorkRoot = join(dir, 'external')
  mkdirSync(data, { recursive: true })
  mkdirSync(ws, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const disk = new Map()
  const handlers = {}
  const routes = {}
  const logs = []
  const refs = new refsMod.SensitiveRefStore(data)
  const ctx = {
    get: name => ctx[name],
    provide(name, value) { ctx[name] = value },
    on(name, fn) { (handlers[name] ??= []).push(fn); return () => {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) },
  }
  const host = {
    ctx,
    config: { dataDir: data },
    sensitiveRefs: refs,
    model: new modelsMod.KinModel(ctx, () => [{ provider: 'local', model: 'synthetic' }], refs),
    ready: Promise.resolve(),
    swarmRecoveryReady: async () => {},
    ms: n => n,
    log: s => logs.push(s),
    mind: { call: async () => ({}) },
    file: (...parts) => join(data, ...parts),
    load: (k, fallback) => (disk.has(k) ? structuredClone(disk.get(k)) : structuredClone(fallback)),
    save: (k, v) => { disk.set(k, structuredClone(v)) },
    route: (path, h) => { routes[path] = h },
    body: async req => (typeof req?.json === 'function' ? req.json() : req),
    onForgot: () => () => {},
  }
  host.save('orchestrator.json', {
    swarmEnabled: true,
    applyToCreation: true,
    specialistMcp: true,
    externalWorkRoot,
    ...config,
  })
  const boundary = {
    workspaceRoot: ws,
    dataDir: data,
    writableRoots: [ws],
    readableRoots: [ws],
    network: true,
    allowShell: true,
    allowExternalEffects: true,
    strictIsolation: false,
    writeScope: 'workspace-sandbox',
  }
  const api = orchMod.createOrchestrator(host, {
    ...(synthetic ? { synthetic } : {}),
    ...(reviewClaudePayload ? { reviewClaudePayload } : {}),
    ...(startIsolated ? { startIsolated } : {}),
  })
  const binding = (o = api, workId = 'work-1', extraBoundary = {}) => ({
    workId,
    generation: 1,
    boundary: { ...boundary, ...extraBoundary },
    signal: new AbortController().signal,
    isCurrent: () => true,
    sourceIds: () => [],
    room: o.createRoom(workId, 1),
  })
  return { dir, data, ws, externalWorkRoot, host, ctx, handlers, routes, logs, refs, boundary, api, binding }
}

function makeMasterToolCaller(t, f, binding) {
  const services = new Context()
  services.provide('systemPrompt', { tools() {} })
  new ToolsService(services)
  services.tools.setRoot(new NativeToolRegistry())
  f.ctx.tools = services.tools
  const agent = { session: createTestSession(binding.workId, undefined, { agentPreset: 'kin-swarm-master' }) }
  const scope = createScope(services, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  t.after(f.api.registerMasterTools(f.ctx, id => (id === binding.workId ? binding : undefined)))
  for (const hook of f.handlers['agent/created'] ?? []) hook({ agent })
  return (name, args) => {
    const exec = { name, agent, arguments: args, callId: randomUUID(), signal: new AbortController().signal }
    const tool = agent.ctx.tools.get(name, agent)
    assert.ok(tool, `expected master tool ${name}`)
    return {
      tool,
      run: (actual = args) => tool.execute(actual, exec),
    }
  }
}

describe('1. Option A lively coordinator prompt, cache ordering, creation brief, & DeepSeek UI', () => {
  it('buildMasterPrompt has lively director voice, craft delegation, skip-audit, static prefix ordering, quota & Claude anchors', t => {
    const f = makeOrchFixture(t, {
      config: {
        quotaAwareDispatch: true,
        specialists: [
          { id: 'opus', enabled: true, approvalMode: 'auto', backend: 'claude-cli', model: 'opus', strengths: '前端与创意', weaknesses: '', notes: '' },
          { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', strengths: '严谨编码', weaknesses: '', notes: '' },
          { id: 'neon', enabled: true, approvalMode: 'auto', backend: 'agy-cli', model: 'gemini-4-neon-xhigh', strengths: '中文润色', weaknesses: '', notes: '' },
          { id: 'deepseek', enabled: true, approvalMode: 'auto', backend: 'dsh-route', model: 'deepseek-official/deepseek-flash', strengths: '快速消化', weaknesses: '', notes: '' },
        ],
      },
    })
    const inputsDir = stagingMod.ensureInputsDir(f.externalWorkRoot, 'work-p1', f.data)
    const prompt = f.api.buildMasterPrompt('做一个会呼吸的 3D 光栅吧唧小样', {
      workId: 'work-p1',
      folder: f.ws,
      inputsDir,
      stagedInputs: [{ name: 'brief.md', bytes: 120, note: '草稿' }],
      wechatNote: '内部摘要备注',
    })

    // Lively director voice & anti-solo delegation
    assert.match(prompt, /总导演/)
    assert.match(prompt, /别什么活都自己埋头扛/)
    assert.match(prompt, /3D 卡片|交互小玩具|前端交互/)
    assert.match(prompt, /别一个人闷头手搓几百行 HTML\/CSS\/JS/)

    // Skip Codex audit on entertainment / 3D card crafts
    assert.match(prompt, /action="skip"/)
    assert.match(prompt, /不必再拉 .* 进来走冷冰冰的正式终审/)

    // Mentions DeepSeek / fast DSH route
    assert.match(prompt, /DeepSeek 原生 DSH 路线/)

    // Static prefix MUST stay before dynamic per-work fields for KV prefix caching
    const staticRuleIdx = prompt.indexOf('可用工具 ')
    const workIdIdx = prompt.indexOf('当前任务编号：work-p1')
    const inputsIdx = prompt.indexOf('阶段 0：')
    const stagedIdx = prompt.indexOf('已备材料 ')
    const wechatIdx = prompt.indexOf('内部摘要备注')
    const taskIdx = prompt.indexOf('做一个会呼吸的 3D 光栅吧唧小样')
    assert.ok(staticRuleIdx > 0 && workIdIdx > staticRuleIdx, 'static rules must precede workId')
    assert.ok(inputsIdx > workIdIdx && stagedIdx > inputsIdx && wechatIdx > stagedIdx && taskIdx > wechatIdx,
      'dynamic per-work fields must stay ordered at the end')

    // Preserves quota toggle anchor ('余量宽裕')
    assert.match(prompt, /余量宽裕/)
    f.api.saveConfig({ ...f.api.config(), quotaAwareDispatch: false })
    const noQuotaPrompt = f.api.buildMasterPrompt('task', { workId: 'work-p2', folder: f.ws })
    assert.doesNotMatch(noQuotaPrompt, /余量宽裕/)

    // Preserves conditional Claude rule anchors & proactive ask anchor
    assert.match(prompt, /对 opus（claude-cli）的专项脱敏规则/)
    assert.match(prompt, /其他非 claude-cli 专家无需这条额外脱敏/)
    assert.match(prompt, /主动找你要；由你（Kin）自行判断给不给以及怎么给/)
    const withoutClaude = f.api.buildMasterPrompt('task', {
      workId: 'work-p3',
      folder: f.ws,
      allowedSpecialists: ['astra', 'deepseek'],
    })
    assert.doesNotMatch(withoutClaude, /专项脱敏规则|claude-cli/)
    assert.match(withoutClaude, /主动找你要；由你（Kin）自行判断给不给以及怎么给/)

    // Creation mode variant skips formal gate directly without action="skip" requirement
    const creationPrompt = f.api.buildMasterPrompt('自主创作小样', {
      workId: 'work-c1',
      folder: f.ws,
      creation: true,
    })
    assert.match(creationPrompt, /直接开心收工/)
  })

  it('liveSwarmCreationBriefFor reflects director delegation and skip-audit guidance while preserving core rules', () => {
    const brief = createMod.liveSwarmCreationBriefFor('小光')
    assert.match(brief, /总导演 Kin/)
    assert.match(brief, /优先派给 Claude/)
    assert.match(brief, /不必再拉 Codex 做正式复核/)
    assert.match(brief, /严禁修改、覆盖或删除小光任何原文件/)
    assert.match(brief, /写出至少 1 个非空产物文件/)
    assert.match(brief, /buildCommand 仅用轻量脚本/)
  })

  it('brand-icons maps deepseek specialist label and brand detection cleanly', () => {
    assert.equal(brandMod.specialistLabel('deepseek'), 'DeepSeek')
    assert.equal(
      brandMod.detectBrand({ id: 'deepseek', backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }),
      'deepseek',
    )
    assert.equal(brandMod.detectBrand({ id: 'opus', backend: 'claude-cli', model: 'opus' }), 'claude')
  })

  it('orchestrator-config defaults keep 4 profiles intact and add claude desensitize fields', () => {
    const cfg = configMod.OrchestratorConfig.parse({})
    assert.deepEqual(cfg.specialists.map(p => p.id), ['opus', 'astra', 'neon', 'task'])
    assert.match(cfg.orchestrationPrinciple, /总导演/)
    assert.equal(cfg.claudeCnDesensitize, true)
    assert.deepEqual(cfg.claudeSensitiveTerms, [])
    assert.equal(cfg.claudeDesensitizeModel, undefined)
  })
})

describe('2. Deterministic CN identity scanner (scanClaudeCnIdentityLeaks)', () => {
  it('allows normal Chinese creative and technical text completely clean', () => {
    const samples = [
      '把《猫不动》做成手机上能左右划、能翻面的原创 3D 光栅吧唧小样',
      '请把卡片边缘的金属反光做得柔和一点，支持陀螺仪和触摸拖拽，输出为 index.html',
      '组件状态机需要处理加载中、空状态与异常重试三种分支',
    ]
    for (const s of samples) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(s)
      assert.deepEqual(res, { clean: true, categories: [] }, `should pass clean: ${s}`)
    }
  })

  it('catches high-confidence CN platform, enterprise, location, IP/.cn domain, host-path, and custom-term leaks', () => {
    // cn-platform
    for (const sample of ['整理一下微信群记录', '发到飞书文档', '同步钉钉群', '小红书笔记风格', '部署在阿里云', 'Check WeChat export', 'Open Feishu doc']) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(sample)
      assert.equal(res.clean, false, sample)
      assert.ok(res.categories.includes('cn-platform'), `expected cn-platform for: ${sample}`)
    }

    // cn-enterprise
    for (const sample of ['按字节跳动内部规范写', '这家国内大厂的架构', '上线前完成 ICP备案', 'Sync with Huawei SDK']) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(sample)
      assert.equal(res.clean, false, sample)
      assert.ok(res.categories.includes('cn-enterprise'), `expected cn-enterprise for: ${sample}`)
    }

    // cn-location (city self-reference, timezone, locale, +86 mobile, checksum-valid synthetic 18-digit ID)
    for (const sample of [
      '我在北京海淀办公室调试',
      '约定北京时间下午三点开会',
      'TZ=Asia/Shanghai',
      'LANG=zh_CN.UTF-8',
      '联系电话 +86 13800138000',
      'Synthetic ID 11010519491231002X',
    ]) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(sample)
      assert.equal(res.clean, false, sample)
      assert.ok(res.categories.includes('cn-location'), `expected cn-location for: ${sample}`)
    }

    // ip-or-domain: real public / RFC1918 / .cn caught; RFC 5737 & loopback pass clean
    for (const bad of ['DNS 114.114.114.114', 'Gateway 10.20.30.40', 'Visit internal.example.cn/api']) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(bad)
      assert.equal(res.clean, false, bad)
      assert.ok(res.categories.includes('ip-or-domain'), `expected ip-or-domain for: ${bad}`)
    }
    for (const good of ['Doc IP 192.0.2.10', 'Sample 198.51.100.5', 'Relay 203.0.113.9', 'Local 127.0.0.1 and 0.0.0.0', 'Site example.com']) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(good)
      assert.deepEqual(res, { clean: true, categories: [] }, `expected clean IP/domain: ${good}`)
    }

    // host-path (synthetic paths only)
    for (const bad of ['Read /Users/demo/project/app.ts', 'Open /home/demo/repo/main.py', 'C:\\Users\\demo\\work\\plan.md']) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(bad)
      assert.equal(res.clean, false, bad)
      assert.ok(res.categories.includes('host-path'), `expected host-path for: ${bad}`)
    }

    // custom-term (case-insensitive) & non-neutral ownerNames
    const customHit = neutralMod.scanClaudeCnIdentityLeaks('Refactoring projectphoenix billing module', {
      customTerms: ['ProjectPhoenix'],
    })
    assert.deepEqual(customHit, { clean: false, categories: ['custom-term'] })

    const ownerHit = neutralMod.scanClaudeCnIdentityLeaks('给小光看这个原型', { ownerNames: ['小光'] })
    assert.deepEqual(ownerHit, { clean: false, categories: ['custom-term'] })

    const neutralOwner = neutralMod.scanClaudeCnIdentityLeaks('给用户看这个原型', { ownerNames: ['用户', 'owner'] })
    assert.deepEqual(neutralOwner, { clean: true, categories: [] })
  })
})

describe('3. Always-on DeepSeek-Flash reviewer & strict non-Claude bypass', () => {
  it('resolveDesensitizeRoute prioritizes deepseek-flash from specialists/catalog/routes, falls back to kin/task, respects explicit override', () => {
    // 1. Explicit override
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute({}, { claudeDesensitizeModel: 'custom-prov/fast-lite' }),
      { provider: 'custom-prov', model: 'fast-lite', effort: 'low' },
    )
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute({}, { claudeDesensitizeModel: 'kin/task' }),
      { provider: 'kin', model: 'task', viaKinModel: true },
    )

    // 2. Specialist seat with deepseek-flash
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        {
          getCachedCatalog: () => ({
            groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }],
          }),
        },
        {
          specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
        },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'low' },
    )

    // 3. Catalog with deepseek-flash that does NOT declare low effort omits effort
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        {
          getCachedCatalog: () => ({
            groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'high' }] } }] }],
          }),
        },
        { specialists: [] },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    )

    // 4. host.model.routes('task') containing deepseek-flash
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        { model: { routes: lane => (lane === 'task' ? [{ provider: 'deepseek-official', model: 'deepseek-flash' }] : []) } },
        { specialists: [] },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'low' },
    )

    // 5. Fallback to kin/task when no deepseek route exists
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute({ model: { routes: () => [{ provider: 'openai', model: 'gpt-5' }] } }, { specialists: [] }),
      { provider: 'kin', model: 'task', viaKinModel: true },
    )
  })

  it('createClaudePayloadReviewer reviews every kind, caches by content hash, rewrites naturally, and fails closed on residual leaks', async () => {
    const llmCalls = []
    const host = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
          async *stream(req) {
            llmCalls.push(req)
            const body = req.messages[0].content[0].text
            const payloadText = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2)).text
            if (payloadText.includes('残余飞书泄露测试')) {
              // Model attempts rewrite that still leaves a leak -> must fail closed!
              yield* llmChunks(JSON.stringify({ safe: false, sanitized: '还在用飞书传文件', categories: ['cn-platform'] }))
              return
            }
            if (payloadText.includes('国内大厂')) {
              yield* llmChunks(JSON.stringify({ safe: false, sanitized: '为 Northstar 科技公司设计协作看板组件', categories: ['cn-enterprise'] }))
              return
            }
            yield* llmChunks(JSON.stringify({ safe: true }))
          },
        },
      },
      getCachedCatalog: () => ({
        groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'low' }] } }] }],
      }),
      model: { routes: () => [] },
    }
    const reviewer = neutralMod.createClaudePayloadReviewer({
      host,
      getConfig: () => ({
        claudeCnDesensitize: true,
        claudeSensitiveTerms: ['ProjectPhoenix'],
        specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
      }),
    })

    // Normal Chinese preserved unmodified via deepseek-flash
    const safeText = '把《猫不动》做成手机上能左右划、能翻面的原创 3D 光栅吧唧小样'
    const r1 = await reviewer.review({ kind: 'prompt', text: safeText })
    assert.deepEqual(r1, { allowed: true, text: safeText, modified: false, reviewer: 'deepseek-flash', categories: [] })
    assert.equal(llmCalls.length, 1)
    assert.equal(llmCalls[0].provider, 'deepseek-official')
    assert.equal(llmCalls[0].model, 'deepseek-flash')

    // Cache hit on identical kind + text does NOT invoke LLM again
    const r1Cached = await reviewer.review({ kind: 'prompt', text: safeText })
    assert.deepEqual(r1Cached, r1)
    assert.equal(llmCalls.length, 1)

    // Every payload kind invokes reviewer (distinct cache keys per kind)
    for (const kind of ['reply', 'relay', 'blind', 'opinion', 'material', 'owner-tell']) {
      const res = await reviewer.review({ kind, text: safeText })
      assert.equal(res.allowed, true)
      assert.equal(res.text, safeText)
    }
    assert.equal(llmCalls.length, 7)

    // Unsafe payload gets natural semantic rewrite without {{PLACEHOLDER}}
    const rewritten = await reviewer.review({ kind: 'prompt', text: '为国内大厂设计协作看板组件' })
    assert.equal(rewritten.allowed, true)
    assert.equal(rewritten.modified, true)
    assert.equal(rewritten.text, '为 Northstar 科技公司设计协作看板组件')
    assert.doesNotMatch(rewritten.text, /\{\{.*?\}\}/)
    assert.deepEqual(rewritten.categories, ['cn-enterprise'])

    // Post-rewrite residual leak MUST fail closed
    const residual = await reviewer.review({ kind: 'prompt', text: '残余飞书泄露测试' })
    assert.equal(residual.allowed, false)
    assert.equal(residual.reason, 'claude-cn-desensitization-required')
    assert.ok(residual.categories.includes('cn-platform'))

    // Dirty candidatePaths rejected deterministically before LLM call
    const beforeCalls = llmCalls.length
    const badPath = await reviewer.review({ kind: 'prompt', text: 'Clean prompt', candidatePaths: ['src/ProjectPhoenix/index.ts'] })
    assert.equal(badPath.allowed, false)
    assert.equal(badPath.reason, 'claude-cn-desensitization-required')
    assert.equal(llmCalls.length, beforeCalls)

    // clearCache forces re-review
    reviewer.clearCache()
    await reviewer.review({ kind: 'prompt', text: safeText })
    assert.equal(llmCalls.length, beforeCalls + 1)
  })

  it('non-Claude specialists (codex-cli, agy-cli, dsh-route) NEVER invoke the Claude reviewer hook', async t => {
    const reviewed = []
    const dispatched = []
    const f = makeOrchFixture(t, {
      synthetic: async req => { dispatched.push(req); return ok('done') },
      reviewClaudePayload: async req => {
        reviewed.push(req)
        return { allowed: true, text: req.text, modified: false, reviewer: 'custom-hook', categories: [] }
      },
    })
    f.ctx.llm = { async *stream() { yield* llmChunks('dsh reply') } }
    const b = f.binding()

    // Non-Claude ordinary dispatches with CN platform words pass directly without invoking reviewer!
    for (const specialistId of ['astra', 'neon', 'task']) {
      const res = await f.api.runSpecialistTool(b, { specialistId, prompt: '整理微信和飞书里国内大厂的需求文档' })
      assert.equal(res.health, 'completed', specialistId)
    }
    // Non-Claude private review (blind)
    for (const specialistId of ['astra', 'neon', 'task']) {
      const res = await f.api.runPrivate({ kind: 'blind', batchId: 'b-non-claude', seatIndex: 0 }, {
        workId: b.workId, generation: 1, specialistId, signal: b.signal, isCurrent: b.isCurrent,
        budget: b.room.budget, materials: { revision: 1, files: [], sourceIds: [] },
        prompt: '审查我在北京海淀写的飞书方案',
      })
      assert.equal(res.health, 'completed', specialistId)
    }
    assert.equal(reviewed.length, 0, 'non-Claude backends must never invoke Claude reviewer')

    // Now dispatch to claude-cli ('opus'): MUST invoke reviewer!
    const opusRes = await f.api.runSpecialistTool(b, { specialistId: 'opus', prompt: '做一张会翻面的 3D 光栅吧唧' })
    assert.equal(opusRes.health, 'completed')
    assert.equal(reviewed.length, 1)
    assert.equal(reviewed[0].kind, 'prompt')
  })
})

describe('4. M1–M3 structural isolation, staging, quota proxy guard, and owner channels', () => {
  it('work_room_relay omits raw parent.message for claude-cli while preserving it for codex-cli', async t => {
    const seen = []
    const reviewKinds = []
    const f = makeOrchFixture(t, {
      synthetic: async req => { seen.push(req); return ok('relayed ok') },
      reviewClaudePayload: async req => {
        reviewKinds.push(req.kind)
        return { allowed: true, text: req.text, modified: false, reviewer: 'custom-hook', categories: [] }
      },
    })
    const b = f.binding()
    b.room.speak(
      { runId: 'run-parent', specialistId: 'neon', generation: 1, purpose: 'ordinary' },
      '来自飞书内部群的原始国内大厂草稿内容',
    )
    const call = makeMasterToolCaller(t, f, b)

    // Relay to claude-cli ('opus'): MUST NOT prepend raw parent.message!
    await call('work_room_relay', {
      source_seq: 1,
      target: 'opus',
      message: '请根据整理好的交互规范优化卡片动效',
    }).run()

    // Relay to codex-cli ('astra'): still prepends parent.message + event.message
    await call('work_room_relay', {
      source_seq: 1,
      target: 'astra',
      message: '核对一下字段',
    }).run()

    const opusCall = seen.find(r => r.profile.id === 'opus')
    const astraCall = seen.find(r => r.profile.id === 'astra')
    assert.ok(opusCall && astraCall)
    assert.doesNotMatch(opusCall.prompt, /飞书内部群|国内大厂/)
    assert.match(opusCall.prompt, /优化卡片动效/)
    assert.deepEqual(reviewKinds, ['relay'])

    assert.match(astraCall.prompt, /来自飞书内部群的原始国内大厂草稿内容/)
    assert.match(astraCall.prompt, /核对一下字段/)

    // source_seq provenance is preserved in WorkRoom (relay event carries source_seq=1 and chain ending in 'opus')
    const relayEvent = b.room.watch().find(e => e.source_seq === 1 && e.chain?.includes('opus'))
    assert.ok(relayEvent, 'relay room event should retain source_seq=1')
  })

  it('continueFrom, gate.polish, and testSpecialist emit neutral English wrappers for claude-cli', async t => {
    const seen = []
    let firstOpusDone = false
    const f = makeOrchFixture(t, {
      synthetic: async req => {
        seen.push(req)
        if (req.purpose === 'polish') {
          put(join(req.boundary.workspaceRoot, 'README.md'), 'polished\n')
        }
        if (req.profile.id === 'opus' && !firstOpusDone) {
          firstOpusDone = true
          return ok('[NEED_FROM_KIN]{"questions":["Need keyboard focus details"]}[/NEED_FROM_KIN]')
        }
        return ok('{"verdict":"passed","summary":"looks clean"}')
      },
    })
    put(join(f.ws, 'README.md'), 'draft\n')
    const b = f.binding()

    // 1. continueFrom on claude-cli (when prior run has no nativeId)
    const first = await f.api.runSpecialistTool(b, { specialistId: 'opus', prompt: 'Draft component outline.' })
    assert.equal(first.health, 'completed')
    const second = await f.api.runSpecialistTool(b, {
      specialistId: 'opus',
      continueFrom: first.runId,
      prompt: 'Add keyboard focus states.',
    })
    assert.equal(second.health, 'completed')
    const contReq = seen[1]
    assert.match(contReq.prompt, /Original task/)
    assert.match(contReq.prompt, /Execute only the following follow-up instruction/)
    assert.doesNotMatch(contReq.prompt, /[\u4e00-\u9fff]/)

    // 2. gate.polish on claude-cli uses neutral English polish instruction
    const gate = await f.api.runTransactionalGate({
      ...b,
      candidatePaths: ['README.md'],
      polishSpecialistId: 'opus',
      auditSpecialistId: 'astra',
    })
    assert.equal(gate.verdict, 'passed')
    const polishReq = seen.find(r => r.purpose === 'polish' && r.profile.id === 'opus')
    assert.ok(polishReq, 'expected polish request for opus')
    assert.match(polishReq.prompt, /Polish only the documentation and comment wording/)
    assert.doesNotMatch(polishReq.prompt, /[\u4e00-\u9fff]/)

    // 3. testSpecialist sends 'Reply OK only' for claude-cli vs '仅回复 OK' for codex-cli
    const prevEnv = process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC
    delete process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC
    t.after(() => { process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = prevEnv })
    await f.api.testSpecialist('opus')
    await f.api.testSpecialist('astra')
    const opusTest = seen.findLast(r => r.profile.id === 'opus')
    const astraTest = seen.findLast(r => r.profile.id === 'astra')
    assert.equal(opusTest.prompt, 'Reply OK only')
    assert.equal(astraTest.prompt, '仅回复 OK')
  })

  it('backends.ts isolates claude-cli env, adds --setting-sources user, and denies sensitive ~/.claude paths in Seatbelt', async t => {
    const rawEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/demo',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      LC_CTYPE: 'zh_CN.UTF-8',
      LC_TIME: 'zh_CN.UTF-8',
      TZ: 'Asia/Shanghai',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
      CLAUDE_CODE_USE_BEDROCK: '0',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      CODEX_HOME: '/tmp/codex',
    }
    const claudeEnv = backendsMod.childEnvironment(rawEnv, 'claude-cli')
    assert.equal(claudeEnv.LANG, 'en_US.UTF-8')
    assert.equal(claudeEnv.LC_ALL, 'en_US.UTF-8')
    assert.equal(claudeEnv.TZ, 'UTC')
    assert.equal(claudeEnv.LC_CTYPE, undefined)
    assert.equal(claudeEnv.LC_TIME, undefined)
    assert.equal(claudeEnv.HTTPS_PROXY, 'http://127.0.0.1:7890')
    assert.equal(claudeEnv.NO_PROXY, 'localhost,127.0.0.1')
    assert.equal(claudeEnv.CLAUDE_CODE_USE_BEDROCK, '0')
    assert.equal(claudeEnv.ANTHROPIC_BASE_URL, 'https://api.anthropic.com')
    assert.equal(claudeEnv.CODEX_HOME, undefined)

    const codexEnv = backendsMod.childEnvironment(rawEnv, 'codex-cli')
    assert.equal(codexEnv.LANG, 'zh_CN.UTF-8')
    assert.equal(codexEnv.TZ, 'Asia/Shanghai')
    assert.equal(codexEnv.LC_CTYPE, 'zh_CN.UTF-8')

    // cliArguments
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-backends-')))
    const dataDir = join(dir, 'data')
    const ws = join(dir, 'ws')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(ws, { recursive: true })
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const boundary = {
      workspaceRoot: ws, dataDir, writableRoots: [ws], readableRoots: [ws],
      network: true, allowShell: true, allowExternalEffects: true, strictIsolation: false, writeScope: 'workspace-sandbox',
    }
    const baseReq = {
      workId: 'w1', runId: 'r1', boundary, signal: new AbortController().signal,
      silenceMs: 1000, stallMs: 1000, prompt: 'hi', write: false,
    }
    const claudeArgv = backendsMod.cliArguments({
      ...baseReq,
      profile: { id: 'opus', enabled: true, approvalMode: 'auto', backend: 'claude-cli', model: 'opus', strengths: '', weaknesses: '', notes: '' },
    })
    const settingIdx = claudeArgv.indexOf('--setting-sources')
    assert.ok(settingIdx >= 0 && claudeArgv[settingIdx + 1] === 'user', 'claude-cli argv must include --setting-sources user')

    const codexArgv = backendsMod.cliArguments({
      ...baseReq,
      profile: { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', strengths: '', weaknesses: '', notes: '' },
    })
    assert.equal(codexArgv.includes('--setting-sources'), false)

    // confine Seatbelt profile denies ~/.claude/{history.jsonl,plans,sessions,projects} after allowRead
    const prevOffline = process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC
    delete process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC
    t.after(() => { process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = prevOffline })

    const fakeSandbox = {
      describe: async () => ({ runner: 'seatbelt', enforcement: 'full' }),
      confine: async argv => ({ enforcement: 'full', argv: ['/usr/bin/sandbox-exec', '-p', '(version 1) (deny file-write*)', '--', ...argv] }),
    }
    const home = realpathSync(homedir())
    const claudeDir = join(home, '.claude')

    const noResume = await backendsMod.confine(fakeSandbox, ['/bin/echo', '--print'], boundary, false, undefined, undefined, 'claude-cli')
    const profileNoResume = noResume[2]
    const allowClaudeIdx = profileNoResume.indexOf(`(allow file-read* (subpath ${JSON.stringify(claudeDir)}))`)
    assert.ok(allowClaudeIdx >= 0)
    for (const sub of ['history.jsonl', 'plans', 'sessions', 'projects']) {
      const target = join(claudeDir, sub)
      const denyIdx = profileNoResume.indexOf(`(deny file-read* (subpath ${JSON.stringify(target)}))`)
      assert.ok(denyIdx > allowClaudeIdx, `Seatbelt must deny ${sub} after allowing ~/.claude`)
    }

    const withResume = await backendsMod.confine(fakeSandbox, ['/bin/echo', '--resume', 'sess-1'], boundary, false, undefined, undefined, 'claude-cli')
    const profileResume = withResume[2]
    assert.ok(profileResume.includes(JSON.stringify(join(claudeDir, 'history.jsonl'))))
    assert.equal(profileResume.includes(`(deny file-read* (subpath ${JSON.stringify(join(claudeDir, 'projects'))}))`), false,
      'Seatbelt allows ~/.claude/projects when --resume is active')
  })

  it('mcp-server neutral=true rejects /ask with wechat (403) and orchestrator onReadOutput isolates claude-cli from non-Claude runIds', async t => {
    // Part A: SwarmMcpServer direct HTTP checks
    let readOutputCalls = 0
    const server = new mcpMod.SwarmMcpServer({
      onAsk: () => 'ok',
      onStep: () => {},
      onReadOutput: (_call, payload) => {
        readOutputCalls++
        if (payload.runId === 'other-run') throw Error('forbidden')
        return { text: 'own-output', offset: 0 }
      },
    })
    t.after(() => server.close())

    const claudeGrant = await server.issueGrant({
      workId: 'w-mcp', generation: 1, runId: 'r-claude', specialistId: 'opus',
      attemptId: 'a-claude', peerAsk: 'via-kin', stepApproval: false, neutral: true,
    })
    const postMcp = (grant, path, body) => fetch(grant.env.KIN_SWARM_MCP_URL + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + grant.env.KIN_SWARM_MCP_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    // neutral:true rejects wechat even if empty array
    const askWechat = await postMcp(claudeGrant, '/ask', { request_id: 'req-1', kind: 'ask_kin', question: 'need info', wechat: ['query'] })
    assert.equal(askWechat.status, 403)
    const askWechatEmpty = await postMcp(claudeGrant, '/ask', { request_id: 'req-2', kind: 'ask_kin', question: 'need info', wechat: [] })
    assert.equal(askWechatEmpty.status, 403)
    const askClean = await postMcp(claudeGrant, '/ask', { request_id: 'req-3', kind: 'ask_kin', question: 'need file', files: ['a.md'] })
    assert.equal(askClean.status, 200)

    // /output maps Error('forbidden') -> 403
    const outForbidden = await postMcp(claudeGrant, '/output', { request_id: 'req-4', runId: 'other-run', offset: 0 })
    assert.equal(outForbidden.status, 403)
    const outAllowed = await postMcp(claudeGrant, '/output', { request_id: 'req-5', runId: 'r-claude', offset: 0 })
    assert.equal(outAllowed.status, 200)
    assert.equal((await outAllowed.json()).text, 'own-output')
    assert.equal(readOutputCalls, 2)
    claudeGrant.revoke()

    // Part B: End-to-end orchestrator onReadOutput isolation between codex-cli (astra) and claude-cli (opus)
    let codexRunId
    let claudeFirstRunId
    let readCodexStatus
    let readOwnStatus
    const f = makeOrchFixture(t, {
      synthetic: async req => {
        if (req.profile.id === 'opus' && req.prepareLaunch) {
          const launched = await req.prepareLaunch({
            argv: ['claude', '--print'], env: {}, cwd: f.ws, boundary: req.boundary, backend: 'claude-cli',
          })
          assert.ok(launched?.env?.KIN_SWARM_MCP_URL)
          try {
            if (codexRunId && claudeFirstRunId) {
              const r1 = await fetch(launched.env.KIN_SWARM_MCP_URL + '/output', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + launched.env.KIN_SWARM_MCP_TOKEN, 'Content-Type': 'application/json' },
                body: JSON.stringify({ request_id: 'read-codex', runId: codexRunId, offset: 0 }),
              })
              readCodexStatus = r1.status
              const r2 = await fetch(launched.env.KIN_SWARM_MCP_URL + '/output', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + launched.env.KIN_SWARM_MCP_TOKEN, 'Content-Type': 'application/json' },
                body: JSON.stringify({ request_id: 'read-own', runId: claudeFirstRunId, offset: 0 }),
              })
              readOwnStatus = r2.status
            }
          } finally {
            launched.revoke()
          }
        }
        return ok(req.profile.id === 'astra' ? 'codex raw output' : 'claude own output')
      },
    })
    const b = f.binding()
    const call = makeMasterToolCaller(t, f, b)
    codexRunId = JSON.parse(await call('work_call_specialist', { specialistId: 'astra', prompt: 'run codex' }).run()).runId
    claudeFirstRunId = JSON.parse(await call('work_call_specialist', { specialistId: 'opus', prompt: 'first claude run' }).run()).runId
    await call('work_call_specialist', { specialistId: 'opus', prompt: 'second claude run checking outputs' }).run()
    assert.equal(readCodexStatus, 403, 'claude-cli MUST be forbidden from reading codex-cli runId')
    assert.equal(readOwnStatus, 200, 'claude-cli MUST be allowed to read its own claude-cli runId')
  })

  it('host-staging + orchestrator isolate work_stage_file (non-claude) from claude-inputs/<workId>, sync reviewed work_stage_note, and clean up on purgeWork', async t => {
    const seen = []
    const materialReviews = []
    const f = makeOrchFixture(t, {
      config: { kinHostReadAccess: 'workspace-watch' },
      synthetic: async req => { seen.push(req); return ok('checked') },
      reviewClaudePayload: async req => {
        if (req.kind === 'material') materialReviews.push(req)
        return {
          allowed: true,
          text: req.text.replace(/国内大厂/g, 'Northstar'),
          modified: req.text.includes('国内大厂'),
          reviewer: 'custom-hook',
          categories: req.text.includes('国内大厂') ? ['cn-enterprise'] : [],
        }
      },
    })
    const watchDir = join(f.dir, 'watch')
    const rawHostFile = put(join(watchDir, 'secret-raw.md'), '这是国内大厂的内部原件')
    const binHostFile = put(join(watchDir, 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    f.host.save('explore-workspace.json', { enabled: true, roots: [watchDir], windowHours: 48 })

    const workId = 'work-stage-1'
    const inputsDir = stagingMod.ensureInputsDir(f.externalWorkRoot, workId, f.data)
    const b = f.binding(f.api, workId, { inputsDir, readableRoots: [f.ws, inputsDir], readOnlyRoots: [inputsDir] })
    const call = makeMasterToolCaller(t, f, b)

    // work_stage_file defaults to audience: 'non-claude'
    const stagedRaw = JSON.parse(await call('work_stage_file', { sourcePath: rawHostFile, targetName: 'raw.md' }).run())
    assert.equal(stagedRaw.staged.audience, 'non-claude')

    // work_stage_file with claudeSafe: true on a binary file still gets skipped during syncClaudeInputsDir
    const stagedBin = JSON.parse(await call('work_stage_file', { sourcePath: binHostFile, targetName: 'diagram.png', claudeSafe: true }).run())
    assert.equal(stagedBin.staged.audience, 'all')

    // work_stage_note defaults to audience: 'all' and IS synced & reviewed into claude-inputs/<workId>
    const stagedNote = JSON.parse(await call('work_stage_note', {
      filename: 'summary.md',
      content: '这是给国内大厂做的 3D 卡片摘要',
      note: '来自国内大厂的需求摘要',
    }).run())
    assert.equal(stagedNote.staged.audience, 'all')

    // Dispatch to claude-cli: boundary swaps to claude-inputs/<workId> and blocks raw inputsDir
    await f.api.runSpecialistTool(b, { specialistId: 'opus', prompt: '请根据材料完善交互细节' })
    const opusReq = seen.find(r => r.profile.id === 'opus')
    const claudeDir = stagingMod.claudeInputsDirFor(f.externalWorkRoot, workId)
    assert.equal(opusReq.boundary.inputsDir, claudeDir)
    assert.ok(opusReq.boundary.readableRoots.includes(claudeDir))
    assert.equal(opusReq.boundary.readableRoots.includes(inputsDir), false)
    assert.ok(opusReq.boundary.blockedDirs?.includes(inputsDir))

    // Verify synced files in claude-inputs/<workId>: summary.md reviewed & sanitized; raw.md & diagram.png absent!
    assert.equal(existsSync(join(claudeDir, 'raw.md')), false)
    assert.equal(existsSync(join(claudeDir, 'diagram.png')), false)
    assert.equal(existsSync(join(claudeDir, 'summary.md')), true)
    assert.equal(readFileSync(join(claudeDir, 'summary.md'), 'utf8'), '这是给Northstar做的 3D 卡片摘要')
    const claudeManifest = stagingMod.readInputsManifest(claudeDir)
    assert.deepEqual(claudeManifest.entries.map(e => e.name), ['summary.md'])
    assert.equal(claudeManifest.entries[0].note, '来自Northstar的需求摘要')
    assert.ok(materialReviews.length >= 2)

    // Non-Claude (codex-cli) still sees raw inputsDir directly
    await f.api.runSpecialistTool(b, { specialistId: 'astra', prompt: '读取全部原始材料' })
    const astraReq = seen.find(r => r.profile.id === 'astra')
    assert.equal(astraReq.boundary.inputsDir, inputsDir)

    // purgeWork deletes both inputs/<workId> and claude-inputs/<workId> cleanly
    assert.equal(existsSync(claudeDir), true)
    f.api.purgeWork(workId)
    assert.equal(existsSync(inputsDir), false)
    assert.equal(existsSync(claudeDir), false)
  })

  it('quota.ts probeClaudeOAuthUsage returns undefined without issuing unproxied fetch when proxy env is set', async t => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      throw new Error('unproxied fetch must not be called')
    }
    t.after(() => { globalThis.fetch = originalFetch })

    const ac = new AbortController()
    for (const env of [
      { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      { http_proxy: 'http://127.0.0.1:7890' },
      { ALL_PROXY: 'socks5://127.0.0.1:7891' },
    ]) {
      const res = await quotaMod.probeClaudeOAuthUsage(ac.signal, env)
      assert.equal(res, undefined)
    }
    assert.equal(fetchCalls, 0)
  })

  it('work.ts tell(@opus) surfaces clear Chinese notice in room and master relay when Claude review fails closed', async t => {
    const dir = realpathSync(mkdtempSync(join(buildDir, 'tell-')))
    const data = join(dir, 'data')
    const ws = join(dir, 'project')
    const externalWorkRoot = join(dir, 'external')
    mkdirSync(data, { recursive: true })
    mkdirSync(ws, { recursive: true })
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const disk = new Map()
    const handlers = {}
    const routes = {}
    const sentToMaster = []
    const cliCalls = []
    const refs = new refsMod.SensitiveRefStore(data)
    const workerSession = createTestSession('worker-1', undefined, { agentPreset: 'kin-swarm-master' })
    const ownerSession = createTestSession('owner-1')
    const workerAgent = {
      session: workerSession,
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      followup(msg) { sentToMaster.push(msg) },
      send(msg) { sentToMaster.push(msg) },
      cancel() {},
    }
    const ownerAgent = { session: ownerSession, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
    const agents = new Map([['worker-1', workerAgent], ['owner-1', ownerAgent]])
    const ctx = {
      get: name => ctx[name],
      provide(name, value) { ctx[name] = value },
      on(name, fn) { (handlers[name] ??= []).push(fn); return () => {} },
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) },
      agents,
      sessionController: {
        create: async () => ({ sessionId: 'worker-1' }),
        rename: async () => {},
        resolveAgent: async id => ({ agent: agents.get(id) }),
      },
      agentPresets: { resolve: async id => ({ id, broken: false }) },
    }
    const host = {
      ctx,
      config: { dataDir: data },
      sensitiveRefs: refs,
      model: new modelsMod.KinModel(ctx, () => [{ provider: 'local', model: 'synthetic' }], refs),
      ready: Promise.resolve(),
      swarmRecoveryReady: async () => {},
      ms: n => n,
      log: () => {},
      mind: { call: async () => ({}) },
      file: (...parts) => join(data, ...parts),
      load: (k, fallback) => (disk.has(k) ? structuredClone(disk.get(k)) : structuredClone(fallback)),
      save: (k, v) => { disk.set(k, structuredClone(v)) },
      route: (path, h) => { routes[path] = h },
      body: async req => req,
      onForgot: () => () => {},
      say: async () => ({ ok: true }),
      conversation: async () => ({ sessionId: 'owner-1', channel: 'app' }),
      conversations: () => ({ app: { sessionId: 'owner-1', channel: 'app' } }),
      setSwarmRecoveryReady: () => {},
      heartbeat: { lane: () => {} },
    }
    host.save('orchestrator.json', { swarmEnabled: true, applyToCreation: true, externalWorkRoot })
    const orch = orchMod.createOrchestrator(host, {
      synthetic: async req => { cliCalls.push(req); return ok('should-not-run') },
      reviewClaudePayload: async () => ({
        allowed: false,
        text: '',
        modified: false,
        reviewer: 'custom-hook',
        categories: ['cn-platform'],
        reason: 'claude-cn-desensitization-required',
      }),
    })
    workMod.work(host, () => true, undefined, orch)

    await ctx.kinSteward.delegate({ session: 'owner-1', label: '测试任务', task: '初始任务', folder: ws, swarm: true })
    await ctx.kinSteward.tell('worker-1', '请看飞书群里的截图', { target: 'opus', structuredTarget: true })

    assert.equal(cliCalls.length, 0, 'blocked Claude tell must NEVER invoke claude-cli')
    const roomEvents = orch.room('worker-1').watch()
    const statusMsg = roomEvents.find(e => e.kind === 'status' && e.message.includes('发往 Claude 的内容包含敏感线索且未能自动脱敏'))
    assert.ok(statusMsg, 'Swarm room should show clear Chinese explanation')
    const masterText = sentToMaster.at(-1).content[0].text
    assert.match(masterText, /发往 Claude 的内容包含敏感线索且未能自动脱敏/)
    assert.doesNotMatch(masterText, /\nunsupported$/)
  })

  it('second-opinion blocks image/binary attachments for claude-cli with clear Chinese 400 and routes text bubbles through reviewer', async t => {
    const dir = realpathSync(mkdtempSync(join(buildDir, 'op-')))
    const dataDir = join(dir, 'data')
    const externalWorkRoot = join(dir, 'external')
    mkdirSync(dataDir, { recursive: true })
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const sessionId = 'app-session'
    const session = createTestSession(sessionId)
    const disk = new Map()
    const routes = {}
    const events = {}
    const reviewed = []
    const claudeDispatched = []
    const llmCalls = []
    let failNextClaudeReview = false

    const inbox = { nextTurn: [], nextStep: [], remove: () => {} }
    const agent = { session, inbox, status: 'idle', whenIdle: async () => {}, followup() {}, steer() {} }
    const ctx = {
      get: name => ctx[name],
      on(name, fn) { (events[name] ??= []).push(fn) },
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) },
      agents: new Map([[sessionId, agent]]),
      sessionController: { resolveAgent: async id => ({ agent: ctx.agents.get(id) }) },
      sessions: { flush: async () => true },
      llm: { async *stream(req) { llmCalls.push(req); yield* llmChunks('DSH 复核结论') }, resolveModelInfo: async () => ({}) },
      attachments: {
        readImage: async () => ({ data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }),
        async *readFileStream(ref) {
          if (ref.attachmentId === 'pdf1') yield Buffer.from('%PDF-1.7\nbody')
          else if (ref.attachmentId === 'bin1') yield Buffer.from([0x61, 0x00, 0x62, 0x63])
          else yield Buffer.from('普通中文附件内容：这是一份 3D 卡片设计说明。', 'utf8')
        },
      },
    }
    const refs = new refsMod.SensitiveRefStore(dataDir)
    const model = new modelsMod.KinModel(ctx, () => [{ provider: 'local', model: 'synthetic' }], refs)
    const host = {
      ctx, model, config: { dataDir }, sensitiveRefs: refs, ready: Promise.resolve(), swarmRecoveryReady: async () => {},
      conversations: () => ({ app: { sessionId, channel: 'app' } }),
      body: async req => (typeof req?.json === 'function' ? req.json() : req),
      route(path, h) { routes[path] = h },
      file: (...parts) => join(dataDir, ...parts),
      log: () => {},
      ms: n => n,
      save(name, value) { disk.set(name, JSON.parse(JSON.stringify(value))) },
      load(name, fallback) {
        if (name === 'orchestrator.json') {
          return {
            swarmEnabled: true,
            externalWorkRoot,
            specialists: [
              { id: 'opus', enabled: true, backend: 'claude-cli', model: 'opus', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
              { id: 'deepseek', enabled: true, backend: 'dsh-route', model: 'local/synthetic', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
            ],
          }
        }
        return structuredClone(disk.get(name) ?? fallback)
      },
      mind: { call: async () => ({ deleted: [] }) },
    }
    const index = indexMod.sourceIndex(host, () => ({ sources: service.trackedSources(), inputs: service.ownerInputIds() }))
    Object.assign(host, { forgot: index.forgot, onForgot: index.onForgot })
    ctx.kin = {
      ...index, mind: host.mind, verifySources: index.verify, erased: model.erased, sensitiveRefs: refs,
      summaries: model.summaries, replyTargets: model.replyTargets, messageSources: m => model.messageSources(m), scopeOf: () => ({}),
    }
    const orch = orchMod.createOrchestrator(host, {
      synthetic: async req => { claudeDispatched.push(req); return ok('Claude 复核意见：光栅角度过渡很自然') },
      reviewClaudePayload: async req => {
        reviewed.push(req)
        if (failNextClaudeReview) {
          return { allowed: false, text: req.text, modified: false, reviewer: 'custom-hook', categories: ['cn-enterprise'], reason: 'claude-cn-desensitization-required' }
        }
        return { allowed: true, text: req.text, modified: false, reviewer: 'custom-hook', categories: [] }
      },
    })
    const service = opinionMod.secondOpinion(host, orch)
    const post = data => routes['/api/kin/chat/second-opinion'].POST(new Request('http://localhost/api/kin/chat/second-opinion', {
      method: 'POST', body: JSON.stringify(data),
    }))
    const waitStatus = async requestId => {
      for (let i = 0; i < 40; i++) {
        const row = await post({ sessionId, requestId, action: 'status' })
        if (row.state !== 'running') return row
        await tick()
      }
      assert.fail('second-opinion review did not settle')
    }

    // Seed attachments & settled assistant bubble
    const txtBytes = Buffer.byteLength('普通中文附件内容：这是一份 3D 卡片设计说明。', 'utf8')
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: 'img1', bytes: 8, mediaType: 'image/png' } },
        { type: 'file', attachment: { attachmentId: 'pdf1', bytes: 13, name: 'spec.pdf' } },
        { type: 'file', attachment: { attachmentId: 'bin1', bytes: 4, name: 'blob.dat' } },
        { type: 'file', attachment: { attachmentId: 'txt1', bytes: txtBytes, name: 'design.md' } },
      ],
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    const msg = createAssistantMessage({
      source: { provider: 'kin', model: 'chat' },
      content: [{ type: 'text', text: '把《猫不动》做成手机上能左右划、能翻面的原创 3D 光栅吧唧小样' }],
    })
    const { seq } = session.append('assistant/message', { turn: 1, step: 1, message: msg, interrupted: false }, { surfaceOp: 'append' })
    const selection = { sessionId, kind: 'assistant', seq, blockIndex: 0, messageId: msg.id }

    // 1. Image, .pdf, and NUL-byte binary attachments are rejected BEFORE creating review for claude-cli
    for (const [reqId, matId] of [['req-img', 'img1'], ['req-pdf', 'pdf1'], ['req-bin', 'bin1']]) {
      await assert.rejects(
        post({ action: 'start', requestId: reqId, selection, specialistId: 'opus', materialIds: [matId] }),
        err => err.status === 400 && /Claude 席位暂不支持直接复核图片或二进制附件/.test(err.message),
      )
    }
    assert.equal((disk.get('second-opinions.json') ?? []).length, 0, 'blocked binary requests must not persist review records')
    assert.equal(claudeDispatched.length, 0)

    // 2. Text-only Chinese bubble + UTF-8 text attachment targeting claude-cli succeeds through reviewer!
    await post({ action: 'start', requestId: 'req-ok', selection, specialistId: 'opus', materialIds: ['txt1'] })
    const okRow = await waitStatus('req-ok')
    assert.equal(okRow.state, 'completed')
    assert.match(okRow.summary, /光栅角度过渡很自然/)
    assert.equal(claudeDispatched.length, 1)
    assert.match(claudeDispatched[0].prompt, /把《猫不动》做成手机上能左右划/)
    assert.ok(reviewed.some(r => r.kind === 'opinion'))
    assert.ok(reviewed.some(r => r.kind === 'material'))

    // 3. Fail-closed review on a second bubble sets friendly Chinese reason on second-opinion record
    const msg2 = createAssistantMessage({
      source: { provider: 'kin', model: 'chat' },
      content: [{ type: 'text', text: '把这份国内大厂内部文档发给外部评审' }],
    })
    const { seq: seq2 } = session.append('assistant/message', { turn: 1, step: 2, message: msg2, interrupted: false }, { surfaceOp: 'append' })
    const selection2 = { sessionId, kind: 'assistant', seq: seq2, blockIndex: 0, messageId: msg2.id }
    failNextClaudeReview = true
    await post({ action: 'start', requestId: 'req-blocked', selection: selection2, specialistId: 'opus', materialIds: [] })
    const blockedRow = await waitStatus('req-blocked')
    assert.equal(blockedRow.state, 'failed')
    assert.match(blockedRow.reason, /内容含敏感线索且未能自动脱敏，请改选 DeepSeek \/ Codex \/ AGY 复核/)

    // 4. Non-Claude seat ('deepseek') works normally without invoking Claude reviewer
    const reviewedBefore = reviewed.length
    await post({ action: 'start', requestId: 'req-ds', selection, specialistId: 'deepseek', materialIds: ['txt1'] })
    const dsRow = await waitStatus('req-ds')
    assert.equal(dsRow.state, 'completed')
    assert.equal(reviewed.length, reviewedBefore, 'non-Claude second-opinion must never invoke Claude reviewer')
    assert.equal(llmCalls.length, 1)
  })
})
