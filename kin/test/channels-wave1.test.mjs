import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createCipheriv, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-channels-w1-'))
const outDir = join(tempRoot, 'dist')

let contactIndexMod
let conversationsMod
let deliveriesMod
let proactiveMod
let wechatMod
let channelsIndexMod

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const FAKE_OGG = Buffer.from('OggS-synthetic-audio-0123456789abcdefghijklmnopqrstuvwxyz')
const FAKE_WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(44, 1), Buffer.from('WAVE-synthetic-pcm')])

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/contact/index.ts'),
      join(kinRoot, 'src/contact/conversations.ts'),
      join(kinRoot, 'src/contact/deliveries.ts'),
      join(kinRoot, 'src/contact/proactive.ts'),
      join(kinRoot, 'src/channels/wechat.ts'),
      join(kinRoot, 'src/channels/index.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  contactIndexMod = await import(pathToFileURL(join(outDir, 'contact/index.js')).href)
  conversationsMod = await import(pathToFileURL(join(outDir, 'contact/conversations.js')).href)
  deliveriesMod = await import(pathToFileURL(join(outDir, 'contact/deliveries.js')).href)
  proactiveMod = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href)
  wechatMod = await import(pathToFileURL(join(outDir, 'channels/wechat.js')).href)
  channelsIndexMod = await import(pathToFileURL(join(outDir, 'channels/index.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

function makeHost({ dataDir, mindCall, llmStream, services = {}, conversations = {}, files = {} } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tempRoot, 'host-'))
  const store = new Map(Object.entries(files).map(([k, v]) => [k, structuredClone(v)]))
  const convs = { ...conversations }
  const routes = new Map()
  const beats = new Map()
  const logs = []
  const provided = new Map(Object.entries(services))
  const cleanups = []
  const host = {
    config: { dataDir: dir, coreSource: join(dir, 'core-src') },
    ready: Promise.resolve(),
    log: (msg) => logs.push(msg),
    ms: (n) => n,
    file: (rel) => join(dir, rel),
    load: (name, fallback) => (store.has(name) ? structuredClone(store.get(name)) : structuredClone(fallback)),
    save: (name, value) => store.set(name, structuredClone(value)),
    conversations: () => convs,
    conversation: async (key, meta) => {
      if (!convs[key]) convs[key] = { sessionId: `sess-${key}`, ...meta }
      return convs[key]
    },
    introduce: () => {},
    leave: (key) => { delete convs[key] },
    replying: () => false,
    timeline: { begin: () => {}, landed: () => {} },
    mind: {
      call: async (action, args) => (mindCall ? mindCall(action, args) : {}),
      run: async () => ({}),
    },
    heartbeat: {
      frozen: false,
      every: (name, fn) => beats.set(name, fn),
      nudge: () => {},
    },
    route: (path, handlers) => routes.set(path, handlers),
    body: async (request) => await request.json(),
    ctx: {
      get: (name) => provided.get(name),
      provide: (name, value) => provided.set(name, value),
      inject: (deps, fn) => {
        if (deps.every((d) => provided.has(d))) {
          const view = { effect: (cb) => cleanups.push(cb) }
          for (const d of deps) view[d] = provided.get(d)
          fn(view)
        }
      },
      effect: (cb) => cleanups.push(cb),
      llm: {
        stream: (opts) => llmStream(opts),
      },
    },
  }
  return { host, dir, store, routes, beats, logs, provided, cleanups }
}

function makeFakeSession(id = 'sess-1') {
  const events = [{ seq: 0, type: 'system/message', data: {}, time: Date.now() }]
  const session = {
    id,
    get seq() { return events.length },
    surface: { get nodes() { return events.map((e) => e.seq) } },
    eventAt: (seq) => events[Number(seq)],
    snapshotEvents: () => [...events],
    append: (type, data, extra) => {
      const event = { seq: events.length, type, data, time: Date.now(), ...extra }
      events.push(event)
      return event
    },
  }
  const steered = []
  const agent = {
    session,
    steer: (msg) => steered.push(msg),
    cancel: () => {},
    whenIdle: async () => {},
    runMaintenance: async (fn) => await fn(),
  }
  return { session, agent, events, steered }
}

describe('P0-20 /api/kin/media security hardening & HTTP Range support', () => {
  it('enforces realpath containment, blocks index.json & symlink escapes, sets headers, and serves 206 Range / 416', async () => {
    const dataDir = mkdtempSync(join(tempRoot, 'media-data-'))
    const outsideDir = mkdtempSync(join(tempRoot, 'outside-'))
    const voiceDir = join(dataDir, 'voice')
    const memesOriginals = join(dataDir, 'memes', 'originals')
    mkdirSync(voiceDir, { recursive: true })
    mkdirSync(memesOriginals, { recursive: true })

    const hashedName = '0123456789abcdef0123456789abcdef.png'
    writeFileSync(join(memesOriginals, hashedName), PNG_1X1)
    writeFileSync(join(memesOriginals, 'named-cat.png'), PNG_1X1)
    writeFileSync(join(dataDir, 'memes', 'index.json'), JSON.stringify({ items: {} }))
    writeFileSync(join(memesOriginals, 'sneaky.json'), JSON.stringify({ secret: true }))
    writeFileSync(join(voiceDir, 'clip.ogg'), FAKE_OGG)
    writeFileSync(join(outsideDir, 'secret.png'), PNG_1X1)
    writeFileSync(join(dataDir, 'channels.json'), '{"secret":"synthetic-token"}')
    symlinkSync(join(outsideDir, 'secret.png'), join(memesOriginals, 'escape.png'))
    symlinkSync(join(dataDir, 'memes', 'index.json'), join(memesOriginals, 'link-index.png'))

    const req = (file, headers = {}) => new Request(`http://127.0.0.1/api/kin/media?file=${encodeURIComponent(file)}`, { headers })

    // 1. Valid content-hashed meme gets immutable cache + nosniff + accept-ranges
    const hashedRes = contactIndexMod.serveMedia(req(`memes/originals/${hashedName}`), dataDir)
    assert.equal(hashedRes.status, 200)
    assert.equal(hashedRes.headers.get('content-type'), 'image/png')
    assert.equal(hashedRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(hashedRes.headers.get('accept-ranges'), 'bytes')
    assert.equal(hashedRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.deepEqual(Buffer.from(await hashedRes.arrayBuffer()), PNG_1X1)

    // 2. Non-hashed meme gets private cache-control
    const namedRes = contactIndexMod.serveMedia(req('memes/originals/named-cat.png'), dataDir)
    assert.equal(namedRes.status, 200)
    assert.notEqual(namedRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')

    // 3. memes/index.json, .json inside originals, traversal, absolute path, and symlink escapes are blocked (403)
    assert.equal(contactIndexMod.serveMedia(req('memes/index.json'), dataDir).status, 403)
    assert.equal(contactIndexMod.serveMedia(req('memes/originals/sneaky.json'), dataDir).status, 403)
    assert.equal(contactIndexMod.serveMedia(req('memes/originals/escape.png'), dataDir).status, 403)
    assert.equal(contactIndexMod.serveMedia(req('memes/originals/link-index.png'), dataDir).status, 403)
    assert.equal(contactIndexMod.serveMedia(req('voice/../channels.json'), dataDir).status, 403)
    assert.equal(contactIndexMod.serveMedia(req('/etc/passwd'), dataDir).status, 403)
    assert.equal(contactIndexMod.serveMedia(req('memes/originals'), dataDir).status, 403)

    // 4. Missing file inside allowed root returns 404
    assert.equal(contactIndexMod.serveMedia(req('memes/originals/nonexistent.png'), dataDir).status, 404)

    // 5. Voice full GET + HTTP 206 Partial Content + 416 Range Not Satisfiable
    const fullAudio = contactIndexMod.serveMedia(req('voice/clip.ogg'), dataDir)
    assert.equal(fullAudio.status, 200)
    assert.equal(fullAudio.headers.get('content-type'), 'audio/ogg')
    assert.equal(fullAudio.headers.get('accept-ranges'), 'bytes')
    assert.equal(fullAudio.headers.get('content-length'), String(FAKE_OGG.length))

    const range1 = contactIndexMod.serveMedia(req('voice/clip.ogg', { range: 'bytes=0-9' }), dataDir)
    assert.equal(range1.status, 206)
    assert.equal(range1.headers.get('content-range'), `bytes 0-9/${FAKE_OGG.length}`)
    assert.equal(range1.headers.get('content-length'), '10')
    assert.deepEqual(Buffer.from(await range1.arrayBuffer()), FAKE_OGG.subarray(0, 10))

    const rangeOpen = contactIndexMod.serveMedia(req('voice/clip.ogg', { range: 'bytes=10-' }), dataDir)
    assert.equal(rangeOpen.status, 206)
    assert.equal(rangeOpen.headers.get('content-range'), `bytes 10-${FAKE_OGG.length - 1}/${FAKE_OGG.length}`)
    assert.deepEqual(Buffer.from(await rangeOpen.arrayBuffer()), FAKE_OGG.subarray(10))

    const rangeSuffix = contactIndexMod.serveMedia(req('voice/clip.ogg', { range: 'bytes=-6' }), dataDir)
    assert.equal(rangeSuffix.status, 206)
    assert.equal(rangeSuffix.headers.get('content-range'), `bytes ${FAKE_OGG.length - 6}-${FAKE_OGG.length - 1}/${FAKE_OGG.length}`)
    assert.deepEqual(Buffer.from(await rangeSuffix.arrayBuffer()), FAKE_OGG.subarray(FAKE_OGG.length - 6))

    const rangeClamped = contactIndexMod.serveMedia(req('voice/clip.ogg', { range: 'bytes=5-99999' }), dataDir)
    assert.equal(rangeClamped.status, 206)
    assert.equal(rangeClamped.headers.get('content-range'), `bytes 5-${FAKE_OGG.length - 1}/${FAKE_OGG.length}`)

    const rangePastEnd = contactIndexMod.serveMedia(req('voice/clip.ogg', { range: `bytes=${FAKE_OGG.length}-${FAKE_OGG.length + 5}` }), dataDir)
    assert.equal(rangePastEnd.status, 416)
    assert.equal(rangePastEnd.headers.get('content-range'), `bytes */${FAKE_OGG.length}`)

    const rangeInverted = contactIndexMod.serveMedia(req('voice/clip.ogg', { range: 'bytes=12-4' }), dataDir)
    assert.equal(rangeInverted.status, 416)
    assert.equal(rangeInverted.headers.get('content-range'), `bytes */${FAKE_OGG.length}`)
  })
})

describe('P0-13 & P0-14 Conversations group backlog images, flush lock, and guarded picturesOf', () => {
  it('merges bounded backlog images with burst priority on @-mention and isolates corrupt/missing images', async () => {
    const dir = mkdtempSync(join(tempRoot, 'conv-img-'))
    const imgs = []
    for (let i = 0; i < 9; i++) {
      const p = join(dir, `pic-${i}.png`)
      writeFileSync(p, Buffer.concat([PNG_1X1, Buffer.from([i])]))
      imgs.push(p)
    }
    const missingImg = join(dir, 'deleted.png')
    const corruptImg = join(dir, 'corrupt.png')
    writeFileSync(corruptImg, Buffer.from('not-a-valid-image'))

    const fake = makeFakeSession('sess-group')
    const savedCalls = []
    const savedLengths = []
    const attachments = {
      saveImages: async (list) => {
        savedLengths.push(list.length)
        const buf = list[0].data
        if (buf.toString().includes('not-a-valid-image')) throw new Error('corrupt image rejected')
        const id = `att-${savedCalls.length}`
        savedCalls.push({ id, tag: buf[buf.length - 1] })
        return [{ id, mediaType: list[0].mediaType }]
      },
    }
    const { host } = makeHost({
      dataDir: dir,
      mindCall: async (action, args) => (action === 'ingest' ? { source_id: `src_${args.id}` } : {}),
      services: {
        attachments,
        sessions: { flush: async () => {} },
        sessionController: { resolveAgent: async () => ({ agent: fake.agent }) },
      },
    })
    const people = {
      people: [
        { id: 'person:person_a', name: '小光', proactive: true, accounts: { wechat: 'wx-owner' } },
        { id: 'person:friend_1', name: '小明', proactive: true, accounts: { wechat: 'wx-ming' } },
      ],
      groups: [{ id: 'group:fam', name: '家庭群', chats: { wechat: 'fam@group' }, chime: false }],
    }
    const conv = new conversationsMod.Conversations(host, () => people, () => ({}), () => undefined, () => {}, () => ({ kind: 'reply' }))
    try {
      const key = 'wechat:fam@group'
      // 7 backlog images + 1 missing + 1 corrupt before @-mention
      for (let i = 0; i < 7; i++) {
        await conv.take({
          transport: 'wechat', id: `bg-${i}`, chat: 'fam@group', kind: 'group', sender: 'wx-ming',
          text: `图${i}`, files: [{ path: imgs[i], kind: 'image' }], at: new Date().toISOString(),
        }, Date.now())
      }
      await conv.take({
        transport: 'wechat', id: 'bg-bad', chat: 'fam@group', kind: 'group', sender: 'wx-ming',
        text: '坏图和删掉的图', files: [{ path: missingImg, kind: 'image' }, { path: corruptImg, kind: 'image' }], at: new Date().toISOString(),
      }, Date.now())
      // Burst @-mention with 2 images: burst has priority (2), backlog gets remaining budget (6 = last 6 of 9 backlog images -> imgs[3..6], missing, corrupt)
      await conv.take({
        transport: 'wechat', id: 'mention-1', chat: 'fam@group', kind: 'group', sender: 'wx-owner', mentioned: true,
        text: '看看这些图', files: [{ path: imgs[7], kind: 'image' }, { path: imgs[8], kind: 'image' }], at: new Date().toISOString(),
      }, Date.now())

      await conv.flush(key)
      // Six valid files and one corrupt file reach the store. The missing file fails on read.
      assert.deepEqual(savedLengths, [1, 1, 1, 1, 1, 1, 1], 'picturesOf should save images individually for per-image fault isolation')
      assert.equal(fake.steered.length, 1)
      const content = fake.steered[0].content
      const textBlock = content.find((b) => b.type === 'text')
      assert.match(textBlock.text, /（群里之前的话）/)
      assert.match(textBlock.text, /看看这些图/)
      const imageBlocks = content.filter((b) => b.type === 'image')
      // From the 8 selected slots: backlog last 6 = [imgs[3], imgs[4], imgs[5], imgs[6], missing, corrupt] + burst 2 = [imgs[7], imgs[8]]
      // missing & corrupt degrade cleanly -> 6 valid images delivered in chronological order [3, 4, 5, 6, 7, 8]
      assert.equal(imageBlocks.length, 6)
      assert.deepEqual(savedCalls.map((c) => c.tag), [3, 4, 5, 6, 7, 8])
      assert.equal(conv.backlog(key).length, 0)
    } finally {
      conv.close()
    }
  })

  it('serializes overlapping flush() calls per chat without double-steering and drains new arrivals after', async () => {
    const dir = mkdtempSync(join(tempRoot, 'conv-lock-'))
    const fake = makeFakeSession('sess-direct')
    let releaseFirstFlush
    let flushCalls = 0
    const firstFlushStarted = new Promise((resolve) => {
      releaseFirstFlush = resolve
    })
    let unblockFirst
    const firstGate = new Promise((resolve) => { unblockFirst = resolve })

    const { host } = makeHost({
      dataDir: dir,
      mindCall: async (action, args) => (action === 'ingest' ? { source_id: `src_${args.id}` } : {}),
      services: {
        sessions: {
          flush: async () => {
            flushCalls++
            if (flushCalls === 1) {
              releaseFirstFlush()
              await firstGate
            }
          },
        },
        sessionController: { resolveAgent: async () => ({ agent: fake.agent }) },
      },
    })
    const people = {
      people: [{ id: 'person:friend_1', name: '小明', proactive: true, accounts: { wechat: 'wx-ming' } }],
      groups: [],
    }
    const conv = new conversationsMod.Conversations(host, () => people, () => ({}), () => undefined, () => {}, () => ({ kind: 'reply' }))
    try {
      const key = 'wechat:wx-ming'
      await conv.take({ transport: 'wechat', id: 'm1', chat: 'wx-ming', kind: 'direct', sender: 'wx-ming', text: '第一句', at: new Date().toISOString() }, Date.now())
      // Cancel auto timer to drive flush directly
      for (const timer of conv.timers.values()) clearTimeout(timer)
      conv.timers.clear()

      const p1 = conv.flush(key)
      await firstFlushStarted
      assert.equal(fake.steered.length, 1)

      // While flush #1 is suspended in sessions.flush(), another message arrives and a concurrent flush is triggered!
      await conv.take({ transport: 'wechat', id: 'm2', chat: 'wx-ming', kind: 'direct', sender: 'wx-ming', text: '第二句', at: new Date().toISOString() }, Date.now())
      for (const timer of conv.timers.values()) clearTimeout(timer)
      conv.timers.clear()

      const p2 = conv.flush(key)
      // Must NOT have double-steered while p1 is still in flight
      assert.equal(fake.steered.length, 1)

      unblockFirst()
      await Promise.all([p1, p2])

      // Flush #1 sent m1 once; Flush #2 drained m2 once
      assert.equal(fake.steered.length, 2)
      assert.equal(fake.steered[0].content[0].text, '小明：第一句')
      assert.equal(fake.steered[1].content[0].text, '小明：第二句')
    } finally {
      conv.close()
    }
  })
})

describe('P0-12 Proactive sticker desktop rendering, clean receipts, and retry usedSticker()', () => {
  it('renders proactive stickers on Desktop with structured media and no raw disk paths, and tracks usedSticker on retry', async () => {
    const dir = mkdtempSync(join(tempRoot, 'proactive-sticker-'))
    const stickerPath = join(dir, 'memes', 'originals', 'a1b2c3d4e5f60708a1b2c3d4e5f60708.png')
    mkdirSync(dirname(stickerPath), { recursive: true })
    writeFileSync(stickerPath, PNG_1X1)

    const appSession = makeFakeSession('sess-app')
    const wxSession = makeFakeSession('sess-wx')
    const mindCalls = []
    const usedStickers = []
    let wxSendAttempts = 0
    const wxTransport = {
      id: 'wechat',
      start: async () => {},
      close: async () => {},
      status: () => ({ state: 'connected' }),
      send: async (_to, part, id) => {
        wxSendAttempts++
        // Fail sticker part on first attempt, accept on retry tick
        if ('file' in part && wxSendAttempts <= 2) return { state: 'failed', reason: 'transient-network' }
        return { state: 'accepted', platformId: `wx-msg-${id}` }
      },
    }
    const transports = {
      get: (id) => (id === 'wechat' ? wxTransport : undefined),
      onInbound: () => () => {},
      speak: async () => '',
      stickers: () => [{ id: 'meme-cat-1', file: stickerPath, description: '得意偷笑的小猫' }],
      usedSticker: (id) => usedStickers.push(id),
    }

    const { host, beats } = makeHost({
      dataDir: dir,
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        return {}
      },
      conversations: {
        app: { sessionId: 'sess-app', channel: 'app', title: '和 KIN 的聊天' },
        'wechat:wx-ming': { sessionId: 'sess-wx', channel: 'wechat', recipient: 'person:ming', address: { chat: 'wx-ming', kind: 'direct' }, title: '和小明的微信' },
      },
      files: {
        'people.json': {
          people: [
            { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
            { id: 'person:ming', name: '小明', proactive: true, accounts: { wechat: 'wx-ming' } },
          ],
          groups: [],
        },
        'contact.json': { quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
      },
      services: {
        kinTransports: transports,
        kin: {
          scopeOf: (sid) => (sid === 'sess-wx'
            ? { channel: 'wechat', recipient_person_id: 'person:ming', conversation_key: 'wechat:wx-ming' }
            : { channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        },
        sessions: { flush: async () => {} },
        sessionController: {
          resolveAgent: async (sid) => ({ agent: sid === 'sess-wx' ? wxSession.agent : appSession.agent }),
        },
      },
    })

    // Part A: Desktop app.send renders sticker with media payload and readable label (no raw path!)
    const conv = new conversationsMod.Conversations(host, () => host.load('people.json', { people: [], groups: [] }), () => ({}), (id) => (id === 'app' ? conv.app : wxTransport), () => {}, () => ({ kind: 'reply' }))
    try {
      const appSent = await conv.app.send(
        { chat: 'app', kind: 'direct' },
        { file: stickerPath, kind: 'image', stickerId: 'meme-cat-1', label: '得意偷笑的小猫' },
        'contact-app:1',
      )
      assert.equal(appSent.state, 'accepted')
      const appSaid = appSession.events.filter((e) => e.type === 'user/message')
      assert.equal(appSaid.length, 1)
      const src = appSaid[0].data.source
      assert.equal(src.kind, 'kin-said')
      assert.equal(src.text, '[表情包：得意偷笑的小猫]')
      assert.deepEqual(src.media, { kind: 'image', file: 'memes/originals/a1b2c3d4e5f60708a1b2c3d4e5f60708.png' })
      assert.doesNotMatch(src.text, /memes\/originals/)
      assert.doesNotMatch(appSaid[0].data.content[0].text, /memes\/originals/)
    } finally {
      conv.close()
    }

    // Part B: Proactive sticker delivery settled on retry tick calls usedSticker & keeps receipts path-free
    // Seed a pending proactive delivery (text + sticker) for 小明 on WeChat
    host.save('deliveries.json', {
      'att-retry-1': {
        id: 'att-retry-1',
        kind: 'contact',
        key: 'wechat:wx-ming',
        recipient: 'person:ming',
        transport: 'wechat',
        to: { chat: 'wx-ming', kind: 'direct' },
        parts: [
          { text: '早安呀' },
          { file: stickerPath, kind: 'image', stickerId: 'meme-cat-1', label: '得意偷笑的小猫' },
        ],
        sent: [],
        state: 'pending',
        at: new Date().toISOString(),
      },
    })
    host.ms = () => 0
    contactIndexMod.contact(host)
    const tick = beats.get('deliveries')
    assert.ok(tick)

    // Tick 1: text accepted, sticker fails transiently -> delivery stays pending, usedSticker NOT called yet
    await tick()
    assert.deepEqual(usedStickers, [])

    // Tick 2: sticker retry succeeds -> settled() runs, calls usedSticker, records clean receipts!
    await tick()
    assert.deepEqual(usedStickers, ['meme-cat-1'])
    const rt = mindCalls.find((c) => c.action === 'runtime-event' && c.args.id === 'att-retry-1')
    assert.ok(rt)
    assert.equal(rt.args.text, '早安呀\n\n[表情包：得意偷笑的小猫]')
    assert.equal(rt.args.artifact, undefined, 'sticker deliveries should not leak meme original path into Core artifact')
    assert.doesNotMatch(rt.args.text, /memes\/originals/)
    const wxSaid = wxSession.events.filter((e) => e.type === 'user/message')
    assert.equal(wxSaid.length, 1)
    assert.equal(wxSaid[0].data.source.text, '早安呀\n\n[表情包：得意偷笑的小猫]')
    assert.doesNotMatch(wxSaid[0].data.source.text, /memes\/originals/)
  })
})

describe('P0-15 Proactive deliveries.open rollback + share-cancel wiring', () => {
  function fakeDraftStream(decisionJson) {
    return async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: JSON.stringify(decisionJson) }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(decisionJson) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  it('rolls back deliveries.open and calls share-cancel when settle(pending) throws', async () => {
    const dir = mkdtempSync(join(tempRoot, 'proactive-rollback-'))
    const mindCalls = []
    const decision = {
      action: 'send',
      bubbles: ['刚看到一个有意思的小发现'],
      references: [{ unit_id: 'finding_1', version: 1 }],
      reason: '想分享',
    }
    const { host } = makeHost({
      dataDir: dir,
      llmStream: fakeDraftStream(decision),
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') return { id: 'attempt-rollback-1', state: 'drafting', desires: [{ id: 'w1', topic: '分享' }] }
        if (action === 'memory-context') return { recent_dialogue: [], items: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'sharing-preflight') return { state: 'ready', draft_id: args.draft_id }
        if (action === 'settle' && args.state === 'pending') throw new Error('core-db-busy')
        return {}
      },
      services: {
        kin: { persona: () => '你是 KIN', dimensions: () => ({}), nameOf: () => '小光' },
      },
    })
    const people = { people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }], groups: [] }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    let sentCount = 0
    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      send: async () => { sentCount++; return { state: 'accepted', platformId: 'p1' } },
    }), async () => {})
    const reaching = new proactiveMod.Reaching(host, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, deliveries, { queue: (_k, fn) => fn() })

    const answer = await reaching.round()
    assert.equal(answer.state, 'failed')
    assert.match(answer.reason, /core-db-busy/)
    // Delivery was discarded so tick() will NEVER dispatch it!
    assert.equal(deliveries.get('attempt-rollback-1'), undefined)
    assert.equal(deliveries.list().length, 0)
    await deliveries.tick(() => true)
    assert.equal(sentCount, 0)
    // share-cancel was called for the reserved draft!
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'attempt-rollback-1'))
  })

  it('calls share-cancel when sharing-preflight fails and when a prepared delivery later cancels in settled()', async () => {
    const dir = mkdtempSync(join(tempRoot, 'proactive-cancel-'))
    const mindCalls = []
    const decision = {
      action: 'send',
      bubbles: ['分享一下'],
      references: [{ unit_id: 'finding_2', version: 1 }],
      reason: '想分享',
    }
    const { host, beats } = makeHost({
      dataDir: dir,
      llmStream: fakeDraftStream(decision),
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') return { id: 'attempt-preflight-fail', state: 'drafting', desires: [{ id: 'w2', topic: '分享' }] }
        if (action === 'memory-context') return { recent_dialogue: [], items: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'sharing-preflight') throw new Error('preflight-conflict')
        return {}
      },
      files: {
        'people.json': { people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }], groups: [] },
        'contact.json': { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
      },
      services: {
        kin: { persona: () => '你是 KIN', dimensions: () => ({}), nameOf: () => '小光' },
        kinTransports: {
          get: (id) => (id === 'wechat' ? {
            id: 'wechat',
            start: async () => {},
            close: async () => {},
            status: () => ({ state: 'connected' }),
            send: async () => ({ state: 'failed', reason: '对方还没在微信上找过她：微信不让她先开口' }),
          } : undefined),
          onInbound: () => () => {},
          speak: async () => '',
          stickers: () => [],
          usedSticker: () => {},
        },
      },
    })
    const people = host.load('people.json', { people: [], groups: [] })
    const rules = host.load('contact.json', {})
    const deliveries = new deliveriesMod.Deliveries(host, () => undefined, async () => {})
    const reaching = new proactiveMod.Reaching(host, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, deliveries, { queue: (_k, fn) => fn() })

    // 1. sharing-preflight failure triggers share-cancel and opens no delivery
    const res = await reaching.round()
    assert.equal(res.state, 'failed')
    assert.equal(deliveries.list().length, 0)
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'attempt-preflight-fail'))

    // 2. Prepared contact delivery that cancels permanently triggers share-cancel in contact/index.ts settled()
    host.save('deliveries.json', {
      'attempt-cancelled-send': {
        id: 'attempt-cancelled-send',
        kind: 'contact',
        key: 'wechat:wx-owner',
        recipient: 'person:person_a',
        transport: 'wechat',
        to: { chat: 'wx-owner', kind: 'direct' },
        parts: [{ text: '你好' }],
        sent: [],
        state: 'pending',
        at: new Date().toISOString(),
      },
    })
    contactIndexMod.contact(host)
    await beats.get('deliveries')()
    assert.ok(mindCalls.some((c) => c.action === 'settle' && c.args.attempt_id === 'attempt-cancelled-send' && c.args.state === 'canceled'))
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'attempt-cancelled-send'))
  })
})

describe('P0-16 WeChat store.fresh(id) ordering', () => {
  it('does not mark message seen before media download & inbound handoff complete, so mid-download restarts replay cleanly', async () => {
    const dir = mkdtempSync(join(tempRoot, 'wechat-fresh-'))
    const keyBytes = randomBytes(16)
    const cipher = createCipheriv('aes-128-ecb', keyBytes, null)
    const encryptedPng = Buffer.concat([cipher.update(PNG_1X1), cipher.final()])
    const aesKey = Buffer.from(keyBytes.toString('hex')).toString('base64')

    let holdFirstDownload = true
    let downloadStarted
    const downloadStartedPromise = new Promise((resolve) => { downloadStarted = resolve })
    let releaseDownload
    const downloadGate = new Promise((resolve) => { releaseDownload = resolve })

    const server = createServer((req, res) => {
      if (req.url?.startsWith('/cdn/download')) {
        if (holdFirstDownload) {
          holdFirstDownload = false
          downloadStarted()
          void downloadGate.then(() => {
            res.writeHead(200, { 'content-type': 'application/octet-stream' })
            res.end(encryptedPng)
          })
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(encryptedPng)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, message_id: '900001' }))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`

    try {
      const account = { baseUrl: base, cdnBaseUrl: `${base}/cdn`, token: 'synthetic-tok', userId: 'wx-u1' }
      const message = {
        message_id: '777001',
        from_user_id: 'wx-u1',
        message_type: 1,
        create_time_ms: Date.now(),
        context_token: 'ctx-new',
        item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'enc-1', aes_key: aesKey } } }],
      }

      // Instance 1: starts downloading media; a concurrent save happens mid-download; then instance closes before finishing!
      const received1 = []
      const wx1 = new wechatMod.WeChat(account, dir, () => {}, () => {})
      wx1.inbound = (msg) => received1.push(msg)
      // Pre-populate context so a concurrent save can happen via store.save()
      wx1.store.value.contexts['wx-u1'] = 'ctx-old'
      const takePromise = wx1.take(message)
      await downloadStartedPromise

      // Simulate concurrent send() saving state.json mid-download
      wx1.store.save()
      const diskMidDownload = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      assert.equal(diskMidDownload.seen['777001'], undefined, 'message id must NOT be marked seen while media download is still in flight')

      // Simulate process shutdown/restart mid-download
      await wx1.close()
      releaseDownload()
      await takePromise
      assert.equal(received1.length, 0)
      const diskAfterClose = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      assert.equal(diskAfterClose.seen['777001'], undefined)

      // Instance 2 (after restart): iLink replays the same message -> MUST be taken in and only THEN marked seen!
      const received2 = []
      const wx2 = new wechatMod.WeChat(account, dir, () => {}, () => {})
      wx2.inbound = (msg) => received2.push(msg)
      await wx2.take(message)
      assert.equal(received2.length, 1)
      assert.equal(received2[0].id, '777001')
      assert.equal(received2[0].files?.length, 1)
      const diskAfterHandoff = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      assert.ok(diskAfterHandoff.seen['777001'], 'message id should be marked seen after download and inbound handoff complete')

      // Duplicate replay now gets skipped
      await wx2.take(message)
      assert.equal(received2.length, 1)
      await wx2.close()
    } finally {
      server.close()
    }
  })
})

describe('P0-18 /api/kin/speak local MLX parity & DeepSeek fallback', () => {
  it('respects provider=local, falls back to local when DeepSeek errors, and returns 400/503 JSON cleanly when unusable', async (t) => {
    const dir = mkdtempSync(join(tempRoot, 'speak-parity-'))
    const coreSource = join(dir, 'core', 'src')
    const scriptsDir = join(dir, 'core', 'scripts')
    mkdirSync(coreSource, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    // Synthetic local speech worker (same JSON-line protocol as local_speech.py)
    const workerLog = join(dir, 'local-spoken.log')
    const oggFixture = join(dir, 'fixture.ogg')
    writeFileSync(oggFixture, FAKE_OGG)
    const workerMjs = join(dir, 'speech-worker.mjs')
    writeFileSync(workerMjs, `import { appendFileSync, copyFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  copyFileSync(${JSON.stringify(oggFixture)}, req.file)
  appendFileSync(${JSON.stringify(workerLog)}, req.text + '\\n')
  console.log(JSON.stringify({ ok: true, durationMs: 1200 }))
}
`)
    const fakePython = join(dir, 'fake-python')
    writeFileSync(fakePython, `#!/bin/sh\nexec "${process.execPath}" ${JSON.stringify(workerMjs)}\n`)
    chmodSync(fakePython, 0o755)

    // Fake DeepSeek TTS endpoint
    let dsStatus = 200
    let dsCalls = 0
    const dsServer = createServer((req, res) => {
      dsCalls++
      if (dsStatus !== 200) {
        res.writeHead(dsStatus, { 'content-type': 'text/plain' })
        res.end('upstream error')
        return
      }
      res.writeHead(200, { 'content-type': 'audio/wav' })
      res.end(FAKE_WAV)
    })
    await new Promise((resolve) => dsServer.listen(0, '127.0.0.1', resolve))
    const prevBaseUrl = process.env.KIN_DEEPSEEK_AUDIO_BASE_URL
    const prevKey = process.env.DEEPSEEK_API_KEY
    process.env.KIN_DEEPSEEK_AUDIO_BASE_URL = `http://127.0.0.1:${dsServer.address().port}`

    const makeSpeakReq = (body) => new Request('http://127.0.0.1/api/kin/speak', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })

    try {
      // Case 1: Neither DeepSeek key nor local voice -> 503 JSON { error } (and empty text -> 400)
      delete process.env.DEEPSEEK_API_KEY
      {
        const env = makeHost({ dataDir: join(dir, 'd1'), files: { 'channels.json': {} } })
        env.host.config.coreSource = coreSource
        channelsIndexMod.channels(env.host)
        for (const setup of env.cleanups) t.after(setup())
        const speak = env.routes.get('/api/kin/speak').POST
        const emptyRes = await speak(makeSpeakReq({ text: '   ' }))
        assert.equal(emptyRes.status, 400)
        assert.ok((await emptyRes.json()).error)

        const unavailRes = await speak(makeSpeakReq({ text: '你好' }))
        assert.equal(unavailRes.status, 503)
        assert.ok((await unavailRes.json()).error)
      }

      // Case 2: provider === 'local' WITH DeepSeek key present -> MUST use local worker (not cloud!)
      process.env.DEEPSEEK_API_KEY = 'synthetic-real-looking-key'
      {
        const d2 = join(dir, 'd2')
        mkdirSync(d2, { recursive: true })
        const env = makeHost({
          dataDir: d2,
          files: {
            'channels.json': {
              voice: { provider: 'local', python: fakePython, model: 'fake-model', ffmpeg: 'fake-ffmpeg' },
            },
          },
        })
        env.host.config.coreSource = coreSource
        channelsIndexMod.channels(env.host)
        for (const setup of env.cleanups) t.after(setup())
        const speak = env.routes.get('/api/kin/speak').POST
        const res = await speak(makeSpeakReq({ text: '本地语音测试', voiceId: 'stella' }))
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('content-type'), 'audio/ogg')
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), FAKE_OGG)
        assert.equal(dsCalls, 0, 'provider=local must not call DeepSeek cloud TTS')
        // Ephemeral preview file should be cleaned up from voiceDir
        const leftover = existsSync(join(d2, 'voice')) ? readdirSync(join(d2, 'voice')) : []
        assert.equal(leftover.length, 0)
      }

      // Case 3: provider === 'deepseek' -> uses DeepSeek WAV when healthy, falls back to local when DeepSeek errors
      {
        const d3 = join(dir, 'd3')
        mkdirSync(d3, { recursive: true })
        const env = makeHost({
          dataDir: d3,
          files: {
            'channels.json': {
              voice: { provider: 'deepseek', voiceId: 'stella', python: fakePython, model: 'fake-model', ffmpeg: 'fake-ffmpeg' },
            },
          },
        })
        env.host.config.coreSource = coreSource
        channelsIndexMod.channels(env.host)
        for (const setup of env.cleanups) t.after(setup())
        const speak = env.routes.get('/api/kin/speak').POST

        dsStatus = 200
        const okWav = await speak(makeSpeakReq({ text: '云端语音测试' }))
        assert.equal(okWav.status, 200)
        assert.equal(okWav.headers.get('content-type'), 'audio/wav')
        assert.deepEqual(Buffer.from(await okWav.arrayBuffer()), FAKE_WAV)
        assert.equal(dsCalls, 1)

        dsStatus = 502
        const fallbackOgg = await speak(makeSpeakReq({ text: '云端失败回退本地' }))
        assert.equal(fallbackOgg.status, 200)
        assert.equal(fallbackOgg.headers.get('content-type'), 'audio/ogg')
        assert.deepEqual(Buffer.from(await fallbackOgg.arrayBuffer()), FAKE_OGG)
        assert.equal(dsCalls, 2)
      }

      // Case 4: No DeepSeek key, local voice configured (provider unset) -> uses local worker
      delete process.env.DEEPSEEK_API_KEY
      {
        const d4 = join(dir, 'd4')
        mkdirSync(d4, { recursive: true })
        const env = makeHost({
          dataDir: d4,
          files: {
            'channels.json': {
              voice: { python: fakePython, model: 'fake-model', ffmpeg: 'fake-ffmpeg' },
            },
          },
        })
        env.host.config.coreSource = coreSource
        channelsIndexMod.channels(env.host)
        for (const setup of env.cleanups) t.after(setup())
        const speak = env.routes.get('/api/kin/speak').POST
        const res = await speak(makeSpeakReq({ text: '无密钥用本地' }))
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('content-type'), 'audio/ogg')
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), FAKE_OGG)
      }
    } finally {
      dsServer.close()
      if (prevBaseUrl === undefined) delete process.env.KIN_DEEPSEEK_AUDIO_BASE_URL
      else process.env.KIN_DEEPSEEK_AUDIO_BASE_URL = prevBaseUrl
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevKey
    }
  })
})
