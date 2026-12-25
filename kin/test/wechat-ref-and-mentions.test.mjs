import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const temp = mkdtempSync(join(root, '.test-channel-refs-'))
after(() => rmSync(temp, { recursive: true, force: true }))
const dir = () => mkdtempSync(join(temp, 'data-'))
const entries = ['channels/wechat-ref', 'channels/wechat', 'channels/feishu', 'mentions', 'contact/conversations', 'contact/deliveries', 'index']
await build({
  entryPoints: entries.map(name => join(root, 'src', name + '.ts')), outdir: temp,
  platform: 'node', format: 'esm', bundle: true, splitting: true, packages: 'external',
})
const [
  { ID_FIELDS, idsOf, parseWeixinJson, RecentTextStore }, { WeChat }, { Feishu },
  { extractMentions, matchesMention }, { Conversations, isNearDuplicateReply }, { Deliveries }, { sourceIndex },
] = await Promise.all(entries.map(name => import(pathToFileURL(join(temp, name + '.js')))))

const maxId = '18446744073709551615'
test('iLink preserves every unsigned ID before parsing and leaves content and other numbers alone', () => {
  const fields = ['svrid', 'svr_id', 'server_id', 'msg_id', 'msgid', 'message_id', 'new_msg_id']
  assert.deepEqual(ID_FIELDS, [...fields, 'client_id'])
  const values = fields.map((_, i) => String(BigInt(maxId) - BigInt(i)))
  const raw = fields.map((name, i) => `"${name}" : ${values[i]}`).join(',')
  const parsed = parseWeixinJson(`{"msgs":[{${raw},"client_id":"sample"}],"text":${JSON.stringify(raw)},"ret":0,"msg_id":7}`)
  assert.deepEqual(idsOf(parsed.msgs[0]), [...values, 'sample'])
  assert.equal(parsed.text, raw)
  assert.equal(parsed.ret, 0)
  assert.equal(parsed.msg_id, '7')
  assert.deepEqual(idsOf({ svrid: 0, msg_id: '0', server_id: ' ', msgid: 42, new_msg_id: '42', client_id: null }), ['42'])
  assert.deepEqual(idsOf(undefined), [])
})

test('recent texts keep LRU order and erase all aliases across restarts', () => {
  const file = join(dir(), 'refs.json')
  const first = new RecentTextStore(file, 2)
  first.remember(['a', 'alias'], 'first')
  first.remember(['b'], 'second')
  assert.equal(first.lookup(['missing', 'alias']), 'first')
  first.flush()
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const second = new RecentTextStore(file, 2)
  second.remember(['c'], 'third')
  assert.equal(second.lookup(['b']), undefined)
  assert.equal(second.lookup(['a']), 'first')
  second.forget(new Set(['alias']))
  const last = new RecentTextStore(file)
  assert.equal(last.lookup(['alias', 'a']), undefined)
  assert.equal(last.lookup(['c']), 'third')
  assert.doesNotMatch(readFileSync(file, 'utf8'), /first|second/)
})

const direct = { chat: 'sample-chat', kind: 'direct' }
const openWeChat = path => new WeChat({ baseUrl: 'https://example.invalid' }, path, () => {}, () => {})
const incoming = (message_id, text, ref_msg) => ({
  message_id, message_type: 1, from_user_id: direct.chat, context_token: 'sample',
  item_list: [{ type: 1, text_item: { text }, ref_msg }],
})

test('WeChat resolves both directions by ID across restart and never caches a nested quotation', async t => {
  const path = dir()
  const wx = openWeChat(path)
  const otherId = '18446744073709551614'
  t.mock.method(globalThis, 'fetch', async url => new Response(url.endsWith('/getupdates')
    ? `{"msgs":[{"svrid":${maxId},"message_id":${otherId},"from_user_id":"sample-chat","context_token":"sample","item_list":[{"type":1,"text_item":{"text":"收件样例"}}]}]}`
    : '{"ret":0,"message_id":18446744073709551613}'))
  const { msgs } = await wx.post('ilink/bot/getupdates', {})
  await wx.take(msgs[0])
  assert.equal((await wx.send(direct, { text: '发件样例' }, 'out:0')).state, 'accepted')
  await wx.close()

  const resumed = openWeChat(path)
  const texts = []
  resumed.inbound = m => texts.push(m.text)
  await resumed.take(incoming('q1', '追问', { svr_id: maxId }))
  await resumed.take(incoming('q2', '再问', { title: ' 示例 ', message_item: { msgid: '18446744073709551613' } }))
  await resumed.take(incoming('q3', '续问', { message_id: 'q1' }))
  await resumed.take(incoming('q4', '下一条', { message_id: otherId, message_item: { text_item: { text: '行内原文' } } }))
  assert.deepEqual(texts, ['[引用: 收件样例]\n追问', '[引用: 示例 | 发件样例]\n再问', '[引用: 追问]\n续问', '[引用: 行内原文]\n下一条'])
  resumed.eraseRequests(new Set(['wechat:' + otherId, 'out']))
  await resumed.close()
  assert.equal(JSON.parse(readFileSync(join(path, 'state.json'))).sent['out:0'], undefined)
  assert.doesNotMatch(readFileSync(join(path, 'recent-refs.json'), 'utf8'), /收件样例|发件样例/)
  const reopened = openWeChat(path)
  reopened.inbound = m => texts.push(m.text)
  await reopened.take(incoming('q5', '收到', { new_msg_id: maxId }))
  await reopened.take(incoming('q6', '收到', { server_id: '18446744073709551613', title: ' 旧标题 ' }))
  assert.deepEqual(texts.slice(-2), ['[引用: 一条较早的消息（无法还原原文）]\n收到', '[引用: 旧标题]\n收到'])
  await reopened.close()
})

test('WeChat does not restore erased requests on late acceptance or remember an unconfirmed send', async t => {
  const path = dir()
  const wx = openWeChat(path)
  await wx.take(incoming('seed', '起点'))
  const response = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async () => response.promise)
  const sending = wx.send(direct, { text: '待删除' }, 'late:0')
  wx.eraseRequests(new Set(['late:0']))
  response.resolve(new Response('{"message_id":59}'))
  await sending
  globalThis.fetch.mock.mockImplementation(async () => new Response('{"ret":1,"message_id":61}'))
  assert.equal((await wx.send(direct, { text: '未确认' }, 'unsure:0')).state, 'unknown')
  await wx.close()
  assert.doesNotMatch(readFileSync(join(path, 'recent-refs.json'), 'utf8'), /待删除|未确认/)
  assert.equal(JSON.parse(readFileSync(join(path, 'state.json'))).sent['late:0'], undefined)
})

const candidates = [
  { id: 'short', names: ['石'] }, { id: 'rock', names: ['磐石 🪨️'] },
  { id: 'basic', names: ['Claude'] }, { id: 'pro', names: ['Claude Pro'] },
  { id: 'all', names: ['all'] }, { id: 'star', names: ['all star'] },
  { id: 'thai', names: ['มะลิ'] },
]
test('mentions match unspaced names, emoji aliases, selectors and full-width signs', () => {
  assert.deepEqual(extractMentions('请＠磐石你看下 @磐石 🪨 @มะลิช่วย', candidates), ['rock', 'thai'])
  assert.ok(matchesMention('@磐石 🪨️', candidates[1]))
  assert.ok(matchesMention('@☀️', { id: 'sun', names: ['☀'] }))
  assert.deepEqual(extractMentions('@石头 @石2', candidates), [])
  assert.deepEqual(extractMentions('@石，收到', candidates), ['short'])
})
test('mentions pick the longest name once per position and skip ASCII continuations, email and URL paths', () => {
  assert.deepEqual(extractMentions('＠cLaUdE Pro @all star @CLAUDE', candidates), ['pro', 'star', 'basic'])
  assert.deepEqual(extractMentions('@all2 @Claude_x @ClaudeX sample@Claude.invalid https://x.invalid/@all x.invalid/@磐石', candidates), [])
})

const group = { chat: 'group', kind: 'group' }
const groupMessage = (id, at, text, mentions = []) => ({ ...group, id, at, type: 'text', content: JSON.stringify({ text }), mentions })
test('Feishu detects missing or partial group mentions while respecting structured identities', async () => {
  const f = new Feishu({}, dir(), () => {})
  f.api = async () => ({ bot: { open_id: 'bot', app_name: '磐石 🪨' } })
  const read = (text, mentions) => f.read(groupMessage('sample', 1, text, mentions))
  const other = { key: '@_other', id: 'person', name: 'Kin' }
  assert.equal((await read('＠磐石你看下')).mentioned, true)
  assert.equal((await read('@_other @kIn 看下', [other])).mentioned, true)
  assert.equal((await read('@_other', [other])).mentioned, false)
  assert.equal((await read('@_who', [{ key: '@_who', name: '磐石' }])).mentioned, true)
  assert.equal((await read('@_bot 收到', [{ key: '@_bot', id: 'bot' }])).text, '收到')
  assert.equal((await read('sample@Kin.invalid')).mentioned, false)
  assert.equal((await f.read({ ...groupMessage('direct', 2, '@Kin'), ...direct })).mentioned, false)
  await f.close()
})

test('Feishu replies to the latest group input only when enabled, including retries after newer pushes', async t => {
  const requests = []
  const domain = 'https://example.invalid'
  const normal = domain + '/open-apis/im/v1/messages?receive_id_type=chat_id'
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, method: init.method, body: JSON.parse(init.body) })
    return Response.json(requests.length === 1 ? { code: 0 } : { code: 0, data: { message_id: 'sent' } })
  })
  const part = { text: '答复' }
  const f = new Feishu({ domain, replyInThread: true }, dir(), () => {})
  f.tenant = async () => 'synthetic'
  const push = async (message_id, create_time) => {
    await f.pushed({ header: { event_type: 'im.message.receive_v1' }, event: {
      sender: { sender_type: 'user' }, message: {
        message_id, create_time, chat_id: group.chat, thread_id: 'topic', message_type: 'text', content: '{"text":"示例"}',
      },
    } })
    await f.intake.get(group.chat)
  }
  await push('recent', 20)
  f.api = async () => ({ items: [{ message_id: 'older', create_time: 10, thread_id: 'topic', msg_type: 'text',
    sender: { sender_type: 'user' }, body: { content: '{"text":"早些时候"}' } }] })
  await f.catchUp()
  assert.equal((await f.send(group, part, 'one')).state, 'unknown')
  await push('new', 30)
  assert.equal((await f.send(group, part, 'one', true)).state, 'accepted')
  assert.deepEqual(requests[0], requests[1])
  assert.ok(requests[0].body.uuid)
  assert.deepEqual(requests[0], {
    url: domain + '/open-apis/im/v1/messages/recent/reply', method: 'POST',
    body: { content: JSON.stringify(part), msg_type: 'text', reply_in_thread: true, uuid: requests[0].body.uuid },
  })
  await f.send(group, part, 'two')
  assert.equal(requests.at(-1).url, domain + '/open-apis/im/v1/messages/new/reply')
  await f.send({ ...group, chat: 'empty' }, part, 'three')
  await f.send(direct, part, 'four')
  await f.close()
  const defaultBot = new Feishu({ domain }, dir(), () => {})
  defaultBot.tenant = async () => 'synthetic'
  await defaultBot.take(groupMessage('root', 5, '示例'))
  await defaultBot.send(group, part, 'five')
  await defaultBot.close()
  assert.deepEqual(requests.slice(-3).map(r => r.body.receive_id), ['empty', direct.chat, group.chat])
  for (const request of requests.slice(-3)) {
    assert.equal(request.url, normal)
    assert.equal(request.body.reply_in_thread, undefined)
  }
})

function hostFixture() {
  const dataDir = dir()
  const host = {
    file: name => join(dataDir, name), load: (_, fallback) => fallback, save() {}, log: assert.fail,
    model: { messageLinks: new Map(), erased: new Map(), forgetSources() {} },
    sensitiveRefs: { sourceIdsIn: () => [], isErased: () => false, markErased() {}, purgeBySources() {} },
    conversation: async () => ({ sessionId: 'session' }),
    conversations: () => ({ room: { sessionId: 'session', channel: 'wechat', address: direct } }),
    timeline: { landed() {} }, ms: () => 0,
    mind: { call: async () => ({ source_id: 'source' }) },
    ctx: { get: name => name === 'kin' ? index : undefined },
  }
  const index = sourceIndex(host, () => ({ sources: [], inputs: [] }))
  return Object.assign(host, index)
}

test('forgetting an ingested source purges offline WeChat references and dependent delivery parts', async t => {
  const host = hostFixture()
  const path = host.file('channels/wechat')
  const wx = openWeChat(path)
  const deliveries = new Deliveries(host, () => undefined, async () => {})
  const people = { people: [{ id: 'person:demo', name: '样例', accounts: { wechat: direct.chat } }], groups: [] }
  const conversation = new Conversations(host, () => people, () => deliveries, () => undefined, () => {}, () => ({ kind: 'reply' }))
  t.after(() => conversation.close())
  let received
  wx.inbound = m => { received = m }
  await wx.take(incoming('seed', '清理收件'))
  await conversation.take(received, Date.now())
  t.mock.method(globalThis, 'fetch', async () => new Response('{"message_id":72}'))
  const part = { text: '清理发件' }
  deliveries.open({ id: 'draft', kind: 'reply', key: 'room', recipient: 'person:demo', transport: 'wechat', to: direct, parts: [part], sourceIds: ['source'] })
  await wx.send(direct, part, 'draft:0')
  await wx.close()
  await host.forgot(['source'])
  assert.deepEqual(JSON.parse(readFileSync(join(path, 'recent-refs.json'))), [])
  assert.deepEqual(JSON.parse(readFileSync(join(path, 'state.json'))).sent, {})
})

const reply = '蓝色样品已经整理好，明天上午可以查看。'
const variant = '蓝色样品已经整理好，明天下午可以查看。'
test('bigram Dice counts pairs with multiplicity, ignores short replies and supports thresholds', () => {
  assert.ok(isNearDuplicateReply(reply, variant))
  assert.ok(!isNearDuplicateReply(reply, variant, 1))
  assert.ok(!isNearDuplicateReply(reply, '下一班列车从总站出发，沿途停靠八座车站。'))
  assert.ok(!isNearDuplicateReply('收到', '收到'))
  assert.ok(!isNearDuplicateReply('😀'.repeat(8), '😀'.repeat(8)))
  assert.ok(!isNearDuplicateReply('a'.repeat(40), 'a'.repeat(12)))
  assert.ok(isNearDuplicateReply('abcdefghijkl', 'abcdefghijkl'))
})

test('only accepted replies guard follow-ups, including streamed bubbles, until a person speaks or ten minutes elapse', async t => {
  const host = hostFixture()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const sent = []
  const transport = { send: async (_, part) => { sent.push(part.text); return { state: 'accepted' } } }
  const deliveries = new Deliveries(host, () => transport, async () => {})
  const conversations = new Conversations(host, () => ({}), () => deliveries, () => transport, () => {}, () => ({ kind: 'reply' }))
  t.after(() => conversations.close())
  const events = []
  const session = { id: 'session', get seq() { return events.length }, eventAt: seq => events[seq] }
  const input = kind => events.push({ type: 'user/message', data: { source: { kind } } })
  const answer = text => events.push({ type: 'assistant/message', data: {
    turn: 1, step: events.length, message: { id: 'answer-' + events.length, content: [{ type: 'text', text }] },
  } })
  const forward = async () => {
    conversations.forward(session)
    await conversations.queue('room', async () => {})
  }
  input('kin-channel')
  answer(reply)
  answer(variant)
  await forward()
  assert.deepEqual(sent, [reply])
  input('schedule')
  const attemptId = 'sample'
  conversations.stream(session, { type: 'start', turn: 1, step: events.length, attemptId })
  conversations.stream(session, { type: 'chunk', attemptId, chunk: { type: 'text-delta', index: 0, text: reply + '\n\n' } })
  answer(reply + '\n\n请查收。')
  await forward()
  assert.deepEqual(sent, [reply])
  input('kin-channel')
  answer(reply)
  await forward()
  input('user')
  answer(variant)
  await forward()
  assert.deepEqual(sent, [reply, reply, variant])
  now += 599_999
  input('kin-context')
  answer(reply)
  await forward()
  assert.equal(sent.length, 3)
  now++
  answer(reply)
  await forward()
  assert.deepEqual(sent, [reply, reply, variant, reply])
  await host.forgot(['answer-' + (events.length - 1)])
  answer(reply)
  await forward()
  assert.equal(sent.length, 5)
})
