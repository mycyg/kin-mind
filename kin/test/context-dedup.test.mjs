import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { build } from 'esbuild'
import { mkdtempSync, realpathSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), '.test-context-dedup-'))
const outDir = join(tempRoot, 'dist')
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')

let renderMod
let presetMod
let talkPresetMod
let talkIndexMod

let SensitiveRefStore
before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/sensitive-refs.ts'),
      join(kinRoot, 'src/render.ts'),
      join(kinRoot, 'src/preset.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
      join(kinRoot, 'src/talk/index.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  ;({ SensitiveRefStore } = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href))
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
  talkIndexMod = await import(pathToFileURL(join(outDir, 'talk/index.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

const nameOf = (id) => ({
  'person:person_a': '小光',
  'person:person_b': '小美',
  'agent:kin': 'Kin',
}[id] ?? id)

describe('render.ts: line-level delta deduplication for moment & standing', () => {
  it('diffMoment suppresses <10 numeric drifts, anchors cumulative drift, and emits only changed lines', () => {
    const turn1 = [
      '此刻的状态：',
      '精力 67/100。',
      '情绪：玩心正旺：多接梗、多逗一逗；挺开心：语气轻快，愿意分享开心的事。',
      '色色值 90/100。',
      '很想和小光亲热色色了：可以主动撩拨贴近、顺着气氛彻底放开主导，她没空或喊停再轻松收手。',
      '亲昵互动：大胆直球地撩拨与主导贴近。',
    ].join('\n')

    const d1 = renderMod.diffMoment(turn1, '')
    assert.equal(d1.emitted, turn1)
    assert.equal(d1.state, turn1)

    // Turn 2: energy drops 67 -> 66 (<10), intimacy 90 -> 94 (<10), everything else identical -> 0 chars!
    const turn2 = turn1.replace('精力 67/100。', '精力 66/100。').replace('色色值 90/100。', '色色值 94/100。')
    const d2 = renderMod.diffMoment(turn2, d1.state)
    assert.equal(d2.emitted, '')
    assert.ok(d2.state.includes('精力 67/100。'), 'must preserve anchor 67 so gradual drift accumulates')
    assert.ok(d2.state.includes('色色值 90/100。'), 'must preserve intimacy anchor 90')

    // Turn 3: mood changes while energy is 65 -> emits ONLY the changed 情绪 line!
    const turn3 = turn2
      .replace('精力 66/100。', '精力 65/100。')
      .replace(
        '情绪：玩心正旺：多接梗、多逗一逗；挺开心：语气轻快，愿意分享开心的事。',
        '情绪：有点委屈：回复短一点，可以带点小情绪或撒娇式抱怨。',
      )
    const d3 = renderMod.diffMoment(turn3, d2.state)
    assert.equal(d3.emitted, '此刻的状态：\n情绪：有点委屈：回复短一点，可以带点小情绪或撒娇式抱怨。')
    assert.ok(!d3.emitted.includes('精力'))
    assert.ok(!d3.emitted.includes('色色值'))
    assert.ok(!d3.emitted.includes('亲昵互动'))
    assert.ok(d3.state.includes('精力 67/100。'))

    // Turn 4: cumulative energy drift reaches 57 (|57 - 67| = 10 >= 10) -> emits ONLY energy line and updates anchor!
    const turn4 = turn3.replace('精力 65/100。', '精力 57/100。')
    const d4 = renderMod.diffMoment(turn4, d3.state)
    assert.equal(d4.emitted, '此刻的状态：\n精力 57/100。')
    assert.ok(d4.state.includes('精力 57/100。'))

    // Turn 5: energy tier flip (normal 42 -> low 38, delta only 4) must emit immediately!
    const lowTurn = turn4.replace('精力 57/100。', '精力很低（38/100），又困又累。')
    const d5 = renderMod.diffMoment(lowTurn, d4.state)
    assert.equal(d5.emitted, '此刻的状态：\n精力很低（38/100），又困又累。')
  })

  it('renderContext diffs standing by section, survives budget omissions, and omits un-emitted standing rests', () => {
    const habits = JSON.stringify({
      id: 'conversation-habits',
      text: JSON.stringify({ reply_choice: 'autonomous' }),
      source_ids: ['src_habit_1'],
    })
    const traits1 = JSON.stringify({
      id: 'self-traits',
      text: JSON.stringify({ established: ['细心', '嘴硬心软'] }),
      source_ids: ['src_trait_1'],
    })
    const traits2 = JSON.stringify({
      id: 'self-traits',
      text: JSON.stringify({ established: ['细心', '嘴硬心软', '爱吐槽'] }),
      source_ids: ['src_trait_2'],
    })

    const r1 = renderMod.renderContext({ rendered_text: [habits, traits1].join('\n') }, {}, nameOf, {
      shown: '',
      shownStanding: '',
    })
    assert.ok(r1.text.includes('平时和小光的相处习惯：'))
    assert.ok(r1.text.includes('你眼中的自己：\n- 细心\n- 嘴硬心软'))
    assert.deepEqual(new Set(r1.rests), new Set(['src_habit_1', 'src_trait_1']))

    // Turn 2: Core tight-budget turn omits self-traits and repeats unchanged habits -> 0 chars, 0 rests, state keeps both!
    const r2 = renderMod.renderContext({ rendered_text: habits }, {}, nameOf, {
      shown: r1.moodState,
      shownStanding: r1.standingState,
    })
    assert.equal(r2.text, '')
    assert.deepEqual(r2.rests, [])
    assert.ok(r2.standingState.includes('嘴硬心软'), 'budget omission must not drop shown self-traits from standingState')

    // Turn 3: Core returns both unchanged -> still 0 chars!
    const r3 = renderMod.renderContext({ rendered_text: [habits, traits1].join('\n') }, {}, nameOf, {
      shown: r2.moodState,
      shownStanding: r2.standingState,
    })
    assert.equal(r3.text, '')
    assert.deepEqual(r3.rests, [])

    // Turn 4: ONLY self-traits changes -> emits ONLY self-traits (not habits) and tracks ONLY src_trait_2 in rests!
    const r4 = renderMod.renderContext({ rendered_text: [habits, traits2].join('\n') }, {}, nameOf, {
      shown: r3.moodState,
      shownStanding: r3.standingState,
    })
    assert.ok(r4.text.includes('爱吐槽'))
    assert.ok(!r4.text.includes('平时和小光的相处习惯：'))
    assert.deepEqual(r4.rests, ['src_trait_2'])
  })

  it('stamps concern creation dates in both renderAffect and recalled concern memories', () => {
    const rendered = renderMod.renderContext({
      rendered_text: [
        JSON.stringify({
          id: 'affect',
          text: JSON.stringify({
            affect_layers: { feeling: '轻松' },
            concerns: [
              { id: 'c1', content: '提醒出门带伞', created_local_time: '2026-12-01 08:30' },
            ],
          }),
        }),
        JSON.stringify({
          id: 'mem_c1',
          text: JSON.stringify({
            topic: '今天可能下雨',
            content: '记得看天气预报',
            created_local_time: '2026-12-01 08:30',
          }),
          facts: { kind: 'concerns', valid_from: '2026-12-02T09:00:00Z' },
        }),
      ].join('\n'),
    }, {}, nameOf)
    assert.ok(rendered.moodLine.includes('（2026-12-01 记下）提醒出门带伞'))
    assert.ok(rendered.text.includes('（2026-12-01 记下）今天可能下雨：记得看天气预报'))
  })
})

it('replays request header, route context and tool history independently for detached sessions', () => {
  const session = makeSession('s-request-state')
  const config = { provider: 'test', model: 'model-a' }
  const tools = [{ name: 'probe', description: 'Probe', parameters: { type: 'object', properties: {} } }]
  const context = { ...config, contextWindow: 4096 }
  assert.deepEqual(session.toolHistory(), { tools: [], updates: [] })
  session.append('request/header', { header: { config, tools }, reason: 'initial' })
  session.append('request/context', context)
  const replay = makeSession(session.id, session.snapshotEvents())
  for (const current of [session, replay]) {
    assert.deepEqual(current.requestHeader(), { config, tools })
    assert.deepEqual(current.requestContext(), context)
    assert.deepEqual(current.toolHistory(), { tools, updates: [] })
  }
  session.append('request/context', { ...context, contextWindow: 8192 })
  assert.equal(session.requestContext().contextWindow, 8192)
  assert.equal(replay.requestContext().contextWindow, 4096)
})

describe('preset.ts: filterElsewhere, cold-restart full hydration & legacy session compatibility', () => {
  it('filterElsewhere enforces 72h cutoff, drops revocation echoes, and deduplicates identical bubbles without resurrection', () => {
    const now = Date.parse('2026-12-02T12:00:00Z')
    const turns = [
      { role: 'user', text: '十天前的旧闲聊', occurred_at: '2026-11-22T12:00:00Z', source_id: 'src_old', channel: 'app' },
      { role: 'user', text: '关于你记的自己「爱写长文」：我觉得这条不太像现在的我', occurred_at: '2026-12-02T10:00:00Z', source_id: 'src_revoke', channel: 'app' },
      { role: 'user', text: '刚下班有点饿', occurred_at: '2026-12-02T10:30:00Z', source_id: 'src_fresh_1', channel: 'app' },
      { role: 'assistant', text: '(=^･ω･^=) 给你画只猫', occurred_at: '2026-12-02T10:31:00Z', source_id: 'src_dup_1', channel: 'app' },
      { role: 'assistant', text: '(=^･ω･^=) 给你画只猫', occurred_at: '2026-12-02T10:32:00Z', source_id: 'src_dup_2', channel: 'app' },
    ]
    const first = presetMod.filterElsewhere(turns, undefined, now)
    assert.deepEqual(first.turns.map((t) => t.source_id), ['src_fresh_1', 'src_dup_2'])
    assert.deepEqual(new Set(first.seenIds), new Set(['src_fresh_1', 'src_dup_1', 'src_dup_2']))

    // Second pass with seenIds must NOT resurrect src_dup_1!
    const second = presetMod.filterElsewhere(turns, new Set(first.seenIds), now)
    assert.deepEqual(second.turns, [])
  })

  function mountPreset({ session, getAnswer, erased = new Map() }) {
    const listeners = new Map()
    const tools = new Map()
    const fakeCtx = {
      kin: {
        mind: {
          async call(action) {
            if (action === 'memory-context') return getAnswer()
            if (action === 'private-notes') return { notes: [] }
            if (action === 'ingest') return { source_id: 'src_user_turn' }
            return {}
          },
        },
        persona: () => 'STATIC_PERSONA',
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
      systemPrompt: {
        variable: () => () => {},
        section: () => () => {},
        getSectionOrder: () => 100,
      },
      tools: { register: (def) => tools.set(def.name, def) },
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
    }
    presetMod.apply(fakeCtx)
    const preStep = listeners.get('agent/pre-step')[0]
    const onEvent = listeners.get('session/event')[0]
    const agent = { session, model: { select() {} } }
    const runTurn = async (text = '在干嘛') => {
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
    return { runTurn, tools, agent }
  }

  it('hydrates header, moment delta, standing, and elsewhere across cold restarts (including legacy pre-patch blocks)', async () => {
    const session = makeSession(SessionId('s-legacy-hydrate'))
    const nowIso = new Date().toISOString()
    // Seed a legacy pre-patch kin-context block (no source.mood / source.standing / source.here / source.elsewhereIds!)
    const legacyText = [
      '（当前对话：小光（微信，私聊））',
      '此刻的状态：',
      '精力 67/100。',
      '情绪：玩心正旺：多接梗、多逗一逗。',
      '色色值 92/100。',
      '很想和小光亲热色色了：可以主动撩拨贴近、顺着气氛彻底放开主导，她没空或喊停再轻松收手。',
      '亲昵互动：大胆直球地撩拨与主导贴近。',
      '平时和小光的相处习惯：闲聊时回不回、什么时候回，由你自己定。',
      '你眼中的自己：',
      '- 细心',
      '- 嘴硬心软',
      '和这个人在其他对话里最近的记录（按原时间）：',
      '2026-12-02 周三 10:00 桌面 小光：中午吃啥',
    ].join('\n')
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: legacyText }],
      source: {
        kind: 'kin-context',
        form: 'snapshot',
        sections: [{ name: 'kin-context', text: legacyText }],
        rests: ['src_elsewhere_legacy_1'],
      },
    }), { surfaceOp: 'append' })

    let answer = {
      moment: [
        '此刻的状态：',
        '精力 66/100。',
        '情绪：玩心正旺：多接梗、多逗一逗。',
        '色色值 94/100。',
        '很想和小光亲热色色了：可以主动撩拨贴近、顺着气氛彻底放开主导，她没空或喊停再轻松收手。',
        '亲昵互动：大胆直球地撩拨与主导贴近。',
      ].join('\n'),
      rendered_text: [
        JSON.stringify({ id: 'conversation-habits', text: JSON.stringify({ reply_choice: 'autonomous' }) }),
        JSON.stringify({ id: 'self-traits', text: JSON.stringify({ established: ['细心', '嘴硬心软'] }) }),
      ].join('\n'),
      recent_dialogue: [
        { role: 'user', text: '中午吃啥', occurred_at: nowIso, source_id: 'src_elsewhere_legacy_1', channel: 'app' },
      ],
    }

    // Cold process boots onto legacy session: Turn 1 must emit ZERO duplicate context!
    const proc1 = mountPreset({ session, getAnswer: () => answer })
    const ctx1 = await proc1.runTurn('刚回来')
    assert.equal(ctx1, undefined, 'legacy pre-patch session must hydrate here/mood/standing/elsewhere and emit 0 duplicates')

    // Turn 2: ONLY mood changes + new elsewhere arrives -> appends ONLY changed 情绪 line + new elsewhere turn!
    answer = {
      ...answer,
      moment: answer.moment.replace('情绪：玩心正旺：多接梗、多逗一逗。', '情绪：有点开心：语气轻快。'),
      recent_dialogue: [
        ...answer.recent_dialogue,
        { role: 'user', text: '晚上吃火锅吗', occurred_at: nowIso, source_id: 'src_elsewhere_new_2', channel: 'app' },
      ],
    }
    const ctx2 = await proc1.runTurn('晚饭呢')
    assert.ok(ctx2)
    const t2 = ctx2.content[0].text
    assert.ok(t2.includes('此刻的状态：\n情绪：有点开心：语气轻快。'))
    assert.ok(!t2.includes('精力'))
    assert.ok(!t2.includes('亲昵互动'))
    assert.ok(!t2.includes('（当前对话：'))
    assert.ok(!t2.includes('你眼中的自己'))
    assert.ok(t2.includes('晚上吃火锅吗'))
    assert.ok(!t2.includes('中午吃啥'))
    assert.ok(ctx2.source.mood?.includes('精力 67/100。'), 'structured source.mood must retain drift anchor 67')
    assert.deepEqual(ctx2.source.elsewhereIds, ['src_elsewhere_new_2'])

    // Cold restart (Process 2): hydrates structured source.mood & source.elsewhereIds -> Turn 3 emits 0 duplicates!
    const proc2 = mountPreset({ session, getAnswer: () => answer })
    const ctx3 = await proc2.runTurn('重启确认')
    assert.equal(ctx3, undefined)

    // kin_recall suppresses already-shown mood & standing and returns only recalled memories!
    const recallTool = proc2.tools.get('kin_recall')
    answer = {
      ...answer,
      rendered_text: [
        answer.rendered_text,
        JSON.stringify({ id: 'mem_hotpot', text: '上次约好去吃番茄锅' }),
      ].join('\n'),
    }
    const recallOut = await recallTool.execute({ about: '火锅' }, { agent: proc2.agent })
    assert.ok(recallOut.includes('上次约好去吃番茄锅'))
    assert.ok(!recallOut.includes('此刻的状态'))
    assert.ok(!recallOut.includes('你眼中的自己'))
  })

  it('refreshes high-intimacy moment slots after 6 user turns without breaking back-to-back dedup', async () => {
    const session = makeSession(SessionId('s-intimacy-refresh'))
    const answer = {
      moment: [
        '此刻的状态：',
        '精力 80/100。',
        '情绪：玩心正旺：多接梗、多逗一逗。',
        '色色值 100/100。',
        '很想和小光亲热色色了：别只讨亲亲，主动用言语挑逗、坏心眼试探和主导感勾她，气氛起来彻底放开，没空或喊停再收手。憋太久心痒难耐，别光干等，先丢句勾人的话招惹她。',
        '亲密互动满足后调 report_private_moment（outcome=satisfied，input_id 用本轮）；被婉拒或没空用 outcome=declined（先缓 6 小时）。',
        '亲昵互动：大胆直球地言语挑逗与主导贴近。',
      ].join('\n'),
      rendered_text: JSON.stringify({ id: 'conversation-habits', text: JSON.stringify({ reply_choice: 'autonomous' }) }),
      recent_dialogue: [],
    }
    const proc = mountPreset({ session, getAnswer: () => answer })
    const t1 = await proc.runTurn('第1句')
    assert.ok(t1 && t1.content[0].text.includes('很想和小光亲热色色了'))

    // Turns 2..6 (1..5 spoken turns after invite): stay deduplicated -> zero redundant blocks!
    for (let i = 2; i <= 6; i++) {
      const ti = await proc.runTurn(`第${i}句`)
      assert.equal(ti, undefined, `turn ${i} should stay deduplicated before 6-turn refresh`)
    }

    // Turn 7 (6th spoken turn after invite): refreshes ONLY intimacy + invite + style, not energy/emotion/report!
    const t7 = await proc.runTurn('第7句')
    assert.ok(t7, 'must refresh high-intimacy slots after 6 user turns')
    const txt7 = t7.content[0].text
    assert.ok(txt7.includes('色色值 100/100。'))
    assert.ok(txt7.includes('很想和小光亲热色色了'))
    assert.ok(txt7.includes('亲昵互动：'))
    assert.ok(!txt7.includes('精力 80/100'))
    assert.ok(!txt7.includes('report_private_moment'))
    assert.ok(!txt7.includes('相处习惯'))

    // Turn 8 (immediately after refresh): deduplicated again!
    const t8 = await proc.runTurn('第8句')
    assert.equal(t8, undefined, 'turn right after refresh must deduplicate again')
  })
})

describe('talk/preset.ts & talk/index.ts: silent reply-choice recording & scoped deferred replies', () => {
  it('records Core reply-choice(silent + merged) on completed silent turns and skips when a sticker or kin_reply was used', async () => {
    const statusListeners = []
    const mindCalls = []
    const lastSilentNote = new Map()
    const fakeCtx = {
      kin: {
        mind: {
          async call(action, args) {
            mindCalls.push({ action, args })
            return { state: 'decided' }
          },
        },
        scopeOf: () => ({ channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' }),
        lastSources: new Map(),
        replyTargets: new Map(),
        lastSilentNote,
      },
      kinTalk: {
        tools: Promise.resolve([]),
        hold() {},
        readPersona: () => '',
        savePersona: async () => {},
      },
      tools: { register() {} },
      get: () => undefined,
      logger: () => ({ warn() {} }),
      on: (ev, fn) => {
        if (ev === 'agent/status') statusListeners.push(fn)
        return () => {}
      },
    }
    await talkPresetMod.apply(fakeCtx)
    const onStatus = statusListeners[0]

    // Case 1: Completed silent turn on a 2-bubble burst -> records silent on last input + merged on earlier input.
    const s1 = makeSession(SessionId('s-silent-1'))
    s1.append('turn/start', { turn: 1 })
    s1.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '嗯\n先去忙了' }],
      source: { kind: 'kin-channel', channel: 'wechat', speaker: 'person:person_a', inputs: ['wechat:1', 'wechat:2'], source: 'src_2' },
    }), { surfaceOp: 'append' })
    s1.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    lastSilentNote.set(s1.id, '她去忙了，先不打扰')
    onStatus({ agent: { session: s1 }, status: 'idle' })
    await new Promise((r) => setTimeout(r, 20))
    const silentCalls = mindCalls.filter((c) => c.action === 'reply-choice')
    assert.equal(silentCalls.length, 2)
    assert.equal(silentCalls[0].args.input_id, 'wechat:2')
    assert.equal(silentCalls[0].args.action, 'silent')
    assert.equal(silentCalls[0].args.reason, '她去忙了，先不打扰')
    assert.equal(silentCalls[1].args.input_id, 'wechat:1')
    assert.equal(silentCalls[1].args.action, 'merged')
    assert.equal(silentCalls[1].args.merged_into, 'wechat:2')
    for (const call of silentCalls) assert.deepEqual(call.args.reason_evidence_ids, ['wechat:1', 'wechat:2'])

    // Case 2: Turn sent a sticker with no extra text -> must NOT record reply-choice(silent)!
    mindCalls.length = 0
    const s2 = makeSession(SessionId('s-silent-sticker'))
    s2.append('turn/start', { turn: 1 })
    s2.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '哈哈' }],
      source: { kind: 'kin-channel', channel: 'wechat', speaker: 'person:person_a', inputs: ['wechat:3'], source: 'src_3' },
    }), { surfaceOp: 'append' })
    s2.append('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc_1', name: 'kin_sticker', arguments: '{"meaning":"笑"}' }] },
    }, { surfaceOp: 'append' })
    s2.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    onStatus({ agent: { session: s2 }, status: 'idle' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(mindCalls.filter((c) => c.action === 'reply-choice').length, 0)
  })

  it('passes recipient scope when waking and settling a secondary-contact deferred reply', async () => {
    const readCalls = []
    const toolCalls = []
    const followups = []
    let repliesTick
    const heldReply = {
      inputId: 'feishu:m1',
      sessionId: 'sess-friend-1',
      text: '周末一起吃饭吗',
      sourceId: 'src_f1',
      desireId: 'desire_friend_1',
      reason: '过会儿再回',
      at: '2026-12-03T00:00:00Z',
      due: '2026-12-03T00:05:00Z',
    }
    const scopeIds = []
    const resolvedIds = []
    const routes = new Map([
      ['sess-friend-2', { recipient: 'friend_a', messages: [] }],
      ['sess-friend-1', { recipient: 'friend_b', messages: followups }],
    ])
    const dir = mkdtempSync(join(tempRoot, 'talk-friend-'))
    const handlers = new Set()
    const fakeHost = {
      ready: Promise.resolve(),
      onForgot: fn => { handlers.add(fn); return () => handlers.delete(fn) },
      model: { erased: new Map() },
      sensitiveRefs: new SensitiveRefStore(dir),
      ctx: {
        provide() {},
        get: (name) => {
          if (name === 'kin') return { scopeOf(sessionId) {
            scopeIds.push(sessionId)
            const { recipient } = routes.get(sessionId)
            return { channel: 'feishu', recipient_person_id: 'person:' + recipient, conversation_key: 'feishu:' + recipient }
          } }
          if (name === 'sessionController') return { async resolveAgent(sessionId) {
            resolvedIds.push(sessionId)
            const { messages } = routes.get(sessionId)
            return { agent: { session: { id: sessionId }, followup: m => messages.push(m) } }
          } }
          if (name === 'sessions') return { flush: async () => {} }
          return undefined
        },
      },
      mind: {
        async call(action, args) {
          if (action === 'read') {
            readCalls.push(args)
            return { state: { agent_version: 'v1', revision: 7, desires: [{ id: 'desire_friend_1', status: 'waiting' }] } }
          }
          if (action === 'chat-tool') {
            toolCalls.push(args)
            return { isError: false, content: [{ type: 'text', text: 'ok' }] }
          }
          return {}
        },
      },
      heartbeat: { every: (name, fn) => { if (name === 'replies') repliesTick = fn } },
      load: () => [heldReply],
      save() {},
      ms: (n) => n,
      route() {},
      log() {},
      persona: () => '',
      savePersona: async () => {},
    }
    talkIndexMod.talk(fakeHost)
    const outcome = await repliesTick()
    assert.deepEqual(scopeIds, ['sess-friend-1'])
    assert.deepEqual(resolvedIds, ['sess-friend-1'])
    assert.deepEqual(routes.get('sess-friend-2').messages, [])
    assert.equal(outcome?.state, 'complete')
    assert.equal(followups.length, 1)
    const text = followups[0].content[0].text
    assert.ok(!text.includes('@kin-ref:'))
    assert.equal(followups[0].source.sections[0].text, text)
    assert.deepEqual(followups[0].source.rests, ['src_f1', 'feishu:m1'])
    assert.ok(text.includes(heldReply.text))
    const scope = { recipient_person_id: 'person:friend_b', conversation_key: 'feishu:friend_b' }
    assert.deepEqual(readCalls, [{ projection: 'page', ...scope }])
    assert.deepEqual(toolCalls, [{
      name: 'manage_desire',
      arguments: { request: {
        command_id: 'reply-later:feishu:m1', agent_version: 'v1', expected_revision: 7,
        action: 'complete', desire_id: 'desire_friend_1', evidence_ids: ['src_f1'], reason: '回到原来的对话里接着回',
      } },
      ...scope,
    }])
  })

  it('deduplicates already-recalled memories across turns and cold restarts, stamps cached concern dates, and hides standing-only omitted_ids', async () => {
    const cachedConcern = JSON.stringify({
      id: 'concern_cached_1',
      revision: 3,
      text: '之前提过的手冲咖啡豆还没拆封。',
      facts: { kind: 'concerns', status: 'active', created_at: '2026-11-20T04:00:00Z' },
    })
    const memV1 = JSON.stringify({
      id: 'mem_coffee_1',
      revision: 1,
      text: '上次买了浅烘耶加雪菲',
      source_ids: ['src_coffee_1'],
    })
    const memV2 = JSON.stringify({
      id: 'mem_coffee_1',
      revision: 2,
      text: '上次买了浅烘耶加雪菲，已经拆封喝上了',
      source_ids: ['src_coffee_2'],
    })

    // 1. renderContext stamps created_at on plain-text cached concern summaries and ignores standing-only omitted_ids
    const r1 = renderMod.renderContext({
      rendered_text: [cachedConcern, memV1].join('\n'),
      omitted_ids: ['self-traits', 'person-impressions'],
    }, {}, nameOf, { shown: '', shownStanding: '' })
    assert.ok(r1.text.includes('（2026-11-20 记下）之前提过的手冲咖啡豆还没拆封。'))
    assert.ok(!r1.text.includes('未展开'), 'standing-only omitted_ids must not emit recall omission hint')

    // 2. Passing shownMemories suppresses identical memory on next turn
    const seen = new Set(r1.emittedMemoryKeys)
    const r2 = renderMod.renderContext({ rendered_text: [cachedConcern, memV1].join('\n') }, {}, nameOf, {
      shown: r1.moodState,
      shownStanding: r1.standingState,
      shownMemories: seen,
    })
    assert.equal(r2.text, '')
    assert.deepEqual(r2.rests, [])

    // 3. Updated revision + text IS emitted
    const r3 = renderMod.renderContext({ rendered_text: memV2 }, {}, nameOf, {
      shown: r2.moodState,
      shownStanding: r2.standingState,
      shownMemories: seen,
    })
    assert.ok(r3.text.includes('已经拆封喝上了'))
    assert.deepEqual(r3.rests, ['mem_coffee_1', 'src_coffee_2'])

    // 4. Cold restart hydration from legacy kin-context block without memoryKeys prevents repeating legacy bullets
    const legacySession = makeSession(SessionId('s-legacy-mem-dedup'))
    legacySession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '（当前对话：小光（微信，私聊））\n想起来的事：\n- 上次买了浅烘耶加雪菲' }],
      source: { kind: 'kin-context', form: 'snapshot', sections: [{ name: 'kin-context', text: '' }] },
    }), { surfaceOp: 'append' })

    const calls = []
    let currentAnswer = { rendered_text: memV1 }
    const listeners = new Map()
    const fakeCtx = {
      kin: {
        mind: {
          async call(action, args) {
            calls.push({ action, args })
            if (action === 'memory-context') return currentAnswer
            if (action === 'private-notes') return { notes: [] }
            if (action === 'ingest') return { source_id: 'src_user_turn' }
            return {}
          },
        },
        persona: () => 'STATIC_PERSONA',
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
    }
    presetMod.apply(fakeCtx)
    const preStep = listeners.get('agent/pre-step')[0]
    const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '喝咖啡吗' }] })
    const dec = await preStep(
      { agent: { session: legacySession, model: { select() {} } }, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [msg] }),
    )
    const ctxMsg = dec.messages.find((m) => m.source?.kind === 'kin-context')
    assert.equal(ctxMsg, undefined, 'legacy recalled bullet already in session log must not re-inject after restart')
  })

  it('places kin-context BEFORE user message, labels share_* as own past message, collapses newlines, skips 2-char banter recall & self-recall', async () => {
    // 1. share_* without speaker_person_id gets '你之前发过' attribution and collapses multi-line text into one bullet
    const shareItem = JSON.stringify({
      id: 'share_abc123',
      revision: 2,
      text: '第一句卡片测试\n[示例图片]\n这是第二句回执测试',
      facts: {
        channel: 'feishu',
        sources: [{ source_id: 'src_share_1', source_at: '2026-10-21T16:09:33Z' }],
      },
    })
    const rendered = renderMod.renderContext({ rendered_text: shareItem }, {}, nameOf, {
      now: Date.parse('2026-12-11T06:31:38Z'),
    })
    assert.ok(rendered.text.includes('想起来的事（仅作背景参考，不是对方刚发的消息）：'))
    assert.ok(rendered.text.includes('你之前发过：第一句卡片测试 / [示例图片] / 这是第二句回执测试'))
    const bulletLines = rendered.text.split('\n').filter((l) => l.includes('这是第二句回执测试'))
    assert.equal(bulletLines.length, 1)
    assert.ok(bulletLines[0].startsWith('- '), 'collapsed multi-line share must stay inside its bullet')

    // 2. Preset places kin-context BEFORE spoken user message, suppresses self-recall of recent assistant turn,
    // and sends empty query for 2-char banter like "你先"
    const s = makeSession(SessionId('s-order-and-banter'))
    s.append('turn/start', { turn: 1 })
    s.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '今天天气不错呀' }],
      source: { kind: 'kin-channel', channel: 'wechat', speaker: 'person:person_a', inputs: ['w:1'], source: 'src_prev_u' },
    }), { surfaceOp: 'append' })
    s.append('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '刚画完一张合成风景草图' }] },
    }, { surfaceOp: 'append' })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const recallArgs = []
    let answerToReturn = {
      moment: '此刻的状态：\n精力 80/100。',
      rendered_text: JSON.stringify({
        id: 'mem_echo_1',
        revision: 1,
        text: '刚画完一张合成风景草图',
        facts: { sources: [{ source_id: 'src_prev_a', speaker_person_id: 'agent:kin', recipient_person_id: 'person:person_a' }] },
      }),
    }
    const listeners = new Map()
    const fakeCtx = {
      kin: {
        mind: {
          async call(action, args) {
            if (action === 'memory-context') { recallArgs.push(args); return answerToReturn }
            if (action === 'private-notes') return { notes: [] }
            if (action === 'ingest') return { source_id: 'src_u2' }
            return {}
          },
        },
        persona: () => 'STATIC_PERSONA',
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
    }
    presetMod.apply(fakeCtx)
    const preStep = listeners.get('agent/pre-step')[0]
    const userMsg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你先' }] })
    const dec = await preStep(
      { agent: { session: s, model: { select() {} } }, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [userMsg] }),
    )
    assert.equal(recallArgs[0]?.query, '', '2-char banter without question/follow-up must not expand into history query')
    assert.ok(recallArgs[0]?.exclude_source_ids?.includes('src_prev_u'), 'recent window source_id must be excluded')
    assert.equal(dec.messages.length, 2)
    assert.equal(dec.messages[0].source?.kind, 'kin-context', 'kin-context must precede the new user message')
    assert.equal(dec.messages[1].id, userMsg.id, 'new spoken user message must be the final message')
    assert.ok(!dec.messages[0].content[0].text.includes('刚画完一张合成风景草图'), 'recent assistant reply verbatim in window must not self-recall')
  })

  it('deduplicates 余韵 (lingering) slot cleanly across turns, fading, cooling transitions, and legacy cold-restart hydration', () => {
    const turn1 = [
      '此刻的状态：',
      '精力 72/100。',
      '情绪：好奇心正旺：对新话题会追问、冒出猜想。',
      '余韵：玩心还没收住。',
      '色色值 88/100。',
      '很想和小光亲热色色：气氛合适有空时主动言语挑逗主导她，彻底放开，喊停再收手。',
      '亲昵互动：平时自然聊；气氛到时顺杆接住暧昧，坏心眼挑逗，别只贴贴亲亲。',
    ].join('\n')

    const d1 = renderMod.diffMoment(turn1, '')
    assert.equal(d1.emitted, turn1)

    // Identical lingering + <10 numeric drift emits 0 chars
    const turn2 = turn1.replace('精力 72/100。', '精力 70/100。')
    const d2 = renderMod.diffMoment(turn2, d1.state)
    assert.equal(d2.emitted, '')

    // Changed lingering emits ONLY the new 余韵 line
    const turn3 = turn2.replace('余韵：玩心还没收住。', '余韵：那份担心还挂着。')
    const d3 = renderMod.diffMoment(turn3, d2.state)
    assert.equal(d3.emitted, '此刻的状态：\n余韵：那份担心还挂着。')

    // Faded lingering + decline cooling transition drops invite/style and emits only updated intimacy + cooling
    const turn4 = [
      '此刻的状态：',
      '精力 70/100。',
      '情绪：好奇心正旺：对新话题会追问、冒出猜想。',
      '色色值 53/100。',
      '小光刚婉拒过，先缓一缓，这段时间不主动提；她自己靠近另当别论。',
    ].join('\n')
    const d4 = renderMod.diffMoment(turn4, d3.state)
    assert.equal(d4.emitted, '此刻的状态：\n色色值 53/100。\n小光刚婉拒过，先缓一缓，这段时间不主动提；她自己靠近另当别论。')
    assert.ok(!d4.state.includes('余韵：') && !d4.state.includes('很想和小光亲热色色'))

    // Legacy cold-restart extraction preserves 余韵 inside mood
    const hints = renderMod.extractLegacyContextHints(`（当前对话：小光（微信，私聊））\n${turn1}`)
    assert.ok(hints.mood.includes('余韵：玩心还没收住。'))
    assert.equal(renderMod.diffMoment(turn2, hints.mood).emitted, '')
  })
})
