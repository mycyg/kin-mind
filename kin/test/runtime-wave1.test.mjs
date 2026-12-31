import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { ManualCompactionError, compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  ToolCallId, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-wave1-'))
const outDir = join(tempRoot, 'dist')

let bridgeMod
let compactionMod
let healthMod
let indexMod
let mindMod
let modelHistoryMod
let modelsMod
let talkIndexMod
let talkPresetMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/bridge.ts'),
      join(kinRoot, 'src/compaction.ts'),
      join(kinRoot, 'src/health/index.ts'),
      join(kinRoot, 'src/index.ts'),
      join(kinRoot, 'src/mind.ts'),
      join(kinRoot, 'src/model-history.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/talk/index.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  bridgeMod = await import(pathToFileURL(join(outDir, 'bridge.js')).href)
  compactionMod = await import(pathToFileURL(join(outDir, 'compaction.js')).href)
  healthMod = await import(pathToFileURL(join(outDir, 'health/index.js')).href)
  indexMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  mindMod = await import(pathToFileURL(join(outDir, 'mind.js')).href)
  modelHistoryMod = await import(pathToFileURL(join(outDir, 'model-history.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  talkIndexMod = await import(pathToFileURL(join(outDir, 'talk/index.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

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

function makeCompactionHarness({
  summarizeText = VALID_CHECKPOINT,
  withPruner = true,
  kinService,
  onUpstreamStream,
} = {}) {
  const ctx = new Context()
  const meter = new TokenMeter(ctx)
  const pruner = withPruner ? new ToolResultPruner(ctx, { thresholdChars: 200, headChars: 60, tailChars: 40 }) : undefined
  const upstreamCalls = []
  const model = new modelsMod.KinModel(
    {
      llm: {
        async *stream(options) {
          upstreamCalls.push(options)
          if (onUpstreamStream) {
            yield* onUpstreamStream(options)
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: summarizeText }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: summarizeText } }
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
    sessions: { flush: async () => {} },
    ...(pruner ? { toolResultPruner: pruner } : {}),
    ...(kinService ? { kin: kinService } : {}),
  }
  const mockCtx = {
    ...ctx,
    llm: services.llm,
    tokenMeter: meter,
    sessions: services.sessions,
    sessionProjections: { register: () => Promise.resolve({ read: () => undefined }) },
    get: (name) => services[name],
    on: () => () => {},
    effect: () => () => {},
    waterfall: (_event, _payload, fallback) => fallback(),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine = new compactionMod.default(mockCtx, {
    auto: false,
    summarizationProvider: 'kin',
    summarizationModel: 'task',
    maxTokens: 4096,
  })
  return { engine, model, meter, pruner, upstreamCalls }
}

const APPEND = { surfaceOp: 'append' }

describe('P0-2: compaction erasure sync & context-overflow safety', () => {
  it('compactNow syncs erased memories via forget() before summarizing and keeps the clean checkpoint valid', async () => {
    const erased = new Map()
    const summaries = new Map()
    let forgetCalls = 0
    const session = makeSession(SessionId('s-erasure'))
    const secretText = 'SYNTHETIC_ERASED_MEMORY_PAYLOAD_DO_NOT_LEAK'
    session.append('system/message', { message: createSystemMessage('sys') }, APPEND)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello '.repeat(250) }] }), APPEND)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: secretText + ' '.repeat(100) + 'detail '.repeat(250) }],
      source: { kind: 'kin-context', form: 'snapshot', sections: [{ name: 'kin-context', text: secretText }], rests: ['mem_erased_1'] },
    }), APPEND)
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'reply '.repeat(250) }], source: { provider: 'kin', model: 'chat' } }),
    }, APPEND)
    session.append('step/end', { turn: 1, step: 1, reason: 'completed' })
    session.append('turn/end', { turn: 1, reason: 'completed' })

    let modelRef
    const kinService = {
      erased,
      async forget(s) {
        forgetCalls++
        // Simulate Core reporting mem_erased_1 deleted while session was idle.
        const at = Date.now()
        erased.set('mem_erased_1', at)
        modelRef.erased.set('mem_erased_1', at)
        // Record existing summaries as index.ts restsOf() does.
        assert.equal(s.id, session.id)
      },
    }

    const { engine, model, upstreamCalls } = makeCompactionHarness({ kinService })
    modelRef = model

    const agent = {
      session,
      status: 'idle',
      options: { provider: 'kin', model: 'chat' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    }

    const result = await engine.compactNow(agent, new AbortController().signal)
    assert.ok(result, 'compactNow should produce a checkpoint')
    assert.equal(forgetCalls, 1, 'forget() must run before idle/manual compaction')
    assert.equal(upstreamCalls.length, 1)

    // Verify the erased recall was redacted before reaching the external kin/task provider.
    const serializedRequest = JSON.stringify(upstreamCalls[0].messages)
    assert.ok(!serializedRequest.includes(secretText), 'erased memory text must NEVER be transmitted to kin/task')
    assert.match(serializedRequest, /已经撤下/)

    // Verify compaction/start timestamp is strictly after erasedAt, so the new checkpoint is NOT invalidated.
    const startEvent = session.eventAt(result.startSeq)
    const startMs = new Date(startEvent.time).getTime()
    assert.ok(startMs > erased.get('mem_erased_1'), `compaction/start (${startMs}) must be strictly after erasedAt (${erased.get('mem_erased_1')})`)

    // Register the new summary just as index.ts restsOf() does, then stream a follow-up turn.
    summaries.set(result.compactionId, { at: startMs, rests: new Set(['mem_erased_1']) })
    model.summaries.set(result.compactionId, { at: startMs, rests: new Set(['mem_erased_1']) })
    const checkpointNode = session.surface.nodes
      .map((seq) => session.eventAt(seq))
      .find((event) => event?.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpointNode, 'checkpoint node must exist on surface')

    upstreamCalls.length = 0
    for await (const _chunk of model.stream({
      provider: 'kin',
      model: 'task',
      messages: [checkpointNode.data, createUserMessage({ content: [{ type: 'text', text: 'next turn' }] })],
    })) { /* drain */ }
    const followUpSerialized = JSON.stringify(upstreamCalls[0].messages)
    assert.match(followUpSerialized, /聊到日常安排/, 'freshly built redacted checkpoint must stay valid on next turn')
    assert.doesNotMatch(followUpSerialized, /前面对话的摘要，其中有后来被删掉的内容/)
  })

  it('compactNow fails closed if forget() cannot verify deleted memories', async () => {
    const session = makeSession(SessionId('s-fail-closed'))
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'data '.repeat(250) }] }), APPEND)
    const { engine, upstreamCalls } = makeCompactionHarness({
      kinService: {
        erased: new Map(),
        async forget() { throw new Error('core pipe unavailable') },
      },
    })
    const agent = {
      session,
      status: 'idle',
      options: { provider: 'kin', model: 'chat' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    }
    await assert.rejects(
      () => engine.compactNow(agent, new AbortController().signal),
      (err) => err instanceof ManualCompactionError && err.code === 'summary' && /cannot verify deleted memories/.test(err.message),
    )
    assert.equal(upstreamCalls.length, 0, 'summarizer must not be invoked when deletion check fails')
  })

  it('compactIfNeeded(context-overflow) prunes oversized current-turn tool results and skips re-summarizing a small prior checkpoint', async () => {
    const session = makeSession(SessionId('s-overflow-prune'))
    session.append('system/message', { message: createSystemMessage('sys') }, APPEND)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: VALID_CHECKPOINT }],
      source: compactCheckpointSource(CompactionId('prev-cp')),
    }), APPEND)
    // Current turn with a huge tool result that pruning shrinks dramatically.
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'inspect log' }] }), APPEND)
    const callId = ToolCallId('call_big_1')
    session.append('step/start', { turn: 2, step: 1 })
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'read_doc', arguments: '{}' }],
        source: { provider: 'kin', model: 'chat' },
      }),
    }, APPEND)
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'X'.repeat(5000) }] }),
    }, APPEND)

    const { engine, upstreamCalls } = makeCompactionHarness({ withPruner: true })
    const genBefore = session.surface.replaceGeneration
    const agent = { session, status: 'running', options: { provider: 'kin', model: 'chat' } }

    const res = await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
    assert.equal(res, null, 'should skip re-summarizing already-small prior checkpoint when pruning succeeded')
    assert.ok(session.surface.replaceGeneration > genBefore, 'toolResultPruner must advance replaceGeneration so overflow handler retries')
    assert.equal(upstreamCalls.length, 0, 'no redundant summarizer LLM call should be issued')
  })

  it('compactIfNeeded(context-overflow) backs off unbalanced mid-tool boundary and keeps pruned earlier tool results contiguous', async () => {
    const session = makeSession(SessionId('s-overflow-balanced'))
    session.append('system/message', { message: createSystemMessage('sys') }, APPEND)
    // Earlier Turn 1: balanced user + tool exchange (with a large tool result that will be pruned) + an unbalanced trailing tool-call before Turn 2.
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn one discussion details '.repeat(1200) }] }), APPEND)
    const call1 = ToolCallId('call_t1')
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: call1, name: 'fetch_note', arguments: '{}' }],
        source: { provider: 'kin', model: 'chat' },
      }),
    }, APPEND)
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: call1, isError: false, content: [{ type: 'text', text: 'earlier result '.repeat(800) }] }),
    }, APPEND)
    session.append('step/end', { turn: 1, step: 1, reason: 'tool-calls' })
    session.append('step/start', { turn: 1, step: 2 })
    session.append('assistant/message', {
      turn: 1,
      step: 2,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'wrapped up earlier work summary '.repeat(1200) }],
        source: { provider: 'kin', model: 'chat' },
      }),
    }, APPEND)
    session.append('step/end', { turn: 1, step: 2, reason: 'completed' })
    // Simulate a dangling tool call right before turn/start whose tool result lands after turn/start.
    const callStraddle = ToolCallId('call_straddle')
    session.append('step/start', { turn: 1, step: 3 })
    session.append('assistant/message', {
      turn: 1,
      step: 3,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callStraddle, name: 'pending_tool', arguments: '{}' }],
        source: { provider: 'kin', model: 'chat' },
      }),
    }, APPEND)
    session.append('turn/start', { turn: 2 })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: callStraddle, isError: false, content: [{ type: 'text', text: 'ok' }] }),
    }, APPEND)
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'current turn input' }] }), APPEND)

    const { engine, upstreamCalls } = makeCompactionHarness({ withPruner: true })
    const agent = { session, status: 'running', options: { provider: 'kin', model: 'chat' } }

    // Previously this threw "compactRegion: end seq ... is not a balanced boundary".
    // Also, pruning call_t1 replaces its seq with a newer seq > turnStart; earliestOriginSeq keeps it in `older`.
    const res = await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
    assert.ok(res, 'should compact the backed-off balanced older prefix instead of throwing')
    assert.equal(upstreamCalls.length, 1)
    // Verify call_straddle (unbalanced) and current turn input remained intact on the surface.
    const remainingText = session.surface.nodes.map((seq) => JSON.stringify(session.eventAt(seq))).join('\n')
    assert.match(remainingText, /call_straddle/)
    assert.match(remainingText, /current turn input/)
  })
})

describe('P0-9: IPC bridge replayState & thinking-signature preservation', () => {
  async function postBridge(url, key, body) {
    const res = await fetch(`${url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
    })
    return { status: res.status, json: await res.json() }
  }

  it('preserves DeepSeek replayState, kinRoute, and native tool-call blocks across turn-2 appraisal tool loops', async () => {
    const capturedRequests = []
    let turn = 0
    const kinModel = new modelsMod.KinModel(
      {
        llm: {
          async *stream(options) {
            capturedRequests.push(options)
            turn++
            if (turn === 1) {
              // Turn 1: DeepSeek emits reasoning + empty text + tool-call with deepseek-messages v1 replayState.
              yield { type: 'block-start', index: 0, blockType: 'reasoning' }
              yield { type: 'reasoning-delta', index: 0, text: 'Need to inspect recent note first.' }
              yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Need to inspect recent note first.' } }
              yield { type: 'block-start', index: 1, blockType: 'text' }
              yield { type: 'block-end', index: 1, block: { type: 'text', text: '' } }
              yield { type: 'block-start', index: 2, blockType: 'tool-call' }
              yield { type: 'block-end', index: 2, block: { type: 'tool-call', id: ToolCallId('call_ds_1'), name: 'read_memory', arguments: '{"id":"mem_42"}' } }
              yield {
                type: 'finish',
                reason: { kind: 'tool-calls' },
                replayState: {
                  response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-reasoner' },
                  blocks: [
                    { type: 'reasoning', signature: 'ds-real-sig-abc' },
                    { type: 'text' },
                    { type: 'tool-call' },
                  ],
                },
              }
              return
            }
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: 'done' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
          resolveModelInfo: async () => ({ provider: 'deepseek-api', id: 'deepseek-reasoner', name: 'ds' }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
        },
      },
      () => [{ provider: 'deepseek-api', model: 'deepseek-reasoner', effort: 'high' }],
    )
    const bridge = bridgeMod.startBridge({ llm: { stream: (opts) => kinModel.stream(opts) } }, () => {})
    try {
      const url = await bridge.url
      // Turn 1
      const r1 = await postBridge(url, bridge.key, {
        model: 'task',
        messages: [{ role: 'user', content: 'run appraisal' }],
        tools: [{ name: 'read_memory', description: 'read', input_schema: { type: 'object' } }],
      })
      assert.equal(r1.status, 200)
      const thinking1 = r1.json.content.find((b) => b.type === 'thinking')
      assert.equal(thinking1.signature, 'ds-real-sig-abc', 'real DeepSeek thinking signature must be preserved in Anthropic response')

      // Turn 2: Core sends assistant content verbatim + tool_result.
      const r2 = await postBridge(url, bridge.key, {
        model: 'task',
        messages: [
          { role: 'user', content: 'run appraisal' },
          { role: 'assistant', content: r1.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_ds_1', content: '{"ok":true}' }] },
        ],
        tools: [{ name: 'read_memory', description: 'read', input_schema: { type: 'object' } }],
      })
      assert.equal(r2.status, 200)
      assert.equal(capturedRequests.length, 2)

      const turn2Msgs = capturedRequests[1].messages
      const serializedTurn2 = JSON.stringify(turn2Msgs)
      assert.doesNotMatch(serializedTurn2, /Historical tool execution record/, 'DeepSeek own turn-1 tool call must NOT be rewritten as foreign history')

      const assistantMsg = turn2Msgs.find((m) => m.role === 'assistant')
      assert.ok(assistantMsg, 'assistant turn must remain present')
      assert.equal(assistantMsg.source.provider, 'deepseek-api')
      assert.equal(assistantMsg.source.model, 'deepseek-reasoner')
      assert.deepEqual(assistantMsg.content.map((b) => b.type), ['reasoning', 'tool-call'])
      assert.equal(assistantMsg.source.replayState.blocks.length, assistantMsg.content.length, 'empty text block must be pruned from stored replayState.blocks so adapter validation stays aligned')
      assert.equal(assistantMsg.source.replayState.blocks[0].signature, 'ds-real-sig-abc')
      assert.deepEqual(assistantMsg.source.replayState.response.kinRoute, { provider: 'deepseek-api', model: 'deepseek-reasoner' })
      assert.ok(turn2Msgs.some((m) => m.role === 'tool' && m.toolCallId === 'call_ds_1'), 'native tool result message must remain intact')
    } finally {
      bridge.close()
    }
  })

  it('preserves unsigned DeepSeek reasoning via opaque token and no-thinking tool calls via tool_use ids', async () => {
    const capturedRequests = []
    let turn = 0
    const kinModel = new modelsMod.KinModel(
      {
        llm: {
          async *stream(options) {
            capturedRequests.push(options)
            turn++
            if (turn === 1) {
              // Unsigned reasoning + tool_use
              yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'unsigned thought' } }
              yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('call_u1'), name: 'read_a', arguments: '{}' } }
              yield {
                type: 'finish',
                reason: { kind: 'tool-calls' },
                replayState: {
                  response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-reasoner' },
                  blocks: [{ type: 'reasoning' }, { type: 'tool-call' }],
                },
              }
              return
            }
            if (turn === 2) {
              // Tool_use ONLY (no thinking block at all)
              yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('call_u2'), name: 'read_b', arguments: '{}' } }
              yield {
                type: 'finish',
                reason: { kind: 'tool-calls' },
                replayState: {
                  response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-reasoner' },
                  blocks: [{ type: 'tool-call' }],
                },
              }
              return
            }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'final' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
          resolveModelInfo: async () => ({ provider: 'deepseek-api', id: 'deepseek-reasoner', name: 'ds' }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
        },
      },
      () => [{ provider: 'deepseek-api', model: 'deepseek-reasoner', effort: 'high' }],
    )
    const bridge = bridgeMod.startBridge({ llm: { stream: (opts) => kinModel.stream(opts) } }, () => {})
    try {
      const url = await bridge.url
      const r1 = await postBridge(url, bridge.key, { model: 'task', messages: [{ role: 'user', content: 'start' }] })
      assert.equal(r1.status, 200)
      assert.match(r1.json.content[0].signature, /^kin_replay:/, 'unsigned thinking should carry opaque replay token')

      const r2 = await postBridge(url, bridge.key, {
        model: 'task',
        messages: [
          { role: 'user', content: 'start' },
          { role: 'assistant', content: r1.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_u1', content: 'res1' }] },
        ],
      })
      assert.equal(r2.status, 200)

      const r3 = await postBridge(url, bridge.key, {
        model: 'task',
        messages: [
          { role: 'user', content: 'start' },
          { role: 'assistant', content: r1.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_u1', content: 'res1' }] },
          { role: 'assistant', content: r2.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_u2', content: 'res2' }] },
        ],
      })
      assert.equal(r3.status, 200)

      const turn3Msgs = capturedRequests[2].messages
      assert.doesNotMatch(JSON.stringify(turn3Msgs), /Historical tool execution record/)
      const assistants = turn3Msgs.filter((m) => m.role === 'assistant')
      assert.equal(assistants.length, 2)
      assert.equal(assistants[0].source.provider, 'deepseek-api')
      assert.equal(assistants[0].source.replayState.blocks[0].signature, undefined, 'must not fabricate a wire signature for originally unsigned DeepSeek reasoning')
      assert.equal(assistants[1].source.provider, 'deepseek-api')
      assert.deepEqual(assistants[1].content.map((b) => b.type), ['tool-call'])
    } finally {
      bridge.close()
    }
  })

  it('retains real Claude/Anthropic pi-ai thinking signatures and still treats cross-route Claude turns as foreign on DeepSeek', async () => {
    const capturedRequests = []
    let activeRoutes = [{ provider: 'claude-relay', model: 'claude-opus-4-6' }]
    let turn = 0
    const kinModel = new modelsMod.KinModel(
      {
        llm: {
          async *stream(options) {
            capturedRequests.push(options)
            turn++
            if (turn === 1) {
              yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'claude reasoning' } }
              yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('toolu_claude_1'), name: 'read_memory', arguments: '{}' } }
              yield {
                type: 'finish',
                reason: { kind: 'tool-calls' },
                replayState: {
                  response: {
                    kind: 'pi-ai',
                    version: 2,
                    api: 'anthropic-messages',
                    provider: 'anthropic',
                    model: 'claude-opus-4-6',
                    stopReason: 'toolUse',
                    prefixDigest: 'digest-1',
                  },
                  blocks: [
                    { type: 'reasoning', thinkingSignature: 'EqoB_REAL_CLAUDE_SIGNATURE' },
                    { type: 'tool-call' },
                  ],
                },
              }
              return
            }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
          resolveModelInfo: async () => ({ provider: 'anthropic', id: 'claude-opus-4-6', name: 'claude' }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
        },
      },
      () => activeRoutes,
    )
    const bridge = bridgeMod.startBridge({ llm: { stream: (opts) => kinModel.stream(opts) } }, () => {})
    try {
      const url = await bridge.url
      const r1 = await postBridge(url, bridge.key, { model: 'task', messages: [{ role: 'user', content: 'q' }] })
      assert.equal(r1.status, 200)
      assert.equal(r1.json.content[0].signature, 'EqoB_REAL_CLAUDE_SIGNATURE', 'Claude real signature must replace empty string')

      // Turn 2 on same Claude route: preserves pi-ai provider='anthropic' and thinkingSignature.
      const r2 = await postBridge(url, bridge.key, {
        model: 'task',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: r1.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_claude_1', content: 'v' }] },
        ],
      })
      assert.equal(r2.status, 200)
      const claudeTurn2Assistant = capturedRequests[1].messages.find((m) => m.role === 'assistant')
      assert.equal(claudeTurn2Assistant.source.provider, 'anthropic')
      assert.equal(claudeTurn2Assistant.source.model, 'claude-opus-4-6')
      assert.equal(claudeTurn2Assistant.source.replayState.blocks[0].thinkingSignature, 'EqoB_REAL_CLAUDE_SIGNATURE')

      // Now switch active route to DeepSeek (fallback) and replay the same Claude turn-1 exchange:
      // DeepSeek MUST still project the genuinely foreign Claude tool call into a historical record.
      activeRoutes = [{ provider: 'deepseek-api', model: 'deepseek-reasoner', effort: 'high' }]
      const r3 = await postBridge(url, bridge.key, {
        model: 'task',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: r1.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_claude_1', content: 'v' }] },
        ],
      })
      assert.equal(r3.status, 200)
      assert.match(JSON.stringify(capturedRequests[2].messages), /Historical tool execution record/)
    } finally {
      bridge.close()
    }
  })

  it('ReplayCache enforces max-entries eviction and TTL expiry', () => {
    let clock = 1000
    const cache = new bridgeMod.ReplayCache(2, 500, () => clock)
    const sample = { replayState: { response: {}, blocks: [] }, source: { provider: 'p', model: 'm' }, blockTypes: [] }
    cache.set('k1', sample)
    cache.set('k2', sample)
    cache.set('k3', sample)
    assert.equal(cache.size, 2)
    assert.equal(cache.get('k1'), undefined, 'oldest entry should be evicted')
    assert.ok(cache.get('k2'))
    assert.ok(cache.get('k3'))

    clock += 600
    assert.equal(cache.get('k2'), undefined, 'expired entry should not be returned')
    assert.equal(cache.get('k3'), undefined)
    assert.equal(cache.size, 0)
  })
})

describe('P0-10: resident IPC pipe timeout escalation & spawn error safety', () => {
  it('immediately rejects queued callers on timeout, escalates SIGTERM->SIGKILL on hung child, and recovers on next call', async () => {
    let spawnCount = 0
    const spawnedChildren = []
    const pipe = new mindMod.ResidentPipe(
      () => {
        spawnCount++
        // The first worker acknowledges startup, then hangs even after its input closes.
        const script = spawnCount === 1
          ? `process.on('SIGTERM', () => {});
             setInterval(() => {}, 60_000);
             require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
               console.log(JSON.stringify({ id: JSON.parse(line).id, ok: true, result: 'ready' }));
             });`
          : `const rl = require('node:readline').createInterface({ input: process.stdin }); rl.on('line', (l) => { const m = JSON.parse(l); process.stdout.write(JSON.stringify({ id: m.id, ok: true, result: { echoed: m.action } }) + '\\n'); });`
        const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] })
        spawnedChildren.push(child)
        return child
      },
      () => {},
      150, // short SIGKILL grace window for fast deterministic test
    )

    try {
      // Start the timeout after the signal handler is installed, even on slow runners.
      assert.equal(await pipe.call('ready', {}, 5000), 'ready')
      const started = Date.now()
      const first = pipe.call('slow-op', {}, 80)
      const second = pipe.call('queued-op-1', {}, 45_000)
      const third = pipe.call('queued-op-2', {}, 45_000)

      const results = await Promise.allSettled([first, second, third])
      const elapsed = Date.now() - started
      assert.equal(results[0].status, 'rejected')
      assert.match(results[0].reason.message, /timeout/)
      assert.equal(results[1].status, 'rejected', 'queued caller 1 must reject immediately instead of hanging')
      assert.match(results[1].reason.message, /worker timed out/)
      assert.equal(results[2].status, 'rejected', 'queued caller 2 must reject immediately instead of hanging')
      assert.ok(elapsed < 2000, `queued callers rejected promptly (${elapsed}ms)`)

      // Wait for the SIGTERM-ignoring child to be killed via SIGKILL escalation.
      const stuckChild = spawnedChildren[0]
      await new Promise((resolveExit, rejectExit) => {
        if (stuckChild.exitCode !== null || stuckChild.signalCode !== null) return resolveExit()
        const guard = setTimeout(() => rejectExit(new Error('stuck child was not SIGKILLed')), 3000)
        stuckChild.once('exit', () => { clearTimeout(guard); resolveExit() })
      })
      assert.equal(stuckChild.signalCode, 'SIGKILL', 'hung child ignoring SIGTERM must be escalated to SIGKILL')

      // Next call spawns a fresh worker and succeeds.
      const fresh = await pipe.call('ping', {}, 5000)
      assert.deepEqual(fresh, { echoed: 'ping' })
      assert.equal(spawnCount, 2)
    } finally {
      pipe.stop()
    }
  })

  it('Mind.run() and Mind.keepWorker() handle ENOENT spawn errors cleanly without crashing or leaking timers/workers', async () => {
    const dataDir = mkdtempSync(join(tempRoot, 'mind-enoent-'))
    const logs = []
    const mind = new mindMod.Mind({
      python: join(dataDir, 'does-not-exist-python'),
      coreSource: dataDir,
      dataDir,
      pace: 1,
      log: (msg) => logs.push(msg),
    })

    try {
      // Mind.run() should reject cleanly, clear its 180s timer, and delete the child from workers.
      await assert.rejects(
        () => mind.run('review', {}, 180_000),
        (err) => err instanceof mindMod.MindError && /cannot start/.test(err.message),
      )

      // Mind.keepWorker() should NOT throw an uncaught EventEmitter 'error' event on ENOENT.
      mind.keepWorker()
      await new Promise((resolveWait) => setTimeout(resolveWait, 150))
      assert.ok(logs.some((line) => line.includes('cannot start memory worker')), 'spawn error should be logged cleanly')
      assert.ok(mind.memoryWorker.ends.length >= 1, 'spawn failure should be recorded in memoryWorker.ends')
      assert.equal(mind.memoryWorker.pid, undefined)
    } finally {
      mind.close()
    }
  })
})

describe('P0-11: retryable startup, health route exemption, retryable tools & corrupt JSON recovery', () => {
  it('createRetryable retries after failure, deduplicates concurrent calls, and caches success', async () => {
    let attempts = 0
    const errors = []
    const ensure = indexMod.createRetryable(async () => {
      attempts++
      await new Promise((r) => setTimeout(r, 15))
      if (attempts === 1) throw new Error('transient core boot error')
    }, (err) => errors.push(err.message))

    // First attempt fails (concurrent callers share the same failing attempt).
    const [a1, a2] = await Promise.allSettled([ensure(), ensure()])
    assert.equal(a1.status, 'rejected')
    assert.equal(a2.status, 'rejected')
    assert.equal(attempts, 1)
    assert.deepEqual(errors, ['transient core boot error'])

    // Second attempt retries cleanly and concurrent callers share the in-flight retry.
    const [b1, b2] = await Promise.all([ensure(), ensure()])
    assert.equal(b1, undefined)
    assert.equal(b2, undefined)
    assert.equal(attempts, 2)

    // Subsequent calls return immediately without re-running init.
    await ensure()
    assert.equal(attempts, 2)
  })

  it('keeps /api/kin/health and /api/kin/health/freeze reachable when ready fails while gated routes retry ready', async () => {
    const routes = new Map()
    let bootAttempts = 0
    let shouldFailBoot = true
    const ensureReady = indexMod.createRetryable(async () => {
      bootAttempts++
      if (shouldFailBoot) throw new Error('core starting')
    })

    const dataDir = mkdtempSync(join(tempRoot, 'health-boot-'))
    const heartbeat = {
      frozen: false,
      beats: {},
      rounds: new Map(),
      lastMinute: undefined,
      freeze(on) { this.frozen = on },
    }
    const host = {
      ctx: {
        logger: () => ({ info() {}, warn() {}, error() {} }),
        effect: () => () => {},
        get: () => undefined,
      },
      config: { dataDir, pace: 1 },
      mind: { memoryWorker: { ends: [] }, call: async () => ({}) },
      heartbeat,
      model: { last: {} },
      get ready() { return ensureReady() },
      replying: () => false,
      timeline: { list: () => [] },
      route(path, handlers, options) {
        routes.set(path, { handlers, options })
      },
      body: async (req) => req.json(),
      file: (name) => join(dataDir, name),
      load: (name, empty) => indexMod.loadJsonFile(join(dataDir, name), empty),
      save: (name, value) => writeFileSync(join(dataDir, name), JSON.stringify(value)),
      log: () => {},
      ms: (d) => d,
    }
    healthMod.health(host)
    // Register a normal gated route using the same ready-gate pattern as index.ts.
    host.route('/api/kin/home', { GET: async () => ({ ok: true }) })

    const READY_EXEMPT = new Set(['/api/kin/health', '/api/kin/health/freeze'])
    async function dispatch(path, method = 'GET', body) {
      const entry = routes.get(path)
      try {
        if (!entry.options?.allowBeforeReady && !READY_EXEMPT.has(path)) await host.ready
        const req = new Request(`http://localhost${path}`, {
          method,
          ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
        })
        const res = await entry.handlers[method](req)
        return { status: 200, body: res }
      } catch (error) {
        return { status: 500, body: { error: error.message } }
      }
    }

    // Wait for health module's initial background ready check to settle before measuring route invocations.
    await new Promise((r) => setTimeout(r, 10))
    const attemptsBeforeRoutes = bootAttempts

    // While boot is failing: /api/kin/health and /api/kin/health/freeze MUST succeed without calling ready!
    const h1 = await dispatch('/api/kin/health', 'GET')
    assert.equal(h1.status, 200)
    assert.equal(h1.body.frozen, null)
    assert.equal(bootAttempts, attemptsBeforeRoutes, 'health GET must not block on ready')

    const f1 = await dispatch('/api/kin/health/freeze', 'POST', { frozen: true })
    assert.equal(f1.status, 200)
    assert.ok(f1.body.frozen?.since, 'freeze POST must work even when startup failed')
    assert.equal(heartbeat.frozen, true)
    assert.equal(bootAttempts, attemptsBeforeRoutes, 'freeze POST must not block on ready')

    // Gated route fails while boot fails, then succeeds once boot recovers!
    const homeFail = await dispatch('/api/kin/home', 'GET')
    assert.equal(homeFail.status, 500)
    assert.equal(bootAttempts, attemptsBeforeRoutes + 1)

    shouldFailBoot = false
    const homeOk = await dispatch('/api/kin/home', 'GET')
    assert.equal(homeOk.status, 200)
    assert.deepEqual(homeOk.body, { ok: true })
    assert.equal(bootAttempts, attemptsBeforeRoutes + 2, 'gated route must retry ready cleanly after prior failure')
  })

  it('createToolsLoader retries after transient failures/empty results and talk/preset registers tools upon recovery', async () => {
    let clock = 10_000
    let calls = 0
    const logs = []
    const sampleTools = [{ name: 'manage_desire', description: 'manage', inputSchema: { type: 'object', properties: {} } }]
    const loadTools = talkIndexMod.createToolsLoader(
      async () => {
        calls++
        if (calls === 1) throw new Error('core restarting')
        if (calls === 2) return []
        return sampleTools
      },
      (msg) => logs.push(msg),
      5_000,
      () => clock,
    )

    // Failure 1 -> returns [], does NOT permanently cache empty list.
    assert.deepEqual(await loadTools(), [])
    assert.equal(calls, 1)
    assert.equal(logs.length, 1)

    // Within backoff window -> returns [] without hammering Core.
    clock += 1_000
    assert.deepEqual(await loadTools(), [])
    assert.equal(calls, 1)

    // Past backoff -> retries, gets empty [] -> still does NOT permanently cache [].
    clock += 5_000
    assert.deepEqual(await loadTools(), [])
    assert.equal(calls, 2)

    // Past backoff again -> succeeds with non-empty tools and caches them permanently.
    clock += 5_000
    assert.deepEqual(await loadTools(), sampleTools)
    assert.equal(calls, 3)
    assert.deepEqual(await loadTools(), sampleTools)
    assert.equal(calls, 3, 'successful non-empty tool list should be cached')

    // Also verify talk/preset.ts retries registering Core tools on agent/pre-step when initial mount saw [].
    let presetToolsAttempt = 0
    const registered = []
    let preStepHandler
    const presetCtx = {
      kin: {
        mind: { call: async () => ({ content: [] }) },
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        lastSources: new Map(),
        replyTargets: new Map(),
      },
      kinTalk: {
        get tools() {
          presetToolsAttempt++
          return Promise.resolve(presetToolsAttempt === 1 ? [] : sampleTools)
        },
        hold() {},
        readPersona: () => '',
        savePersona: async () => {},
      },
      tools: { register: (def) => registered.push(def.name) },
      logger: () => ({ warn() {} }),
      on: (event, handler) => {
        if (event === 'agent/pre-step') preStepHandler = handler
        return () => {}
      },
    }
    await talkPresetMod.apply(presetCtx)
    assert.ok(!registered.includes('manage_desire'), 'initial failed fetch registers no Core tools')
    assert.ok(preStepHandler, 'talk/preset must register a pre-step retry hook')
    await preStepHandler({}, async () => ({ kind: 'continue', messages: [] }))
    assert.ok(registered.includes('manage_desire'), 'Core tools must register once kinTalk.tools recovers')
  })

  it('loadJsonFile recovers from corrupt non-empty JSON with a .corrupt.<ts> backup and handles empty files cleanly', () => {
    const dir = mkdtempSync(join(tempRoot, 'json-load-'))
    const errors = []

    // Missing file -> returns default silently.
    assert.deepEqual(indexMod.loadJsonFile(join(dir, 'missing.json'), { ok: true }, (m) => errors.push(m)), { ok: true })
    assert.equal(errors.length, 0)

    // Valid JSON -> parses normally.
    const validPath = join(dir, 'valid.json')
    writeFileSync(validPath, JSON.stringify({ count: 7 }))
    assert.deepEqual(indexMod.loadJsonFile(validPath, { count: 0 }, (m) => errors.push(m)), { count: 7 })
    assert.equal(errors.length, 0)

    // Non-empty corrupt JSON -> logs error, creates .corrupt.<ts> backup, returns fallback default.
    const corruptPath = join(dir, 'sessions.json')
    const rawCorrupt = '{"app": {"sessionId": "abc"'
    writeFileSync(corruptPath, rawCorrupt)
    assert.deepEqual(indexMod.loadJsonFile(corruptPath, {}, (m) => errors.push(m)), {})
    assert.equal(errors.length, 1)
    assert.match(errors[0], /corrupt JSON/)
    const backups = readdirSync(dir).filter((f) => f.startsWith('sessions.json.corrupt.'))
    assert.equal(backups.length, 1, 'should preserve one .corrupt.<ts> backup for non-empty corrupt JSON')
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), rawCorrupt)

    // Empty / whitespace-only file -> logs error, returns default, does NOT create backup.
    const emptyPath = join(dir, 'empty.json')
    writeFileSync(emptyPath, '   \n')
    assert.deepEqual(indexMod.loadJsonFile(emptyPath, ['fallback'], (m) => errors.push(m)), ['fallback'])
    assert.equal(errors.length, 2)
    assert.equal(readdirSync(dir).filter((f) => f.startsWith('empty.json.corrupt.')).length, 0)
  })
})
