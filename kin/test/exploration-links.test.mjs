/**
 * Unit and integration tests for verified exploration link sharing:
 * - URL sanitization, proxy unwrapping, and relevance ranking (`contact/links.ts`)
 * - Prompt injection and omission parity in `contact/draft.ts`
 * - Proactive link collection, erasure filtering, `shown_ids` provenance, and bubble unwrapping (`contact/proactive.ts`)
 * - Exploration report source rendering without internal/receipt leaks (`render.ts`)
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-exploration-links-'))
const outDir = join(buildDir, 'dist')

let linksMod
let draftMod
let proactiveMod
let deliveriesMod
let renderMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/contact/links.ts'),
      join(kinRoot, 'src/contact/draft.ts'),
      join(kinRoot, 'src/contact/proactive.ts'),
      join(kinRoot, 'src/contact/deliveries.ts'),
      join(kinRoot, 'src/render.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  linksMod = await import(pathToFileURL(join(outDir, 'contact/links.js')).href)
  draftMod = await import(pathToFileURL(join(outDir, 'contact/draft.js')).href)
  proactiveMod = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href)
  deliveriesMod = await import(pathToFileURL(join(outDir, 'contact/deliveries.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

function makeHost(dataDir, { conversations = {}, mindCall, llmStream } = {}) {
  const store = new Map()
  const forgotHooks = []
  const host = {
    config: { dataDir },
    file: (...parts) => join(dataDir, ...parts),
    load: (name, fallback) => (store.has(name) ? structuredClone(store.get(name)) : structuredClone(fallback)),
    save: (name, value) => store.set(name, structuredClone(value)),
    log: () => {},
    ms: (n) => n,
    replying: () => false,
    conversations: () => conversations,
    conversation: async (key, meta) => {
      conversations[key] ??= { sessionId: `sess_${key}`, ...meta }
      return conversations[key]
    },
    onForgot: (fn) => forgotHooks.push(fn),
    model: { erased: new Set() },
    sensitiveRefs: {
      isErased: (ids) => ids.some((id) => host.model.erased.has(id)),
      sourceIdsIn: () => [],
    },
    mind: {
      call: async (action, args) => mindCall(action, args),
      run: async (action, args) => mindCall(action, args),
    },
    ctx: {
      get: (name) => {
        if (name === 'kin') {
          return {
            persona: () => '你是 Kin。',
            dimensions: () => ({}),
            nameOf: (id) => (id === 'person:person_a' ? '小光' : '林溪'),
          }
        }
        if (name === 'kinTransports') {
          return {
            get: () => ({ status: () => ({ state: 'connected' }) }),
            stickers: () => [],
          }
        }
        return undefined
      },
      llm: {
        stream: llmStream,
      },
    },
  }
  return host
}

describe('contact/links.ts — cleanShareableUrl, unwrapProxyUrlsInText, rankShareableLinks', () => {
  it('cleans normal public URLs and unwraps r.jina.ai (including uppercase, http, nested) and YouTube oEmbed', () => {
    assert.equal(
      linksMod.cleanShareableUrl('  https://example.invalid/posts/keyboard-guide?lang=zh#top  '),
      'https://example.invalid/posts/keyboard-guide?lang=zh#top',
    )
    assert.equal(
      linksMod.cleanShareableUrl('http://example.invalid/articles/1'),
      'http://example.invalid/articles/1',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://r.jina.ai/https://example.invalid/note/42'),
      'https://example.invalid/note/42',
    )
    assert.equal(
      linksMod.cleanShareableUrl('http://R.JINA.AI/http://example.invalid/note/43'),
      'http://example.invalid/note/43',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://r.jina.ai/https://r.jina.ai/https://example.invalid/deep'),
      'https://example.invalid/deep',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dsynth12345&format=json'),
      'https://www.youtube.com/watch?v=synth12345',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://youtube.com/oembed?url=https%3A%2F%2Fyoutu.be%2Fsynth67890'),
      'https://youtu.be/synth67890',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://r.jina.ai/https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dnested99&format=json'),
      'https://www.youtube.com/watch?v=nested99',
    )
    // Handles `@` in paths (e.g. creator handles) without confusing them for credentials.
    assert.equal(
      linksMod.cleanShareableUrl('https://example.invalid/@creator/story'),
      'https://example.invalid/@creator/story',
    )
    // Public IP boundaries just outside RFC1918 172.16-31.x remain allowed.
    assert.equal(linksMod.cleanShareableUrl('http://172.15.0.1/page'), 'http://172.15.0.1/page')
    assert.equal(linksMod.cleanShareableUrl('http://172.32.0.1/page'), 'http://172.32.0.1/page')
    // Strips trailing ASCII/CJK punctuation and unbalanced closing brackets cleanly.
    assert.equal(
      linksMod.cleanShareableUrl('https://r.jina.ai/https://example.invalid/post。'),
      'https://example.invalid/post',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://example.invalid/wiki/Item_(demo)).'),
      'https://example.invalid/wiki/Item_(demo)',
    )
    assert.equal(
      linksMod.cleanShareableUrl('https://example.invalid/post]」'),
      'https://example.invalid/post',
    )
    // Percent-encoded space in legitimate paths stays allowed.
    assert.equal(
      linksMod.cleanShareableUrl('https://example.invalid/guide%20v1'),
      'https://example.invalid/guide%20v1',
    )
  })

  it('rejects non-HTTP schemes, local paths, credentials, localhost/private/link-local/loopback hosts, and raw assets', () => {
    const rejected = [
      '',
      '   ',
      'memory://src_00000000000000000000000000000001',
      'wechat://event/evt_1',
      'computer://current-context',
      'computer://app/notes',
      'file:///etc/hosts',
      '/synthetic/local/note.md',
      'javascript:alert(1)',
      'ftp://example.invalid/file',
      'https://user:pass@example.invalid/private',
      'https://token@example.invalid/private',
      'https://:@example.invalid/private',
      'https://r.jina.ai/https://user:pass@example.invalid/private',
      'http://localhost:3000/status',
      'http://sub.localhost/status',
      'http://localhost./status',
      'http://printer.local/panel',
      'http://service.internal/health',
      'http://intranet/page',
      'http://127.0.0.1:8080/api',
      'http://127.1/api',
      'http://0.0.0.0/',
      'http://10.0.0.5/internal',
      'http://172.16.0.1/internal',
      'http://172.31.255.254/internal',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/',
      'http://[::]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[2002:7f00:0001::1]/',
      'http://[2001::1]/',
      'https://r.jina.ai/http://127.0.0.1/secret',
      'https://r.jina.ai/',
      'https://r.jina.ai/not-a-url',
      'https://www.youtube.com/oembed?format=json',
      'https://www.youtube.com/oembed?url=http://127.0.0.1/secret',
      'https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D%5B%E5%B7%B2%E5%88%A0%E9%99%A4%5D',
      'https://www.youtube.com/oembed?url=https%3A%2F%2Fexample.invalid%2Fa%0Ab',
      'https://example.invalid/api/oembed?url=https://example.invalid/page',
      'https://example.invalid/api/%6fembed?url=https://example.invalid/page',
      'https://example.invalid/app.js',
      'https://example.invalid/app.js?v=2',
      'https://example.invalid/api/file.%6a%73',
      'https://example.invalid/api/data.%6a%73%6f%6e',
      'https://example.invalid/chunk.mjs',
      'https://example.invalid/loader.cjs',
      'https://example.invalid/theme.css',
      'https://example.invalid/data.json',
      'https://example.invalid/app.js.map',
      'https://example.invalid/feed.xml',
      'https://example.invalid/[已删除]/post',
      'https://example.invalid/%5B%E5%B7%B2%E5%88%A0%E9%99%A4%5D/post',
      'https://example.invalid/100%/%5B%E5%B7%B2%E5%88%A0%E9%99%A4%5D/post',
      'https://example.invalid/a%0Ab',
    ]
    for (const candidate of rejected) {
      assert.equal(linksMod.cleanShareableUrl(candidate), null, `expected rejection for ${candidate}`)
    }
  })

  it('unwrapProxyUrlsInText unwraps r.jina.ai URLs in prose while preserving CJK/ASCII punctuation and balanced parens', () => {
    assert.equal(
      linksMod.unwrapProxyUrlsInText('刚看到这篇 https://r.jina.ai/https://example.invalid/post，超有意思！'),
      '刚看到这篇 https://example.invalid/post，超有意思！',
    )
    assert.equal(
      linksMod.unwrapProxyUrlsInText('详情见（https://R.JINA.AI/http://example.invalid/a?x=1）。'),
      '详情见（http://example.invalid/a?x=1）。',
    )
    assert.equal(
      linksMod.unwrapProxyUrlsInText('See (https://r.jina.ai/https://example.invalid/wiki/Rust_(lang)).'),
      'See (https://example.invalid/wiki/Rust_(lang)).',
    )
    assert.equal(
      linksMod.unwrapProxyUrlsInText('顺手看视频：https://r.jina.ai/https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dvid01&format=json！'),
      '顺手看视频：https://www.youtube.com/watch?v=vid01！',
    )
    assert.equal(
      linksMod.unwrapProxyUrlsInText('普通链接 https://example.invalid/keep 不变。'),
      '普通链接 https://example.invalid/keep 不变。',
    )
  })

  it('rankShareableLinks deduplicates by cleaned URL, ranks by CJK/English overlap, preserves tie order, and respects maxCount', () => {
    const ranked = linksMod.rankShareableLinks([
      { url: 'https://example.invalid/cat', title: '猫咪午睡图鉴' },
      { url: 'https://r.jina.ai/https://example.invalid/kb-1', title: '客制化机械键盘轴体手感评测' },
      { url: 'https://example.invalid/kb-1', title: '重复条目应被去重' },
      { url: 'https://example.invalid/tea', title: '乌龙茶冲泡笔记' },
      { url: 'https://example.invalid/kb-rust', title: 'Rust 固件机械键盘教程' },
      { url: 'memory://src_00000000000000000000000000000001', title: '非法链接应被过滤' },
    ], '分享刚逛到的机械键盘手感评测', 3)

    assert.equal(ranked.length, 3)
    assert.equal(ranked[0].url, 'https://example.invalid/kb-1')
    assert.equal(ranked[0].title, '客制化机械键盘轴体手感评测')
    assert.equal(ranked[1].url, 'https://example.invalid/kb-rust')
    // Tie among score-0 items preserves original order (cat before tea).
    assert.equal(ranked[2].url, 'https://example.invalid/cat')
  })
})

describe('contact/draft.ts — prompt inclusion of verified links and backward parity', () => {
  it('includes occasion.links block in prompt facts when provided and omits it when absent', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-draft-links-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const capturedPrompts = []
    const host = makeHost(dataDir, {
      mindCall: async () => ({ rendered_text: '', recent_dialogue: [] }),
      llmStream: async function* (req) {
        capturedPrompts.push({ system: req.system, user: req.messages[0].content[0].text })
        const text = JSON.stringify({ action: 'send', bubbles: ['刚看到这篇超有趣\nhttps://example.invalid/post'], reason: 'share' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })

    await draftMod.draft(host, {
      who: '小光',
      scope: { channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' },
      wishes: [{ id: 'des_1', topic: '分享有趣文章', content: '给小光看看刚逛到的帖子' }],
      links: [{ title: '机械键盘轴体评测', url: 'https://example.invalid/post', topic: '键盘' }],
    })
    await draftMod.draft(host, {
      who: '小光',
      scope: { channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' },
      wishes: [{ id: 'des_2', topic: '普通问候', content: '随便打个招呼' }],
    })

    assert.equal(capturedPrompts.length, 2)
    assert.match(capturedPrompts[0].system, /裸链接单独换行/)
    assert.match(capturedPrompts[0].system, /Markdown/)
    assert.match(capturedPrompts[0].user, /这次提到的探索里核验过的原始链接/)
    assert.match(capturedPrompts[0].user, /"title":"机械键盘轴体评测"/)
    assert.match(capturedPrompts[0].user, /"url":"https:\/\/example\.invalid\/post"/)
    assert.doesNotMatch(capturedPrompts[1].user, /这次提到的探索里核验过的原始链接/)
  })
})

describe('contact/proactive.ts — exploration link collection, erasure, shown_ids, and safety-net unwrap', () => {
  it('collects links via exploration_id, activity_ref, and evidence source_id (when exploration_id is null), filters erased sources, merges shown_ids, and unwraps r.jina.ai in bubbles', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-proactive-links-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))

    const linkCalls = []
    const settledArgs = []
    const capturedUserPrompts = []
    const sentParts = []
    const conversations = {
      'wechat:owner': { sessionId: 'sess_wx_owner', channel: 'wechat', recipient: 'person:person_a', address: { chat: 'owner_wx', kind: 'direct' } },
    }
    const liveSrc = 'src_00000000000000000000000000000101'
    const erasedSrc = 'src_00000000000000000000000000000102'
    const activitySrc = 'src_00000000000000000000000000000103'

    const host = makeHost(dataDir, {
      conversations,
      llmStream: async function* (req) {
        capturedUserPrompts.push(req.messages[0].content[0].text)
        const text = JSON.stringify({
          action: 'send',
          bubbles: [
            '刚逛到一篇咖啡手冲攻略挺好玩的',
            'https://r.jina.ai/https://example.invalid/coffee-guide，可以顺手看看！',
          ],
          reason: 'share exploration link',
        })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      mindCall: async (action, args) => {
        if (action === 'creations') return { creations: [] }
        if (action === 'exploration-links') {
          linkCalls.push(args)
          return {
            links: [
              {
                url: 'https://r.jina.ai/https://example.invalid/coffee-guide',
                title: '手冲咖啡水温指南',
                exploration_id: 'explore_coffee',
                source_id: liveSrc,
                topic: '手冲咖啡',
              },
              {
                url: 'https://example.invalid/erased-article',
                title: '已删探索里的链接',
                exploration_id: 'explore_erased',
                source_id: erasedSrc,
              },
              {
                url: 'http://127.0.0.1:9000/local',
                title: '内网地址应丢弃',
                source_id: activitySrc,
              },
            ],
            source_ids: [liveSrc, erasedSrc, activitySrc],
          }
        }
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') {
          return {
            state: 'drafting',
            id: 'attempt_links_1',
            desires: [
              {
                id: 'des_cross_turn',
                topic: '手冲咖啡攻略',
                content: '想把刚看到的手冲咖啡指南分享给小光',
                exploration_id: null,
                evidence: [
                  { source_id: liveSrc, namespace: 'kin-exploration', source_key: 'explore_coffee' },
                  { source_id: erasedSrc, namespace: 'kin-exploration', source_key: 'explore_erased' },
                ],
                activity_ref: { kind: 'exploration', id: 'explore_extra', source_id: activitySrc },
              },
            ],
          }
        }
        if (action === 'memory-context') return { rendered_text: '', recent_dialogue: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle') {
          settledArgs.push(args)
          return { state: args.state }
        }
        return { ok: true }
      },
    })
    host.model.erased.add(erasedSrc)

    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      id: 'wechat',
      send: async (_to, part, id) => {
        sentParts.push({ id, part })
        return { state: 'accepted', platformId: id }
      },
    }), async () => {})

    const people = { people: [{ id: 'person:person_a', name: '小光', accounts: { wechat: 'owner_wx' }, proactive: true }], groups: [] }
    const rules = { enabled: true, maxPerDay: 5, minGapMinutes: 0, quietStart: '23:59', quietEnd: '00:00', timezone: 'UTC' }
    const activities = { 'person:person_a': { via: 'wechat:owner', heard: '2026-01-01T00:00:00.000Z' } }

    const reaching = new proactiveMod.Reaching(
      host,
      () => people,
      () => rules,
      (id) => activities[id] ?? {},
      (id, ch) => { activities[id] = { ...(activities[id] ?? {}), ...ch } },
      deliveries,
      { queue: (_k, fn) => fn(), backlog: () => [], considered: () => {} },
    )

    const result = await reaching.round()
    assert.equal(result.state, 'complete', result.reason)

    // Verified Core lookup args included exploration_id from activity_ref and non-erased source_ids from evidence & activity_ref.
    assert.equal(linkCalls.length, 1)
    assert.deepEqual(linkCalls[0].exploration_ids, ['explore_extra'])
    assert.ok(linkCalls[0].source_ids.includes(liveSrc))
    assert.ok(linkCalls[0].source_ids.includes(activitySrc))
    assert.ok(!linkCalls[0].source_ids.includes(erasedSrc), 'erased source_id must not be queried')
    assert.equal(linkCalls[0].limit, 24)

    // Draft prompt received cleaned live link, NOT erased link and NOT private IP.
    assert.equal(capturedUserPrompts.length, 1)
    assert.match(capturedUserPrompts[0], /https:\/\/example\.invalid\/coffee-guide/)
    assert.doesNotMatch(capturedUserPrompts[0], /erased-article/)
    assert.doesNotMatch(capturedUserPrompts[0], /127\.0\.0\.1/)

    // Outgoing bubbles had r.jina.ai unwrapped before settle and send, preserving CJK punctuation.
    assert.equal(sentParts.length, 2)
    assert.equal(sentParts[1].part.text, 'https://example.invalid/coffee-guide，可以顺手看看！')
    assert.equal(settledArgs.length, 1)
    assert.equal(settledArgs[0].outbound.bubbles[1], 'https://example.invalid/coffee-guide，可以顺手看看！')
    assert.ok(settledArgs[0].shown_ids.includes(liveSrc), 'shown_ids must include exploration link provenance')
    assert.ok(!settledArgs[0].shown_ids.includes(erasedSrc), 'shown_ids must exclude erased source')

    // Delivery itself carries matched link source provenance for erasure reach.
    const delivery = deliveries.get('attempt_links_1')
    assert.ok(delivery.sourceIds?.includes(liveSrc))
  })

  it('skips Core lookup when wishes have no exploration refs and never breaks proactive send if exploration-links fails', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-proactive-links-fallback-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))

    let linkCalls = 0
    let wishMode = 'plain'
    const sent = []
    const conversations = { app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' } }
    const host = makeHost(dataDir, {
      conversations,
      llmStream: async function* () {
        const bubble = wishMode === 'plain' ? '今天天气真不错' : '刚查到一个有意思的冷知识'
        const text = JSON.stringify({ action: 'send', bubbles: [bubble], reason: 'chat' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      mindCall: async (action, args) => {
        if (action === 'creations') return { creations: [] }
        if (action === 'exploration-links') {
          linkCalls++
          throw new Error('simulated-core-unavailable')
        }
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') {
          return {
            state: 'drafting',
            id: `attempt_${wishMode}`,
            desires: wishMode === 'plain'
              ? [{ id: 'des_plain', topic: '闲聊', content: '打个招呼' }]
              : [{ id: 'des_exp', topic: '分享探索', content: '聊聊刚查到的事', exploration_id: 'explore_broken' }],
          }
        }
        if (action === 'memory-context') return { rendered_text: '', recent_dialogue: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle') return { state: args.state }
        return { ok: true }
      },
    })
    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      id: 'app',
      send: async (_to, part, id) => {
        sent.push({ id, part })
        return { state: 'accepted', platformId: id }
      },
    }), async () => {})
    const people = { people: [{ id: 'person:person_a', name: '小光', accounts: {}, proactive: true }], groups: [] }
    const rules = { enabled: true, maxPerDay: 5, minGapMinutes: 0, quietStart: '23:59', quietEnd: '00:00', timezone: 'UTC' }
    const activities = { 'person:person_a': { via: 'app', heard: '2026-01-01T00:00:00.000Z' } }
    const reaching = new proactiveMod.Reaching(
      host, () => people, () => rules,
      (id) => activities[id] ?? {},
      (id, ch) => { activities[id] = { ...(activities[id] ?? {}), ...ch } },
      deliveries,
      { queue: (_k, fn) => fn(), backlog: () => [], considered: () => {} },
    )

    // Plain wish without exploration_id / evidence / source_ids -> zero exploration-links calls.
    const r1 = await reaching.round()
    assert.equal(r1.state, 'complete')
    assert.equal(linkCalls, 0)

    // Exploration wish whose Core lookup throws -> gracefully falls back and still sends.
    wishMode = 'exp_error'
    const r2 = await reaching.round()
    assert.equal(r2.state, 'complete')
    assert.equal(linkCalls, 1)
    assert.equal(sent.length, 2)
  })

  it('collects direct wish.exploration_id and wish.source_ids, and falls back to response source_ids when per-link source_id is omitted', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-proactive-links-direct-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))

    const linkCalls = []
    const settledArgs = []
    const fallbackSrc = 'src_00000000000000000000000000000201'
    const directSrc = 'src_00000000000000000000000000000202'
    const conversations = { app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' } }
    const host = makeHost(dataDir, {
      conversations,
      llmStream: async function* () {
        const text = JSON.stringify({ action: 'send', bubbles: ['看看这个教程\nhttps://example.invalid/tutorial'], reason: 'share' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      mindCall: async (action, args) => {
        if (action === 'creations') return { creations: [] }
        if (action === 'exploration-links') {
          linkCalls.push(args)
          return {
            links: [{ url: 'https://example.invalid/tutorial', title: '手冲入门教程' }],
            source_ids: [fallbackSrc],
          }
        }
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') {
          return {
            state: 'drafting',
            id: 'attempt_direct_1',
            desires: [{
              id: 'des_direct',
              topic: '教程',
              content: '分享入门教程',
              exploration_id: 'explore_direct_1',
              source_ids: [directSrc],
            }],
          }
        }
        if (action === 'memory-context') return { rendered_text: '', recent_dialogue: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle') {
          settledArgs.push(args)
          return { state: args.state }
        }
        return { ok: true }
      },
    })
    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      id: 'app',
      send: async (_to, _part, id) => ({ state: 'accepted', platformId: id }),
    }), async () => {})
    const people = { people: [{ id: 'person:person_a', name: '小光', accounts: {}, proactive: true }], groups: [] }
    const rules = { enabled: true, maxPerDay: 5, minGapMinutes: 0, quietStart: '23:59', quietEnd: '00:00', timezone: 'UTC' }
    const activities = { 'person:person_a': { via: 'app', heard: '2026-01-01T00:00:00.000Z' } }
    const reaching = new proactiveMod.Reaching(
      host, () => people, () => rules,
      (id) => activities[id] ?? {},
      (id, ch) => { activities[id] = { ...(activities[id] ?? {}), ...ch } },
      deliveries,
      { queue: (_k, fn) => fn(), backlog: () => [], considered: () => {} },
    )

    const res = await reaching.round()
    assert.equal(res.state, 'complete')
    assert.equal(linkCalls.length, 1)
    assert.deepEqual(linkCalls[0].exploration_ids, ['explore_direct_1'])
    assert.deepEqual(linkCalls[0].source_ids, [directSrc])
    assert.ok(settledArgs[0].shown_ids.includes(fallbackSrc))
    assert.ok(deliveries.get('attempt_direct_1').sourceIds?.includes(fallbackSrc))
  })
})

describe('render.ts — exploration report source URLs without internal or receipt leaks', () => {
  it('renders clean public http(s) URLs from exploration reports while dropping internal locators, private IPs, and receipts', () => {
    const reportJson = JSON.stringify({
      state: 'complete',
      partial: false,
      result: {
        topic_tags: ['机械键盘'],
        perspective: 'mixed',
        summary: '整理了轴体手感评测和打字音视频',
        findings: ['静音轴回弹柔和'],
        sources: [
          {
            url: 'https://r.jina.ai/https://example.invalid/switches-review',
            title: '轴体手感评测',
            receipt: { text: 'RECEIPT_BODY_MUST_NOT_LEAK', path: '/secret/receipt/path' },
          },
          {
            url: 'https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dsound01&format=json',
            title: '打字音对比',
          },
          { url: 'memory://src_00000000000000000000000000000001', title: '内部记忆' },
          { url: 'wechat://event/evt_1', title: '微信记录' },
          { url: 'computer://current-context', title: '桌面上下文' },
          { url: 'file:///etc/passwd', title: '本地协议' },
          { url: '/synthetic/private/doc.md', title: '本地文档' },
          { url: 'http://127.0.0.1:8080/internal', title: '本地端口' },
          { url: 'http://192.168.1.2/status', title: '内网地址' },
        ],
      },
      receipt: { text: 'TOP_LEVEL_RECEIPT_MUST_NOT_LEAK' },
    })

    const memories = renderMod.memoriesOf({
      rendered_text: JSON.stringify({
        id: 'activity:exploration:explore_kb_1',
        text: reportJson,
        basis: 'documented',
        facts: { kind: 'activity', occurred_at: '2026-12-20T08:00:00Z' },
      }),
    }, (id) => id)

    assert.equal(memories.length, 1)
    const rendered = memories[0].text
    assert.match(rendered, /整理了轴体手感评测和打字音视频/)
    assert.match(rendered, /静音轴回弹柔和/)
    assert.match(rendered, /轴体手感评测 https:\/\/example\.invalid\/switches-review/)
    assert.match(rendered, /打字音对比 https:\/\/www\.youtube\.com\/watch\?v=sound01/)
    assert.doesNotMatch(rendered, /r\.jina\.ai/)
    assert.doesNotMatch(rendered, /oembed/)
    assert.doesNotMatch(rendered, /memory:\/\//)
    assert.doesNotMatch(rendered, /wechat:\/\//)
    assert.doesNotMatch(rendered, /computer:\/\//)
    assert.doesNotMatch(rendered, /file:\/\//)
    assert.doesNotMatch(rendered, /\/synthetic\/private\/doc\.md/)
    assert.doesNotMatch(rendered, /127\.0\.0\.1/)
    assert.doesNotMatch(rendered, /192\.168\.1\.2/)
    assert.doesNotMatch(rendered, /RECEIPT_BODY_MUST_NOT_LEAK/)
    assert.doesNotMatch(rendered, /TOP_LEVEL_RECEIPT_MUST_NOT_LEAK/)
    assert.doesNotMatch(rendered, /\/secret\/receipt\/path/)
  })

  it('never leaks internal sources or receipt fields even when an object has no other text fields (any=true fallback)', () => {
    const internalOnly = JSON.stringify({
      sources: [
        { url: 'memory://src_00000000000000000000000000000002', title: '不该泄露的内部引用', receipt: { text: 'HIDDEN_RECEIPT' } },
        { url: 'wechat://event/evt_2', title: '微信内部引用' },
      ],
      receipt: { text: 'HIDDEN_TOP_RECEIPT' },
    })
    const memories = renderMod.memoriesOf({
      rendered_text: JSON.stringify({
        id: 'activity:exploration:explore_internal_only',
        text: internalOnly,
        basis: 'documented',
        facts: { kind: 'activity', occurred_at: '2026-12-20T09:00:00Z' },
      }),
    }, (id) => id)
    assert.deepEqual(memories, [])
  })
})
