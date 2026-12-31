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
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { strToU8, zipSync } from 'fflate'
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

function makeOrchFixture(t, { config = {}, synthetic, reviewClaudePayload, summarizeClaudeDocument, restoreClaudePayload, startIsolated } = {}) {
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
    ...(summarizeClaudeDocument ? { summarizeClaudeDocument } : {}),
    ...(restoreClaudePayload ? { restoreClaudePayload } : {}),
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
    // New Claude desensitization, shadow workspace, pre-send gate, Safety exclusions & localization handoff anchors
    assert.match(prompt, /DeepSeek-Flash/)
    assert.match(prompt, /claude_pre_send_review/)
    assert.match(prompt, /claudePreviewId/)
    assert.match(prompt, /影子工作区/)
    assert.match(prompt, />200/)
    assert.match(prompt, /药物研发/)
    assert.match(prompt, /数学/)
    assert.match(prompt, /密码学/)
    assert.match(prompt, /LLM/)
    assert.match(prompt, /科研/)
    assert.match(prompt, /本土化/)
    assert.match(prompt, /验收/)
    assert.match(prompt, /跑偏/)
    assert.match(prompt, /验收注意/)
    assert.match(prompt, /\.summary\.md/)
    assert.match(prompt, /能给的放心给/)
    assert.match(prompt, /不能给的干脆别给/)
    assert.match(prompt, /转述/)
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
  it('resolveDesensitizeRoute uses only trusted Flash routes and rejects untrusted overrides', () => {
    for (const claudeDesensitizeModel of ['custom-prov/fast-lite', 'kin/task']) {
      assert.throws(() => neutralMod.resolveDesensitizeRoute({}, { claudeDesensitizeModel }), /deepseek-flash-unavailable/)
    }
    assert.deepEqual(neutralMod.resolveDesensitizeRoute({}, { claudeDesensitizeModel: 'deepseek/deepseek-flash' }),
      { provider: 'deepseek', model: 'deepseek-flash', effort: 'max' })

    // 2. Specialist seat with deepseek-flash declaring max effort selects max
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        {
          getCachedCatalog: () => ({
            groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }] }],
          }),
        },
        {
          specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
        },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'max' },
    )

    // 3. Catalog omitting max falls back to high -> low, and omits effort when efforts list is empty
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        {
          getCachedCatalog: () => ({
            groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }],
          }),
        },
        { specialists: [] },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'high' },
    )
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        {
          getCachedCatalog: () => ({
            groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [] } }] }],
          }),
        },
        { specialists: [] },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    )

    // 4. host.model.routes('task') containing deepseek-flash defaults to max when catalog absent
    assert.deepEqual(
      neutralMod.resolveDesensitizeRoute(
        { model: { routes: lane => (lane === 'task' ? [{ provider: 'deepseek-official', model: 'deepseek-flash' }] : []) } },
        { specialists: [] },
      ),
      { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'max' },
    )

    assert.throws(() => neutralMod.resolveDesensitizeRoute(
      { model: { routes: () => [{ provider: 'openai', model: 'gpt-5' }] } }, { specialists: [] }),
    /deepseek-flash-unavailable/)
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

    await assert.rejects(backendsMod.confine(fakeSandbox, ['/bin/echo', '--resume', randomUUID()],
      boundary, false, undefined, undefined, 'claude-cli'), /claude-session-unavailable/)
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

  it('quota refresh stays passive with or without a proxy', async t => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      throw new Error('unproxied fetch must not be called')
    }
    t.after(() => { globalThis.fetch = originalFetch })

    assert.equal(quotaMod.probeClaudeOAuthUsage, undefined)
    const tracker = quotaMod.createQuotaTracker()
    const oldProxy = process.env.HTTPS_PROXY
    t.after(() => { if (oldProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = oldProxy })
    for (const proxy of ['', 'http://127.0.0.1:7890', 'socks5://127.0.0.1:7891']) {
      process.env.HTTPS_PROXY = proxy
      assert.equal(await tracker.refresh([{ backend: 'claude-cli', enabled: true, id: 'opus', model: 'opus' }], { force: true }), false)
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

describe('5. Semantic alias ledger, DS restore, shadow workspace, pre-send gate & failure boundaries', () => {
  it('expanded deterministic scanner catches CN media, pharma/regulators, brands/AI, ecosystem domains, wxid, currency & +08:00 while keeping normal Chinese clean', () => {
    const cleanSamples = [
      '请把这段精美的光栅卡片翻转阻尼调得更丝滑，实现完美的交互手感',
      '组件状态机应当支持键盘无障碍焦点切换与平滑过渡动画',
      'Evaluate orthopedic joint launch positioning for an international peer',
    ]
    for (const s of cleanSamples) {
      assert.deepEqual(neutralMod.scanClaudeCnIdentityLeaks(s), { clean: true, categories: [] }, `should stay clean: ${s}`)
    }

    const platformSamples = [
      '计划在人民网健康频道首发',
      '同步 CCTV 财经专访',
      '澎湃新闻深度报道',
      '在丁香园发布学术问答',
      '接入米家硬件联动',
      '对比通义千问和可灵的生成效果',
      '基于 DeepSeek 推理路由',
      '联系账号 wxid_demo12345',
    ]
    for (const s of platformSamples) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(s)
      assert.equal(res.clean, false, s)
      assert.ok(res.categories.includes('cn-platform'), `expected cn-platform: ${s}`)
    }

    const enterpriseSamples = [
      '提交 NMPA 注册审评材料',
      '评估进入国家医保目录与医保目录谈判路径',
      '覆盖三甲医院骨科专家共识',
      '恒瑞医药肿瘤管线对标',
      '昆药集团骨科推广策略',
      '对比比亚迪与大疆供应链体系',
    ]
    for (const s of enterpriseSamples) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(s)
      assert.equal(res.clean, false, s)
      assert.ok(res.categories.includes('cn-enterprise'), `expected cn-enterprise: ${s}`)
    }

    const domainSamples = [
      '打开 https://docs.qq.com/sheet/demo',
      '代码仓库 https://gitee.com/demo/repo',
      '对象存储 oss.aliyuncs.com/bucket',
    ]
    for (const s of domainSamples) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(s)
      assert.equal(res.clean, false, s)
      assert.ok(res.categories.includes('ip-or-domain'), `expected ip-or-domain: ${s}`)
    }

    const locationSamples = [
      '预算 80 万 RMB',
      '折合 120000 CNY',
      '发布时间 2026-05-01T09:00:00+08:00',
      '按 UTC+8 排期执行',
    ]
    for (const s of locationSamples) {
      const res = neutralMod.scanClaudeCnIdentityLeaks(s)
      assert.equal(res.clean, false, s)
      assert.ok(res.categories.includes('cn-location'), `expected cn-location: ${s}`)
    }
  })

  it('DS review handles action=none pass-through, collision retry with forbiddenAliases, leaking-alias fail-closed, and fail-closed when both live review routes fail', async () => {
    const calls = []
    let collisionAttempt = 0
    let bothFailMode = false
    const host = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }),
          async *stream(req) {
            calls.push(req)
            if (bothFailMode) throw new Error('primary-down')
            const body = req.messages[0].content[0].text
            const payload = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2))
            if (payload.text.includes('光栅阻尼')) {
              yield* llmChunks(JSON.stringify({ action: 'none' }))
              return
            }
            if (payload.text.includes('恒瑞医药') && payload.text.includes('默沙东')) {
              collisionAttempt++
              if (collisionAttempt === 1) {
                // First attempt wrongly aliases 恒瑞医药 -> Merck even though 默沙东 is in rawText!
                yield* llmChunks(JSON.stringify({
                  safe: false,
                  sanitized: '对比 Merck 与默沙东方案',
                  categories: ['cn-enterprise'],
                  replacements: [{
                    original: '恒瑞医药',
                    originalEn: 'Hengrui Medicine',
                    alias: 'Merck',
                    category: 'cn-enterprise',
                    reversible: true,
                    domainRisk: 'pharma-clinical',
                  }],
                }))
                return
              }
              assert.ok(Array.isArray(payload.forbiddenAliases) && payload.forbiddenAliases.some(a => /merck/i.test(a)),
                'retry must pass forbiddenAliases containing colliding alias')
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: '对比 Novartis 与默沙东方案',
                categories: ['cn-enterprise'],
                replacements: [{
                  original: '恒瑞医药',
                  originalEn: 'Hengrui Medicine',
                  alias: 'Novartis',
                  category: 'cn-enterprise',
                  reversible: true,
                  domainRisk: 'pharma-clinical',
                }],
              }))
              return
            }
            if (payload.text.includes('泄漏替身测试')) {
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: '请用干净文案描述合作方案',
                categories: ['cn-platform'],
                replacements: [{
                  original: '测试平台',
                  alias: 'WeChat',
                  category: 'cn-platform',
                  reversible: true,
                }],
              }))
              return
            }
            yield* llmChunks(JSON.stringify({ safe: true }))
          },
        },
      },
      getCachedCatalog: () => ({
        groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } }] }],
      }),
      model: {
        routes: () => [{ provider: 'local', model: 'fallback' }],
        async *stream() {
          throw new Error('fallback-down')
        },
      },
    }

    const reviewer = neutralMod.createClaudePayloadReviewer({
      host,
      getConfig: () => ({
        claudeCnDesensitize: true,
        specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
      }),
    })

    // 1. action: 'none' passes through unmodified without adding replacements property
    const cleanRes = await reviewer.review({ kind: 'prompt', text: '把这段光栅阻尼动画调得更自然', scopeId: 's-none' })
    assert.equal(cleanRes.allowed, true)
    assert.equal(cleanRes.modified, false)
    assert.equal('replacements' in cleanRes, false)
    assert.equal(calls[0].reasoningEffort, 'max')
    assert.equal(calls[0].maxTokens, undefined)

    // 2. Bilingual collision (默沙东 <-> Merck) triggers retry with forbiddenAliases
    const colRes = await reviewer.review({
      kind: 'prompt',
      text: '对比恒瑞医药与默沙东的肿瘤管线',
      scopeId: 's-col',
    })
    assert.equal(colRes.allowed, true)
    assert.equal(collisionAttempt, 2)
    assert.equal(colRes.replacements?.[0]?.alias, 'Novartis')
    assert.equal(colRes.replacements?.[0]?.originalEn, 'Hengrui Medicine')
    assert.equal(reviewer.hasPharmaOrRegulatoryRisk('s-col'), true)

    // 3. Alias itself leaking CN identity fails closed even if sanitized body looks clean
    const badAlias = await reviewer.review({ kind: 'prompt', text: '泄漏替身测试', scopeId: 's-leak-alias' })
    assert.equal(badAlias.allowed, false)
    assert.equal(badAlias.reason, 'claude-cn-desensitization-required')

    // 4. Both primary DS-Flash and fallback kin/task failing MUST fail closed even when pre.clean === true
    bothFailMode = true
    const downRes = await reviewer.review({ kind: 'prompt', text: '全新一段无正则命中的普通文案', scopeId: 's-down' })
    assert.equal(downRes.allowed, false)
    assert.equal(downRes.reason, 'claude-cn-desensitization-required')
  })

  it('DS semantic restore handles Chinese + driftWarnings, full-English match-original, keep-english (explicit English & code), hides reversible=false, and falls back with warning when live routes fail', async () => {
    const restorePayloads = []
    let primaryRestoreFail = false
    let fallbackCalls = 0
    const host = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'max' }] } }),
          async *stream(req) {
            const body = req.messages[0].content[0].text
            const payload = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2))
            if (body.includes('语义回改员')) {
              restorePayloads.push(payload)
              if (primaryRestoreFail) throw new Error('primary-restore-down')
              if (payload.outputLanguagePolicy === 'keep-english') {
                yield* llmChunks(JSON.stringify({
                  restored: payload.text.replace(/Stryker/g, 'Kunming Pharmaceutical Group').replace(/Reuters/g, "People's Daily Online"),
                  applied: [
                    { original: '昆药集团', alias: 'Stryker' },
                    { original: '人民网', alias: 'Reuters' },
                  ],
                  driftWarnings: [],
                }))
                return
              }
              yield* llmChunks(JSON.stringify({
                restored: '昆药集团计划在人民网健康频道首发专题，需注意海外医保假设偏离。',
                applied: [
                  { original: '昆药集团', alias: 'Stryker' },
                  { original: '人民网', alias: 'Reuters' },
                ],
                driftWarnings: ['原回复引用了 Medicare Part B 路径，请核对国内医保目录口径'],
              }))
              return
            }
            yield* llmChunks(JSON.stringify({
              safe: false,
              sanitized: payload.text.replace(/昆药集团/g, 'Stryker').replace(/人民网/g, 'Reuters').replace(/\/Users\/demo\/secret\.md/g, '/workspace/app'),
              categories: ['cn-enterprise', 'cn-platform', 'host-path'],
              replacements: [
                { original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true, domainRisk: 'pharma-clinical' },
                { original: '人民网', originalEn: "People's Daily Online", alias: 'Reuters', category: 'cn-platform', reversible: true },
                { original: '/Users/demo/secret.md', alias: '/workspace/app', category: 'host-path', reversible: true },
              ],
            }))
          },
        },
      },
      getCachedCatalog: () => ({
        groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'max' }] } }] }],
      }),
      model: {
        routes: () => [{ provider: 'local', model: 'fallback' }],
        async *stream() {
          fallbackCalls++
          yield* llmChunks(JSON.stringify({
            restored: '回退模型还原：昆药集团在人民网首发。',
            applied: [{ original: '昆药集团', alias: 'Stryker' }],
            driftWarnings: [],
          }))
        },
      },
    }
    const reviewer = neutralMod.createClaudePayloadReviewer({
      host,
      getConfig: () => ({
        claudeCnDesensitize: true,
        specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
      }),
    })

    // Seed Chinese scope with reversible + forced-non-reversible host-path
    const revZh = await reviewer.review({
      kind: 'prompt',
      text: '帮昆药集团写人民网推广方案，参考 /Users/demo/secret.md',
      scopeId: 'sc-zh',
    })
    assert.equal(revZh.allowed, true)

    // 1. Full-English reply to Chinese task -> match-original restores Chinese + driftWarnings, NEVER sends host-path!
    const rZh = await reviewer.restore({
      scopeId: 'sc-zh',
      text: 'Stryker should launch on Reuters with Medicare Part B coverage.',
    })
    assert.equal(rZh.restorer, 'deepseek-flash')
    assert.match(rZh.text, /昆药集团/)
    assert.match(rZh.text, /人民网/)
    assert.equal(rZh.driftWarnings.length, 1)
    assert.equal(restorePayloads[0].outputLanguagePolicy, 'match-original')
    assert.equal(restorePayloads[0].mappings.some(m => m.original.includes('/Users/demo')), false,
      'reversible=false privacy entries must NEVER be passed to restore')

    // 2. Code file (.ts) -> keep-english uses originalEn
    const rCode = await reviewer.restore({
      scopeId: 'sc-zh',
      filename: 'src/launch.ts',
      text: 'export const partner = "Stryker"; // Reuters',
    })
    assert.equal(restorePayloads.at(-1).outputLanguagePolicy, 'keep-english')
    assert.match(rCode.text, /Kunming Pharmaceutical Group/)
    assert.match(rCode.text, /People's Daily Online/)

    // 3. Explicit English task -> keep-english
    await reviewer.review({
      kind: 'prompt',
      text: 'Please write an English executive brief for 昆药集团 on 人民网',
      scopeId: 'sc-en',
    })
    const rEn = await reviewer.restore({
      scopeId: 'sc-en',
      text: 'Stryker will coordinate with Reuters.',
    })
    assert.equal(restorePayloads.at(-1).outputLanguagePolicy, 'keep-english')
    assert.match(rEn.text, /Kunming Pharmaceutical Group/)

    // 4. Primary restore fails -> keep mappings local
    primaryRestoreFail = true
    const rFallbackModel = await reviewer.restore({
      scopeId: 'sc-zh',
      text: 'Stryker on Reuters',
    })
    assert.equal(rFallbackModel.restorer, 'deterministic-fallback')
    assert.equal(rFallbackModel.text, '昆药集团 on 人民网')
    assert.equal(fallbackCalls, 0)

    const rDet = await reviewer.restore({
      scopeId: 'sc-zh',
      text: 'Stryker launched on Reuters.',
    })
    assert.equal(rDet.restorer, 'deterministic-fallback')
    assert.equal(rDet.text, '昆药集团 launched on 人民网.')
    assert.ok(rDet.driftWarnings.some(w => w.includes('DS 语义回改暂时不可用，已使用映射表安全回退还原')),
      'must append clear fallback warning to driftWarnings')
  })

  it('orchestrator end-to-end: shadow workspace, CN filename aliasing, multi-round restore, anti-reflux onReadOutput, onAsk/onStep restore, abort isolation, audit/polish review, opinion restore & lifecycle cleanup', async t => {
    const workId = 'work-e2e-1'
    const reviewCalls = []
    const restoreCalls = []
    const claudeCalls = []
    const shadows = []
    let readOwnOutputRes
    let stepProgressSeen
    let askWaitSeen

    const f = makeOrchFixture(t, {
      synthetic: async req => {
        claudeCalls.push(req)
        if (req.purpose === 'gate-audit') {
          return ok('{"verdict":"passed"}')
        }
        if (req.purpose === 'polish') {
          const target = req.candidatePaths?.[0]
          assert.ok(target && !/昆药/.test(target), `polish candidatePath must be aliased, got ${target}`)
          put(join(req.boundary.workspaceRoot, target), 'Stryker polished doc\n')
          return ok('polished')
        }
        if (req.profile.id !== 'opus') return ok('non-claude ok')
        if (req.ephemeral && !req.write && req.prompt.includes('Independent read-only review')) {
          return ok('Stryker opinion on Reuters channel looks strong.')
        }
        // Capture the files before the orchestrator disposes the shadow, even on abort.
        const { workspaceRoot, blockedDirs } = req.boundary
        const doc = join(workspaceRoot, 'doc-1.md')
        const turn = shadows.push({
          workspaceRoot,
          blockedDirs: [...(blockedDirs ?? [])],
          rawDoc: existsSync(join(workspaceRoot, '昆药产品介绍.md')),
          shadowDoc: existsSync(doc) ? readFileSync(doc, 'utf8') : undefined,
          shadowCode: readFileSync(join(workspaceRoot, 'app.ts'), 'utf8'),
          photo: existsSync(join(workspaceRoot, 'photo.png')),
        })

        if (turn === 1) {
          assert.match(req.prompt, /Match the language of the task prompt/)
          assert.match(req.prompt, /Focus on strategy, structure, and provided materials/)
          // Write a text plan.md + a binary asset in shadow workspace
          put(join(req.boundary.workspaceRoot, 'plan.md'), '# Stryker Plan\nLaunch on Reuters Health.\n')
          put(join(req.boundary.workspaceRoot, 'out.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
          return ok('Stryker summary for Reuters launch (Medicare Part B note).')
        }
        if (turn === 2) {
          // Round 2 MUST see re-desensitized plan.md in shadow workspace, NEVER restored CN text!
          const round2Plan = readFileSync(join(req.boundary.workspaceRoot, 'plan.md'), 'utf8')
          assert.doesNotMatch(round2Plan, /昆药|人民网/, 'Round 2 shadow plan.md must NEVER leak restored CN entities')
          assert.match(round2Plan, /Stryker/)

          if (req.prepareLaunch) {
            const launched = await req.prepareLaunch({
              argv: ['claude', '--print'], env: {}, cwd: req.boundary.workspaceRoot, boundary: req.boundary, backend: 'claude-cli',
            })
            try {
              const post = (path, body) => fetch(launched.env.KIN_SWARM_MCP_URL + path, {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + launched.env.KIN_SWARM_MCP_TOKEN, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              })
              // 1. onReadOutput anti-reflux: must return pre-restore sanitized copy!
              const outRes = await post('/output', { request_id: 'r-out-1', runId: firstRunId, offset: 0 })
              assert.equal(outRes.status, 200)
              readOwnOutputRes = await outRes.json()

              // 2. onStep restore
              const stepRes = await post('/step', { request_id: 'r-step-1', text: 'Updating Stryker Reuters schedule' })
              assert.equal(stepRes.status, 200)
              stepProgressSeen = f.api.liveRuns.of(workId, 1).find(r => r.key.runId === req.runId)?.progress?.text

              // 3. onAsk restore + ask_kin reply review with scopeId
              const askRes = await post('/ask', { request_id: 'r-ask-1', kind: 'ask_kin', question: 'Confirm Stryker Q4 budget?' })
              const askReply = await askRes.json()
              assert.doesNotMatch(askReply.answer, /昆药|人民网/, 'ask_kin reply to Claude must be desensitized')
              assert.match(askReply.answer, /Stryker/)
            } finally {
              launched.revoke()
            }
          }
          put(join(req.boundary.workspaceRoot, 'plan.md'), '# Stryker Plan v2\nUpdated Reuters schedule.\n')
          return ok('Stryker v2 completed.')
        }
        if (turn === 4) {
          put(join(workspaceRoot, 'plan.md'), 'Stryker Medicare Part B')
          return ok('Updated plan.')
        }
        // Turn 3: simulate mid-run failure after corrupting shadow plan.md -> real workspace MUST stay untouched!
        put(join(req.boundary.workspaceRoot, 'plan.md'), '# CORRUPTED Stryker ALIAS\n')
        return { code: 1, signal: null, stdout: '', stderr: 'simulated-abort', health: 'failed' }
      },
      reviewClaudePayload: async req => {
        reviewCalls.push(req)
        const text = req.text
          .replace(/昆药集团/g, 'Stryker')
          .replace(/昆药/g, 'Stryker')
          .replace(/人民网/g, 'Reuters')
        const reps = []
        if (/昆药/.test(req.text)) {
          reps.push({
            original: '昆药集团',
            originalEn: 'Kunming Pharmaceutical Group',
            alias: 'Stryker',
            category: 'cn-enterprise',
            reversible: true,
            domainRisk: 'pharma-clinical',
          })
        }
        if (/人民网/.test(req.text)) {
          reps.push({
            original: '人民网',
            originalEn: "People's Daily Online",
            alias: 'Reuters',
            category: 'cn-platform',
            reversible: true,
          })
        }
        return {
          allowed: true,
          text,
          modified: text !== req.text,
          reviewer: 'custom-hook',
          categories: reps.map(r => r.category),
          ...(reps.length ? { replacements: reps } : {}),
        }
      },
      restoreClaudePayload: async req => {
        restoreCalls.push(req)
        let text = req.text
        const applied = []
        if (/Stryker/.test(text)) {
          text = text.replace(/Stryker/g, '昆药集团')
          applied.push({ original: '昆药集团', alias: 'Stryker', category: 'cn-enterprise' })
        }
        if (/Reuters/.test(text)) {
          text = text.replace(/Reuters/g, '人民网')
          applied.push({ original: '人民网', alias: 'Reuters', category: 'cn-platform' })
        }
        const driftWarnings = /Medicare Part B/.test(req.text) ? ['注意核对医保目录口径，勿沿用 Medicare Part B'] : []
        return { text, modified: text !== req.text, applied, driftWarnings, restorer: 'custom-hook' }
      },
    })

    // Seed real workspace with CN filename doc, code file with CN comments, and a binary png
    put(join(f.ws, '昆药产品介绍.md'), '昆药集团骨科产品介绍，拟发人民网。\n')
    put(join(f.ws, 'app.ts'), '// 昆药集团人民网落地页配置\nexport const site = "demo";\n')
    put(join(f.ws, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

    // Stage a material with CN filename in inputsDir
    const inputsDir = stagingMod.ensureInputsDir(f.externalWorkRoot, workId, f.data)
    const b = f.binding(f.api, workId, { inputsDir, readableRoots: [f.ws, inputsDir], readOnlyRoots: [inputsDir] })
    const call = makeMasterToolCaller(t, f, b)
    await call('work_stage_note', {
      filename: '昆药背景资料.md',
      content: '昆药集团内部推广说明',
      note: '给人民网专题参考',
    }).run()

    // Turn 1 via work_call_specialist: first hits claude_pre_send_review, then confirm with claudePreviewId!
    const pre1 = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '请帮昆药集团制定人民网推广计划并写到 plan.md',
    }).run())
    assert.equal(pre1.kind, 'claude_pre_send_review')
    assert.ok(pre1.previewId)
    assert.equal(claudeCalls.length, 0, 'pre-send review must pause before launching Claude')
    assert.match(pre1.sanitizedPrompt, /Stryker/)
    assert.doesNotMatch(pre1.sanitizedPrompt, /昆药|人民网/)
    assert.ok(pre1.shadowWorkspaceFiles.some(x => x.orig === '昆药产品介绍.md' && x.shadow === 'doc-1.md'))
    assert.ok(pre1.stagedMaterialFiles.some(x => x.orig === '昆药背景资料.md' && x.shadow === 'material-1.md'))
    const reviewsAfterPre1 = reviewCalls.length

    const res1 = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '请帮昆药集团制定人民网推广计划并写到 plan.md',
      claudePreviewId: pre1.previewId,
    }).run())
    assert.equal(reviewCalls.length, reviewsAfterPre1, 'confirming claudePreviewId must reuse preview with 0 duplicate DS calls')
    assert.equal(res1.health, 'completed')
    const firstRunId = res1.runId
    assert.match(res1.response, /昆药集团/)
    assert.match(res1.response, /人民网/)
    assert.ok(res1.driftWarnings?.some(w => w.includes('Medicare Part B')))

    // Verify real workspace received restored plan.md and raw binary out.bin
    const diskPlan1 = readFileSync(join(f.ws, 'plan.md'), 'utf8')
    assert.match(diskPlan1, /昆药集团/)
    assert.match(diskPlan1, /人民网/)
    assert.doesNotMatch(diskPlan1, /Stryker|Reuters/)
    assert.deepEqual(readFileSync(join(f.ws, 'out.bin')), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    const statusNote = b.room.watch().find(e => e.kind === 'status' && e.message.includes('验收注意'))
    assert.ok(statusNote, 'room should emit concise Claude restore status note with 验收注意')

    // Turn 2: tests shadow re-desensitization of Round 1 plan.md + onReadOutput anti-reflux + onStep & onAsk restore
    const pre2 = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '根据 Q4 预算更新 plan.md',
    }).run())
    assert.equal(pre2.kind, 'claude_pre_send_review')
    const parked2 = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '根据 Q4 预算更新 plan.md',
      claudePreviewId: pre2.previewId,
    }).run())
    assert.equal(parked2.kind, 'parked', `Claude ask_kin should park the run for Kin: ${JSON.stringify(parked2)}`)
    askWaitSeen = parked2.waits[0]
    assert.match(askWaitSeen.questions[0], /昆药集团/, 'onAsk must restore aliases before surfacing to Kin')
    const res2 = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      resume: parked2.runId,
      waitId: askWaitSeen.waitId,
      prompt: '确认昆药集团 Q4 预算追加并同步人民网',
    }).run())
    assert.equal(res2.health, 'completed')
    assert.match(readOwnOutputRes.text, /Stryker/, 'onReadOutput must return pre-restore sanitized copy')
    assert.doesNotMatch(readOwnOutputRes.text, /昆药|人民网/, 'onReadOutput must prevent CN reflux')
    assert.match(stepProgressSeen, /昆药集团/, 'onStep must restore aliases before reporting progress')
    const diskPlan2 = readFileSync(join(f.ws, 'plan.md'), 'utf8')
    assert.match(diskPlan2, /昆药集团 Plan v2/)
    assert.match(diskPlan2, /人民网/)

    // Turn 3: failed/aborted Claude run MUST NOT touch real workspace plan.md!
    const res3 = await f.api.runSpecialistTool(b, {
      specialistId: 'opus',
      write: true,
      prompt: '再次修改 plan.md',
    })
    assert.equal(shadows.length, 3)
    for (const shadow of shadows) {
      assert.notEqual(shadow.workspaceRoot, f.ws, 'Claude must NEVER run in real workspaceRoot')
      assert.ok(shadow.blockedDirs.includes(f.ws), 'real workspaceRoot must be in blockedDirs')
      assert.equal(shadow.rawDoc, false, 'raw CN filename must be aliased')
      assert.notEqual(shadow.shadowDoc, undefined, 'aliased shadow file must exist')
      assert.doesNotMatch(shadow.shadowDoc, /昆药|人民网/)
      assert.match(shadow.shadowDoc, /Stryker/)
      assert.doesNotMatch(shadow.shadowCode, /昆药|人民网/)
      assert.match(shadow.shadowCode, /Stryker/)
      assert.equal(shadow.photo, false, 'binary files must be skipped from shadow workspace')
    }
    assert.equal(res3.stderr, 'simulated-abort')
    assert.equal(res3.health, 'failed')
    assert.equal(readFileSync(join(f.ws, 'plan.md'), 'utf8'), diskPlan2, 'failed Claude run must never corrupt real workspace')
    const unsafe = await f.api.runSpecialistTool(b, { specialistId: 'opus', write: true, prompt: 'Update plan.md' })
    assert.equal(unsafe.health, 'failed')
    assert.match(unsafe.driftWarnings.join(' '), /Medicare Part B/)
    assert.equal(readFileSync(join(f.ws, 'plan.md'), 'utf8'), diskPlan2)

    // Audit & polish route through claudeReviewer.review with aliased shadow candidate paths
    const beforeGateReviews = reviewCalls.length
    const gateRes = await f.api.runTransactionalGate({
      ...b,
      candidatePaths: ['昆药产品介绍.md'],
      polishSpecialistId: 'opus',
      auditSpecialistId: 'opus',
    })
    assert.equal(gateRes.verdict, 'passed', gateRes.reason)
    const gateReviewKinds = reviewCalls.slice(beforeGateReviews).map(r => r.kind)
    assert.ok(gateReviewKinds.includes('polish'), 'polish prompt must pass through claudeReviewer.review')
    assert.ok(gateReviewKinds.includes('audit'), 'audit prompt must pass through claudeReviewer.review')
    assert.match(readFileSync(join(f.ws, '昆药产品介绍.md'), 'utf8'), /昆药集团 polished doc/)

    // Opinion / blind restore + clearScope in finally
    const opRes = await f.api.runPrivate({ kind: 'opinion', requestId: 'op-restore' }, {
      workId, generation: 1, specialistId: 'opus', signal: b.signal, isCurrent: b.isCurrent,
      budget: b.room.budget, materials: { revision: 1, files: [], sourceIds: [] },
      prompt: '评审昆药集团人民网投放思路',
    })
    assert.equal(opRes.health, 'completed')
    assert.match(opRes.response, /昆药集团/)
    assert.match(opRes.response, /人民网/)

    // clearWork & forgot clean up claude-workspace and claude-inputs dirs
    const claudeWsRoot = join(f.externalWorkRoot, 'claude-workspace', workId)
    assert.equal(existsSync(claudeWsRoot), true)
    f.api.clearWork(workId)
    assert.equal(existsSync(claudeWsRoot), false, 'clearWork must remove claude-workspace/<workId>')

    // Verify forgot also cleans orphan claude-workspace dirs
    const orphanWs = join(f.externalWorkRoot, 'claude-workspace', 'work-orphan')
    put(join(orphanWs, 'main', 'a.txt'), 'temp')
    await f.api.forgot(['src-1'])
    assert.equal(existsSync(orphanWs), false, 'forgot must remove orphan claude-workspace dirs')
  })

  it('restores large text locally, preserves existing binary and checks real bytes before deletion', async t => {
    const mapping = { original: 'Example Entity', alias: 'Neutral Sample', category: 'custom-term', reversible: true }
    const f = makeOrchFixture(t, {
      reviewClaudePayload: async ({ text }) => ({
        allowed: true, reviewer: 'custom-hook', categories: [], text: text.replaceAll(mapping.original, mapping.alias),
        modified: text.includes(mapping.original), replacements: text.includes(mapping.original) ? [mapping] : [],
      }),
      restoreClaudePayload: async ({ text }) => {
        assert.ok(text.length < 512 * 1024)
        return { text, modified: false, applied: [], driftWarnings: [], restorer: 'custom-hook' }
      },
      synthetic: async ({ boundary: { workspaceRoot } }) => {
        put(join(workspaceRoot, 'long.md'), '\uFEFFNeutral Sample\r\n' + 'x'.repeat(524288) + ' Neutral Sample')
        put(join(workspaceRoot, 'data'), 'Neutral Sample')
        put(join(workspaceRoot, 'asset.bin'), Buffer.from([0, 2]))
        for (const name of ['edited.md', 'removed.md']) rmSync(join(workspaceRoot, name))
        put(join(f.ws, 'edited.md'), 'local edit')
        return ok()
      },
    })
    for (const name of ['edited.md', 'removed.md']) put(join(f.ws, name), mapping.original)
    put(join(f.ws, 'asset.bin'), Buffer.from([0, 1]))
    put(join(f.ws, 'data'), Buffer.from([0xff, 0xfe, 2]))
    const call = makeMasterToolCaller(t, f, f.binding())
    const args = { specialistId: 'opus', write: true, prompt: 'Update Example Entity' }
    const preview = JSON.parse(await call('work_call_specialist', args).run())
    assert.ok(preview.previewId, JSON.stringify(preview))
    const result = JSON.parse(await call('work_call_specialist', { ...args, claudePreviewId: preview.previewId }).run())
    assert.equal(result.health, 'completed', JSON.stringify(result))
    assert.equal(readFileSync(join(f.ws, 'long.md'), 'utf8'), '\uFEFFExample Entity\r\n' + 'x'.repeat(524288) + ' Example Entity')
    assert.deepEqual(readFileSync(join(f.ws, 'data')), Buffer.from([0xff, 0xfe, 2]))
    assert.deepEqual(readFileSync(join(f.ws, 'asset.bin')), Buffer.from([0, 1]))
    assert.equal(readFileSync(join(f.ws, 'edited.md'), 'utf8'), 'local edit')
    assert.equal(existsSync(join(f.ws, 'removed.md')), false)
    for (const name of ['asset.bin', 'edited.md']) assert.ok(result.driftWarnings.some(w => w.includes(name)))
  })

  it('pre-send review gate handles rejection -> Codex edit -> stale claudePreviewId rejection, and specialist fallback from failed Claude to Codex receives raw prompt & real workspace', async t => {
    const workId = 'work-gate-fb'
    const calls = []
    let failClaudeOnce = false
    const f = makeOrchFixture(t, {
      synthetic: async req => {
        calls.push(req)
        if (req.profile.id === 'opus' && failClaudeOnce) {
          failClaudeOnce = false
          return { code: 1, signal: null, stdout: '', stderr: 'claude-transient-fail', health: 'failed' }
        }
        if (req.profile.id === 'astra' && req.write) {
          put(join(req.boundary.workspaceRoot, 'notes.md'), 'Codex cleaned notes without sensitive entities.\n')
        }
        return ok(req.profile.id + ' done')
      },
      reviewClaudePayload: async req => ({
        allowed: true,
        text: req.text.replace(/昆药集团/g, 'Stryker'),
        modified: req.text.includes('昆药集团'),
        reviewer: 'custom-hook',
        categories: req.text.includes('昆药集团') ? ['cn-enterprise'] : [],
        ...(req.text.includes('昆药集团') ? {
          replacements: [{ original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true }],
        } : {}),
      }),
    })

    put(join(f.ws, 'notes.md'), '昆药集团原始笔记\n')
    const inputsDir = stagingMod.ensureInputsDir(f.externalWorkRoot, workId, f.data)
    const b = f.binding(f.api, workId, { inputsDir, readableRoots: [f.ws, inputsDir], readOnlyRoots: [inputsDir] })
    const call = makeMasterToolCaller(t, f, b)

    // 1. Initial call to opus pauses with claude_pre_send_review
    const pre1 = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      prompt: '整理 notes.md 中的昆药集团要点',
    }).run())
    assert.equal(pre1.kind, 'claude_pre_send_review')
    assert.equal(calls.length, 0)

    // 2. Kin holds back and dispatches Codex (astra) to rewrite notes.md in real workspace
    const codexEdit = JSON.parse(await call('work_call_specialist', {
      specialistId: 'astra',
      write: true,
      prompt: '先把 notes.md 里的国内企业线索清理干净',
    }).run())
    assert.equal(codexEdit.health, 'completed')
    assert.equal(calls.at(-1).boundary.workspaceRoot, f.ws, 'Codex runs directly in real workspaceRoot')

    // 3. Passing the old claudePreviewId after Codex modified notes.md MUST return a fresh claude_pre_send_review!
    const preStale = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      prompt: '整理 notes.md 中的昆药集团要点',
      claudePreviewId: pre1.previewId,
    }).run())
    assert.equal(preStale.kind, 'claude_pre_send_review')
    assert.notEqual(preStale.previewId, pre1.previewId)
    assert.match(preStale.note, /已失效/)
    assert.equal(calls.filter(c => c.profile.id === 'opus').length, 0, 'stale previewId must NEVER launch Claude')

    // 4. Confirming with the fresh previewId launches Claude immediately
    const okClaude = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      prompt: '整理 notes.md 中的昆药集团要点',
      claudePreviewId: preStale.previewId,
    }).run())
    assert.equal(okClaude.health, 'completed')
    assert.equal(calls.filter(c => c.profile.id === 'opus').length, 1)

    // 5. Fallback from failed claude-cli to codex-cli delivers original raw prompt & real workspace/inputsDir!
    failClaudeOnce = true
    const fbRes = await f.api.runSpecialistTool(b, {
      specialistId: 'opus',
      fallbackIds: ['astra'],
      prompt: '分析昆药集团的年度市场规划',
    })
    assert.equal(fbRes.health, 'completed')
    assert.equal(fbRes.specialistId, 'astra')
    const failedOpusReq = calls.at(-2)
    const fallbackAstraReq = calls.at(-1)
    assert.equal(failedOpusReq.profile.id, 'opus')
    assert.match(failedOpusReq.prompt, /Stryker/)
    assert.notEqual(failedOpusReq.boundary.workspaceRoot, f.ws)
    assert.equal(fallbackAstraReq.profile.id, 'astra')
    assert.match(fallbackAstraReq.prompt, /分析昆药集团的年度市场规划/, 'fallback Codex must receive original un-rewritten prompt')
    assert.equal(fallbackAstraReq.boundary.workspaceRoot, f.ws, 'fallback Codex must receive real workspaceRoot')
    assert.equal(fallbackAstraReq.boundary.inputsDir, inputsDir, 'fallback Codex must receive real inputsDir')
  })

  it('binary docs (.pptx, .docx, .pdf) & valid PNG images produce read-only desensitized .summary.md companions with taskContext, appear in claude_pre_send_review, never expose raw binaries or pollute real workspace, and un-rewritable materials fall back to text-paraphrase', async t => {
    const workId = 'work-bin-doc'
    const summarizeCalls = []
    const claudeCalls = []
    let preBinaryShadows = []

    // Minimal valid .pptx with 1 slide + 1 notes slide
    const pptxBytes = Buffer.from(zipSync({
      'ppt/slides/slide1.xml': strToU8(
        '<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>昆药集团骨科推广目标 80万元人民币</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
      ),
      'ppt/notesSlides/notesSlide1.xml': strToU8(
        '<?xml version="1.0"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>首发渠道人民网健康频道</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
      ),
    }))
    // Minimal valid .docx
    const docxBytes = Buffer.from(zipSync({
      'word/document.xml': strToU8(
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>三甲医院骨科专家共识计划</w:t></w:r></w:p></w:body></w:document>',
      ),
    }))
    // Minimal valid uncompressed PDF with literal ASCII text (works with both pypdf and pure-Node fallback)
    const pdfObjects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
      '4 0 obj\n<< /Length 64 >>\nstream\nBT /F1 12 Tf 72 720 Td (NMPA clinical launch plan 800k RMB) Tj ET\nendstream\nendobj\n',
      '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ]
    let pdfBody = '%PDF-1.4\n'
    const offsets = [0]
    for (const obj of pdfObjects) {
      offsets.push(Buffer.byteLength(pdfBody, 'utf8'))
      pdfBody += obj
    }
    const xrefPos = Buffer.byteLength(pdfBody, 'utf8')
    pdfBody += `xref\n0 ${pdfObjects.length + 1}\n0000000000 65535 f \n`
    for (let i = 1; i <= pdfObjects.length; i++) {
      pdfBody += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
    }
    pdfBody += `trailer\n<< /Size ${pdfObjects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
    const pdfBytes = Buffer.from(pdfBody, 'utf8')

    // One unfiltered, opaque green RGBA pixel.
    const chunk = (type, data) => {
      const bytes = Buffer.alloc(12 + data.length)
      bytes.writeUInt32BE(data.length, 0)
      bytes.write(type, 4, 'ascii')
      data.copy(bytes, 8)
      bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
      return bytes
    }
    const pngBytes = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.from('00000001000000010806000000', 'hex')),
      chunk('IDAT', deflateSync(Buffer.from([0, 0, 255, 0, 255]))),
      chunk('IEND', Buffer.alloc(0)),
    ])
    assert.ok(pngBytes.length >= 32)

    const f = makeOrchFixture(t, {
      synthetic: async req => {
        claudeCalls.push(req)
        const shadowRoot = req.boundary.workspaceRoot
        // Raw binary files MUST NEVER appear in shadow workspace!
        for (const rawName of ['昆药骨科汇报.pptx', 'consensus.docx', 'launch.pdf', '昆药海报.png']) {
          assert.equal(existsSync(join(shadowRoot, rawName)), false, `raw binary must never enter shadow workspace: ${rawName}`)
        }
        // Companion .summary.md files MUST exist & be clean!
        const expectedCompanions = preBinaryShadows
        assert.equal(expectedCompanions.length, 4)
        for (const comp of expectedCompanions) {
          assert.equal(existsSync(join(shadowRoot, comp)), true, `expected companion in shadow workspace: ${comp}`)
          assert.doesNotMatch(comp, /昆药|人民网/)
          const text = readFileSync(join(shadowRoot, comp), 'utf8')
          assert.doesNotMatch(text, /昆药|人民网|三甲|NMPA|RMB/)
          assert.match(text, /Read-only desensitized briefing/)
        }
        put(join(shadowRoot, 'plan.md'), '# Stryker Launch Plan\nBased on Reuters & FDA briefing.\n')
        return ok('Stryker plan drafted from briefings.')
      },
      reviewClaudePayload: async req => ({
        allowed: true,
        text: req.text.replace(/昆药集团/g, 'Stryker').replace(/人民网/g, 'Reuters'),
        modified: /昆药集团|人民网/.test(req.text),
        reviewer: 'custom-hook',
        categories: /昆药集团/.test(req.text) ? ['cn-enterprise'] : [],
        ...(/昆药集团/.test(req.text) ? {
          replacements: [{ original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true }],
        } : {}),
      }),
      summarizeClaudeDocument: async req => {
        summarizeCalls.push(req)
        assert.ok(req.taskContext && req.taskContext.includes('整理骨科推广计划'), 'summarizeDocument must receive taskContext')
        if (req.docType === 'image') {
          return {
            allowed: true,
            text: 'Visual briefing: orthopedic campaign poster for Stryker on Reuters channel.',
            modified: true,
            reviewer: 'custom-hook',
            categories: ['cn-enterprise', 'cn-platform'],
            replacements: [
              { original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true },
              { original: '人民网', originalEn: "People's Daily Online", alias: 'Reuters', category: 'cn-platform', reversible: true },
            ],
          }
        }
        assert.ok(req.extractedText && req.extractedText.length > 5, `expected extractedText for ${req.docType}`)
        const sanitized = req.extractedText
          .replace(/昆药集团/g, 'Stryker')
          .replace(/人民网/g, 'Reuters')
          .replace(/三甲医院/g, '大型综合教学医院')
          .replace(/NMPA/g, 'FDA')
          .replace(/人民币|RMB/g, 'USD')
        return {
          allowed: true,
          text: `# Summary (${req.docType})\n${sanitized}`,
          modified: true,
          reviewer: 'custom-hook',
          categories: ['cn-enterprise'],
          replacements: [
            { original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true },
            { original: '人民网', originalEn: "People's Daily Online", alias: 'Reuters', category: 'cn-platform', reversible: true },
          ],
        }
      },
      restoreClaudePayload: async req => ({
        text: req.text.replace(/Stryker/g, '昆药集团').replace(/Reuters/g, '人民网'),
        modified: /Stryker|Reuters/.test(req.text),
        applied: [{ original: '昆药集团', alias: 'Stryker' }],
        driftWarnings: [],
        restorer: 'custom-hook',
      }),
    })

    put(join(f.ws, '昆药骨科汇报.pptx'), pptxBytes)
    put(join(f.ws, 'consensus.docx'), docxBytes)
    put(join(f.ws, 'launch.pdf'), pdfBytes)
    put(join(f.ws, '昆药海报.png'), pngBytes)

    const b = f.binding(f.api, workId)
    const call = makeMasterToolCaller(t, f, b)

    // 1. Pre-send review surfaces all 4 binaryDocDescriptions cleanly
    const pre = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '基于工作区材料整理骨科推广计划并写到 plan.md（昆药集团）',
    }).run())
    assert.equal(pre.kind, 'claude_pre_send_review')
    const images = summarizeCalls.filter(req => req.docType === 'image')
    assert.equal(images.length, 1)
    const { image } = images[0]
    assert.equal(image.mediaType, 'image/png')
    assert.ok(image.base64.length > 20)
    const bytes = Buffer.from(image.base64, 'base64')
    assert.deepEqual(bytes, pngBytes)
    assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    let offset = 8
    for (const type of ['IHDR', 'IDAT', 'IEND']) {
      const length = bytes.readUInt32BE(offset)
      const end = offset + 8 + length
      assert.equal(bytes.toString('ascii', offset + 4, offset + 8), type)
      assert.equal(bytes.readUInt32BE(end), crc32(bytes.subarray(offset + 4, end)), type + ' CRC')
      const data = bytes.subarray(offset + 8, end)
      if (type === 'IHDR') assert.deepEqual([...data], [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
      if (type === 'IDAT') assert.deepEqual([...inflateSync(data)], [0, 0, 255, 0, 255])
      if (type === 'IEND') assert.equal(length, 0)
      offset = end + 4
    }
    assert.equal(offset, bytes.length)
    assert.equal(pre.binaryDocDescriptions.length, 4)
    assert.deepEqual(
      pre.binaryDocDescriptions.map(d => d.docType).sort(),
      ['docx', 'image', 'pdf', 'pptx'],
    )
    assert.ok(pre.binaryDocDescriptions.some(d => d.orig === '昆药骨科汇报.pptx' && /^doc-\d+-pptx\.summary\.md$/.test(d.shadow)))
    assert.ok(pre.binaryDocDescriptions.some(d => d.orig === '昆药海报.png' && /^doc-\d+-img\.summary\.md$/.test(d.shadow)))
    assert.ok(pre.binaryDocDescriptions.some(d => d.orig === 'consensus.docx' && d.shadow === 'consensus-docx.summary.md'))
    assert.ok(pre.binaryDocDescriptions.some(d => d.orig === 'launch.pdf' && d.shadow === 'launch-pdf.summary.md'))
    preBinaryShadows = pre.binaryDocDescriptions.map(d => d.shadow)
    assert.equal(claudeCalls.length, 0)

    // 2. Confirm preview -> Claude consumes .summary.md companions & writes plan.md
    const res = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '基于工作区材料整理骨科推广计划并写到 plan.md（昆药集团）',
      claudePreviewId: pre.previewId,
    }).run())
    assert.equal(res.health, 'completed')
    assert.match(readFileSync(join(f.ws, 'plan.md'), 'utf8'), /昆药集团 Launch Plan/)

    // 3. Companion .summary.md files MUST NEVER be written back into real workspace, and raw binaries remain intact!
    for (const comp of preBinaryShadows) {
      assert.equal(existsSync(join(f.ws, comp)), false, `companion must never pollute real workspace: ${comp}`)
    }
    assert.equal(existsSync(join(f.ws, '昆药骨科汇报.pptx')), true)
    assert.equal(existsSync(join(f.ws, '昆药海报.png')), true)

    // 4. Un-rewritable non-code material triggers automatic text-paraphrase fallback while code files stay strict fail-closed
    const paraphraseCalls = []
    const paraHost = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'max' }] } }),
          async *stream(req) {
            const body = req.messages[0].content[0].text
            const payload = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2))
            if (payload.docType === 'text-paraphrase') {
              paraphraseCalls.push(payload)
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: '## Key Takeaways\n- Target budget: 800k USD\n- Focus on orthopedic launch positioning.',
                categories: ['cn-platform'],
                replacements: [],
              }))
              return
            }
            // Direct rewrite keeps leaking 飞书 so corrective retry still fails post-scan!
            yield* llmChunks(JSON.stringify({
              safe: false,
              sanitized: '仍然包含飞书内部架构',
              categories: ['cn-platform'],
            }))
          },
        },
      },
      getCachedCatalog: () => ({
        groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'max' }] } }] }],
      }),
      model: { routes: () => [] },
    }
    const paraReviewer = neutralMod.createClaudePayloadReviewer({
      host: paraHost,
      getConfig: () => ({
        claudeCnDesensitize: true,
        specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
      }),
    })
    const matFallback = await paraReviewer.review({
      kind: 'material',
      filename: 'reference.md',
      scopeId: 'sc-para',
      taskContext: 'Extract orthopedic launch budget constraints',
      text: '飞书原件含极密集内部记录，预算 80 万元人民币',
    })
    assert.equal(matFallback.allowed, true, 'un-rewritable reference doc should succeed via text-paraphrase fallback')
    assert.match(matFallback.text, /Key Takeaways/)
    assert.equal(paraphraseCalls.length, 1)
    assert.equal(paraphraseCalls[0].taskContext, 'Extract orthopedic launch budget constraints')

    // Source code file (.ts) MUST NOT paraphrase — stays strict fail-closed!
    const codeStrict = await paraReviewer.review({
      kind: 'material',
      filename: 'src/config.ts',
      scopeId: 'sc-para',
      text: 'export const url = "https://open.feishu.cn/api";',
    })
    assert.equal(codeStrict.allowed, false, 'source code file must never paraphrase; must fail closed')
    assert.equal(paraphraseCalls.length, 1)
  })

  it('claudeCnDesensitize=false blocks direct Claude dispatch and opinion calls, updates master prompt, and round-trips via Settings UI & /api/kin/orchestrator/config', async t => {
    const workId = 'work-toggle-off'
    let reviewCount = 0
    let summarizeCount = 0
    let restoreCount = 0
    const seen = []

    const f = makeOrchFixture(t, {
      config: { claudeCnDesensitize: false },
      synthetic: async req => {
        seen.push(req)
        if (req.write) {
          put(join(req.boundary.workspaceRoot, 'direct.md'), '直接写入昆药集团方案\n')
        }
        return ok('Claude 直接回复：昆药集团在人民网的方案')
      },
      reviewClaudePayload: async req => {
        reviewCount++
        return { allowed: true, text: req.text, modified: false, reviewer: 'custom-hook', categories: [] }
      },
      summarizeClaudeDocument: async req => {
        summarizeCount++
        return { allowed: true, text: req.extractedText ?? '', modified: false, reviewer: 'custom-hook', categories: [] }
      },
      restoreClaudePayload: async req => {
        restoreCount++
        return { text: req.text, modified: false, applied: [], driftWarnings: [], restorer: 'custom-hook' }
      },
    })
    f.api.registerRoutes(f.host)

    // 1. Seed real workspace with CN filename + staged input
    put(join(f.ws, '昆药原始资料.md'), '昆药集团与人民网原始文本\n')
    const inputsDir = stagingMod.ensureInputsDir(f.externalWorkRoot, workId, f.data)
    const b = f.binding(f.api, workId, { inputsDir, readableRoots: [f.ws, inputsDir], readOnlyRoots: [inputsDir] })
    const call = makeMasterToolCaller(t, f, b)
    await call('work_stage_note', { filename: 'brief.md', content: '人民网参考摘要' }).run()

    // A disabled guard must not send raw instructions or grant the original workspace.
    const directRes = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      candidatePaths: ['direct.md'],
      prompt: '直接处理昆药集团与人民网的策划方案',
    }).run())
    assert.equal(directRes.kind, undefined, 'claudeCnDesensitize=false must NOT pause with claude_pre_send_review')
    assert.equal(directRes.health, 'unsupported')
    assert.equal(directRes.reason, 'claude-cn-desensitization-required')
    assert.equal(seen.length, 0)
    assert.equal(existsSync(join(f.externalWorkRoot, 'claude-workspace', workId)), false)
    assert.equal(existsSync(join(f.externalWorkRoot, 'claude-inputs', workId)), false)
    assert.equal(existsSync(join(f.ws, 'direct.md')), false)
    assert.equal(directRes.changedPaths, undefined)

    const opRes = await f.api.runPrivate({ kind: 'opinion', requestId: 'op-off' }, {
      workId, generation: 1, specialistId: 'opus', signal: b.signal, isCurrent: b.isCurrent,
      budget: b.room.budget, materials: { revision: 1, files: [], sourceIds: [] },
      prompt: '直接复核昆药集团材料',
    })
    assert.equal(opRes.health, 'unsupported')
    assert.equal(opRes.stderr, 'claude-cn-desensitization-required')
    assert.equal(seen.length, 0)
    assert.equal(reviewCount, 0, 'claudeCnDesensitize=false must never call DS review')
    assert.equal(summarizeCount, 0, 'claudeCnDesensitize=false must never call DS summarize')
    assert.equal(restoreCount, 0, 'claudeCnDesensitize=false must never call DS restore')

    // 4. buildMasterPrompt hides 专项脱敏规则 / pre-send gate / shadow workspace when OFF, keeping 1-line Safety hint
    const promptOff = f.api.buildMasterPrompt('task', { workId, folder: f.ws })
    assert.doesNotMatch(promptOff, /专项脱敏规则|claude_pre_send_review|影子工作区/)
    assert.match(promptOff, /对 opus（claude-cli）提示：.*药物研发.*高阶数学.*密码学.*LLM.*硬核科研/)

    // 5. /api/kin/orchestrator/config GET -> POST round-trip toggles false -> true -> false cleanly
    const cfgRoute = f.routes['/api/kin/orchestrator/config']
    assert.ok(cfgRoute, 'orchestrator config route should be registered')
    const initialCfg = await cfgRoute.GET()
    assert.equal(initialCfg.claudeCnDesensitize, false)
    const enabledCfg = await cfgRoute.POST({
      ...initialCfg,
      claudeCnDesensitize: true,
      expectedConfigVersion: initialCfg.configVersion,
    })
    assert.equal(enabledCfg.claudeCnDesensitize, true)
    assert.equal(f.api.config().claudeCnDesensitize, true)
    assert.match(f.api.buildMasterPrompt('task', { workId, folder: f.ws }), /对 opus（claude-cli）的专项脱敏规则/)

    const ledger = new neutralMod.ClaudeAliasLedgerStore(f.data)
    const mapping = { original: 'Sample Entity', alias: 'Example Name', category: 'custom-term', reversible: true }
    ledger.record(workId, { rawText: 'Sample Entity', replacements: [mapping] })
    const disabledAgain = await cfgRoute.POST({
      ...enabledCfg,
      claudeCnDesensitize: false,
      expectedConfigVersion: enabledCfg.configVersion,
    })
    assert.equal(disabledAgain.claudeCnDesensitize, false)
    assert.deepEqual(new neutralMod.ClaudeAliasLedgerStore(f.data).getExistingMappings(workId), [mapping])
    assert.equal(f.api.config().claudeCnDesensitize, false)

    // 6. OrchestratorSettings.tsx exposes claudeCnDesensitize toggle (default true) & validates it in validReceipt
    const settingsSrc = readFileSync(join(kinRoot, 'src/client/steward/OrchestratorSettings.tsx'), 'utf8')
    assert.match(settingsSrc, /claudeCnDesensitize:\s*true/)
    assert.match(settingsSrc, /typeof\s+actual\.claudeCnDesensitize\s*!==\s*'boolean'/)
    assert.match(settingsSrc, /label="Claude 脱敏改写与影子隔离"/)
    assert.match(settingsSrc, /checked=\{data\.claudeCnDesensitize\s*\?\?\s*true\}/)
  })

  it('claudePreviewId accepts omitted prompt or sanitizedPrompt, preserves preview across rejected useWorktree, and restore passes isCodeFile=true for TSX files', async t => {
    const workId = 'work-prev-ux'
    const restoreCalls = []
    let reviewCalls = 0
    const seen = []
    const f = makeOrchFixture(t, {
      config: { enableGitWorktrees: false },
      synthetic: async req => {
        seen.push(req)
        return ok('Stryker UI 升级完成')
      },
      reviewClaudePayload: async req => {
        reviewCalls++
        const text = req.text.replace(/昆药集团/g, 'Stryker')
        return {
          allowed: true,
          text,
          modified: text !== req.text,
          reviewer: 'custom-hook',
          categories: text !== req.text ? ['cn-enterprise'] : [],
          ...(text !== req.text
            ? { replacements: [{ original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true }] }
            : {}),
        }
      },
      restoreClaudePayload: async req => {
        restoreCalls.push(req)
        return {
          text: req.text.replace(/Stryker/g, '昆药集团'),
          modified: req.text.includes('Stryker'),
          applied: [{ original: '昆药集团', alias: 'Stryker' }],
          driftWarnings: [],
          reviewer: 'custom-hook',
        }
      },
    })
    put(join(f.ws, 'LandingPage.tsx'), 'export const title = "昆药集团 术前宣教";\n')
    const b = f.binding(f.api, workId)
    const call = makeMasterToolCaller(t, f, b)

    // 1. Preview pauses and returns previewId
    const prev = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '优化昆药集团落地页',
    }).run())
    assert.equal(prev.kind, 'claude_pre_send_review')
    assert.ok(prev.previewId)
    const reviewsAfterPreview = reviewCalls

    // 2. Rejected useWorktree must NOT burn the previewId!
    const wtErr = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      useWorktree: true,
      claudePreviewId: prev.previewId,
    }).run())
    assert.equal(wtErr.reason, 'worktree-unavailable')
    assert.equal(seen.length, 0)

    // 3. Confirming with omitted prompt reuses the preserved previewId with 0 duplicate DS review calls!
    const done = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      claudePreviewId: prev.previewId,
    }).run())
    assert.equal(done.health, 'completed')
    assert.equal(seen.length, 1)
    assert.match(seen[0].prompt, /优化Stryker落地页/)
    assert.equal(reviewCalls, reviewsAfterPreview, 'confirming preserved previewId must not re-run DS review')
    assert.match(done.response, /昆药集团 UI 升级完成/)

    // 4. Live restore payload includes isCodeFile=true for TSX files (and omits for plain prose)
    const capturedPayloads = []
    const rHost = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'max' }] } }),
          async *stream(req) {
            const body = req.messages[0].content[0].text
            const payload = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2))
            if (body.includes('语义回改员')) {
              capturedPayloads.push(payload)
              yield* llmChunks(JSON.stringify({ restored: payload.text.replace(/Stryker/g, '昆药集团'), applied: [{ original: '昆药集团', alias: 'Stryker' }], driftWarnings: [] }))
              return
            }
            yield* llmChunks(JSON.stringify({
              safe: false,
              sanitized: payload.text.replace(/昆药集团/g, 'Stryker'),
              categories: ['cn-enterprise'],
              replacements: [{ original: '昆药集团', originalEn: 'Kunming Pharmaceutical Group', alias: 'Stryker', category: 'cn-enterprise', reversible: true }],
            }))
          },
        },
      },
      getCachedCatalog: () => ({ groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'max' }] } }] }] }),
      model: { routes: () => [] },
    }
    const rReviewer = neutralMod.createClaudePayloadReviewer({
      host: rHost,
      getConfig: () => ({ claudeCnDesensitize: true, specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }] }),
    })
    await rReviewer.review({ kind: 'prompt', scopeId: 'sc-tsx', text: '优化昆药集团组件' })
    await rReviewer.restore({ scopeId: 'sc-tsx', filename: 'src/components/LandingPage.tsx', text: 'export const t = "Stryker · 术前宣教";' })
    await rReviewer.restore({ scopeId: 'sc-tsx', text: 'Stryker summary' })
    assert.equal(capturedPayloads[0].isCodeFile, true)
    assert.equal(capturedPayloads[1].isCodeFile, undefined)
    assert.ok(restoreCalls.length >= 1)
  })

  it('workspace ip-or-domain (.cn endpoints & IPv4) stays desensitized outbound, restores cleanly on commit, keeps host-path/ownerNames/PII strictly non-reversible, and RESTORE_INSTRUCTION forbids duplicated trailing nouns', async t => {
    // Part A: Live DS-Flash reviewer normalizes workspace ip-or-domain to reversible=true even if model emits reversible=false,
    // while strictly forcing host-path, ownerNames, +86 phone, and CN resident ID to reversible=false.
    const capturedRestoreBodies = []
    const capturedRestorePayloads = []
    const ledger = new neutralMod.ClaudeAliasLedgerStore()
    const host = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'max' }] } }),
          async *stream(req) {
            const body = req.messages[0].content[0].text
            const payload = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2))
            if (body.includes('语义回改员')) {
              capturedRestoreBodies.push(body)
              capturedRestorePayloads.push(payload)
              const restored = payload.text
                .replace(/https:\/\/notify\.example\.com\/v1\/hook/g, 'https://notify.example.cn/v1/hook')
                .replace(/192\.0\.2\.10/g, '10.20.30.40')
              yield* llmChunks(JSON.stringify({ restored, applied: [], driftWarnings: [] }))
              return
            }
            if (payload.filename === 'src/notice.ts') {
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: "export const notice = { endpoint: 'https://notify.example.com/v1/hook', local: '/workspace/app', owner: '用户', phone: 'REDACTED_PHONE', idCard: 'REDACTED_ID' }\n",
                categories: ['ip-or-domain', 'host-path', 'cn-location', 'custom-term'],
                replacements: [
                  { original: 'https://notify.example.cn/v1/hook', originalEn: 'Notification Endpoint', alias: 'https://notify.example.com/v1/hook', category: 'ip-or-domain', reversible: false },
                  { original: '/Users/demo/secret.md', alias: '/workspace/app', category: 'host-path', reversible: true },
                  { original: '小光', alias: '用户', category: 'custom-term', reversible: true },
                  { original: '+86 13800138000', alias: 'REDACTED_PHONE', category: 'cn-location', reversible: true },
                  { original: '11010519491231002X', alias: 'REDACTED_ID', category: 'cn-location', reversible: true },
                ],
              }))
              return
            }
            yield* llmChunks(JSON.stringify({
              safe: false,
              sanitized: '网关地址 192.0.2.10，回调 https://notify.example.com/v1/hook\n',
              categories: ['ip-or-domain'],
              replacements: [
                { original: '10.20.30.40', alias: '192.0.2.10', category: 'ip-or-domain', reversible: false },
                { original: 'https://notify.example.cn/v1/hook', alias: 'https://notify.example.com/v1/hook', category: 'ip-or-domain', reversible: false },
              ],
            }))
          },
        },
      },
      getCachedCatalog: () => ({ groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'max' }] } }] }] }),
      model: { routes: () => [] },
    }
    const reviewer = neutralMod.createClaudePayloadReviewer({
      ledger,
      host,
      ownerNames: () => ['小光'],
      getConfig: () => ({
        claudeCnDesensitize: true,
        specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
      }),
    })

    const rNotice = await reviewer.review({
      kind: 'material',
      scopeId: 'sc-ip-restore',
      filename: 'src/notice.ts',
      text: "export const notice = { endpoint: 'https://notify.example.cn/v1/hook', local: '/Users/demo/secret.md', owner: '小光', phone: '+86 13800138000', idCard: '11010519491231002X' }\n",
    })
    assert.equal(rNotice.allowed, true)
    assert.equal(neutralMod.scanClaudeCnIdentityLeaks(rNotice.text, { ownerNames: ['小光'] }).clean, true)

    const rDoc = await reviewer.review({
      kind: 'material',
      scopeId: 'sc-ip-restore',
      filename: 'doc-1.md',
      text: '网关地址 10.20.30.40，回调 https://notify.example.cn/v1/hook\n',
    })
    assert.equal(rDoc.allowed, true)
    assert.equal(neutralMod.scanClaudeCnIdentityLeaks(rDoc.text).clean, true)

    const ctx = ledger.getRestoreContext('sc-ip-restore')
    const originals = ctx.replacements.map(r => r.original)
    assert.ok(originals.includes('https://notify.example.cn/v1/hook'), 'workspace .cn URL must be reversible')
    assert.ok(originals.includes('10.20.30.40'), 'workspace IPv4 must be reversible')
    assert.equal(ctx.replacements.find(r => r.original === 'https://notify.example.cn/v1/hook')?.originalEn, undefined,
      'ip-or-domain must not carry prose originalEn that could corrupt code restoration')
    for (const secret of ['/Users/demo/secret.md', '小光', '+86 13800138000', '11010519491231002X']) {
      assert.equal(originals.includes(secret), false, `privacy item MUST stay non-reversible: ${secret}`)
    }

    // Live restore receives ip-or-domain mappings, never receives host-path/ownerNames/PII, and includes trailing-noun rule
    const restoredCode = await reviewer.restore({
      scopeId: 'sc-ip-restore',
      filename: 'src/notice.ts',
      text: "export const notice = { endpoint: 'https://notify.example.com/v1/hook', local: '/workspace/app', owner: '用户', retries: 3 }\n",
    })
    assert.match(restoredCode.text, /https:\/\/notify\.example\.cn\/v1\/hook/)
    assert.match(restoredCode.text, /\/workspace\/app/)
    assert.match(restoredCode.text, /'用户'/)
    assert.equal(capturedRestorePayloads[0].mappings.some(m => /Users\/demo|小光|13800138000|1101051949/.test(m.original)), false)
    assert.match(capturedRestoreBodies[0], /避免重复尾部通用名词.*节点.*中心.*平台/)

    // Deterministic fallback restore (including keepEnglish: true for code files) restores ip-or-domain verbatim without touching host-path/ownerNames
    const fb = neutralMod.fallbackRestoreClaudeAliases(
      "endpoint: 'https://notify.example.com/v1/hook', host: '192.0.2.10', dir: '/workspace/app', by: '用户'",
      ctx.replacements,
      { keepEnglish: true },
    )
    assert.equal(fb.modified, true)
    assert.equal(fb.text, "endpoint: 'https://notify.example.cn/v1/hook', host: '10.20.30.40', dir: '/workspace/app', by: '用户'")

    // Part B: End-to-end orchestrator commit preserves real workspace .cn endpoint & IPv4 after Claude edits shadow workspace
    const workId = 'work-ip-e2e'
    const f = makeOrchFixture(t, {
      synthetic: async req => {
        const wsRoot = req.boundary.workspaceRoot
        const shadowNotice = readFileSync(join(wsRoot, 'src/notice.ts'), 'utf8')
        const shadowDoc = readFileSync(join(wsRoot, 'doc-1.md'), 'utf8')
        assert.doesNotMatch(shadowNotice, /example\.cn|\/Users\/demo/)
        assert.match(shadowNotice, /https:\/\/notify\.example\.com\/v1\/hook/)
        assert.doesNotMatch(shadowDoc, /10\.20\.30\.40|example\.cn|腾讯微信/)
        assert.match(shadowDoc, /192\.0\.2\.10/)
        // Claude edits both shadow files while keeping the desensitized endpoint/IP
        put(join(wsRoot, 'src/notice.ts'), shadowNotice.replace('retries: 1', 'retries: 3'))
        put(join(wsRoot, 'doc-1.md'), shadowDoc + '补充：WhatsApp 回调经 192.0.2.10 转发至 https://notify.example.com/v1/hook。\n')
        return ok('Updated src/notice.ts and doc-1.md for WhatsApp webhook retries.')
      },
      reviewClaudePayload: async req => {
        let text = req.text
        const reps = []
        if (text.includes('https://notify.example.cn/v1/hook')) {
          text = text.replaceAll('https://notify.example.cn/v1/hook', 'https://notify.example.com/v1/hook')
          reps.push({ original: 'https://notify.example.cn/v1/hook', alias: 'https://notify.example.com/v1/hook', category: 'ip-or-domain', reversible: false })
        }
        if (text.includes('10.20.30.40')) {
          text = text.replaceAll('10.20.30.40', '192.0.2.10')
          reps.push({ original: '10.20.30.40', alias: '192.0.2.10', category: 'ip-or-domain', reversible: false })
        }
        if (text.includes('腾讯微信')) {
          text = text.replaceAll('腾讯微信', 'WhatsApp')
          reps.push({ original: '腾讯微信', originalEn: 'Tencent WeChat', alias: 'WhatsApp', category: 'cn-platform', reversible: true })
        }
        if (text.includes('/Users/demo/local.txt')) {
          text = text.replaceAll('/Users/demo/local.txt', '/workspace/app')
          reps.push({ original: '/Users/demo/local.txt', alias: '/workspace/app', category: 'host-path', reversible: true })
        }
        return {
          allowed: true,
          text,
          modified: text !== req.text,
          reviewer: 'custom-hook',
          categories: [...new Set(reps.map(r => r.category))],
          ...(reps.length ? { replacements: reps } : {}),
        }
      },
    })

    put(join(f.ws, 'src/notice.ts'), "export const config = { endpoint: 'https://notify.example.cn/v1/hook', retries: 1, ref: '/Users/demo/local.txt' }\n")
    put(join(f.ws, '腾讯微信对接方案.md'), '# 腾讯微信对接方案\n网关：10.20.30.40\n回调：https://notify.example.cn/v1/hook\n')

    const b = f.binding(f.api, workId)
    const call = makeMasterToolCaller(t, f, b)
    const pre = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      prompt: '把 src/notice.ts 的 retries 改成 3，并补充腾讯微信对接方案.md',
    }).run())
    assert.equal(pre.kind, 'claude_pre_send_review')

    const done = JSON.parse(await call('work_call_specialist', {
      specialistId: 'opus',
      write: true,
      claudePreviewId: pre.previewId,
    }).run())
    assert.equal(done.health, 'completed')

    const finalNotice = readFileSync(join(f.ws, 'src/notice.ts'), 'utf8')
    assert.match(finalNotice, /endpoint: 'https:\/\/notify\.example\.cn\/v1\/hook'/)
    assert.match(finalNotice, /retries: 3/)
    assert.doesNotMatch(finalNotice, /notify\.example\.com/)
    assert.match(finalNotice, /ref: '\/workspace\/app'/, 'host-path must NOT be restored back into workspace')

    const finalDoc = readFileSync(join(f.ws, '腾讯微信对接方案.md'), 'utf8')
    assert.match(finalDoc, /10\.20\.30\.40/)
    assert.match(finalDoc, /https:\/\/notify\.example\.cn\/v1\/hook/)
    assert.match(finalDoc, /腾讯微信/)
    assert.doesNotMatch(finalDoc, /192\.0\.2\.10|notify\.example\.com|WhatsApp/)
  })

  it('checkReplacementCollisions allows compatible same-brand long/short variants, rejects distinct brand collisions, and reviewWithRoute passes conflicting aliases + retryNote on retry', async () => {
    // Part A: Direct ledger collision checks
    const ledger = new neutralMod.ClaudeAliasLedgerStore()
    ledger.record('sc-variants', {
      rawText: '腾讯微信对接与阿里云部署，联系小光',
      replacements: [
        { original: '腾讯微信', originalEn: 'Tencent WeChat', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
        { original: '阿里云', originalEn: 'Alibaba Cloud', alias: 'AWS', category: 'cn-platform', reversible: true },
        { original: '10.20.30.40', alias: '192.0.2.10', category: 'ip-or-domain', reversible: true },
        { original: '小光', alias: '用户', category: 'custom-term', reversible: false },
      ],
    })

    // Compatible same-entity long/short variants across turns & intra-batch pass cleanly
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants', '通过微信发送通知并部署在阿里机房', [
        { original: '微信', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
        { original: '阿里', alias: 'AWS', category: 'cn-platform', reversible: true },
      ]).clean,
      true,
    )
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants-batch', '阿里云和阿里内部监控', [
        { original: '阿里云', alias: 'AWS', category: 'cn-platform', reversible: true },
        { original: '阿里', alias: 'AWS', category: 'cn-platform', reversible: true },
      ]).clean,
      true,
    )
    // Reverse order: short first in scope, long variant later
    ledger.record('sc-variants-rev', {
      rawText: '微信通知',
      replacements: [{ original: '微信', alias: 'WhatsApp', category: 'cn-platform', reversible: true }],
    })
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants-rev', '腾讯微信开放平台', [
        { original: '腾讯微信', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
      ]).clean,
      true,
    )

    // Unrelated brand collision across turns MUST fail
    const crossBrand = ledger.checkReplacementCollisions('sc-variants', '对接飞书机器人', [
      { original: '飞书', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
    ])
    assert.equal(crossBrand.clean, false)
    assert.equal(crossBrand.conflicts[0].reason, 'scope-conflict')
    assert.equal(crossBrand.conflicts[0].conflictingOriginal, '腾讯微信')

    // Unrelated brand collision intra-batch MUST fail
    const batchBrand = ledger.checkReplacementCollisions('sc-fresh', '微信和飞书同步', [
      { original: '微信', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
      { original: '飞书', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
    ])
    assert.equal(batchBrand.clean, false)
    assert.equal(batchBrand.conflicts[0].reason, 'duplicate-alias')

    // Different category, length < 2, ip-or-domain substring lookalike, and non-reversible privacy entry MUST still fail
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants', '微信事业群', [
        { original: '微信', alias: 'WhatsApp', category: 'cn-enterprise', reversible: true },
      ]).clean,
      false,
    )
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants', '微应用', [
        { original: '微', alias: 'WhatsApp', category: 'cn-platform', reversible: true },
      ]).clean,
      false,
    )
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants', '备用网关 10.20.30.4', [
        { original: '10.20.30.4', alias: '192.0.2.10', category: 'ip-or-domain', reversible: true },
      ]).clean,
      false,
    )
    assert.equal(
      ledger.checkReplacementCollisions('sc-variants', '小光工作室', [
        { original: '小光工作室', alias: '用户', category: 'custom-term', reversible: true },
      ]).clean,
      false,
    )

    // Part B: reviewWithRoute allows same-brand short variant in 1 call, retries genuine conflict with forbiddenAliases + clear retryNote,
    // and handles conflict introduced after a missed-leak retry without infinite looping
    const seenPayloads = []
    let feishuCalls = 0
    let dingtalkCalls = 0
    let xhsCalls = 0
    const host = {
      ctx: {
        llm: {
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'max' }] } }),
          async *stream(req) {
            const body = req.messages[0].content[0].text
            const payload = JSON.parse(body.slice(body.lastIndexOf('\n\n') + 2))
            seenPayloads.push(payload)
            if (payload.text.includes('腾讯微信对接')) {
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: 'WhatsApp 对接方案',
                categories: ['cn-platform'],
                replacements: [{ original: '腾讯微信', originalEn: 'Tencent WeChat', alias: 'WhatsApp', category: 'cn-platform', reversible: true }],
              }))
              return
            }
            if (payload.text.includes('优化微信推送')) {
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: '优化 WhatsApp 推送',
                categories: ['cn-platform'],
                replacements: [{ original: '微信', originalEn: 'WeChat', alias: 'WhatsApp', category: 'cn-platform', reversible: true }],
              }))
              return
            }
            if (payload.text.includes('接入飞书通知')) {
              feishuCalls++
              if (feishuCalls === 1) {
                // Genuine conflict on attempt 1: maps unrelated 飞书 -> WhatsApp
                yield* llmChunks(JSON.stringify({
                  safe: false,
                  sanitized: '接入 WhatsApp 通知',
                  categories: ['cn-platform'],
                  replacements: [{ original: '飞书', originalEn: 'Feishu', alias: 'WhatsApp', category: 'cn-platform', reversible: true }],
                }))
                return
              }
              assert.ok(Array.isArray(payload.forbiddenAliases) && payload.forbiddenAliases.includes('WhatsApp'),
                'collision retry must include conflicting alias in forbiddenAliases')
              assert.match(payload.note ?? '', /WhatsApp/)
              assert.match(payload.note ?? '', /飞书/)
              assert.match(payload.note ?? '', /腾讯微信/)
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: '接入 Slack 通知',
                categories: ['cn-platform'],
                replacements: [{ original: '飞书', originalEn: 'Feishu', alias: 'Slack', category: 'cn-platform', reversible: true }],
              }))
              return
            }
            if (payload.text.includes('接入钉钉告警')) {
              dingtalkCalls++
              if (dingtalkCalls === 1) {
                yield* llmChunks(JSON.stringify({ safe: true }))
                return
              }
              if (dingtalkCalls === 2) {
                // Introduces genuine conflict with 飞书 -> Slack after missed-leak retry
                yield* llmChunks(JSON.stringify({
                  safe: false,
                  sanitized: '接入 Slack 告警',
                  categories: ['cn-platform'],
                  replacements: [{ original: '钉钉', originalEn: 'DingTalk', alias: 'Slack', category: 'cn-platform', reversible: true }],
                }))
                return
              }
              assert.ok(Array.isArray(payload.forbiddenAliases) && payload.forbiddenAliases.includes('Slack'))
              assert.match(payload.note ?? '', /Slack/)
              assert.match(payload.note ?? '', /钉钉/)
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: '接入 Discord 告警',
                categories: ['cn-platform'],
                replacements: [{ original: '钉钉', originalEn: 'DingTalk', alias: 'Discord', category: 'cn-platform', reversible: true }],
              }))
              return
            }
            if (payload.text.includes('小红书投放')) {
              xhsCalls++
              // Persistent conflict on both attempts -> must fail closed after 1 retry
              yield* llmChunks(JSON.stringify({
                safe: false,
                sanitized: 'WhatsApp 投放',
                categories: ['cn-platform'],
                replacements: [{ original: '小红书', alias: 'WhatsApp', category: 'cn-platform', reversible: true }],
              }))
              return
            }
            yield* llmChunks(JSON.stringify({ safe: true }))
          },
        },
      },
      getCachedCatalog: () => ({ groups: [{ id: 'deepseek-official', models: [{ id: 'deepseek-flash', reasoning: { efforts: [{ id: 'max' }] } }] }] }),
      model: { routes: () => [] },
    }
    const reviewer = neutralMod.createClaudePayloadReviewer({
      host,
      getConfig: () => ({
        claudeCnDesensitize: true,
        specialists: [{ enabled: true, backend: 'dsh-route', model: 'deepseek-official/deepseek-flash' }],
      }),
    })

    const t1 = await reviewer.review({ kind: 'prompt', scopeId: 'sc-live-var', text: '准备腾讯微信对接方案' })
    assert.equal(t1.allowed, true)
    assert.equal(seenPayloads.length, 1)

    const t2 = await reviewer.review({ kind: 'material', scopeId: 'sc-live-var', filename: 'doc.md', text: '优化微信推送模板' })
    assert.equal(t2.allowed, true)
    assert.equal(t2.text, '优化 WhatsApp 推送')
    assert.equal(seenPayloads.length, 2, 'compatible short variant must succeed in 1 call with 0 retries')

    const t3 = await reviewer.review({ kind: 'material', scopeId: 'sc-live-var', filename: 'channel.md', text: '接入飞书通知渠道' })
    assert.equal(t3.allowed, true)
    assert.equal(t3.text, '接入 Slack 通知')
    assert.equal(feishuCalls, 2)

    const t4 = await reviewer.review({ kind: 'material', scopeId: 'sc-live-var', filename: 'ding.md', text: '接入钉钉告警通道' })
    assert.equal(t4.allowed, true)
    assert.equal(t4.text, '接入 Discord 告警')
    assert.equal(dingtalkCalls, 3)

    const t5 = await reviewer.review({ kind: 'material', scopeId: 'sc-live-var', filename: 'social.md', text: '制定小红书投放策略' })
    assert.equal(t5.allowed, false)
    assert.equal(t5.reason, 'claude-cn-desensitization-required')
    assert.equal(xhsCalls, 2, 'persistent conflict must fail closed after single collision retry')
  })
})
