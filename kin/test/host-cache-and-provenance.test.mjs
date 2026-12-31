import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  ToolCallId,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  projectToolUpdates,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), '.test-host-cache-prov-'))
const outDir = join(tempRoot, 'dist')
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')

let modelsMod
let bridgeMod
let indexMod
let replyContextMod
let talkPresetMod
let mcpBridgesPresetMod
let presetMod
let renderMod
let sensitiveRefsMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/bridge.ts'),
      join(kinRoot, 'src/index.ts'),
      join(kinRoot, 'src/reply-context.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
      join(kinRoot, 'src/mcp-bridges/preset.ts'),
      join(kinRoot, 'src/preset.ts'),
      join(kinRoot, 'src/render.ts'),
      join(kinRoot, 'src/sensitive-refs.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  bridgeMod = await import(pathToFileURL(join(outDir, 'bridge.js')).href)
  indexMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  replyContextMod = await import(pathToFileURL(join(outDir, 'reply-context.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
  mcpBridgesPresetMod = await import(pathToFileURL(join(outDir, 'mcp-bridges/preset.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
  sensitiveRefsMod = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

async function postBridge(url, key, body) {
  const res = await fetch(`${url}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

describe('1. KinModel.resolveModel() toolUpdate & systemPromptUpdate intersection and double-projection safety', () => {
  it('propagates conservative capability intersection across routes and omits when any route is weaker or unresolved', async () => {
    const makeModel = (routeInfos) => new modelsMod.KinModel(
      {
        llm: {
          async resolveModelInfo(provider, model) {
            const entry = routeInfos[`${provider}/${model}`]
            if (entry instanceof Error) throw entry
            return entry
          },
        },
      },
      () => Object.keys(routeInfos).map((key) => {
        const [provider, model] = key.split('/')
        return { provider, model }
      }),
    )

    // All routes support in-history -> exposes both in-history capabilities
    const allInHistory = makeModel({
      'p1/m1': { provider: 'p1', id: 'm1', name: 'm1', inputModalities: ['text', 'image'], systemPromptUpdate: 'in-history', toolUpdate: 'in-history', context: { contextWindow: 200_000 } },
      'p2/m2': { provider: 'p2', id: 'm2', name: 'm2', inputModalities: ['text', 'image'], systemPromptUpdate: 'in-history', toolUpdate: 'in-history', context: { contextWindow: 128_000 } },
    })
    const infoAll = await allInHistory.resolveModel('kin', 'chat')
    assert.equal(infoAll.systemPromptUpdate, 'in-history')
    assert.equal(infoAll.toolUpdate, 'in-history')
    assert.equal(infoAll.context.contextWindow, 128_000)

    // Mixed in-history + addition-only -> conservative addition-only
    const mixedTools = makeModel({
      'p1/m1': { provider: 'p1', id: 'm1', name: 'm1', systemPromptUpdate: 'in-history', toolUpdate: 'in-history' },
      'p2/m2': { provider: 'p2', id: 'm2', name: 'm2', systemPromptUpdate: 'in-history', toolUpdate: 'addition-only' },
    })
    const infoMixed = await mixedTools.resolveModel('kin', 'task')
    assert.equal(infoMixed.systemPromptUpdate, 'in-history')
    assert.equal(infoMixed.toolUpdate, 'addition-only')

    // One route lacks toolUpdate or fails resolution -> conservatively omitted
    const weaker = makeModel({
      'p1/m1': { provider: 'p1', id: 'm1', name: 'm1', systemPromptUpdate: 'in-history', toolUpdate: 'in-history' },
      'p2/m2': { provider: 'p2', id: 'm2', name: 'm2' },
    })
    const infoWeaker = await weaker.resolveModel('kin', 'chat')
    assert.equal(infoWeaker.systemPromptUpdate, undefined)
    assert.equal(infoWeaker.toolUpdate, undefined)

    const partialError = makeModel({
      'p1/m1': { provider: 'p1', id: 'm1', name: 'm1', systemPromptUpdate: 'in-history', toolUpdate: 'in-history' },
      'p2/m2': new Error('unreachable'),
    })
    const infoPartial = await partialError.resolveModel('kin', 'chat')
    assert.equal(infoPartial.systemPromptUpdate, undefined)
    assert.equal(infoPartial.toolUpdate, undefined)
  })

  it('syncToolHistory prevents double-projection from stripping developer tool updates after addition-only rebase', () => {
    const baseTool = { name: 'base_tool', description: 'base', parameters: { type: 'object', properties: {} } }
    const tempTool = { name: 'temp_tool', description: 'temp', parameters: { type: 'object', properties: {} } }
    const lateTool = { name: 'late_tool', description: 'late', parameters: { type: 'object', properties: {} } }
    const devAddTemp = createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'temp_tool' }] })
    const devRemoveTemp = createDeveloperMessage({ content: [{ type: 'tool-removal', toolName: 'temp_tool' }] })
    const devAddLate = createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'late_tool' }] })
    const u1 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] })
    const u2 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] })
    const origMessages = [u1, devAddTemp, devRemoveTemp, devAddLate, u2]
    const origHistory = {
      tools: [baseTool],
      updates: [
        { messageId: devAddTemp.id, additions: [tempTool] },
        { messageId: devRemoveTemp.id, additions: [] },
        { messageId: devAddLate.id, additions: [lateTool] },
      ],
    }

    // Outer projection in addition-only mode rebases away devAddTemp + devRemoveTemp and leaves devAddLate
    const outer = projectToolUpdates(origMessages, [baseTool, lateTool], 'addition-only', origHistory)
    assert.ok(outer.messages.some((m) => m.role === 'developer' && m.id === devAddLate.id))
    assert.ok(outer.tools.some((t) => t.name === 'late_tool' && t.deferLoading === true))

    // Without syncToolHistory, an inner projection with stale origHistory would strip devAddLate!
    const brokenInner = projectToolUpdates(outer.messages, outer.tools, 'in-history', origHistory)
    assert.equal(brokenInner.messages.some((m) => m.role === 'developer'), false)

    // With syncToolHistory, inner projection preserves devAddLate and deferLoading idempotently!
    const synced = modelsMod.syncToolHistory(outer.messages, outer.tools, origHistory)
    const fixedInner = projectToolUpdates(outer.messages, outer.tools, 'in-history', synced)
    assert.ok(fixedInner.messages.some((m) => m.role === 'developer' && m.id === devAddLate.id))
    assert.ok(fixedInner.tools.some((t) => t.name === 'late_tool' && t.deferLoading === true))
    assert.ok(!fixedInner.tools.some((t) => t.name === 'temp_tool'))
  })
})

describe('2. bridge.ts Anthropic system block arrays with cache_control', () => {
  it('preserves static cached prefix separately from uncached trailing blocks while staying string-compatible for DSH adapters', async () => {
    const captured = []
    const bridge = bridgeMod.startBridge({
      llm: {
        async *stream(opts) {
          captured.push(opts)
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    }, () => {})
    try {
      const url = await bridge.url
      // 1. Plain string system prompt stays unchanged
      const r1 = await postBridge(url, bridge.key, {
        model: 'task',
        system: 'plain system prompt',
        messages: [{ role: 'user', content: 'hello' }],
      })
      assert.equal(r1.status, 200)
      assert.equal(captured[0].system, 'plain system prompt')
      assert.equal(captured[0].messages.length, 1)

      // 2. Single cached block stays clean string (pi-ai wraps systemPrompt with ephemeral cache_control; DeepSeek takes string)
      const r2 = await postBridge(url, bridge.key, {
        model: 'task',
        system: [{ type: 'text', text: 'STATIC_APPRAISAL_SYSTEM', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'payload', cache_control: { type: 'ephemeral' } }] }],
      })
      assert.equal(r2.status, 200)
      assert.equal(captured[1].system, 'STATIC_APPRAISAL_SYSTEM')
      assert.equal(typeof captured[1].system, 'string')
      assert.equal(captured[1].messages.length, 1)

      // 3. Cached static prefix + uncached trailing dynamic block keeps `options.system` purely static
      //    and moves uncached suffix into an in-history system message after the user turn!
      const r3 = await postBridge(url, bridge.key, {
        model: 'task',
        system: [
          { type: 'text', text: 'STATIC_PART_1' },
          { type: 'text', text: 'STATIC_PART_2', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'DYNAMIC_TURN_GUIDANCE' },
        ],
        messages: [{ role: 'user', content: 'stimulus body' }],
      })
      assert.equal(r3.status, 200)
      assert.equal(captured[2].system, 'STATIC_PART_1\nSTATIC_PART_2')
      assert.equal(captured[2].messages.length, 2)
      assert.equal(captured[2].messages[0].role, 'user')
      assert.equal(captured[2].messages[1].role, 'system')
      assert.equal(captured[2].messages[1].content[0].text, 'DYNAMIC_TURN_GUIDANCE')
    } finally {
      bridge.close()
    }
  })
})

describe('3. chat-tool provenance stripping, erasure wiring, and stable tool discovery', () => {
  it('strips bulky provenance arrays from chat-tool JSON, preserves readable scalar fields, and registers rests via linkMessage', async () => {
    const bulkSources = Array.from({ length: 4100 }, (_, i) => `src_bulk_${i}`)
    const samplePayload = {
      plans: [
        {
          id: 'plan_1',
          title: 'Synthetic watercolor series',
          source_id: 'src_plan_direct',
          evidence_ids: ['mem_keep_1'],
          source_ids: bulkSources,
          record_ids: ['rec_1', 'rec_2'],
          evaluated_sources: [{ source_id: 'src_eval_obj_1', record_id: 'mem_eval_obj_1' }, 'src_eval_1'],
          input_source_ids: ['src_in_1'],
          shown_sources: [{ source_id: 'src_shown_obj_1', record_id: 'mem_shown_obj_1' }, 'src_shown_1'],
          runtime_source_ids: ['src_rt_1'],
          at: '2026-12-01T08:00:00Z',
        },
      ],
      embedded_json: JSON.stringify({
        summary: 'nested summary',
        source_ids: ['src_nested_1', 'src_nested_2'],
      }),
    }
    // Verify multi-line pretty-printed JSON AND object-array evaluated_sources/shown_sources are stripped and harvested!
    const { text: stripped, rests } = talkPresetMod.stripChatToolProvenance(JSON.stringify(samplePayload, null, 2))
    const parsed = JSON.parse(stripped)
    assert.equal(parsed.plans[0].id, 'plan_1')
    assert.equal(parsed.plans[0].source_id, 'src_plan_direct')
    assert.deepEqual(parsed.plans[0].evidence_ids, ['mem_keep_1'])
    for (const forbidden of ['source_ids', 'record_ids', 'evaluated_sources', 'input_source_ids', 'shown_sources', 'runtime_source_ids']) {
      assert.equal(forbidden in parsed.plans[0], false, `${forbidden} must be stripped from model-visible JSON`)
    }
    const nested = JSON.parse(parsed.embedded_json)
    assert.equal(nested.summary, 'nested summary')
    assert.equal('source_ids' in nested, false)
    assert.ok(stripped.length < 500, 'model-visible result must be compact instead of carrying 4,100 source_ids')
    assert.ok(rests.includes('src_bulk_0') && rests.includes('src_bulk_4099'))
    assert.ok(rests.includes('src_plan_direct') && rests.includes('mem_keep_1'))
    assert.ok(rests.includes('rec_1') && rests.includes('src_eval_1') && rests.includes('src_eval_obj_1') && rests.includes('mem_eval_obj_1'))
    assert.ok(rests.includes('src_in_1') && rests.includes('src_shown_1') && rests.includes('src_shown_obj_1') && rests.includes('mem_shown_obj_1'))
    assert.ok(rests.includes('src_rt_1') && rests.includes('src_nested_1'))

    // End-to-end through talk/preset.ts execute + KinModel erasure check
    const dir = mkdtempSync(join(tempRoot, 'chat-tool-erasure-'))
    const refs = new sensitiveRefsMod.SensitiveRefStore(dir)
    const model = new modelsMod.KinModel({ llm: {} }, () => [], refs)
    const index = indexMod.sourceIndex({
      model,
      mind: { call: async () => ({ deleted: [] }) },
      load: () => [],
      save() {},
      sensitiveRefs: refs,
    }, () => ({ sources: [], inputs: [] }))
    const registered = new Map()
    await talkPresetMod.apply({
      kin: {
        mind: {
          async call(action) {
            assert.equal(action, 'chat-tool')
            return { content: [{ type: 'text', text: JSON.stringify(samplePayload) }] }
          },
        },
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        lastSources: new Map(),
        replyTargets: new Map(),
        linkMessage: index.linkMessage,
      },
      kinTalk: {
        tools: Promise.resolve([{
          name: 'read_autonomous_plans',
          description: 'read plans',
          inputSchema: { type: 'object', properties: {} },
        }]),
        hold() {},
        readPersona: () => '',
        savePersona: async () => {},
      },
      tools: { register: (def) => registered.set(def.name, def) },
      logger: () => ({ warn() {} }),
      on: () => () => {},
    })
    const callId = ToolCallId('tc_plans_1')
    const out = await registered.get('read_autonomous_plans').execute({}, { callId, agent: { session: { id: 's-1' } } })
    const outText = out.content[0].text
    assert.ok(!outText.includes('src_bulk_0'), 'stripped source_ids must not appear in tool result text')
    assert.ok(outText.includes('at_local'), 'localTimes stamping must still apply')
    assert.ok(model.messageLinks.get(callId)?.rests?.includes('src_bulk_4099'))

    // Deleting any stripped provenance source erases the tool call!
    await index.forgot(['src_bulk_4099'])
    assert.equal(model.erased.has(callId), true)
    const toolMsg = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: outText }] })
    assert.ok(model.messageSources(toolMsg).includes('src_bulk_4099'))
  })

  it('caches mcp-bridges discovery with TTL and skips redundant pre-step discoverAll() calls', async () => {
    let discoverCalls = 0
    const listeners = new Map()
    let registry
    await mcpBridgesPresetMod.apply({
      kinMcpBridges: {
        listConfigs: () => [{ id: 'demo', enabled: true }],
        discoverAll: async () => {
          discoverCalls++
          return [{
            bridge: { id: 'demo' },
            revision: 1,
            tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
          }]
        },
        isCurrent: (_id, rev) => rev === 1,
        onReload: () => () => {},
        callTool: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
      },
      tools: { include(value) { registry = value; return () => {} } },
      on: (ev, fn) => { listeners.set(ev, fn); return () => {} },
      effect: () => {},
      logger: () => ({ warn() {} }),
    })
    assert.equal(discoverCalls, 1)
    assert.equal(registry.getAll().length, 1)

    const preStep = listeners.get('agent/pre-step')
    await preStep({ step: 1 }, () => ({ kind: 'enter', messages: [] }))
    await preStep({ step: 2 }, () => ({ kind: 'enter', messages: [] }))
    await preStep({ step: 3 }, () => ({ kind: 'enter', messages: [] }))
    assert.equal(discoverCalls, 1, 'warm pre-step calls within TTL must not re-run discoverAll()')
  })
})

describe('4. DAG-based message-sources.json & replyNoteContext prevent O(N^2) blowup with 100% erasure', () => {
  it('keeps per-message rests O(1) across 40 turns, writes compact JSON, and preserves multi-hop derived erasure', async () => {
    const dir = mkdtempSync(join(tempRoot, 'dag-sources-'))
    const refs = new sensitiveRefsMod.SensitiveRefStore(dir)
    const savedRaw = new Map()
    const model = new modelsMod.KinModel(
      {
        llm: {
          async *stream() {
            yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ private_note: 'step note', action: 'send', bubbles: [{ text: 'reply' }] }) } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
          resolveModelInfo: async () => ({ provider: 'p', id: 'm', name: 'm' }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
        },
      },
      () => [{ provider: 'p', model: 'm' }],
      refs,
    )
    const savedNotes = []
    const mind = {
      async call(action, args) {
        if (action === 'private-note-save') {
          savedNotes.push(args)
          return { state: 'saved' }
        }
        if (action === 'deleted-sources') {
          return { deleted: args.source_ids.filter((id) => id === 'mem_turn_0') }
        }
        return {}
      },
    }
    model.ctx.kin = { scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }), mind }
    const index = indexMod.sourceIndex({
      model,
      mind,
      load: () => [],
      save: (name, value) => savedRaw.set(name, JSON.stringify(value)),
      sensitiveRefs: refs,
    }, () => ({ sources: [], inputs: [] }))

    const sessionId = SessionId('s-dag-40')
    const session = makeSession(sessionId)
    const history = []
    const assistantIds = []

    for (let turn = 0; turn < 40; turn++) {
      const ctxMsg = createUserMessage({
        content: [{ type: 'text', text: `recall ${turn}` }],
        source: { kind: 'kin-context', form: 'snapshot', sections: [{ name: 'kin-context', text: `recall ${turn}` }], rests: [`mem_turn_${turn}`] },
      })
      const userMsg = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `msg ${turn}` }],
      })
      history.push(ctxMsg, userMsg)
      const target = { id: `note:${sessionId}:${turn + 1}:1`, sessionId }
      model.replyTargets.set(sessionId, target)
      for await (const _chunk of model.stream({ provider: 'kin', model: 'chat', sessionId, messages: [...history] })) {}
      const assistant = createAssistantMessage({
        source: { provider: 'kin', model: 'chat' },
        content: [{ type: 'text', text: `reply ${turn}` }],
      })
      assistantIds.push(assistant.id)
      const obs = `${sessionId}:obs_${turn}`
      index.linkMessage(assistant.id, {
        observation: obs,
        rests: [...new Set([...(target.directSourceIds ?? target.sourceIds ?? []), ...(target.inputId ? [target.inputId] : [])])],
      })
      // Simulate Core's SourceGraph.resolve returning 200 historical ancestors on private-notes read!
      session.append('step/start', { turn: turn + 1, step: 1 })
      session.append('assistant/message', { turn: turn + 1, step: 1, message: assistant }, { surfaceOp: 'append' })
      const noteCtx = await replyContextMod.replyNoteContext(
        session,
        async (id) => ({
          notes: [{
            id,
            at: new Date().toISOString(),
            text: 'step note',
            evidence_ids: [userMsg.id],
            source_ids: Array.from({ length: 200 }, (_, i) => `core_expanded_${i}`),
          }],
        }),
        () => true,
        refs,
        (id) => Boolean(model.messageLinks.get(id)?.rests),
      )
      assert.ok(noteCtx)
      assert.ok((noteCtx.source.rests?.length ?? 0) <= 3, 'replyNoteContext must reference direct step assistant parent instead of 200 Core-expanded IDs')
      history.push(assistant, noteCtx)
    }

    // Verify O(1) bounded rests per turn in Host message-sources.json (no O(N^2) blowup!)
    const lastRests = model.messageLinks.get(assistantIds.at(-1)).rests
    assert.ok(lastRests.length <= 8, `expected O(1) direct rests on turn 40, got ${lastRests.length}`)

    // Verify Core boundary (`private-note-save`) still retains earlier-turn Core mem_/src_ dependencies
    // so Core Engine.delete(mem_turn_0) deletes turn-40's private note without Host's message-sources.json,
    // while Core's 200-ID SourceGraph expansion from replyNoteContext was NOT re-injected!
    assert.ok(savedNotes.at(-1).source_ids.includes('mem_turn_0'), 'Core private-note-save must preserve earlier-turn Core mem_turn_0 for Core-side erasure')
    assert.ok(!savedNotes.at(-1).source_ids.includes('core_expanded_0'), 'Core SourceGraph expansion from replyNoteContext must not snowball into later notes')

    // Verify directDependencies() never prunes ancestors behind an assistant id that is not in `dependencies`
    const missingAssistant = createAssistantMessage({ source: { provider: 'kin', model: 'chat' }, content: [{ type: 'text', text: 'x' }] })
    model.messageLinks.set(missingAssistant.id, { rests: ['src_uncovered'] })
    const kept = model.directDependencies([missingAssistant], new Set(['src_uncovered']))
    assert.deepEqual(kept, ['src_uncovered'], 'must not prune ancestor when covering assistant id is absent from dependencies')

    // Verify checkSources walks DAG ancestors back to turn 0 and forgot() erases ALL 40 derived replies!
    const deleted = await index.verify([assistantIds.at(-1)])
    assert.ok(deleted.includes('mem_turn_0'), 'checkSources must walk DAG rests back to mem_turn_0')
    for (const id of assistantIds) {
      assert.equal(model.erased.has(id), true, `assistant ${id} must be transitively erased when mem_turn_0 is deleted`)
    }
  })
})

describe('5. SensitiveRefStore cache, O(M) subset, and delta-normalized sensitive-creation-index.json', () => {
  it('stores delta file entries on disk, stays fast with 3,000 sources, preserves narrow per-artifact provenance and legacy reads', () => {
    const dir = mkdtempSync(join(tempRoot, 'sensitive-delta-'))
    const ws = join(dir, 'work-a')
    mkdirSync(ws, { recursive: true })
    const bigSources = Array.from({ length: 3000 }, (_, i) => `src_s_${i}`)
    const refs = new sensitiveRefsMod.SensitiveRefStore(dir)
    const t0 = performance.now()
    refs.registerCreationDir(ws, bigSources, 'run-1')
    for (let i = 0; i < 20; i++) {
      const name = `panel_${i}.png`
      const absPath = join(ws, name)
      writeFileSync(absPath, `img-${i}`)
      refs.registerCreationFile(ws, { relativePath: name, absPath, sourceIds: bigSources })
    }
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 3000, `3000 sources x 20 files should run in O(M), took ${elapsedMs.toFixed(1)}ms`)

    // Inspect raw disk JSON: files inherit dir sources instead of repeating 3000 IDs 20 times!
    const indexPath = join(dir, 'swarm-state', 'sensitive-creation-index.json')
    const rawText = readFileSync(indexPath, 'utf8')
    assert.ok(rawText.length < 120_000, `normalized index should be compact (<120 KB), got ${rawText.length} bytes`)
    const rawJson = JSON.parse(rawText)
    assert.equal(rawJson[0].files['panel_0.png'].inheritsDirSources, true)
    assert.equal('sourceIds' in rawJson[0].files['panel_0.png'], false)

    // Reopen from disk -> listCreationEntries() & creationSources() return full hydrated 3,000 sourceIds!
    const reopened = new sensitiveRefsMod.SensitiveRefStore(dir)
    const [entry] = reopened.listCreationEntries()
    assert.equal(entry.files['panel_0.png'].sourceIds.length, 3000)
    assert.equal(reopened.creationSources(join(ws, 'panel_0.png')).length, 3000)

    // Narrow per-artifact provenance still purges selectively!
    const wsNarrow = join(dir, 'work-narrow')
    mkdirSync(wsNarrow, { recursive: true })
    const fA = join(wsNarrow, 'a.txt')
    const fB = join(wsNarrow, 'b.txt')
    writeFileSync(fA, 'alpha')
    writeFileSync(fB, 'beta')
    reopened.registerCreationDir(wsNarrow, ['src_A', 'src_B'], 'run-2')
    reopened.registerCreationFile(wsNarrow, { relativePath: 'a.txt', absPath: fA, sourceIds: ['src_A'] })
    reopened.registerCreationFile(wsNarrow, { relativePath: 'b.txt', absPath: fB, sourceIds: ['src_B'] })
    const reloadedNarrow = new sensitiveRefsMod.SensitiveRefStore(dir)
    reloadedNarrow.purgeBySources(['src_A'])
    assert.equal(existsSync(fA), false, 'narrow file A must be deleted')
    assert.equal(existsSync(fB), true, 'independent narrow file B must survive')

    // Backward-compatible reader still loads legacy full `sourceIds` entries
    const legacyDir = mkdtempSync(join(tempRoot, 'sensitive-legacy-'))
    const legacyWs = join(legacyDir, 'legacy-ws')
    mkdirSync(legacyWs, { recursive: true })
    const legacyFile = join(legacyWs, 'old.txt')
    writeFileSync(legacyFile, 'legacy')
    mkdirSync(join(legacyDir, 'swarm-state'), { recursive: true })
    writeFileSync(join(legacyDir, 'swarm-state', 'sensitive-creation-index.json'), JSON.stringify([{
      dirPath: legacyWs,
      dirSourceIds: ['src_legacy_1'],
      sensitive: true,
      files: {
        'old.txt': { relativePath: 'old.txt', absPath: legacyFile, sourceIds: ['src_legacy_1'] },
      },
    }]))
    const legacyStore = new sensitiveRefsMod.SensitiveRefStore(legacyDir)
    assert.deepEqual(legacyStore.creationSources(legacyFile), ['src_legacy_1'])
    legacyStore.purgeBySources(['src_legacy_1'])
    assert.equal(existsSync(legacyFile), false)
  })
})

describe('6. Emergent memory query sanitization, days/asked/omitted dedup, and episode-window memory dedup', () => {
  it('buildRecallQuery strips attachment stubs and local paths while preserving real captions', () => {
    const s = makeSession(SessionId('s-recall-sanitize'))
    s.append('turn/start', { turn: 1 })
    s.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '[图片] /tmp/media/previous-shot.png' }],
    }), { surfaceOp: 'append' })
    s.append('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '周末一起去公园野餐吧' }] },
    }, { surfaceOp: 'append' })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.append('turn/start', { turn: 2 })
    const agent = { session: s }

    // Pure image/voice/file stubs return empty query (no Desktop PNG false recall!)
    assert.equal(presetMod.buildRecallQuery(agent, [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '[图片] /var/data/inbox/1-image.jpg' }] }),
    ]), '')
    assert.equal(presetMod.buildRecallQuery(agent, [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '小光：[语音] /tmp/audio/clip.ogg' }] }),
    ]), '')
    assert.equal(presetMod.buildRecallQuery(agent, [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '[文件：notes.pdf] /tmp/files/notes.pdf' }] }),
    ]), '')
    assert.equal(presetMod.sanitizeRecallText('看看 https://example.invalid/a/b/c 怎么样'), '看看 https://example.invalid/a/b/c 怎么样')

    // Caption + attachment keeps caption, drops path, and prior snippets also strip image paths
    const captionQuery = presetMod.buildRecallQuery(agent, [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '[图片] /tmp/media/cat.jpg\n你看这只橘猫可爱吗' }] }),
    ])
    assert.ok(captionQuery.includes('你看这只橘猫可爱吗'))
    assert.ok(captionQuery.includes('周末一起去公园野餐吧'))
    assert.ok(!captionQuery.includes('/tmp/media/'))
    assert.ok(!captionQuery.includes('previous-shot.png'))
  })

  it('deduplicates days, asked, omittedRecall, and adjacent same-episode memories across turns and cold restarts', async () => {
    const nameOf = (id) => ({ 'person:person_a': '小光', 'agent:kin': '你' }[id] ?? id)
    const session = makeSession(SessionId('s-days-asked-episode'))

    let calDays = '（这几天是：出差周，到 12 月 10 日。）'
    let waitUntil = '明天上午'
    let answer = {
      moment: '此刻的状态：\n精力 80/100。',
      rendered_text: JSON.stringify({
        id: 'mem_ep_1',
        revision: 1,
        text: '小猫又霸占枕头睡觉了',
        facts: { sources: [{ source_id: 'src_ep_1', source_at: '2026-12-05T14:41:10Z', speaker_person_id: 'person:person_a', recipient_person_id: 'person:person_a' }] },
      }),
      omitted_ids: ['mem_omit_1', 'mem_omit_2'],
    }

    const mount = () => {
      const listeners = new Map()
      const fakeCtx = {
        kin: {
          mind: {
            async call(action) {
              if (action === 'memory-context') return answer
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
        get: (name) => {
          if (name === 'kinCalendar') return { current: () => calDays }
          if (name === 'kinContact') return { askedToWait: () => waitUntil }
          return undefined
        },
        logger: () => ({ warn() {} }),
        on: (ev, fn) => {
          const list = listeners.get(ev) ?? []
          list.push(fn)
          listeners.set(ev, list)
          return () => {}
        },
      }
      presetMod.apply(fakeCtx)
      const preStep = listeners.get('agent/pre-step')[0]
      const onEvent = listeners.get('session/event')[0]
      const agent = { session, model: { select() {} } }
      return async (text) => {
        const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
        const dec = await preStep(
          { agent, step: 1, signal: new AbortController().signal },
          async () => ({ kind: 'continue', messages: [msg] }),
        )
        const ctxMsg = dec.messages.find((m) => m.source?.kind === 'kin-context')
        for (const m of dec.messages) {
          session.append('user/message', m, { surfaceOp: 'append' })
          onEvent(session, session.eventAt(Number(session.seq) - 1))
        }
        return ctxMsg
      }
    }

    const run1 = mount()
    const ctx1 = await run1('猫呢？')
    assert.ok(ctx1)
    assert.ok(ctx1.content[0].text.includes('出差周'))
    assert.ok(ctx1.content[0].text.includes('先别打扰，到 明天上午'))
    assert.ok(ctx1.content[0].text.includes('小猫又霸占枕头睡觉了'))
    assert.ok(ctx1.content[0].text.includes('还有 2 条相关记忆未展开'))

    // Turn 2: SAME days/asked/omitted_ids + adjacent 1-minute bubble from the SAME episode -> ZERO redundant kin-context!
    answer = {
      moment: '此刻的状态：\n精力 79/100。',
      rendered_text: JSON.stringify({
        id: 'mem_ep_2',
        revision: 1,
        text: '它把毯子也踩乱了',
        facts: { sources: [{ source_id: 'src_ep_2', source_at: '2026-12-05T14:42:05Z', speaker_person_id: 'agent:kin', recipient_person_id: 'person:person_a' }] },
      }),
      omitted_ids: ['mem_omit_1', 'mem_omit_2'],
    }
    const ctx2 = await run1('还在睡吗？')
    assert.equal(ctx2, undefined, 'unchanged days/asked/omitted_ids and adjacent same-episode bubble must not emit a redundant kin-context block')

    // Cold restart hydrates days/asked/omittedIds/memoryKeys -> still 0 redundant emission!
    const run2 = mount()
    const ctx3 = await run2('真的还在睡？')
    assert.equal(ctx3, undefined, 'cold restart must hydrate days, asked, omittedIds, and episode memoryKeys')

    // Updated calendar days + new omitted_id + memory from a distinct time DO emit!
    calDays = '（这几天是：休假周，到 12 月 15 日。）'
    answer = {
      ...answer,
      rendered_text: JSON.stringify({
        id: 'mem_later',
        revision: 1,
        text: '上次约好周末去爬山',
        facts: { sources: [{ source_id: 'src_later', source_at: '2026-12-06T09:00:00Z', speaker_person_id: 'person:person_a', recipient_person_id: 'person:person_a' }] },
      }),
      omitted_ids: ['mem_omit_1', 'mem_omit_3'],
    }
    const ctx4 = await run2('这周有什么安排？')
    assert.ok(ctx4)
    assert.ok(ctx4.content[0].text.includes('休假周'))
    assert.ok(!ctx4.content[0].text.includes('先别打扰'))
    assert.ok(ctx4.content[0].text.includes('上次约好周末去爬山'))
    assert.ok(ctx4.content[0].text.includes('还有 1 条相关记忆未展开'))
  })
})

describe('7. cordis.patch.yml swarm presets mount tool-result-pruner and trim dead coding plugins', () => {
  it('mounts tool-result-pruner on both swarm presets and removes unused coding harness plugins from kin-swarm-master', () => {
    const raw = readFileSync(join(kinRoot, 'cordis.patch.yml'), 'utf8')
    const doc = parseYaml(raw, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s) => s }] })
    const insert = doc[0].insert

    const findPlugin = (plugins, name) => {
      for (const p of plugins) {
        if (p.name === name) return p
        if (Array.isArray(p.config)) {
          const nested = findPlugin(p.config, name)
          if (nested) return nested
        }
      }
      return undefined
    }

    for (const presetId of ['preset-kin-swarm-master', 'preset-kin-swarm-isolated']) {
      const preset = insert.find((item) => item.id === presetId)
      assert.ok(preset, `missing ${presetId}`)
      const compaction = preset.config.plugins.find((p) => p.id === 'compaction')
      assert.equal(compaction?.isolate?.toolResultPruner, true, `${presetId} compaction group must isolate toolResultPruner`)
      const basic = findPlugin(preset.config.plugins, 'dsh-kin/compaction').config
      assert.equal(basic.retainTail, true)
      assert.equal(basic.retainTokens, 20000)
      assert.equal(basic.maxSummaryOmissions, 0)
      assert.equal(basic.summarizationProvider, '')
      assert.equal(basic.summarizationModel, '')
      for (const name of ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow'])
        assert.equal(findPlugin(preset.config.plugins, name), undefined)
      const pruner = findPlugin(preset.config.plugins, '@deepseek-ai/dsh-compaction-tool-result-pruner')
      assert.ok(pruner, `${presetId} must mount @deepseek-ai/dsh-compaction-tool-result-pruner`)
      assert.equal(pruner.config.thresholdChars, 8192)
    }

    const master = insert.find((item) => item.id === 'preset-kin-swarm-master')
    const persona = master.config.plugins.find((p) => p.id === 'persona')
    assert.match(persona.config.prefix, /蜂群总指挥/)
    for (const removed of [
      '@deepseek-ai/dsh-tool-cordis',
      '@deepseek-ai/dsh-plugin-manager/tools',
      '@deepseek-ai/dsh-tool-schedule',
      '@deepseek-ai/dsh-tool-goal',
      '@deepseek-ai/dsh-plan-mode',
      '@deepseek-ai/dsh-tool-ask-user',
      '@deepseek-ai/dsh-workflow-ptc',
      '@deepseek-ai/dsh-tool-workflow',
    ]) {
      assert.equal(findPlugin(master.config.plugins, removed), undefined, `preset-kin-swarm-master must not mount ${removed}`)
    }
    const delegation = master.config.plugins.find((p) => p.id === 'delegation')
    assert.equal(delegation.config.some((p) => p.id === 'tool-subagent-fork'), false)
    assert.equal(delegation.config.some((p) => p.id === 'tool-subagent'), true)
  })
})
