import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { build } from 'esbuild'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ToolCallId } from '@deepseek-ai/dsh-llm'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), '.test-tool-compact-'))
const outDir = join(tempRoot, 'dist')
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')

let lookMod
let contactPresetMod
let wechatPresetMod
let talkPresetMod
let mcpBridgesPresetMod
let presetMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/contact/look.ts'),
      join(kinRoot, 'src/contact/preset.ts'),
      join(kinRoot, 'src/wechat-archive/preset.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
      join(kinRoot, 'src/mcp-bridges/preset.ts'),
      join(kinRoot, 'src/preset.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  lookMod = await import(pathToFileURL(join(outDir, 'contact/look.js')).href)
  contactPresetMod = await import(pathToFileURL(join(outDir, 'contact/preset.js')).href)
  wechatPresetMod = await import(pathToFileURL(join(outDir, 'wechat-archive/preset.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
  mcpBridgesPresetMod = await import(pathToFileURL(join(outDir, 'mcp-bridges/preset.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('1. kin_conversations attachment noise filtering, default compaction & attachments:true lookup', () => {
  const people = {
    people: [
      { id: 'person:person_a', name: '小光', accounts: {} },
      { id: 'person:friend_a', name: '好友甲', accounts: {} },
    ],
    groups: [],
  }

  function makeLookHarness() {
    const day1 = Date.parse('2026-12-20T01:00:00Z')
    const day2 = Date.parse('2026-12-21T02:00:00Z')
    const ownerEvents = [
      { type: 'user/message', time: day1, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '[图片] /synthetic/old/early_photo.jpg\n旧图备注甲' }] } },
      { type: 'user/message', time: day1 + 60_000, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '[文件：合同草稿.pdf] /synthetic/old/draft_contract.pdf' }] } },
      { type: 'user/message', time: day1 + 120_000, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '[图片] /synthetic/old/pic_2.png' }] } },
      { type: 'user/message', time: day1 + 180_000, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '[图片] /synthetic/old/pic_3.png' }] } },
      { type: 'user/message', time: day1 + 240_000, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '[图片] /synthetic/old/pic_4.png' }] } },
      { type: 'user/message', time: day2, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '第二天第一句' }] } },
      { type: 'user/message', time: day2 + 60_000, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '第二天第二句' }] } },
      { type: 'user/message', time: day2 + 120_000, data: { source: { kind: 'kin-channel', speaker: 'person:person_a' }, content: [{ type: 'text', text: '[图片] /synthetic/recent/latest_inline.png' }] } },
    ]
    const friendEvents = [
      { type: 'user/message', time: day2 + 180_000, data: { source: { kind: 'kin-channel', speaker: 'person:friend_a' }, content: [{ type: 'text', text: '好友甲：[文件：项目方案.docx] /synthetic/friend/project_plan.docx' }] } },
    ]
    const sessions = {
      's-owner-wx': { id: 's-owner-wx', get seq() { return ownerEvents.length }, eventAt: (i) => ownerEvents[i] },
      's-friend-fs': { id: 's-friend-fs', get seq() { return friendEvents.length }, eventAt: (i) => friendEvents[i] },
    }
    const host = {
      conversations: () => ({
        'wechat:owner': { sessionId: 's-owner-wx', channel: 'wechat', recipient: 'person:person_a', address: { chat: 'owner', kind: 'direct' } },
        'feishu:friend_a': { sessionId: 's-friend-fs', channel: 'feishu', recipient: 'person:friend_a', address: { chat: 'friend_a', kind: 'direct' } },
      }),
      ctx: {
        get: (name) => name === 'kin'
          ? { scopeOf: (sid) => ({ conversation_key: sid === 's-owner-wx' ? 'wechat:owner' : 'feishu:friend_a' }) }
          : name === 'sessionController'
            ? { resolveAgent: async (sid) => ({ agent: { session: sessions[sid] } }) }
            : undefined,
      },
    }
    const deliveries = [
      {
        id: 'd-voice', kind: 'reply', key: 'wechat:owner', recipient: 'person:person_a', transport: 'wechat',
        to: { chat: 'owner', kind: 'direct' },
        parts: [{ file: '/synthetic/voice/reply_01.ogg', kind: 'voice' }],
        sent: [{ state: 'accepted' }], state: 'accepted', at: '2026-12-21T02:05:00Z',
      },
      {
        id: 'd-sticker', kind: 'reply', key: 'wechat:owner', recipient: 'person:person_a', transport: 'wechat',
        to: { chat: 'owner', kind: 'direct' },
        parts: [{ file: '/synthetic/memes/cat.png', kind: 'image', stickerId: 'cat', label: '开心转圈' }],
        sent: [{ state: 'accepted' }], state: 'accepted', at: '2026-12-21T02:06:00Z',
      },
      {
        id: 'd-failed', kind: 'reply', key: 'wechat:owner', recipient: 'person:person_a', transport: 'wechat',
        to: { chat: 'owner', kind: 'direct' },
        parts: [{ file: '/synthetic/out/failed_img.png', kind: 'image' }],
        sent: [{ state: 'failed' }], state: 'cancelled', at: '2026-12-21T02:07:00Z',
      },
    ]
    return { host, deliveries }
  }

  it('default mode drops voice/sticker noise, keeps failed delivery + newest 3 non-duplicate attachments, folds older inline paths, and prints PM-002 hint', async () => {
    const { host, deliveries } = makeLookHarness()
    const out = await lookMod.look(host, people, 's-other', '小光', deliveries, undefined, 20, false)

    // Voice TTS & accepted sticker must not clog default attachments.
    assert.ok(!out.includes('/synthetic/voice/reply_01.ogg'), 'normal voice TTS must be excluded')
    assert.ok(!out.includes('/synthetic/memes/cat.png'), 'normal sticker copy must be excluded')

    // Abnormal delivery MUST stay visible with exact path and status.
    assert.ok(out.includes('图片 /synthetic/out/failed_img.png（发送失败）'), 'failed delivery must stay visible')

    // Recent inline path appears in dialogue (last 4 lines) and must NOT be duplicated under attachments.
    const inlineCount = out.split('/synthetic/recent/latest_inline.png').length - 1
    assert.equal(inlineCount, 1, 'recent inline path must appear once in dialogue, not duplicated in attachments')

    // Older dialogue lines fold long paths to filename cue while preserving search hint.
    assert.ok(out.includes('[图片：early_photo.jpg]'), 'older inline path should fold to basename')
    assert.ok(out.includes('[文件：合同草稿.pdf]'), 'older labeled file tag should fold to label')

    // Recent inline path `pic_4.png` (4th from bottom) stays inline; newest 3 remaining non-inline attachments kept; oldest 1 omitted with truthful count & attachments:true hint.
    assert.ok(out.includes('/synthetic/old/pic_4.png'))
    assert.ok(out.includes('/synthetic/old/pic_3.png'))
    assert.ok(out.includes('/synthetic/old/pic_2.png'))
    assert.ok(out.includes('/synthetic/old/draft_contract.pdf'))
    assert.ok(!out.includes('/synthetic/old/early_photo.jpg'), 'oldest attachment beyond top 3 should be deferred to lookup')
    assert.match(out, /另有 1 条较早附件未列出，传 attachments: true 或 query: "关键词" 可查完整本机路径/)
  })

  it('attachments:true returns full absolute paths without dialogue noise and supports cross-chat search when who is omitted', async () => {
    const { host, deliveries } = makeLookHarness()

    // Scoped to 小光: finds the oldest file that was omitted from default view.
    const byOwner = await lookMod.look(host, people, 's-other', '小光', deliveries, '合同', 30, true)
    assert.ok(byOwner.includes('附件（完整本机路径）：'))
    assert.ok(byOwner.includes('/synthetic/old/draft_contract.pdf'))
    assert.ok(!byOwner.includes('第二天第一句'), 'attachments mode must omit dialogue chatter')

    // Omitting who searches across ALL conversations (WeChat + Feishu).
    const acrossAll = await lookMod.look(host, people, 's-other', undefined, deliveries, undefined, 30, true)
    assert.ok(acrossAll.includes('/synthetic/old/early_photo.jpg'))
    assert.ok(acrossAll.includes('/synthetic/friend/project_plan.docx'))
    assert.ok(acrossAll.includes('【好友甲·飞书私聊】'))
    assert.ok(!acrossAll.includes('/synthetic/voice/reply_01.ogg'), 'ephemeral voice stays excluded without query')

    // Explicit query in attachments mode can still locate a voice file if searched by name.
    const voiceSearch = await lookMod.look(host, people, 's-other', '小光', deliveries, 'reply_01', 30, true)
    assert.ok(voiceSearch.includes('/synthetic/voice/reply_01.ogg'))
  })

  it('contact/preset.ts wires attachments parameter and three-way lookup descriptions', async () => {
    const tools = new Map()
    const calls = []
    contactPresetMod.apply({
      kinContact: {
        status() {},
        event() {},
        stream() {},
        look: async (_sid, who, query, limit, attachments) => {
          calls.push({ who, query, limit, attachments })
          return '所有对话最近经手的附件（完整本机路径）：\n- 2026-12-20 周日 09:00 收到文件 /synthetic/a.pdf\n谁在哪说了什么你心里清楚；'
        },
      },
      tools: { register: (def) => tools.set(def.name, def) },
      on: () => () => {},
    })

    assert.ok(tools.get('kin_send_file').description.includes('kin_conversations(attachments=true'))
    assert.ok(tools.get('kin_sticker_save').description.includes('attachments=true'))
    assert.ok(tools.get('kin_conversations').description.includes('attachments: true'))

    await tools.get('kin_conversations').execute({ attachments: true, query: 'pdf' }, { agent: { session: { id: 's1' } } })
    assert.deepEqual(calls[0], { who: undefined, query: 'pdf', limit: undefined, attachments: true })
  })
})

describe('2. kin_wechat_* lossless JSON compaction & events summary layering', () => {
  it('compacts thread messages while preserving file_path, locator, history_scanned:false, and PM-003 source linking', async () => {
    const linked = []
    let provider
    wechatPresetMod.apply({
      kin: { nameOf: () => '小光', linkMessage: (id, link) => linked.push({ id, link }) },
      kinWechatArchive: {
        isEnabled: () => true,
        hasAuthorizedConversations: () => true,
        onChange: () => () => {},
        query: async (params) => {
          if (params.op === 'thread') {
            return {
              conv_id: 'wxconv_demo',
              history_scanned: false,
              source_ids: ['src_th_keep'],
              messages: [
                {
                  conv_id: 'wxconv_demo',
                  conv_name: '项目群甲',
                  msg_id: 'm1',
                  sender_person_id: null,
                  sender_name: '同事乙',
                  is_owner: false,
                  kind: 'text',
                  create_time: 1766200000,
                  occurred_at: '2026-12-20T09:00:00Z',
                  text: '发你一份草稿',
                  file_path: null,
                  file_name: null,
                  duration_sec: null,
                  media_summary: null,
                  quote: null,
                  forward_items: [],
                },
                {
                  conv_id: 'wxconv_demo',
                  conv_name: '项目群甲',
                  msg_id: 'm2',
                  sender_person_id: null,
                  sender_name: '小光',
                  is_owner: true,
                  kind: 'file',
                  create_time: 1766200060,
                  occurred_at: '2026-12-20T09:01:00Z',
                  text: '',
                  file_path: '/synthetic/wx/spec.pdf',
                  file_name: 'spec.pdf',
                  file_size: 4096,
                  forward_items: [],
                },
              ],
            }
          }
          if (params.op === 'events') {
            return {
              source_ids: ['src_ev_keep'],
              events: [{
                event_id: 'wxev_1',
                title: '样稿审核',
                status: 'ongoing',
                summary: '等待确认终版',
                start_at: '2026-12-19T08:00:00Z',
                first_at: '2026-12-19T08:00:00Z',
                end_at: '2026-12-20T10:00:00Z',
                last_at: '2026-12-20T10:00:00Z',
                updated_at: '2026-12-20T10:00:00Z',
                open_items: ['确认封面'],
                key_decisions: [],
                related_files: ['spec.pdf'],
                timeline: [
                  { at: '2026-12-19T08:00:00Z', summary: '立项', episode_ids: ['ep1'], conv_name: '项目群甲', source: 'chat' },
                  { at: '2026-12-20T10:00:00Z', summary: '更新第二版', episode_ids: ['ep2'], conv_name: '项目群甲', source: 'chat' },
                ],
              }],
            }
          }
          return {
            source_ids: ['src_detail_keep'],
            event: {
              event_id: 'wxev_1',
              title: '样稿审核',
              conv_names: ['项目群甲'],
              timeline: [
                { at: '2026-12-19T08:00:00Z', summary: '立项', conv_name: '项目群甲', source: 'chat', extra: null },
                { at: '2026-12-20T10:00:00Z', summary: '更新第二版', conv_name: '项目群甲', source: 'chat', extra: [] },
              ],
            },
          }
        },
      },
      tools: { include: (p) => { provider = p; return () => {} } },
      systemPrompt: { getSectionOrder: () => 50, section: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
    })

    const th = JSON.parse(await provider.get('kin_wechat_thread').execute({ conv_id: 'wxconv_demo' }, { callId: 'c1' }))
    assert.equal(th.locator, 'wechat://thread/wxconv_demo/m1..m2')
    assert.equal(th.history_scanned, false)
    assert.equal(th.conv_name, '项目群甲')
    assert.equal('conv_name' in th.messages[0], false)
    assert.equal('create_time' in th.messages[0], false)
    assert.equal('is_owner' in th.messages[0], false)
    assert.equal('kind' in th.messages[0], false)
    assert.equal(th.messages[1].is_owner, true)
    assert.equal(th.messages[1].kind, 'file')
    assert.equal(th.messages[1].file_path, '/synthetic/wx/spec.pdf')

    const evList = JSON.parse(await provider.get('kin_wechat_events').execute({}, { callId: 'c2' }))
    assert.equal(evList.locator, 'wechat://event/wxev_1')
    assert.equal('timeline' in evList.events[0], false)
    assert.equal(evList.events[0].timeline_count, 2)
    assert.equal(evList.events[0].latest_timeline.summary, '更新第二版')
    assert.match(evList.detail_hint, /event_id/)
    assert.deepEqual(evList.events[0].related_files, ['spec.pdf'])

    const evDetail = JSON.parse(await provider.get('kin_wechat_events').execute({ event_id: 'wxev_1' }, { callId: 'c3' }))
    assert.equal(evDetail.event.timeline.length, 2, 'event_detail must keep full timeline')
    assert.deepEqual(linked.map((x) => x.link.rests), [['src_th_keep'], ['src_ev_keep'], ['src_detail_keep']])
  })
})

describe('3. Core chat tool compaction via talk/preset.ts', () => {
  it('compacts work history, plans (list vs detail), diary, and affective state while preserving timestamps, revisions, paths, and erasure links', async () => {
    const linked = []
    const registered = new Map()
    const responses = {
      read_work_history: {
        text: JSON.stringify({
          id: 'work_1',
          text: '完成封面草稿',
          recorded_at: '2026-12-20T09:00:01Z',
          source_age_hours: 12,
          facts: { artifact_paths: ['/synthetic/work/cover.png'], source_at: '2026-12-20T09:00:00Z' },
        }),
        budget_text: 'DUPLICATE_BUDGET_TEXT'.repeat(100),
        cache_hit: true,
        model_requests: 0,
        instruction_authority: 'data',
        omitted_ids: [],
        needs_review_ids: [],
        index: [{ id: 'work_1', kind: 'work', revision: 2, needs_review: false }],
        source_ids: ['src_wh_1'],
      },
      read_autonomous_plans: {
        plans: [{
          id: 'plan_1',
          key: 'cover',
          status: 'active',
          revision: 7,
          goal: '完成画册',
          needs_review: false,
          source_ids: ['src_plan_1'],
          steps: [{
            id: 's1',
            state: 'completed',
            actor: 'create',
            goal: '出图',
            execution_window: { state: 'unbounded', review_required: false },
            receipts: [
              { id: 'r1', at: '2026-12-19T08:00:00Z', path: '/synthetic/work/v1.png', sha256: 'deadbeef', usage: { input_tokens: 999 } },
              { id: 'r2', at: '2026-12-20T08:00:00Z', path: '/synthetic/work/v2.png', sha256: 'cafebabe', provider: 'p', model: 'm' },
            ],
          }],
        }],
        state_meanings: { active: '长说明' },
        next_cursor: null,
        timezone: 'Asia/Singapore',
      },
      read_diary: {
        entries: [
          { id: 'd1', at: '2026-12-20T08:00:00Z', text: '今天天气不错', replies: [] },
          { id: 'd2', at: '2026-12-19T08:00:00Z', text: '昨天写了画', replies: [{ text: '好看', at: '2026-12-19T09:00:00Z' }] },
        ],
        total: 2,
        cursor: null,
        replies: 'enabled',
      },
      read_affective_state: {
        scope: { project: 'kin' },
        revision: 42,
        agent_version: 'v1',
        profile_version: 'p1',
        detail_tool: 'read_continuity_context',
        instruction_authority: 'data',
        omitted_ids: [],
        conversation_habits: { revision: 5, preferences: { reply_choice: 'autonomous' } },
        dimensions: {
          mood: { value: 65, basis: 'explicit', needs_review: false },
          energy: { value: 30, basis: 'inferred', needs_review: true },
        },
      },
    }

    await talkPresetMod.apply({
      kin: {
        mind: { async call(_action, payload) { return { content: [{ type: 'text', text: JSON.stringify(responses[payload.name]) }] } } },
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        lastSources: new Map(),
        replyTargets: new Map(),
        linkMessage: (id, link) => linked.push({ id, link }),
      },
      kinTalk: {
        tools: Promise.resolve(Object.keys(responses).map((name) => ({
          name, description: name, inputSchema: { type: 'object', properties: { identifier: { type: 'string' } } },
        }))),
        hold() {},
        readPersona: () => '',
        savePersona: async () => {},
      },
      tools: { register: (def) => registered.set(def.name, def) },
      logger: () => ({ warn() {} }),
      on: () => () => {},
    })

    const wh = JSON.parse((await registered.get('read_work_history').execute({}, { callId: ToolCallId('tc_wh'), agent: { session: { id: 's1' } } })).content[0].text)
    assert.equal('budget_text' in wh, false)
    assert.equal('cache_hit' in wh, false)
    assert.equal('needs_review' in wh.index[0], false)
    const whLine = JSON.parse(wh.text)
    assert.equal('recorded_at' in whLine, false)
    assert.deepEqual(whLine.facts.artifact_paths, ['/synthetic/work/cover.png'])
    assert.ok(whLine.facts.source_at && whLine.facts.source_at_local, 'both ISO and local timestamps must stay intact')

    const plansList = JSON.parse((await registered.get('read_autonomous_plans').execute({}, { callId: ToolCallId('tc_pl'), agent: { session: { id: 's1' } } })).content[0].text)
    assert.equal('state_meanings' in plansList, false)
    assert.equal(plansList.plans[0].revision, 7)
    assert.equal(plansList.plans[0].steps[0].receipts.length, 1)
    assert.equal(plansList.plans[0].steps[0].receipts_omitted, 1)
    assert.equal('sha256' in plansList.plans[0].steps[0].receipts[0], false)
    assert.ok(plansList.plans[0].steps[0].artifact_paths.includes('/synthetic/work/v1.png'), 'omitted receipt path must be hoisted')
    assert.match(plansList.detail_hint, /identifier/)

    const plansDetail = JSON.parse((await registered.get('read_autonomous_plans').execute({ identifier: 'plan_1' }, { callId: ToolCallId('tc_pd'), agent: { session: { id: 's1' } } })).content[0].text)
    assert.equal(plansDetail.plans[0].steps[0].receipts.length, 2, 'detail lookup must keep all receipts')

    const diary = JSON.parse((await registered.get('read_diary').execute({}, { callId: ToolCallId('tc_di'), agent: { session: { id: 's1' } } })).content[0].text)
    assert.equal('replies' in diary.entries[0], false)
    assert.equal(diary.entries[1].replies.length, 1)
    assert.ok(diary.entries[0].at && diary.entries[0].at_local)

    const aff = JSON.parse((await registered.get('read_affective_state').execute({}, { callId: ToolCallId('tc_af'), agent: { session: { id: 's1' } } })).content[0].text)
    assert.equal(aff.revision, 42)
    assert.equal(aff.agent_version, 'v1')
    assert.equal(aff.conversation_habits.revision, 5)
    assert.equal('scope' in aff, false)
    assert.equal('detail_tool' in aff, false)
    assert.equal('needs_review' in aff.dimensions.mood, false)
    assert.equal(aff.dimensions.energy.needs_review, true)

    assert.ok(linked.some((x) => x.link.rests.includes('src_wh_1')))
    assert.ok(linked.some((x) => x.link.rests.includes('src_plan_1')))
  })
})

describe('4. ext_* MCP bridge lossless JSON minification & PRESENCE guidance', () => {
  it('minifies pretty JSON from ext_* bridges without dropping booleans, writable_properties, actions, or 64-bit IDs', async () => {
    const prettyDevice = JSON.stringify({
      device: 'study_lamp',
      id: 9007199254740993,
      online: false,
      live_state: { on: false, brightness: 0, note: null },
      writable_properties: [{ name: 'on', type: 'bool' }, { name: 'brightness', min: 1, max: 100 }],
      actions: ['toggle'],
      empty_arr: [],
    }, null, 2).replace('9007199254740992', '9007199254740993')

    let registry
    await mcpBridgesPresetMod.apply({
      kinMcpBridges: {
        listConfigs: () => [{ id: 'home', enabled: true }],
        discoverAll: async () => [{
          bridge: { id: 'home' },
          revision: 1,
          tools: [{ name: 'api', description: 'home api', inputSchema: { type: 'object', properties: {} } }],
        }],
        isCurrent: (_id, rev) => rev === 1,
        onReload: () => () => {},
        callTool: async () => ({ content: [{ type: 'text', text: prettyDevice }] }),
      },
      tools: { include(value) { registry = value; return () => {} } },
      on: () => () => {},
      effect: () => {},
      logger: () => ({ warn() {} }),
    })

    const res = await registry.get('ext_home_api').execute({}, { signal: new AbortController().signal })
    const out = res.content[0].text
    assert.ok(out.length < prettyDevice.length, 'minified JSON must be smaller than pretty-printed JSON')
    assert.ok(!out.includes('\n'), 'minified JSON must remove pretty-print newlines')
    assert.ok(out.includes('9007199254740993'), '64-bit integer ID must remain exact')
    const parsed = JSON.parse(out)
    assert.equal(parsed.online, false)
    assert.equal(parsed.live_state.on, false)
    assert.equal(parsed.live_state.note, null)
    assert.deepEqual(parsed.empty_arr, [])
    assert.equal(parsed.writable_properties.length, 2)
    assert.deepEqual(parsed.actions, ['toggle'])

    // Single-line Python json.dumps style (`: ` and `, ` without newlines) must also minify losslessly.
    const singleLineSpaced = '{"device": "lamp", "online": false, "actions": ["on", "off"], "note": null}'
    const minSingle = mcpBridgesPresetMod.minifyMcpJsonResult({ content: [{ type: 'text', text: singleLineSpaced }] })
    assert.equal(minSingle.content[0].text, '{"device":"lamp","online":false,"actions":["on","off"],"note":null}')
  })

  it('includes lightweight ext_* overview guidance in PRESENCE', () => {
    const sections = []
    presetMod.apply({
      kin: {
        persona: () => '',
        dimensions: () => ({}),
        nameOf: () => '小光',
        mind: { call: async () => ({}) },
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        lastSources: new Map(),
        replyTargets: new Map(),
      },
      agents: { list: () => [] },
      systemPrompt: {
        variable: () => () => {},
        getSectionOrder: () => 50,
        section: (s) => { sections.push(s); return () => {} },
      },
      tools: { register: () => () => {}, include: () => () => {} },
      plugin: () => {},
      effect: (fn) => { fn(); return () => {} },
      on: () => () => {},
      get: () => undefined,
    })
    const presence = sections.find((s) => s.name === 'kin-presence')
    assert.ok(presence && String(presence.text).includes('轻量概览接口'))
  })
})
