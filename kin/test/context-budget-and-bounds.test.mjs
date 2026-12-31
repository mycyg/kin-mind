import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { build } from 'esbuild'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { KNOWN_SESSION_EVENT_TYPES, SessionId } from '@deepseek-ai/dsh-session'
import { assertReleasedV4Relationships } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), '.test-ctx-opt-'))
const outDir = join(tempRoot, 'dist')
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')

let budgetMod
let compactionMod
let contactPresetMod
let modelsMod
let presetMod
let renderMod
let stewardPresetMod
let talkPresetMod
let wechatPresetMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/model-budget.ts'),
      join(kinRoot, 'src/compaction.ts'),
      join(kinRoot, 'src/contact/preset.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/preset.ts'),
      join(kinRoot, 'src/render.ts'),
      join(kinRoot, 'src/steward/preset.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
      join(kinRoot, 'src/wechat-archive/preset.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  budgetMod = await import(pathToFileURL(join(outDir, 'model-budget.js')).href)
  compactionMod = await import(pathToFileURL(join(outDir, 'compaction.js')).href)
  contactPresetMod = await import(pathToFileURL(join(outDir, 'contact/preset.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
  stewardPresetMod = await import(pathToFileURL(join(outDir, 'steward/preset.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
  wechatPresetMod = await import(pathToFileURL(join(outDir, 'wechat-archive/preset.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

const APPEND = { surfaceOp: 'append' }
const VALID_CHECKPOINT = [
  '## 正在聊的事与气氛',
  '- 聊到日常安排，整体气氛轻松。',
  '## 人际、称呼、梗与情绪脉络',
  '- 小光和 Kin 正常寒暄。',
  '## 重要事实、约定与更正',
  '- （无）',
  '## 在办的事、文件与技术细节',
  '- （无）',
  '## 还没聊完或待办的',
  '- （无）',
].join('\n')

const nameOf = (id) => ({
  'person:person_a': '小光',
  'person:person_b': '小美',
  'agent:kin': 'Kin',
}[id] ?? id)

describe('1. Idle compaction thresholds and cache-safe idle timer', () => {
  it('uses configured idle compaction defaults (168k tokens, 1 hour)', () => {
    assert.equal(budgetMod.IDLE_COMPACT_TOKENS, 168_000)
    assert.equal(budgetMod.IDLE_COMPACT_MS, 60 * 60_000)
  })

  function makeIdleHarness({ idleCompactTokens, idleCompactMs, withPruner = true } = {}) {
    const ctx = new Context()
    const meter = new TokenMeter(ctx)
    const pruner = withPruner ? new ToolResultPruner(ctx, { thresholdChars: 200, headChars: 60, tailChars: 40 }) : undefined
    const listeners = new Map()
    const cleanups = []
    const upstreamCalls = []
    let flushes = 0
    const model = new modelsMod.KinModel(
      {
        llm: {
          async *stream(options) {
            upstreamCalls.push(options)
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: VALID_CHECKPOINT }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: VALID_CHECKPOINT } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
          resolveModelInfo: async () => ({
            provider: 'test',
            id: 'task-model',
            name: 'task-model',
            context: { contextWindow: 128_000 },
            defaultMaxTokens: 16_384,
          }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
        },
      },
      () => [{ provider: 'test', model: 'task-model' }],
    )
    const services = {
      llm: {
        stream: (options) => model.stream(options),
        resolveModelInfo: (provider, m, signal) => model.resolveModel(provider, m, signal),
      },
      tokenMeter: meter,
      sessions: { flush: async () => { flushes++ } },
      ...(pruner ? { toolResultPruner: pruner } : {}),
    }
    const mockCtx = {
      ...ctx,
      llm: services.llm,
      tokenMeter: meter,
      sessions: services.sessions,
      sessionProjections: { register: () => Promise.resolve({ read: () => undefined }) },
      get: (name) => services[name],
      on: (ev, fn) => {
        const list = listeners.get(ev) ?? []
        list.push(fn)
        listeners.set(ev, list)
        return () => {}
      },
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
        return () => {}
      },
      waterfall: (_event, _payload, fallback) => fallback(),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const engine = new compactionMod.default(mockCtx, {
      auto: true,
      idleCompactTokens,
      idleCompactMs,
      summarizationProvider: 'kin',
      summarizationModel: 'task',
      maxTokens: 4096,
    })
    const emit = (ev, payload) => {
      for (const fn of listeners.get(ev) ?? []) fn(payload)
    }
    const dispose = () => {
      for (const fn of cleanups) fn()
    }
    return { engine, meter, upstreamCalls, getFlushes: () => flushes, emit, dispose }
  }

  it('compacts over-threshold idle sessions via compactNow without writing tool/result outside an open turn (DSH v4 valid)', async () => {
    const h = makeIdleHarness({ idleCompactTokens: 800, idleCompactMs: 40 })
    try {
      // Case A: oversized tool result while idle -> must NOT emit compaction/prune or tool/result
      // replacement outside an open turn (which corrupts DSH v4 logs on resume); compacts cleanly via kin/task.
      const sWithTool = makeSession(SessionId('s-idle-tool-v4-safe'))
      sWithTool.append('turn/start', { turn: 1 })
      sWithTool.append('step/start', { turn: 1, step: 1 })
      sWithTool.append('system/message', { turn: 1, step: 1, message: createSystemMessage('sys') }, APPEND)
      sWithTool.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check data' }] }), APPEND)
      const callId = ToolCallId('call_idle_big')
      sWithTool.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'read_doc', arguments: '{}' }],
          source: { provider: 'kin', model: 'chat' },
        }),
      }, APPEND)
      sWithTool.append('tool/call', { turn: 1, step: 1, callId, name: 'read_doc', arguments: '{}' })
      sWithTool.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'Z'.repeat(6000) }] }),
      }, APPEND)
      sWithTool.append('step/end', { turn: 1, step: 1, reason: 'completed' })
      sWithTool.append('turn/end', { turn: 1, reason: 'completed' })

      const agentA = {
        session: sWithTool,
        status: 'idle',
        options: { provider: 'kin', model: 'chat' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      }
      h.emit('agent/status', { agent: agentA, status: 'idle' })
      await new Promise((r) => setTimeout(r, 140))
      const eventsA = sWithTool.snapshotEvents()
      assert.equal(eventsA.some((ev) => ev.type === 'compaction/prune'), false, 'idle compaction must not write compaction/prune outside an open turn')
      assert.equal(h.upstreamCalls.length, 1, 'idle compaction must summarize over-threshold session via compactNow')
      assert.doesNotThrow(
        () => assertReleasedV4Relationships({ header: { version: 4 }, events: eventsA }, KNOWN_SESSION_EVENT_TYPES),
        'idle-compacted session log must pass DSH v4 lifecycle validation on resume',
      )

      // Case B: over-threshold dialogue without tool results -> also commits a valid DSH v4 checkpoint.
      const sCompact = makeSession(SessionId('s-idle-compact'))
      sCompact.append('turn/start', { turn: 1 })
      sCompact.append('step/start', { turn: 1, step: 1 })
      sCompact.append('system/message', { turn: 1, step: 1, message: createSystemMessage('sys') }, APPEND)
      sCompact.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'discussion detail '.repeat(260) }] }), APPEND)
      sCompact.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'long reply context '.repeat(260) }],
          source: { provider: 'kin', model: 'chat' },
        }),
      }, APPEND)
      sCompact.append('step/end', { turn: 1, step: 1, reason: 'completed' })
      sCompact.append('turn/end', { turn: 1, reason: 'completed' })

      const agentB = {
        session: sCompact,
        status: 'idle',
        options: { provider: 'kin', model: 'chat' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      }
      h.emit('agent/status', { agent: agentB, status: 'idle' })
      await new Promise((r) => setTimeout(r, 140))
      assert.equal(h.upstreamCalls.length, 2, 'idle timer must compact over-threshold session via kin/task')
      const hasCheckpoint = sCompact.surface.nodes.some((seq) => {
        const ev = sCompact.eventAt(seq)
        return ev?.type === 'user/message' && ev.data.source?.kind === 'compact-checkpoint'
      })
      assert.equal(hasCheckpoint, true, 'idle compaction must commit a checkpoint on surface')
      assert.doesNotThrow(
        () => assertReleasedV4Relationships({ header: { version: 4 }, events: sCompact.snapshotEvents() }, KNOWN_SESSION_EVENT_TYPES),
        'idle-compacted dialogue session must pass DSH v4 lifecycle validation',
      )
    } finally {
      h.dispose()
    }
  })

  it('cancels idle pruning/compaction when a warm turn resumes and skips futile single-checkpoint re-compaction', async () => {
    const h = makeIdleHarness({ idleCompactTokens: 200, idleCompactMs: 80 })
    try {
      // Warm turn resumes before idleCompactMs -> zero mutation to history or prefix cache.
      const sWarm = makeSession(SessionId('s-warm-cancel'))
      sWarm.append('system/message', { message: createSystemMessage('sys') }, APPEND)
      sWarm.append('turn/start', { turn: 1 })
      sWarm.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hello '.repeat(200) }] }), APPEND)
      sWarm.append('step/start', { turn: 1, step: 1 })
      sWarm.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'world '.repeat(200) }],
          source: { provider: 'kin', model: 'chat' },
        }),
      }, APPEND)
      sWarm.append('step/end', { turn: 1, step: 1, reason: 'completed' })
      sWarm.append('turn/end', { turn: 1, reason: 'completed' })
      const agentWarm = {
        session: sWarm,
        status: 'idle',
        options: { provider: 'kin', model: 'chat' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      }
      h.emit('agent/status', { agent: agentWarm, status: 'idle' })
      await new Promise((r) => setTimeout(r, 20))
      agentWarm.status = 'running'
      h.emit('agent/status', { agent: agentWarm, status: 'running' })
      await new Promise((r) => setTimeout(r, 120))
      assert.equal(h.upstreamCalls.length, 0, 'resumed warm conversation must cancel idle compaction')
      assert.equal(sWarm.surface.replaceGeneration, 0, 'warm conversation must never prune/mutate prefix')

      // Single checkpoint + 1 trailing message -> nothing new to compact even if above threshold.
      const sAlreadyCompact = makeSession(SessionId('s-single-cp'))
      sAlreadyCompact.append('system/message', { message: createSystemMessage('sys') }, APPEND)
      sAlreadyCompact.append('user/message', createUserMessage({
        content: [{ type: 'text', text: VALID_CHECKPOINT + '\n' + 'note '.repeat(250) }],
        source: compactCheckpointSource(CompactionId('cp-existing')),
      }), APPEND)
      sAlreadyCompact.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'latest line' }] }), APPEND)
      const agentCp = {
        session: sAlreadyCompact,
        status: 'idle',
        options: { provider: 'kin', model: 'chat' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      }
      h.emit('agent/status', { agent: agentCp, status: 'idle' })
      await new Promise((r) => setTimeout(r, 140))
      assert.equal(h.upstreamCalls.length, 0, 'idle timer must not re-summarize an already-compacted single checkpoint')
    } finally {
      h.dispose()
    }
  })
})

describe('2. Tool return bounds for kin_conversations, kin_wechat_*, kin_work, and Core chat tools', () => {
  it('kin_conversations defaults limit to 12, preserves explicit limit, and trims oversized output while keeping newest lines and footer', async () => {
    const lookCalls = []
    const tools = new Map()
    const bigRaw = [
      '和好友甲（微信私聊）最近的话：',
      ...Array.from({ length: 30 }, (_, i) => `- 2026-12-20 10:${String(i).padStart(2, '0')} 好友甲：第 ${i} 条测试对话内容 ${'甲'.repeat(180)}`),
      '经手的附件：',
      ...Array.from({ length: 15 }, (_, i) => `- 2026-12-20 10:00 图片 /synthetic/file_${i}.png（平台已接收）`),
      '谁在哪说了什么你心里清楚；要不要告诉眼前的人、说多少由你判断，别人请你别外传的话替对方守着。',
    ].join('\n')

    contactPresetMod.apply({
      kinContact: {
        status() {},
        event() {},
        stream() {},
        look: async (_sid, who, query, limit) => {
          lookCalls.push({ who, query, limit })
          return bigRaw
        },
      },
      tools: { register: (def) => tools.set(def.name, def) },
      on: () => () => {},
    })

    const convTool = tools.get('kin_conversations')
    const outDefault = await convTool.execute({ who: '好友甲' }, { agent: { session: { id: 's-1' } } })
    assert.equal(lookCalls[0].limit, 12, 'default limit when who is provided must be 12')
    assert.ok(outDefault.length <= 6_000, `default output should be bounded (got ${outDefault.length})`)
    assert.ok(outDefault.includes('第 29 条测试对话内容'), 'newest message must be preserved')
    assert.ok(outDefault.includes('谁在哪说了什么你心里清楚；'), 'discretion footer must be preserved')

    const outExplicit = await convTool.execute({ who: '好友甲', limit: 35 }, { agent: { session: { id: 's-1' } } })
    assert.equal(lookCalls[1].limit, 35, 'explicit caller limit must pass through')
    assert.ok(outExplicit.length <= 10_000, `explicit output must stay within explicit cap (got ${outExplicit.length})`)
    assert.ok(outExplicit.length > outDefault.length, 'explicit higher limit should allow larger detail cap')
  })

  it('kin_wechat_thread defaults limit to 20, preserves explicit limit, keeps valid JSON & locator, and links all source_ids for erasure', async () => {
    const queryCalls = []
    const linked = []
    let provider
    wechatPresetMod.apply({
      kin: { nameOf, linkMessage: (id, link) => linked.push({ id, link }) },
      kinWechatArchive: {
        isEnabled: () => true,
        hasAuthorizedConversations: () => true,
        onChange: () => () => {},
        query: async (params) => {
          queryCalls.push(params)
          return {
            conv_id: 'wxconv_demo',
            messages: Array.from({ length: 20 }, (_, i) => ({
              msg_id: `m_${i}`,
              sender_name: i % 2 ? '小光' : '同事乙',
              occurred_at: `2026-12-20T10:${String(i).padStart(2, '0')}:00Z`,
              text: `第 ${i} 条微信记录：${'长文本'.repeat(280)}`,
            })),
            source_ids: ['src_wx_keep_1', 'src_wx_keep_2'],
          }
        },
      },
      tools: { include: (p) => { provider = p; return () => {} } },
      systemPrompt: { getSectionOrder: () => 50, section: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
    })

    const threadTool = provider.get('kin_wechat_thread')
    const rawDefault = await threadTool.execute({ conv_id: 'wxconv_demo' }, { callId: 'call_wx_1' })
    assert.equal(queryCalls[0].limit, 20, 'kin_wechat_thread must default to limit=20')
    assert.ok(rawDefault.length <= 8_000, `bounded thread JSON must fit <= 8000 chars (got ${rawDefault.length})`)
    const parsedDefault = JSON.parse(rawDefault)
    assert.equal(parsedDefault.locator, 'wechat://thread/wxconv_demo/m_0..m_19')
    assert.equal(parsedDefault.truncated, true)
    assert.ok(parsedDefault.omitted_count > 0)
    assert.equal(parsedDefault.messages.at(-1).msg_id, 'm_19', 'newest message must stay in bounded thread')
    assert.deepEqual(linked[0], { id: 'call_wx_1', link: { rests: ['src_wx_keep_1', 'src_wx_keep_2'] } })

    const rawExplicit = await threadTool.execute({ conv_id: 'wxconv_demo', limit: 40 }, { callId: 'call_wx_2' })
    assert.equal(queryCalls[1].limit, 40, 'explicit limit must pass through unchanged')
    assert.ok(rawExplicit.length <= 14_000)
    assert.ok(JSON.parse(rawExplicit).messages.length >= parsedDefault.messages.length)
  })

  it('kin_work bounds oversized running progress and total list output cleanly', async () => {
    const tools = new Map()
    stewardPresetMod.apply({
      kinSteward: {
        permit() {},
        list: () => Array.from({ length: 12 }, (_, i) => ({
          id: `w_${i}`,
          label: `后台任务 ${i}`,
          folder: '/synthetic/work',
          state: 'running',
          started: '2026-12-20 10:00',
          progress: '进度详情 '.repeat(300),
        })),
      },
      tools: { register: (def) => tools.set(def.name, def) },
      systemPrompt: { getSectionOrder: () => 50, section: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
      on: () => () => {},
      get: () => undefined,
    })
    const out = await tools.get('kin_work').execute({}, {})
    assert.ok(out.length <= 6_000, `kin_work output must stay <= 6000 chars (got ${out.length})`)
    assert.ok(!out.includes('进度详情 '.repeat(100)), 'individual progress line must be capped')
  })

  it('talk/preset.ts applies default bounds to read_autonomous_plans and read_work_history while preserving pagination and erasure provenance', async () => {
    const mindCalls = []
    const linked = []
    const registered = new Map()
    const bigPlansPayload = {
      plans: Array.from({ length: 12 }, (_, i) => ({
        id: `plan_${i}`,
        key: `key_${i}`,
        status: 'active',
        revision: 4,
        goal: `计划目标 ${i} ` + '说明'.repeat(160),
        source_ids: [`src_plan_prov_${i}`],
        steps: [{
          id: 's1',
          state: 'pending',
          actor: 'explore',
          goal: '调研细节 ' + '内容'.repeat(120),
          receipts: Array.from({ length: 8 }, (_, r) => ({
            id: `rcpt_${i}_${r}`,
            at: '2026-12-20T08:00:00Z',
            detail: '回执详情 '.repeat(40),
          })),
        }],
      })),
      state_meanings: { active: '进行中 '.repeat(80) },
      next_cursor: 12,
    }
    const bigWorkPayload = {
      text: Array.from({ length: 80 }, (_, i) => `作品记录 ${i}：${'详情'.repeat(120)}`).join('\n'),
      source_ids: ['src_work_prov_99'],
      cursor: 8,
      total: 40,
      index: [{ id: 'work_1', kind: 'work', revision: 1 }],
    }

    await talkPresetMod.apply({
      kin: {
        mind: {
          async call(action, payload) {
            mindCalls.push({ action, payload })
            if (payload.name === 'read_autonomous_plans') {
              return { content: [{ type: 'text', text: JSON.stringify(bigPlansPayload) }] }
            }
            if (payload.name === 'read_work_history') {
              return { content: [{ type: 'text', text: JSON.stringify(bigWorkPayload) }] }
            }
            return { content: [{ type: 'text', text: '{}' }] }
          },
        },
        scopeOf: () => ({ channel: 'own', recipient_person_id: 'person:person_a', conversation_key: 'own' }),
        lastSources: new Map(),
        replyTargets: new Map(),
        linkMessage: (id, link) => linked.push({ id, link }),
      },
      kinTalk: {
        tools: Promise.resolve([
          {
            name: 'read_autonomous_plans',
            description: 'plans',
            inputSchema: {
              type: 'object',
              properties: {
                identifier: { type: 'string' },
                limit: { type: 'integer' },
                cursor: { type: 'integer' },
                history: { type: 'boolean' },
              },
            },
          },
          {
            name: 'read_work_history',
            description: 'work history',
            inputSchema: {
              type: 'object',
              properties: {
                identifier: { type: 'string' },
                budget: { type: 'integer' },
                cursor: { type: 'integer' },
              },
            },
          },
        ]),
        hold() {},
        readPersona: () => '',
        savePersona: async () => {},
      },
      tools: { register: (def) => registered.set(def.name, def) },
      logger: () => ({ warn() {} }),
      on: () => () => {},
    })

    const plansRes = await registered.get('read_autonomous_plans').execute({}, { callId: ToolCallId('tc_p1'), agent: { session: { id: 's-own' } } })
    assert.equal(mindCalls[0].payload.arguments.limit, 6, 'read_autonomous_plans must default to limit=6')
    const plansText = plansRes.content[0].text
    assert.ok(plansText.length <= 10_000, `plans result must fit <= 10000 chars (got ${plansText.length})`)
    const parsedPlans = JSON.parse(plansText)
    assert.equal(parsedPlans.truncated, true)
    assert.equal(parsedPlans.next_cursor, parsedPlans.plans.length, 'next_cursor must match returned plan count for pagination')
    assert.ok(linked[0].link.rests.includes('src_plan_prov_11'), 'all stripped provenance IDs must remain linked even for omitted tail plans')

    // Explicit limit must not be overwritten by default.
    await registered.get('read_autonomous_plans').execute({ limit: 20, cursor: 6 }, { callId: ToolCallId('tc_p2'), agent: { session: { id: 's-own' } } })
    assert.equal(mindCalls[1].payload.arguments.limit, 20)

    const workRes = await registered.get('read_work_history').execute({}, { callId: ToolCallId('tc_w1'), agent: { session: { id: 's-own' } } })
    assert.equal(mindCalls[2].payload.arguments.budget, 1200, 'read_work_history must default to budget=1200')
    const workText = workRes.content[0].text
    assert.ok(workText.length <= 10_000, `work history must fit <= 10000 chars (got ${workText.length})`)
    const parsedWork = JSON.parse(workText)
    assert.equal(parsedWork.truncated, true)
    assert.equal(parsedWork.cursor, 8)
    assert.ok(linked[2].link.rests.includes('src_work_prov_99'), 'work history provenance must remain linked for erasure')

    // Hard-fallback JSON escaping must never exceed maxChars even with quote/newline-heavy input.
    const escapeHeavy = JSON.stringify({ huge: '"\\\n'.repeat(400) })
    const boundedTalk = talkPresetMod.boundChatToolOutput('custom_read', escapeHeavy, {}, 600)
    assert.ok(boundedTalk.length <= 600, `talk fallback must stay <= 600 chars (got ${boundedTalk.length})`)
    assert.equal(JSON.parse(boundedTalk).truncated, true)

    const boundedWechat = wechatPresetMod.boundWechatResult(
      'event_detail',
      { locator: 'wechat://event/e1', blob: '"\\\n'.repeat(400) },
      600,
    )
    assert.ok(boundedWechat.length <= 600, `wechat fallback must stay <= 600 chars (got ${boundedWechat.length})`)
    assert.equal(JSON.parse(boundedWechat).truncated, true)
  })
})

describe('3. kin-context trimming, banter query guard, impression churn guard & parallel tool guidance', () => {
  it('buildRecallQuery skips casual banter and emoji-only messages while keeping real topics and follow-ups', () => {
    const s = makeSession(SessionId('s-banter-query'))
    s.append('turn/start', { turn: 1 })
    s.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '周末去公园看展吗' }] }), APPEND)
    s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: '哈哈哈' }], source: { provider: 'kin', model: 'chat' } }),
    }, APPEND)
    s.append('turn/end', { turn: 1, reason: 'completed' })
    s.append('turn/start', { turn: 2 })
    const agent = { session: s }

    for (const banter of ['哈哈哈哈哈哈哈', '晚安安', '笑死我了', '抱抱你', '😂😂😂', '哈哈哈\n好的呀']) {
      const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: banter }] })
      assert.equal(presetMod.buildRecallQuery(agent, [msg]), '', `banter "${banter}" should skip semantic recall`)
    }

    const topic = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '喝咖啡吗' }] })
    const topicQuery = presetMod.buildRecallQuery(agent, [topic])
    assert.ok(topicQuery.includes('喝咖啡吗'))
    assert.ok(topicQuery.includes('周末去公园看展吗'), 'follow-up expansion must keep substantive prior line')
    assert.ok(!topicQuery.includes('哈哈哈'), 'follow-up expansion must skip phatic prior snippets')
  })

  it('uses 4000 cold / 1800 warm recallBudget, adds parallel tool guidance in PRESENCE, and guards minor impression churn without weakening erasure or compaction', async () => {
    const session = makeSession(SessionId('s-budget-and-impressions'))
    const longCardV1 = [
      '平时爱喝浅烘手冲咖啡，尤其偏爱埃塞俄比亚日晒豆；周末习惯早起去河边慢跑五公里再顺路逛独立书店，喜欢翻设计画册和建筑杂志。',
      '最近在整理书房照明和桌面收纳，倾向暖白光与原木色调，平时用降噪耳机听爵士和环境音乐；做方案时习惯先列清边界再逐步验证，讨厌空话。',
    ].join('')
    // Minor wording/punctuation refresh on a long card (< 5% change)
    const longCardMinor = longCardV1.replace('尤其偏爱埃塞俄比亚日晒豆；', '挺喜欢埃塞俄比亚日晒豆，')
    // Substantive rewrite adding major new facts (> 20% change)
    const longCardMajor = longCardV1 + ' 2026-12-20 刚定下明年三月去京都看建筑展和逛二手黑胶店的行程，已经订好机票并在做每日路线表，打算顺便买一台便携胶片相机带去拍街景。'

    let currentCard = longCardV1
    let currentSources = ['src_card_1']
    const recallBudgets = []
    const listeners = new Map()
    const sections = []
    const erased = new Map()
    const onForgotHandlers = new Set()

    presetMod.apply({
      kin: {
        mind: {
          async call(action, args) {
            if (action === 'memory-context') {
              recallBudgets.push(args.budget)
              return {
                injection: { state: 'prepared', id: `inj_${recallBudgets.length}`, epoch: 'ep1', marker: 'm1' },
                rendered_text: [
                  JSON.stringify({ id: 'conversation-habits', text: JSON.stringify({ reply_choice: 'autonomous' }) }),
                  JSON.stringify({
                    id: 'person-impressions',
                    source_ids: currentSources,
                    text: JSON.stringify({
                      version: 1,
                      people: [{ person_id: 'person:person_a', revision: recallBudgets.length, rendered: currentCard, source_ids: currentSources, record_ids: [] }],
                    }),
                  }),
                ].join('\n'),
              }
            }
            if (action === 'context-delivery-begin') return { acquired: true }
            if (action === 'private-notes') return { notes: [] }
            if (action === 'ingest') return { source_id: 'src_u' }
            return {}
          },
        },
        persona: () => 'STATIC',
        nameOf,
        dimensions: () => ({}),
        channelOf: () => 'wechat',
        scopeOf: () => ({ channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' }),
        recorded: () => 0,
        markRecorded: () => {},
        replying: () => {},
        nudge: () => {},
        timeline: { begin() {}, mark() {}, rest() {} },
        seen: () => 0,
        restsOf: () => new Set(),
        forget: async () => {},
        onForgot: (fn) => { onForgotHandlers.add(fn); return () => onForgotHandlers.delete(fn) },
        erased,
        summaries: new Map(),
        replyTargets: new Map(),
        lastSources: new Map(),
        stepNotes: new Map(),
      },
      systemPrompt: {
        variable: () => () => {},
        section: (def) => { sections.push(def); return () => {} },
        getSectionOrder: () => 100,
      },
      tools: { register() {} },
      effect: (fn) => { fn(); return () => {} },
      plugin: () => {},
      get: () => undefined,
      logger: () => ({ warn() {} }),
      on: (ev, fn) => {
        const list = listeners.get(ev) ?? []
        list.push(fn)
        listeners.set(ev, list)
        return () => {}
      },
    })

    const presence = sections.find((s) => s.name === 'kin-presence')
    assert.ok(presence?.text.includes('并行') && presence.text.includes('只读工具调用'), 'PRESENCE must guide parallel read-only tool calls')

    const preStep = listeners.get('agent/pre-step')[0]
    const onEvent = listeners.get('session/event')[0]
    const agent = { session, model: { select() {} } }
    const runTurn = async (text) => {
      const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const dec = await preStep(
        { agent, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'continue', messages: [msg] }),
      )
      const ctxMsg = dec.messages.find((m) => m.source?.kind === 'kin-context')
      for (const m of dec.messages) {
        session.append('user/message', m, APPEND)
        onEvent(session, session.eventAt(Number(session.seq) - 1))
      }
      return ctxMsg
    }

    // Turn 1 (cold): budget=4000, injects full impression card.
    const ctx1 = await runTurn('今天准备去买咖啡豆吗')
    assert.equal(recallBudgets[0], 4000)
    assert.ok(ctx1?.content[0].text.includes('埃塞俄比亚日晒豆'))

    // Turn 2 (warm + minor background refresh): budget=1800, skips redundant 2KB re-injection!
    currentCard = longCardMinor
    const ctx2 = await runTurn('顺便看看书单推荐')
    assert.equal(recallBudgets[1], 1800)
    assert.equal(ctx2, undefined, 'minor wording refresh on long card must not re-inject in same window')

    // Cold restart on the SAME session: hydrates shownImpressionTexts from persisted kin-context -> still suppresses minor refresh!
    const restartListeners = new Map()
    presetMod.apply({
      kin: {
        mind: {
          async call(action) {
            if (action === 'memory-context') {
              return {
                rendered_text: [
                  JSON.stringify({ id: 'conversation-habits', text: JSON.stringify({ reply_choice: 'autonomous' }) }),
                  JSON.stringify({
                    id: 'person-impressions',
                    source_ids: currentSources,
                    text: JSON.stringify({
                      version: 1,
                      people: [{ person_id: 'person:person_a', revision: 9, rendered: longCardMinor, source_ids: currentSources, record_ids: [] }],
                    }),
                  }),
                ].join('\n'),
              }
            }
            if (action === 'private-notes') return { notes: [] }
            if (action === 'ingest') return { source_id: 'src_u_restart' }
            return {}
          },
        },
        persona: () => 'STATIC',
        nameOf,
        dimensions: () => ({}),
        channelOf: () => 'wechat',
        scopeOf: () => ({ channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' }),
        recorded: () => 0,
        markRecorded: () => {},
        replying: () => {},
        nudge: () => {},
        timeline: { begin() {}, mark() {}, rest() {} },
        seen: () => 0,
        restsOf: () => new Set(),
        forget: async () => {},
        erased,
        summaries: new Map(),
        replyTargets: new Map(),
        lastSources: new Map(),
        stepNotes: new Map(),
      },
      systemPrompt: { variable: () => () => {}, section: () => () => {}, getSectionOrder: () => 100 },
      tools: { register() {} },
      effect: (fn) => { fn(); return () => {} },
      plugin: () => {},
      get: () => undefined,
      logger: () => ({ warn() {} }),
      on: (ev, fn) => {
        const list = restartListeners.get(ev) ?? []
        list.push(fn)
        restartListeners.set(ev, list)
        return () => {}
      },
    })
    const restartDec = await restartListeners.get('agent/pre-step')[0](
      { agent, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '重启后接着聊咖啡' }] })] }),
    )
    assert.equal(restartDec.messages.find((m) => m.source?.kind === 'kin-context'), undefined, 'cold restart must hydrate impression text and keep suppressing minor wording refresh')

    // Turn 3 (substantive update): re-injects updated card!
    currentCard = longCardMajor
    const ctx3 = await runTurn('明年京都行程安排得怎样')
    assert.ok(ctx3?.content[0].text.includes('京都看建筑展'), 'substantive impression update must re-inject')

    // Turn 4 (after erasure via kin.erased + onForgot): resets hints and re-injects clean card immediately!
    erased.set('src_card_1', Date.now())
    currentSources = ['src_card_clean']
    for (const fn of onForgotHandlers) fn(['src_card_1'])
    const ctx4 = await runTurn('再确认一下近况')
    assert.ok(ctx4?.content[0].text.includes('京都看建筑展'), 'erasure must reset impression hints and re-inject clean card')
    assert.equal(renderMod.isMinorImpressionEdit(longCardV1, longCardMinor), true)
    assert.equal(renderMod.isMinorImpressionEdit(longCardV1, longCardMajor), false)
    assert.deepEqual(renderMod.extractRenderedImpressions(ctx1.content[0].text), [longCardV1])

    // Absolute delta cap on very long (1,100+ char) cards: new ~100-char fact or ~50-char replacement must NOT be suppressed.
    const veryLongCard = Array.from({ length: 36 }, (_, i) => `条目${String(i).padStart(2, '0')}记录了平时生活习惯和长期偏好以及阅读笔记与散步路线说明。`).join('')
    assert.ok(veryLongCard.length > 1000)
    const veryLongMinor = veryLongCard.replace('条目00记录了平时生活习惯', '条目00记着日常作息习惯')
    const veryLongNewParagraph = veryLongCard + '新增重要边界：下周三开始连续两周在外部驻场办公，白天不要频繁发消息打扰，晚上八点后有空再聊项目进展与周末安排。'
    const veryLongReplacedFact = veryLongCard.replace(
      '条目12记录了平时生活习惯和长期偏好以及阅读笔记与散步路线说明。',
      '条目12改为新约定：今年冬季搬去海边城市远程办公并开始学帆船冲浪与潜水课程。',
    )
    assert.equal(renderMod.isMinorImpressionEdit(veryLongCard, veryLongMinor), true, 'tiny wording tweak on very long card stays suppressed')
    assert.equal(renderMod.isMinorImpressionEdit(veryLongCard, veryLongNewParagraph), false, 'brand-new paragraph on very long card must re-inject')
    assert.equal(renderMod.isMinorImpressionEdit(veryLongCard, veryLongReplacedFact), false, 'substantive fact replacement on very long card must re-inject')
  })

  it('clears stale impressionTexts on cold restart when a newer digest in the same window has no matching parsed block', async () => {
    const session = makeSession(SessionId('s-stale-imp-text'))
    const v1 = [
      '平时爱喝浅烘手冲咖啡，尤其偏爱埃塞俄比亚日晒豆；周末习惯早起去河边慢跑五公里再顺路逛独立书店，喜欢翻设计画册和建筑杂志。',
      '最近在整理书房照明和桌面收纳，倾向暖白光与原木色调，平时用降噪耳机听爵士和环境音乐。',
    ].join('')
    const v1Minor = v1.replace('尤其偏爱埃塞俄比亚日晒豆；', '挺喜欢埃塞俄比亚日晒豆，')
    // Turn 1 wrote v1 with matching body & digest; Turn 2 wrote a newer digest whose body did not match extractRenderedImpressions.
    const { createHash } = await import('node:crypto')
    const digest = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `（当前对话：小光（微信，私聊））\n你心里对大家的大致印象（具体细节记不清就用 kin_recall 查）：\n【小光】\n${v1}` }],
      source: {
        kind: 'kin-context',
        form: 'snapshot',
        sections: [{ name: 'kin-context', text: '' }],
        impressions: { 'person:person_a': digest(v1) },
        here: true,
      },
    }), APPEND)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '（摘要占位）' }],
      source: {
        kind: 'kin-context',
        form: 'snapshot',
        sections: [{ name: 'kin-context', text: '' }],
        impressions: { 'person:person_a': digest('completely_different_v2_card') },
      },
    }), APPEND)

    const listeners = new Map()
    presetMod.apply({
      kin: {
        mind: {
          async call(action) {
            if (action === 'memory-context') {
              return {
                rendered_text: JSON.stringify({
                  id: 'person-impressions',
                  source_ids: ['src_v3'],
                  text: JSON.stringify({
                    version: 1,
                    people: [{ person_id: 'person:person_a', revision: 3, rendered: v1Minor, source_ids: ['src_v3'], record_ids: [] }],
                  }),
                }),
              }
            }
            if (action === 'private-notes') return { notes: [] }
            if (action === 'ingest') return { source_id: 'src_u' }
            return {}
          },
        },
        persona: () => 'STATIC',
        nameOf,
        dimensions: () => ({}),
        channelOf: () => 'wechat',
        scopeOf: () => ({ channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' }),
        recorded: () => 0,
        markRecorded: () => {},
        replying: () => {},
        nudge: () => {},
        timeline: { begin() {}, mark() {}, rest() {} },
        seen: () => 0,
        restsOf: () => new Set(),
        forget: async () => {},
        erased: new Map(),
        summaries: new Map(),
        replyTargets: new Map(),
        lastSources: new Map(),
        stepNotes: new Map(),
      },
      systemPrompt: { variable: () => () => {}, section: () => () => {}, getSectionOrder: () => 100 },
      tools: { register() {} },
      effect: (fn) => { fn(); return () => {} },
      plugin: () => {},
      get: () => undefined,
      logger: () => ({ warn() {} }),
      on: (ev, fn) => {
        const list = listeners.get(ev) ?? []
        list.push(fn)
        listeners.set(ev, list)
        return () => {}
      },
    })

    const dec = await listeners.get('agent/pre-step')[0](
      { agent: { session, model: { select() {} } }, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '聊咖啡' }] })] }),
    )
    const ctxMsg = dec.messages.find((m) => m.source?.kind === 'kin-context')
    assert.ok(ctxMsg?.content[0].text.includes('挺喜欢埃塞俄比亚日晒豆'), 'stale v1 text must be cleared when v2 digest has no matching body')
  })
})

describe('4. Preset-scoped filter hides host-global non-chat tools & CUA prompt from preset-kin only', () => {
  it('hides CUA, connectors, codex_subscription_preferences, and load_workspace_dependencies in preset-kin while preserving codex_image_generate and other presets', async () => {
    const rootCtx = new Context()
    rootCtx.provide('sessionProjections', { register: () => Promise.resolve({ stateOf: () => undefined }) })
    rootCtx.provide('agents', {})
    rootCtx.provide('kin', {
      mind: { call: async () => ({}) },
      persona: () => 'KIN_PERSONA',
      nameOf,
      dimensions: () => ({}),
      channelOf: () => 'app',
      scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
      recorded: () => 0,
      markRecorded: () => {},
      replying: () => {},
      nudge: () => {},
      timeline: { begin() {}, mark() {}, rest() {} },
      seen: () => 0,
      restsOf: () => new Set(),
      forget: async () => {},
      erased: new Map(),
      summaries: new Map(),
      replyTargets: new Map(),
      lastSources: new Map(),
      stepNotes: new Map(),
    })
    const sp = rootCtx.plugin(SystemPrompt)
    const ts = rootCtx.plugin(ToolsService)
    await Promise.all([sp.inertia, ts.inertia])

    try {
      const globalRoot = new NativeToolRegistry()
      rootCtx.tools.setRoot(globalRoot)

      const makeTool = (toolName) => defineTool({
        name: toolName,
        description: toolName,
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        execute: async () => 'ok',
      })
      const experimental = ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close',
        'terminal_list', 'user_terminal_list', 'user_terminal_read', 'enter_worktree', 'exit_worktree']
      assert.equal(presetMod.KIN_REPLY_ENVELOPE_ORDER, 9900)
      for (const name of experimental) assert.ok(presetMod.HIDDEN_HOST_TOOLS.has(name))
      for (const toolName of [
        ...experimental,
        'chatgpt_connectors_search',
        'chatgpt_connectors_describe',
        'chatgpt_connectors_call',
        'codex_subscription_preferences',
        'load_workspace_dependencies',
        'codex_image_generate',
        'web_search',
      ]) {
        rootCtx.tools.register(makeTool(toolName))
      }

      const kinPresetKey = Symbol('preset:kin')
      const standardPresetKey = Symbol('preset:standard')
      const kinAgentKey = Symbol('agent:kin')
      const standardAgentKey = Symbol('agent:standard')

      const kinPreset = createScope(rootCtx, kinPresetKey)
      const standardPreset = createScope(rootCtx, standardPresetKey)
      // Mount kin/src/preset.ts through Cordis DI inside kinPreset (omitting sibling child plugins irrelevant here).
      const kinMount = kinPreset.ctx.plugin({
        name: 'kin-preset-test-mount',
        inject: presetMod.inject,
        apply(scopedCtx) {
          const proxy = new Proxy(scopedCtx, {
            get(target, prop, receiver) {
              if (prop === 'plugin') return () => {}
              const value = Reflect.get(target, prop, receiver)
              return typeof value === 'function' ? value.bind(target) : value
            },
          })
          presetMod.apply(proxy)
        },
      })
      await kinMount.inertia

      const kinAgent = createScope(rootCtx, kinAgentKey, { parent: kinPresetKey })
      const standardAgent = createScope(rootCtx, standardAgentKey, { parent: standardPresetKey })

      // Simulate dsh-cua injecting cua_run_code + computer-use:dsh-cua onto BOTH agent scopes!
      for (const agentScope of [kinAgent, standardAgent]) {
        const cuaMount = agentScope.ctx.plugin({
          name: 'cua-test-mount',
          inject: ['tools', 'systemPrompt'],
          apply(c) {
            c.tools.register(makeTool('cua_run_code'))
            c.systemPrompt.section({
              name: 'computer-use:dsh-cua',
              order: c.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),
              text: 'CUA_GUIDANCE_16KB',
            })
          },
        })
        await cuaMount.inertia
      }

      const kinToolNames = new Set(rootCtx.tools.getAll(kinAgentKey).map((t) => t.name))
      for (const hidden of presetMod.HIDDEN_HOST_TOOLS) {
        assert.equal(kinToolNames.has(hidden), false, `preset-kin must hide ${hidden}`)
        assert.equal(rootCtx.tools.get(hidden, kinAgentKey), undefined, `preset-kin tools.get(${hidden}) must return undefined`)
      }
      assert.equal(kinToolNames.has('codex_image_generate'), true, 'preset-kin must keep codex_image_generate')
      assert.equal(kinToolNames.has('web_search'), true, 'preset-kin must keep web_search')
      assert.equal(kinToolNames.has('kin_recall'), true, 'preset-kin must keep its own kin_* tools')

      const standardToolNames = new Set(rootCtx.tools.getAll(standardAgentKey).map((t) => t.name))
      for (const kept of [
        'cua_run_code',
        ...experimental,
        'chatgpt_connectors_search',
        'codex_subscription_preferences',
        'load_workspace_dependencies',
        'codex_image_generate',
      ]) {
        assert.equal(standardToolNames.has(kept), true, `standard preset must still see ${kept}`)
      }

      const kinPrompt = await rootCtx.systemPrompt.assemble({ scope: kinAgentKey })
      assert.equal(kinPrompt.sections.some((s) => s.name === 'computer-use:dsh-cua'), false, 'preset-kin must strip computer-use:dsh-cua section')
      assert.equal(kinPrompt.sections.some((s) => s.name === 'kin-presence'), true, 'preset-kin must keep kin-presence section')

      const standardPrompt = await rootCtx.systemPrompt.assemble({ scope: standardAgentKey })
      assert.equal(standardPrompt.sections.some((s) => s.name === 'computer-use:dsh-cua'), true, 'standard preset must keep computer-use:dsh-cua section')
    } finally {
      await rootCtx.fiber.dispose()
    }
  })
})
