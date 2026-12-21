import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-channels-w2-'))
const outDir = join(tempRoot, 'dist')

let stickersMod
let contactIndexMod
let conversationsMod
let deliveriesMod
let proactiveMod
let peopleMod
let lookMod
let rulesMod
let draftMod
let feishuMod
let feishuSocketMod
let wechatMod
let voiceMod
let channelsIndexMod

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
// Minimal valid WebP VP8X animated header (30 bytes: RIFF + size + WEBP + VP8X + flags=0x02 + 24-bit W-1=319, H-1=239)
const WEBP_ANIM = (() => {
  const b = Buffer.alloc(30)
  b.write('RIFF', 0, 'latin1')
  b.writeUInt32LE(22, 4)
  b.write('WEBPVP8X', 8, 'latin1')
  b.writeUInt32LE(10, 16)
  b[20] = 0x02 // animation flag
  // width = 320 -> 319 = 0x013f
  b[24] = 0x3f; b[25] = 0x01; b[26] = 0x00
  // height = 240 -> 239 = 0x00ef
  b[27] = 0xef; b[28] = 0x00; b[29] = 0x00
  return b
})()

function makeOggPage(granule, packet) {
  const head = Buffer.alloc(28)
  head.write('OggS', 0, 'latin1')
  head.writeBigUInt64LE(BigInt.asUintN(64, BigInt(granule)), 6)
  head[26] = 1
  head[27] = packet.length
  return Buffer.concat([head, packet])
}

function makeOpusHead(preSkip = 312) {
  const head = Buffer.alloc(19)
  head.write('OpusHead', 0, 'latin1')
  head[8] = 1
  head[9] = 1
  head.writeUInt16LE(preSkip, 10)
  head.writeUInt32LE(48000, 12)
  return head
}

function makeWav({ withJunk = false, audioFormat = 1, bitsPerSample = 16 } = {}) {
  const chunks = []
  if (withJunk) {
    const junk = Buffer.alloc(8 + 6)
    junk.write('JUNK', 0, 'latin1')
    junk.writeUInt32LE(6, 4)
    chunks.push(junk)
  }
  const fmt = Buffer.alloc(8 + 16)
  fmt.write('fmt ', 0, 'latin1')
  fmt.writeUInt32LE(16, 4)
  fmt.writeUInt16LE(audioFormat, 8)
  fmt.writeUInt16LE(1, 10)
  fmt.writeUInt32LE(16000, 12)
  fmt.writeUInt32LE(32000, 16)
  fmt.writeUInt16LE(2, 20)
  fmt.writeUInt16LE(bitsPerSample, 22)
  chunks.push(fmt)
  const data = Buffer.alloc(8 + 4)
  data.write('data', 0, 'latin1')
  data.writeUInt32LE(4, 4)
  chunks.push(data)
  const body = Buffer.concat(chunks)
  const header = Buffer.alloc(12)
  header.write('RIFF', 0, 'latin1')
  header.writeUInt32LE(4 + body.length, 4)
  header.write('WAVE', 8, 'latin1')
  return Buffer.concat([header, body])
}

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/channels/stickers.ts'),
      join(kinRoot, 'src/channels/feishu.ts'),
      join(kinRoot, 'src/channels/feishu-socket.ts'),
      join(kinRoot, 'src/channels/wechat.ts'),
      join(kinRoot, 'src/channels/voice.ts'),
      join(kinRoot, 'src/channels/index.ts'),
      join(kinRoot, 'src/contact/index.ts'),
      join(kinRoot, 'src/contact/conversations.ts'),
      join(kinRoot, 'src/contact/deliveries.ts'),
      join(kinRoot, 'src/contact/proactive.ts'),
      join(kinRoot, 'src/contact/people.ts'),
      join(kinRoot, 'src/contact/look.ts'),
      join(kinRoot, 'src/contact/rules.ts'),
      join(kinRoot, 'src/contact/draft.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  stickersMod = await import(pathToFileURL(join(outDir, 'channels/stickers.js')).href)
  feishuMod = await import(pathToFileURL(join(outDir, 'channels/feishu.js')).href)
  feishuSocketMod = await import(pathToFileURL(join(outDir, 'channels/feishu-socket.js')).href)
  wechatMod = await import(pathToFileURL(join(outDir, 'channels/wechat.js')).href)
  voiceMod = await import(pathToFileURL(join(outDir, 'channels/voice.js')).href)
  channelsIndexMod = await import(pathToFileURL(join(outDir, 'channels/index.js')).href)
  contactIndexMod = await import(pathToFileURL(join(outDir, 'contact/index.js')).href)
  conversationsMod = await import(pathToFileURL(join(outDir, 'contact/conversations.js')).href)
  deliveriesMod = await import(pathToFileURL(join(outDir, 'contact/deliveries.js')).href)
  proactiveMod = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href)
  peopleMod = await import(pathToFileURL(join(outDir, 'contact/people.js')).href)
  lookMod = await import(pathToFileURL(join(outDir, 'contact/look.js')).href)
  rulesMod = await import(pathToFileURL(join(outDir, 'contact/rules.js')).href)
  draftMod = await import(pathToFileURL(join(outDir, 'contact/draft.js')).href)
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
      llm: { stream: (opts) => llmStream(opts) },
    },
  }
  return { host, dir, store, routes, beats, logs, provided, cleanups }
}

describe('Wave 2 Security: saveSticker magic-byte validation, metadata & curated description preservation', () => {
  it('rejects non-image/extensionless secrets, extracts dimensions/animated, preserves existing description, and writes index 0o600', () => {
    const dir = mkdtempSync(join(tempRoot, 'stickers-sec-'))
    const memes = join(dir, 'memes')
    const envFile = join(dir, '.env')
    const keyFile = join(dir, 'id_rsa')
    const fakePng = join(dir, 'fake.png')
    writeFileSync(envFile, 'SECRET=synthetic-value\n')
    writeFileSync(keyFile, '-----BEGIN SYNTHETIC KEY-----\n')
    writeFileSync(fakePng, 'plain text pretending to be png')

    assert.throws(() => stickersMod.saveSticker(memes, { file: envFile, description: 'env' }), /有效/)
    assert.throws(() => stickersMod.saveSticker(memes, { file: keyFile, description: 'key' }), /有效/)
    assert.throws(() => stickersMod.saveSticker(memes, { file: fakePng, description: 'fake' }), /有效/)
    assert.throws(() => stickersMod.saveSticker(memes, { file: dir, description: 'dir' }), /有效/)

    // Valid extensionless WebP (detected from magic bytes!) gets saved as .webp with width/height/animated
    const webpNoExt = join(dir, 'sticker-no-ext')
    writeFileSync(webpNoExt, WEBP_ANIM)
    const saved = stickersMod.saveSticker(memes, {
      file: webpNoExt,
      description: '开心蹦跶的动图',
      tags: ['开心'],
    })
    assert.equal(saved.existed, false)
    assert.ok(saved.sticker.file.endsWith('.webp'))
    const idx1 = JSON.parse(readFileSync(join(memes, 'index.json'), 'utf8'))
    const item1 = idx1.items[saved.sticker.id]
    assert.equal(item1.width, 320)
    assert.equal(item1.height, 240)
    assert.equal(item1.animated, true)
    assert.equal(statSync(join(memes, 'index.json')).mode & 0o777, 0o600)

    // Saving duplicate hash with different description preserves original curated description and adds alias
    const dup = stickersMod.saveSticker(memes, {
      file: webpNoExt,
      description: '另一句临时描述',
      tags: ['转圈'],
    })
    assert.equal(dup.existed, true)
    assert.equal(dup.sticker.description, '开心蹦跶的动图')
    const idx2 = JSON.parse(readFileSync(join(memes, 'index.json'), 'utf8'))
    assert.equal(idx2.items[saved.sticker.id].description, '开心蹦跶的动图')
    assert.ok(idx2.items[saved.sticker.id].aliases.includes('另一句临时描述'))
    assert.ok(idx2.items[saved.sticker.id].tags.includes('转圈'))
  })
})

describe('Wave 2 Security: kin_send_file sensitive path & destination target.id === OWNER checks', () => {
  it('blocks credential files, dataDir internals, and symlinks while allowing safe/received/creation files', () => {
    const dir = mkdtempSync(join(tempRoot, 'send-sec-'))
    const dataDir = join(dir, 'kin-data')
    const sshDir = join(dir, '.ssh')
    mkdirSync(join(dataDir, 'state'), { recursive: true })
    mkdirSync(join(dataDir, 'channels', 'wechat', 'media', 'abc'), { recursive: true })
    mkdirSync(join(dataDir, 'KIN', 'creations'), { recursive: true })
    mkdirSync(join(dataDir, 'memes'), { recursive: true })
    mkdirSync(sshDir, { recursive: true })

    const channelsJson = join(dataDir, 'channels.json')
    const bridgeEnv = join(dataDir, 'kin-bridge.env')
    const sqliteDb = join(dataDir, 'state', 'memory.sqlite3')
    const memesIndex = join(dataDir, 'memes', 'index.json')
    const wxState = join(dataDir, 'channels', 'wechat', 'state.json')
    const dotEnv = join(dir, '.env.local')
    const sshKey = join(sshDir, 'id_ed25519')
    const symlinkToSecret = join(dir, 'innocent.png')
    const safePdf = join(dir, 'report.pdf')
    const receivedImg = join(dataDir, 'channels', 'wechat', 'media', 'abc', '1-photo.png')
    const creationMd = join(dataDir, 'KIN', 'creations', 'poem.md')

    for (const f of [channelsJson, bridgeEnv, sqliteDb, memesIndex, wxState, dotEnv, sshKey, safePdf, creationMd]) {
      writeFileSync(f, 'synthetic content')
    }
    writeFileSync(receivedImg, PNG_1X1)
    symlinkSync(channelsJson, symlinkToSecret)

    for (const blocked of [channelsJson, bridgeEnv, sqliteDb, memesIndex, wxState, dotEnv, sshKey, symlinkToSecret, dataDir]) {
      assert.throws(() => contactIndexMod.validateSendFile(blocked, dataDir), `should block ${blocked}`)
    }
    assert.ok(contactIndexMod.validateSendFile(safePdf, dataDir))
    assert.ok(contactIndexMod.validateSendFile(receivedImg, dataDir))
    assert.ok(contactIndexMod.validateSendFile(creationMd, dataDir))
  })

  it('computes named against destination target.id === OWNER (not caller session) and honors part.named in Feishu', async () => {
    const dir = mkdtempSync(join(tempRoot, 'send-target-'))
    const doc = join(dir, 'notes.pdf')
    writeFileSync(doc, '%PDF-1.4 synthetic\n')
    const sentParts = []
    const fakeTransport = (id) => ({
      id,
      start: async () => {},
      close: async () => {},
      status: () => ({ state: 'connected' }),
      send: async (to, part) => {
        sentParts.push({ transport: id, chat: to.chat, part })
        if ('file' in part && part.kind === 'file' && !part.named) return { state: 'failed', reason: `${id}拒绝未点名文件` }
        return { state: 'accepted', platformId: 'p-1' }
      },
    })
    const { host, provided } = makeHost({
      dataDir: dir,
      conversations: {
        app: { sessionId: 'sess-app', channel: 'app', recipient: 'person:person_a', title: '桌面' },
        'wechat:wx-ming': { sessionId: 'sess-ming', channel: 'wechat', recipient: 'person:ming', address: { chat: 'wx-ming', kind: 'direct' }, title: '小明' },
        'wechat:fam@group': { sessionId: 'sess-group', channel: 'wechat', recipient: 'group:fam', address: { chat: 'fam@group', kind: 'group' }, title: '家庭群' },
        'feishu:fs-owner': { sessionId: 'sess-fs-owner', channel: 'feishu', recipient: 'person:person_a', address: { chat: 'fs-owner', kind: 'direct' }, title: '小光飞书' },
      },
      files: {
        'people.json': {
          people: [
            { id: 'person:person_a', name: '小光', proactive: true, accounts: { feishu: 'fs-owner' } },
            { id: 'person:ming', name: '小明', proactive: true, accounts: { wechat: 'wx-ming' } },
          ],
          groups: [{ id: 'group:fam', name: '家庭群', chats: { wechat: 'fam@group' }, chime: false }],
        },
        'contact.json': { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
      },
      services: {
        kinTransports: {
          get: (id) => (id === 'wechat' || id === 'feishu' ? fakeTransport(id) : undefined),
          onInbound: () => () => {},
          speak: async () => '',
          stickers: () => [],
          usedSticker: () => {},
        },
        kin: {
          scopeOf: (sid) => (sid === 'sess-group'
            ? { channel: 'wechat', recipient_person_id: 'group:fam', conversation_key: 'wechat:fam@group' }
            : { channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        },
      },
    })
    contactIndexMod.contact(host)
    const svc = provided.get('kinContact')

    // Case 1: Desktop (OWNER session) forwarding to 小明 (non-owner) with asked=true -> named MUST be false!
    await assert.rejects(() => svc.send('sess-app', 'c1', doc, true, '小明', '微信'))
    assert.equal(sentParts.at(-1).part.named, false)

    // Case 2: Group session (non-owner scope) sending to 小光 (OWNER target) via Feishu with asked=true -> named MUST be true!
    const ok = await svc.send('sess-group', 'c2', doc, true, '小光', '飞书')
    assert.match(ok, /发过去了/)
    assert.equal(sentParts.at(-1).part.named, true)
  })

  it('does not self-deadlock when a busy session hits a synchronous relay failure, and allows asked=true Feishu files to non-owner contacts', async () => {
    const dir = mkdtempSync(join(tempRoot, 'send-deadlock-'))
    const doc = join(dir, 'survey.docx')
    writeFileSync(doc, 'synthetic docx bytes')
    const sentParts = []
    const appended = []
    let releaseBusyTurn
    const busyTurn = new Promise((resolve) => { releaseBusyTurn = resolve })
    const fakeAgent = (sid) => {
      const list = [{ type: 'system/message', data: {}, seq: 0, time: Date.now() }]
      return {
        session: {
          id: sid,
          surface: { nodes: [0] },
          get seq() { return list.length },
          eventAt: (i) => list[i],
          append: (type, data) => {
            const ev = { type, data, seq: list.length, time: Date.now() }
            list.push(ev)
            appended.push({ sid, msg: data })
            return ev
          },
        },
        // While the caller session is inside `kin_send_file`, `whenIdle()` CANNOT resolve until the tool returns!
        whenIdle: () => (sid === 'sess-fs-owner' ? busyTurn : Promise.resolve()),
        runMaintenance: async (fn) => fn(),
      }
    }
    const fakeFeishu = {
      id: 'feishu',
      start: async () => {},
      close: async () => {},
      status: () => ({ state: 'connected' }),
      send: async (to, part) => {
        sentParts.push({ chat: to.chat, part })
        if ('file' in part && part.kind === 'file' && !part.named) return { state: 'failed', reason: '飞书上只发对方点名要的文件' }
        return { state: 'accepted', platformId: 'om-ok-1' }
      },
    }
    const { host, provided } = makeHost({
      dataDir: dir,
      conversations: {
        'feishu:fs-owner': { sessionId: 'sess-fs-owner', channel: 'feishu', recipient: 'person:person_a', address: { chat: 'fs-owner', kind: 'direct' }, title: '小光飞书' },
        'feishu:fs-ming': { sessionId: 'sess-fs-ming', channel: 'feishu', recipient: 'person:ming', address: { chat: 'fs-ming', kind: 'direct' }, title: '小明飞书' },
      },
      files: {
        'people.json': {
          people: [
            { id: 'person:person_a', name: '小光', proactive: true, accounts: { feishu: 'fs-owner' } },
            { id: 'person:ming', name: '小明', proactive: true, accounts: { feishu: 'fs-ming' } },
          ],
          groups: [],
        },
        'contact.json': { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
      },
      services: {
        sessionController: { resolveAgent: async (sid) => ({ agent: fakeAgent(sid) }) },
        sessions: { flush: async () => {} },
        kinTransports: {
          get: (id) => (id === 'feishu' ? fakeFeishu : undefined),
          onInbound: () => () => {},
          speak: async () => '',
          stickers: () => [],
          usedSticker: () => {},
        },
        kin: {
          scopeOf: () => ({ channel: 'feishu', recipient_person_id: 'person:person_a', conversation_key: 'feishu:fs-owner' }),
        },
      },
    })
    contactIndexMod.contact(host)
    const svc = provided.get('kinContact')

    // 1. Busy session fails synchronously (asked=false on Feishu): MUST reject promptly without waiting on busyTurn!
    await assert.rejects(
      () => Promise.race([
        svc.send('sess-fs-owner', 'c-fail', doc, false, '小明', '飞书'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('DEADLOCKED_ON_SELF_IDLE')), 500)),
      ]),
      /飞书上只发对方点名要的文件/,
    )

    // 2. Queue is NOT poisoned: asked=true Feishu file to non-owner sets named=true and succeeds immediately!
    const ok = await Promise.race([
      svc.send('sess-fs-owner', 'c-ok', doc, true, '小明', '飞书'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('QUEUE_BLOCKED_AFTER_FAILURE')), 500)),
    ])
    assert.match(ok, /发过去了/)
    assert.equal(sentParts.at(-1).part.named, true)

    // 3. Once the caller turn finishes and goes idle, the deferred failure notice appends cleanly.
    releaseBusyTurn()
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(appended.some((entry) => entry.sid === 'sess-fs-owner' && entry.msg?.source?.id === 'failed:file:sess-fs-owner:c-fail'))
  })
})

describe('Wave 2 Feishu: encodeURIComponent, 1h uuid dedup, protobuf headers, catchUp isolation & stickers', () => {
  it('decodes protobuf headers by field number regardless of field order or missing value', () => {
    const { encode, headersOf } = feishuSocketMod
    const reversedPair = encode([[2, Buffer.from('event')], [1, Buffer.from('type')]])
    const emptyValPair = encode([[1, Buffer.from('empty_key')]])
    const frame = [[4, 1n], [5, reversedPair], [5, emptyValPair]]
    const parsed = headersOf(frame)
    assert.equal(parsed.type, 'event')
    assert.equal(parsed.empty_key, '')
  })

  it('encodes URL params, enforces 1h uuid window + part.named, isolates catchUp failures, refreshes 401 token, and detects WebP sticker', async () => {
    const dir = mkdtempSync(join(tempRoot, 'feishu-w2-'))
    const requestedUrls = []
    let tokenIssues = 0
    let sendPostCount = 0
    let download403Count = 0
    let failFirstGet = true

    const server = createServer(async (req, res) => {
      requestedUrls.push(req.url)
      const url = new URL(req.url, 'http://fake')
      const path = url.pathname
      if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenIssues++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, tenant_access_token: `tok-${tokenIssues}`, expire: 7200 }))
        return
      }
      if (path === '/open-apis/im/v1/messages' && req.method === 'POST') {
        sendPostCount++
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end('gateway timeout')
        return
      }
      if (path === '/open-apis/im/v1/messages' && req.method === 'GET') {
        const chat = url.searchParams.get('container_id')
        if (chat === 'oc_kicked') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 230002, msg: 'bot not in group' }))
          return
        }
        if (failFirstGet) {
          failFirstGet = false
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 99991663, msg: 'token expired' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            items: [{
              message_id: 'om_good_1',
              msg_type: 'post',
              body: { content: JSON.stringify({ title: '链接', content: [[{ tag: 'a', text: '文档', href: 'https://example.invalid/doc' }]] }) },
              create_time: String(Date.now()),
              sender: { id: 'ou_u1', sender_type: 'user' },
            }],
          },
        }))
        return
      }
      if (path.startsWith('/open-apis/im/v1/messages/') && path.includes('/resources/')) {
        if (path.includes('bad403')) {
          download403Count++
          res.writeHead(403)
          res.end('forbidden')
          return
        }
        if (url.searchParams.get('type') === 'file' && path.includes('stk_webp')) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(WEBP_ANIM)
          return
        }
        res.writeHead(404)
        res.end('missing')
        return
      }
      if (path === '/open-apis/bot/v3/info') {
        res.writeHead(500)
        res.end('bot info unavailable')
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const domain = `http://127.0.0.1:${server.address().port}`

    try {
      const received = []
      const feishu = new feishuMod.Feishu({ appId: 'cli_a', appSecret: 'sec_a', domain }, dir, () => {})
      feishu.inbound = (msg) => received.push(msg)

      // 1. Feishu honors part.named on file parts
      const pdf = join(dir, 'a.pdf')
      writeFileSync(pdf, '%PDF-1.4\n')
      const refused = await feishu.send({ chat: 'oc_1', kind: 'direct' }, { file: pdf, kind: 'file' }, 'fs-unnamed')
      assert.equal(refused.state, 'failed')
      assert.match(refused.reason, /点名/)

      // 2. 1-hour uuid window: unknown send past 1h returns expired=true and does NOT resend; Deliveries marks needs-review
      const lost = await feishu.send({ chat: 'oc_1', kind: 'direct' }, { text: '一小时测试' }, 'fs-1h')
      assert.equal(lost.state, 'unknown')
      assert.equal(sendPostCount, 1)
      feishu.store.value.sent['fs-1h'].at = Date.now() - 3_600_001
      const expired = await feishu.send({ chat: 'oc_1', kind: 'direct' }, { text: '一小时测试' }, 'fs-1h', true)
      assert.equal(expired.state, 'unknown')
      assert.equal(expired.expired, true)
      assert.equal(sendPostCount, 1, 'must NOT resend after 1h uuid dedup window expires')

      const { host } = makeHost({ dataDir: join(dir, 'deliv') })
      const deliveries = new deliveriesMod.Deliveries(host, () => feishu, async () => {})
      const d = deliveries.open({ id: 'd-1h', kind: 'reply', key: 'feishu:oc_1', recipient: 'person:person_a', transport: 'feishu', to: { chat: 'oc_1', kind: 'direct' }, parts: [{ text: '一小时测试' }] })
      feishu.store.value.sent['d-1h:0'] = { chat: 'oc_1', at: Date.now() - 3_600_001, state: 'unknown', request: { receive_id: 'oc_1', msg_type: 'text', content: '{}', uuid: 'u1' } }
      deliveries.mark(d.id, { state: 'unknown', sent: [{ state: 'unknown' }], checkAt: new Date(Date.now() - 1000).toISOString() })
      await deliveries.tick(() => true)
      assert.equal(deliveries.get(d.id).state, 'needs-review')

      // 3. encodeURIComponent on download() and no retries on deterministic 403
      await assert.rejects(() => feishu.download('om/1', { key: '../../bad403?x=1', type: 'image', kind: 'image' }))
      assert.equal(download403Count, 1, 'deterministic 403 must not retry 3 times')
      assert.ok(requestedUrls.some((u) => u.includes('/messages/om%2F1/resources/..%2F..%2Fbad403%3Fx%3D1?type=image')))

      // 4. Incoming sticker downloads via type=file and saves with magic-byte .webp extension
      await feishu.take({
        id: 'om_stk', chat: 'oc_1', kind: 'direct', type: 'sticker',
        content: JSON.stringify({ file_key: 'stk_webp' }), sender: 'ou_u1', fromBot: false, mentions: [], at: Date.now(),
      })
      const stkMsg = received.find((m) => m.id === 'om_stk')
      assert.ok(stkMsg?.files?.[0]?.path.endsWith('sticker.webp'))

      // 5. botId() failure must NOT falsely treat mention.id === undefined as @her
      const readRes = await feishu.read({
        id: 'om_m1', chat: 'oc_g', kind: 'group', type: 'text',
        content: JSON.stringify({ text: '@_user_1 你好' }), sender: 'ou_u1', fromBot: false,
        mentions: [{ key: '@_user_1', id: undefined, name: '小红' }], at: Date.now(),
      })
      assert.equal(readRes.mentioned, false)
      assert.equal(readRes.text, '@小红 你好')

      // 6. catchUp() isolates kicked group error, refreshes 401/99991663 token, and catches up good chat with post href preserved!
      feishu.store.value.chats = {
        oc_kicked: { kind: 'group', covered: Date.now() - 10_000 },
        oc_good: { kind: 'direct', covered: Date.now() - 10_000 },
      }
      await feishu.catchUp()
      const goodMsg = received.find((m) => m.id === 'om_good_1')
      assert.ok(goodMsg, 'good chat must still be caught up after earlier chat failed')
      assert.match(goodMsg.text, /https:\/\/example\.invalid\/doc/)
      assert.ok(tokenIssues >= 2, '401/99991663 should refresh cached tenant token')

      await feishu.close()
    } finally {
      server.close()
    }
  })
})

describe('Wave 2 Voice: oggDuration -1 guard, WAV fmt scan, sweepVoice keep & local voice clear', () => {
  it('guards oggDuration against -1 granule, scans WAV fmt past JUNK, and protects Desktop-kept voice clips', async () => {
    const opusHead = makeOpusHead(312)
    // Normal 2s Ogg followed by a trailing page with unset granule -1 (0xFFFFFFFFFFFFFFFFn)
    const oggWithUnsetTail = Buffer.concat([
      makeOggPage(0n, opusHead),
      makeOggPage(96312n, Buffer.alloc(24, 0x55)),
      makeOggPage(-1n, Buffer.alloc(16, 0xaa)),
    ])
    assert.equal(voiceMod.oggDuration(oggWithUnsetTail), 2000)
    // Only unset granules -> undefined (never bogus huge number!)
    assert.equal(voiceMod.oggDuration(Buffer.concat([makeOggPage(-1n, opusHead)])), undefined)

    // WAV fmt chunk scanning past JUNK + AudioFormat === 1 check
    assert.equal(voiceMod.isPcm16Wav(makeWav({ withJunk: true, audioFormat: 1, bitsPerSample: 16 })), true)
    assert.equal(voiceMod.isPcm16Wav(makeWav({ withJunk: true, audioFormat: 3, bitsPerSample: 16 })), false)
    assert.equal(voiceMod.isPcm16Wav(makeWav({ withJunk: false, audioFormat: 1, bitsPerSample: 24 })), false)

    // sweepVoice protects Desktop-kept voice files while moving unreferenced old files to Trash
    const dir = mkdtempSync(join(tempRoot, 'voice-sweep-'))
    const voiceDir = join(dir, 'voice')
    const trash = join(dir, 'Trash')
    mkdirSync(voiceDir, { recursive: true })
    mkdirSync(trash, { recursive: true })
    const desktopClip = join(voiceDir, 'desktop-clip.ogg')
    const oldClip = join(voiceDir, 'old-channel-clip.ogg')
    writeFileSync(desktopClip, oggWithUnsetTail)
    writeFileSync(oldClip, oggWithUnsetTail)
    const oldTime = new Date(Date.now() - 20 * 86_400_000)
    utimesSync(desktopClip, oldTime, oldTime)
    utimesSync(oldClip, oldTime, oldTime)
    voiceMod.keepVoiceFile(voiceDir, desktopClip)

    const swept = voiceMod.sweepVoice(voiceDir, { trash })
    assert.equal(swept, 1)
    assert.equal(existsSync(desktopClip), true, 'Desktop-referenced voice clip must NOT be swept')
    assert.equal(existsSync(oldClip), false)

    // POST /api/kin/channels/voice clears local speaker when voice is ""
    const env = makeHost({
      dataDir: join(dir, 'ch-data'),
      files: {
        'channels.json': {
          voice: { provider: 'local', python: '/p', model: '/m', ffmpeg: '/f', voice: 'custom-speaker' },
        },
      },
    })
    mkdirSync(join(dir, 'ch-data'), { recursive: true })
    channelsIndexMod.channels(env.host)
    try {
      const handler = env.routes.get('/api/kin/channels/voice').POST
      const updated = await handler(new Request('http://127.0.0.1/api/kin/channels/voice', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'local', python: '/p', model: '/m', ffmpeg: '/f', voice: '' }),
      }))
      assert.equal(updated.voice.voice, undefined)
      const savedDisk = JSON.parse(readFileSync(join(dir, 'ch-data', 'channels.json'), 'utf8'))
      assert.equal(savedDisk.voice.voice, undefined)
    } finally {
      for (const fn of env.cleanups) { try { fn()() } catch {} }
    }
  })
})

describe('Wave 2 Proactive chime, Deliveries readiness/backoff, People/Look/Rules/Draft/WeChat', () => {
  it('resets chime failures on success, attaches sticker, skips already-flushed backlog, and falls back in placeOf on channel removal', async () => {
    const dir = mkdtempSync(join(tempRoot, 'chime-w2-'))
    const stickerPath = join(dir, 'memes', 'originals', 'cat.png')
    mkdirSync(dirname(stickerPath), { recursive: true })
    writeFileSync(stickerPath, PNG_1X1)

    let draftShouldFail = true
    let backlogItems = [{ id: 'g1', text: '小明：今晚吃啥', at: new Date().toISOString(), source: 'src_1' }]
    let flushDuringDraft = false
    const noted = []
    let activityState = { 'group:fam': { heard: '2026-01-01T00:00:00.000Z', via: 'wechat:fam@g' }, 'person:person_a': { heard: '2026-01-01T00:00:00.000Z', via: 'wechat:wx-owner' } }
    const sentParts = []

    const { host } = makeHost({
      dataDir: dir,
      conversations: {
        'wechat:fam@g': { sessionId: 'sess-g', channel: 'wechat', recipient: 'group:fam', address: { chat: 'fam@g', kind: 'group' }, title: '家庭群' },
        'wechat:wx-owner': { sessionId: 'sess-o', channel: 'wechat', recipient: 'person:person_a', address: { chat: 'wx-owner', kind: 'direct' }, title: '微信' },
      },
      llmStream: async function* () {
        if (draftShouldFail) throw new Error('model-temp-down')
        if (flushDuringDraft) backlogItems = []
        const text = JSON.stringify({ action: 'send', bubbles: ['火锅不错呀'], sticker: '开心', reason: '凑个热闹' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      mindCall: async () => ({ recent_dialogue: [], items: [] }),
      services: {
        kin: { persona: () => '你是 KIN', dimensions: () => ({}), nameOf: () => '家庭群' },
        kinTransports: {
          get: (id) => (id === 'wechat' ? { status: () => ({ state: 'connected' }) } : undefined),
          stickers: () => [{ id: 'cat-1', file: stickerPath, description: '开心小猫' }],
          usedSticker: () => {},
        },
      },
    })
    const people = {
      people: [{ id: 'person:person_a', name: '小光', proactive: false, accounts: {} }],
      groups: [{ id: 'group:fam', name: '家庭群', chats: { wechat: 'fam@g' }, chime: true }],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10, timeZone: 'UTC' }
    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      status: () => ({ state: 'connected' }),
      send: async (_to, part) => { sentParts.push(part); return { state: 'accepted', platformId: 'p1' } },
    }), async () => {})
    const fakeConvs = {
      backlog: () => backlogItems,
      considered: (_key, ids) => { for (const h of backlogItems) if (ids.includes(h.id)) h.considered = true },
      queue: (_key, work) => work(),
    }
    const reaching = new proactiveMod.Reaching(
      host, () => people, () => rules,
      (id) => activityState[id] ?? {},
      (id, change) => { noted.push({ id, change }); activityState[id] = { ...activityState[id], ...change } },
      deliveries, fakeConvs,
    )

    // 1. Draft fails once -> records failure count
    await reaching.round()
    assert.equal(activityState['group:fam'].failures?.count, 1)

    // Clear backoff timestamp so next round tries immediately
    activityState['group:fam'].failures.at = '2020-01-01T00:00:00.000Z'
    draftShouldFail = false

    // 2. Draft succeeds -> resets failures to undefined AND attaches sticker!
    await reaching.round()
    assert.equal(activityState['group:fam'].failures, undefined)
    assert.equal(sentParts.length, 2)
    assert.equal(sentParts[0].text, '火锅不错呀')
    assert.equal(sentParts[1].stickerId, 'cat-1')
    assert.equal(sentParts[1].label, '开心小猫')

    // 3. If @-mention flushed backlog while draft() was running -> skip redundant chime!
    backlogItems = [{ id: 'g2', text: '小明：再来一局', at: new Date().toISOString(), source: 'src_2' }]
    flushDuringDraft = true
    const beforeLen = sentParts.length
    await reaching.round()
    assert.equal(sentParts.length, beforeLen)
    assert.equal(reaching.status['group:fam'].reason, 'already-handled')

    // 4. placeOf() falls back to 'app' when preferred channel is removed/unavailable
    host.ctx.provide('kinTransports', { get: () => undefined })
    assert.equal(reaching.placeOf('person:person_a')?.key, 'app')
    assert.equal(reaching.placeOf('group:fam'), undefined)
  })

  it('holds deliveries when transport is not connected, applies exponential backoff, and validates revise/timeOf/reached/decide/look/wechat', async () => {
    // Deliveries transport readiness & offline backoff
    const dir = mkdtempSync(join(tempRoot, 'misc-w2-'))
    const { host } = makeHost({ dataDir: dir })
    let state = 'login-required'
    let attempts = 0
    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      status: () => ({ state, reason: state === 'login-required' ? '请扫码' : undefined }),
      send: async () => { attempts++; return { state: 'failed', reason: 'ECONNREFUSED' } },
    }), async () => {})
    const d = deliveries.open({
      id: 'd-offline', kind: 'reply', key: 'wechat:u1', recipient: 'person:person_a', transport: 'wechat',
      to: { chat: 'u1', kind: 'direct' }, parts: [{ text: '嗨' }],
    })
    await deliveries.send(d.id)
    assert.equal(attempts, 0, 'offline transport must not burn retry attempts')
    assert.equal(deliveries.get(d.id).state, 'pending')

    state = 'connected'
    await deliveries.send(d.id)
    assert.equal(attempts, 1)
    assert.equal(deliveries.get(d.id).state, 'pending')
    assert.ok(deliveries.get(d.id).retryAt, 'transient ECONNREFUSED on reply must schedule backoff retryAt')
    deliveries.clearBackoff('wechat')
    assert.equal(deliveries.get(d.id).retryAt, undefined)

    // people.ts revise() validation
    assert.throws(() => peopleMod.revise({ people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }, { id: 'person:p1', name: '  ', proactive: false, accounts: {} }], groups: [] }), /不能为空/)
    assert.throws(() => peopleMod.revise({ people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }, { id: 'person:p1', name: '小明', proactive: false, accounts: {} }, { id: 'person:p2', name: '小明', proactive: false, accounts: {} }], groups: [] }), /重复/)
    assert.throws(() => peopleMod.revise({ people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }, { id: 'person:p1', name: '甲', proactive: false, accounts: {} }, { id: 'person:p1', name: '乙', proactive: false, accounts: {} }], groups: [] }), /重复/)

    // timeOf() strict validation
    assert.equal(contactIndexMod.timeOf('25:00'), undefined)
    assert.equal(contactIndexMod.timeOf('12:60'), undefined)
    assert.equal(contactIndexMod.timeOf('2026-02-30 10:00'), undefined)
    assert.ok(contactIndexMod.timeOf('2026-12-05 14:30') instanceof Date)

    // rules.ts reached() caps reachedDeliveries at 24
    let act = {}
    for (let i = 0; i < 30; i++) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()
      act = { ...act, ...rulesMod.reached(act, `d-${i}`, at) }
    }
    assert.equal(Object.keys(act.reachedDeliveries).length, 24)
    assert.equal(act.reachedDeliveries['d-0'], undefined)
    assert.ok(act.reachedDeliveries['d-29'])

    // draft.ts decide() allows trailing punctuation
    const parsed = draftMod.decide('先想想。\n{"action":"wait","condition":"review","reason":"晚点再问"}。')
    assert.equal(parsed?.action, 'wait')
    assert.equal(parsed?.reason, '晚点再问')

    // look.ts: Promise.allSettled isolation, person:* ID lookup, captionless Desktop media
    const goodSession = {
      id: 'sess-app',
      seq: 1,
      eventAt: () => ({
        seq: 0, type: 'user/message', time: Date.now(),
        data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: { id: 'img1' } }] },
      }),
    }
    const lookEnv = makeHost({
      dataDir: join(dir, 'look'),
      conversations: {
        app: { sessionId: 'sess-app', channel: 'app', recipient: 'person:person_a', title: '桌面' },
        'wechat:bad': { sessionId: 'sess-bad', channel: 'wechat', recipient: 'person:ming', address: { chat: 'bad', kind: 'direct' }, title: '坏会话' },
      },
      services: {
        attachments: { imageHostPath: () => '/synthetic/photo.png', fileHostPath: () => undefined },
        sessionController: {
          resolveAgent: async (sid) => (sid === 'sess-bad' ? { error: { message: 'corrupt' } } : { agent: { session: goodSession } }),
        },
      },
    })
    const lookPeople = {
      people: [
        { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
        { id: 'person:ming', name: '小明', proactive: true, accounts: { wechat: 'bad' } },
      ],
      groups: [],
    }
    const listText = await lookMod.look(lookEnv.host, lookPeople, 'sess-other')
    assert.match(listText, /小光（桌面聊天）/)
    assert.match(listText, /对话暂不可读/)
    const byIdText = await lookMod.look(lookEnv.host, lookPeople, 'sess-other', 'person:person_a')
    assert.match(byIdText, /\[图片\] \/synthetic\/photo\.png/)

    // wechat.ts: unsupported item emits descriptive placeholder and empty item_list emits nothing
    const wxDir = join(dir, 'wx')
    const wxReceived = []
    const wx = new wechatMod.WeChat({ baseUrl: 'http://127.0.0.1:1', cdnBaseUrl: 'http://127.0.0.1:1/cdn' }, wxDir, () => {}, () => {})
    wx.inbound = (msg) => wxReceived.push(msg)
    await wx.take({ message_id: 'u1', from_user_id: 'u', message_type: 1, item_list: [{ type: 99 }] })
    await wx.take({ message_id: 'u2', from_user_id: 'u', message_type: 1, item_list: [] })
    assert.equal(wxReceived.length, 1)
    assert.match(wxReceived[0].text, /暂不支持的类型 99/)
    await wx.close()
  })
})

it('keeps Feishu deduplication metadata but erases requests for settled, in-flight and offline deliveries', async () => {
  const { host } = makeHost()
  const dir = host.file('channels/feishu')
  const transport = new feishuMod.Feishu({}, dir, host.log)
  const disk = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sent
  const to = { chat: 'room', kind: 'direct' }, part = { text: 'synthetic-body' }
  transport.tenant = async () => 'synthetic'
  transport.submit = async () => ({ state: 'accepted', platformId: 'receipt' })
  await transport.send(to, part, 'ok:0')
  assert.equal(disk()['ok:0'].platformId, 'receipt')
  assert.equal(disk()['ok:0'].request, undefined)
  transport.submit = async () => ({ state: 'failed', reason: 'refused' })
  await transport.send(to, part, 'no:0')
  assert.equal(disk()['no:0'].request, undefined)
  assert.equal((await transport.check(to, 'missing:0')).expired, true)
  transport.submit = async () => ({ state: 'unknown' })
  await transport.send(to, part, 'retry:0')
  const at = disk()['retry:0'].at
  transport.submit = async () => ({ state: 'failed', reason: 'refused' })
  await transport.send(to, part, 'retry:0', true)
  assert.equal((await transport.check(to, 'retry:0')).state, 'unknown')
  assert.equal(disk()['retry:0'].at, at)
  assert.ok(disk()['retry:0'].request)
  const sent = Promise.withResolvers(), finish = Promise.withResolvers()
  transport.submit = () => { sent.resolve(); return finish.promise }
  const live = new deliveriesMod.Deliveries(host, () => transport, async () => {})
  live.open({ id: 'draft', kind: 'reply', key: 'channel', recipient: 'sample', transport: 'feishu', to, parts: [part], sourceIds: ['source'] })
  const sending = transport.send(to, part, 'draft:0')
  await sent.promise
  await live.eraseDeleted(['source'])
  finish.resolve({ state: 'unknown' })
  await sending
  assert.equal(disk()['draft:0'].request, undefined)
  assert.ok(disk()['retry:0'].request)
  await transport.close()
  const offline = new deliveriesMod.Deliveries(host, () => undefined, async () => {})
  await offline.eraseDeleted(['retry'])
  assert.equal(disk()['retry:0'].state, 'unknown')
  assert.doesNotMatch(JSON.stringify(disk()), /synthetic-body/)
})

it('advances Feishu catch-up past malformed content and backs off inaccessible groups', async () => {
  const { host, logs } = makeHost()
  const f = new feishuMod.Feishu({}, host.file('channels/feishu'), host.log)
  const received = []
  f.inbound = message => received.push(message.text)
  f.store.value.chats = { removed: { kind: 'group', covered: 1 }, valid: { kind: 'group', covered: 1 } }
  let refused = 0
  f.api = async (_, url) => {
    if (url.includes('container_id=removed')) { refused++; throw Error('bot not in chat') }
    return { items: ['{private-body', '{"text":"tail"}'].map((content, i) => ({
      message_id: 'sample-' + i, mentions: i ? [null, {}, 4] : {}, msg_type: 'text', sender: { sender_type: 'user' }, body: { content },
    })) }
  }
  await f.catchUp()
  await f.catchUp()
  assert.ok(f.store.value.chats.valid.covered > 1)
  assert.deepEqual(received, ['[消息内容无法解析]', 'tail'])
  assert.equal(refused, 1)
  assert.equal(f.problem, undefined)
  assert.doesNotMatch(JSON.stringify(logs), /private-body/)
  await f.close()
})

it('rollback holder retains audio when both the trash move and restore fail', t => {
  const { dir } = makeHost()
  const original = join(dir, 'clip.ogg')
  writeFileSync(original, 'audio')
  const move = fs.renameSync
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === original) return move(from, to)
    throw Error('move failed')
  })
  syncBuiltinESMExports()
  t.after(() => { rename.mock.restore(); syncBuiltinESMExports() })
  assert.throws(() => voiceMod.sweepVoice(dir, { days: 0, now: Date.now() + 1000, trash: join(dir, 'trash') }), /已保留在/)
  const holder = fs.readdirSync(dir).find(item => item.startsWith('kin-voice-'))
  assert.equal(readFileSync(join(dir, holder, 'clip.ogg'), 'utf8'), 'audio')
})

it('poll timeout ignores invalid values after accepting a valid server update', async () => {
  const { dir } = makeHost()
  const wx = new wechatMod.WeChat({}, dir, () => {}, () => {})
  const waits = []
  wx.post = async (_, __, timeout) => {
    waits.push(timeout)
    if (waits.length === 5) wx.stop()
    return { longpolling_timeout_ms: [15000, -20, 1e12, 'bad'][waits.length - 1] }
  }
  await wx.poll()
  assert.deepEqual(waits, [40000, 20000, 20000, 20000, 20000])
  await wx.close()
})

it('uses XDG trash when the owner has no macOS trash directory', t => {
  const { dir } = makeHost()
  const saved = [process.env.HOME, process.env.XDG_DATA_HOME]
  process.env.HOME = dir
  process.env.XDG_DATA_HOME = join(dir, 'xdg')
  t.after(() => {
    for (const [i, name] of ['HOME', 'XDG_DATA_HOME'].entries()) {
      if (saved[i] === undefined) delete process.env[name]
      else process.env[name] = saved[i]
    }
  })
  const path = join(dir, 'sample.ogg')
  writeFileSync(path, 'clip')
  const trash = join(dir, 'xdg', 'Trash')
  assert.equal(voiceMod.sweepVoice(dir, { days: 0, now: Date.now() + 1000 }), 1)
  const [folder] = fs.readdirSync(join(trash, 'files'))
  assert.equal(readFileSync(join(trash, 'files', folder, 'sample.ogg'), 'utf8'), 'clip')
  assert.match(readFileSync(join(trash, 'info', folder + '.trashinfo'), 'utf8'), /DeletionDate=/)
})

function pendingFeishu(parts = [{ text: 'synthetic-body' }]) {
  const { host } = makeHost()
  const dir = host.file('channels/feishu')
  const transport = new feishuMod.Feishu({ domain: 'https://demo.invalid' }, dir, host.log)
  transport.status = () => ({ state: 'connected' })
  const deliveries = new deliveriesMod.Deliveries(host, () => transport, async () => {})
  const delivery = deliveries.open({ id: 'sample', kind: 'contact', key: 'channel', recipient: 'sample',
    transport: 'feishu', to: { chat: 'room', kind: 'direct' }, parts, sourceIds: ['source'] })
  const file = join(dir, 'state.json')
  return { host, dir, transport, deliveries, delivery, file, receipt: () => JSON.parse(readFileSync(file, 'utf8')).sent['sample:0'] }
}

it('erases the Feishu request at review and before dismissal even for previously saved review items', async () => {
  const { transport, deliveries, receipt } = pendingFeishu()
  transport.tenant = async () => 'synthetic'
  transport.submit = async () => ({ state: 'unknown' })
  await deliveries.send('sample')
  const first = receipt()
  assert.ok(first.request)
  for (let i = 0; i < 3; i++) {
    deliveries.mark('sample', { checkAt: new Date(0).toISOString() })
    await deliveries.tick(() => true)
  }
  assert.equal(deliveries.get('sample').state, 'needs-review')
  assert.equal(receipt().request, undefined)
  transport.store.settle('sample:0', first)
  assert.ok(deliveries.dismiss('sample'))
  assert.equal(receipt().request, undefined)
  await deliveries.eraseDeleted(['source'])
  assert.equal(receipt().at, first.at)
  assert.equal(receipt().state, 'unknown')
  assert.doesNotMatch(JSON.stringify(receipt()), /synthetic-body/)
  await transport.close()
})

it('recovers a pending delivery eight days after Feishu submission without posting it again', async () => {
  const { host, dir, transport, file, receipt } = pendingFeishu()
  await transport.close()
  const at = Date.now() - 8 * 86400000
  writeFileSync(file, JSON.stringify({ sent: { 'sample:0': { chat: 'room', at, state: 'unknown', request: { content: 'synthetic-body' } } } }))
  const resumed = new feishuMod.Feishu({}, dir, host.log)
  resumed.status = () => ({ state: 'connected' })
  let attempts = 0
  resumed.tenant = async () => { attempts++; return 'synthetic' }
  resumed.submit = async () => ({ state: 'accepted' })
  const ledger = new deliveriesMod.Deliveries(host, () => resumed, async () => {})
  assert.equal(ledger.get('sample').state, 'pending')
  await ledger.tick(() => true)
  assert.equal(ledger.get('sample').state, 'needs-review')
  assert.equal(ledger.get('sample').sent[0].expired, true)
  assert.deepEqual(receipt(), { chat: 'room', at, state: 'unknown', expired: true })
  assert.equal(attempts, 0)
  await resumed.close()
})

it('stops the second message POST when a source is erased during tenant token refresh', async t => {
  const { transport, deliveries, receipt } = pendingFeishu()
  const refreshing = Promise.withResolvers(), release = Promise.withResolvers()
  let tokens = 0, posts = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/auth/')) {
      if (++tokens === 2) { refreshing.resolve(); await release.promise }
      return Response.json({ code: 0, tenant_access_token: 'synthetic', expire: 3600 })
    }
    posts++
    return Response.json({ code: 99991663 }, { status: 401 })
  })
  const sending = deliveries.send('sample')
  await refreshing.promise
  await deliveries.eraseDeleted(['source'])
  release.resolve()
  assert.equal((await sending).state, 'cancelled')
  assert.equal(posts, 1)
  assert.equal(receipt().request, undefined)
  await transport.close()
})

it('preserves a platform acceptance during erasure and cancels the remaining segments', async () => {
  const { transport, deliveries, host } = pendingFeishu([{ text: 'synthetic-first' }, { text: 'synthetic-last' }])
  const started = Promise.withResolvers(), response = Promise.withResolvers()
  let count = 0
  transport.send = () => { count++; started.resolve(); return response.promise }
  const sending = deliveries.send('sample')
  await started.promise
  await deliveries.eraseDeleted(['source'])
  response.resolve({ state: 'accepted', platformId: 'receipt', reason: 'synthetic-first' })
  const result = await sending
  assert.equal(count, 1)
  assert.equal(result.state, 'cancelled')
  assert.equal(result.sent[0].platformId, 'receipt')
  assert.equal(result.sent[0].state, 'accepted')
  assert.ok(result.acceptedAt && result.withdrawn)
  assert.equal(result.parts.length, 2)
  assert.doesNotMatch(JSON.stringify(host.load('deliveries.json')), /synthetic-first|synthetic-last/)
  await transport.close()
})

it('recovers a pending delivery eight days after Feishu acceptance without posting it again', async () => {
  const { host, dir, transport, file, receipt } = pendingFeishu()
  await transport.close()
  const at = Date.now() - 8 * 86400000
  writeFileSync(file, JSON.stringify({
    sent: { 'sample:0': { chat: 'room', at, state: 'accepted', platformId: 'om_confirmed', request: { content: 'synthetic-body' } } },
  }))
  const resumed = new feishuMod.Feishu({}, dir, host.log)
  resumed.status = () => ({ state: 'connected' })
  let attempts = 0
  resumed.tenant = async () => { attempts++; return 'synthetic' }
  resumed.submit = async () => { attempts++; return { state: 'accepted', platformId: 'om_duplicate' } }
  resumed.store.save()
  assert.deepEqual(receipt(), { chat: 'room', at, state: 'accepted', platformId: 'om_confirmed' })
  const ledger = new deliveriesMod.Deliveries(host, () => resumed, async () => {})
  assert.equal(ledger.get('sample').state, 'pending')
  await ledger.tick(() => true)
  assert.equal(ledger.get('sample').state, 'accepted')
  assert.equal(ledger.get('sample').sent[0].platformId, 'om_confirmed')
  assert.equal(attempts, 0)
  await resumed.close()
})

it('stops Feishu attachment upload when a source is erased during initial auth or 401 token refresh', async t => {
  for (const mode of ['initial', 'refresh']) {
    const { host, transport, deliveries } = pendingFeishu([])
    const img = join(host.config.dataDir, `pic-${mode}.png`)
    writeFileSync(img, PNG_1X1)
    const id = `upload-${mode}`
    deliveries.open({
      id, kind: 'contact', key: 'channel', recipient: 'sample',
      transport: 'feishu', to: { chat: 'room', kind: 'direct' },
      parts: [{ kind: 'image', file: img, named: true }], sourceIds: [`src-${mode}`],
    })
    const gate = Promise.withResolvers(), release = Promise.withResolvers()
    let authCalls = 0, uploadCalls = 0
    const mock = t.mock.method(globalThis, 'fetch', async url => {
      const target = String(url)
      if (target.includes('/auth/')) {
        authCalls++
        if ((mode === 'initial' && authCalls === 1) || (mode === 'refresh' && authCalls === 2)) {
          gate.resolve()
          await release.promise
        }
        return Response.json({ code: 0, tenant_access_token: 'synthetic', expire: 3600 })
      }
      if (target.includes('/im/v1/images')) {
        uploadCalls++
        return Response.json({ code: 99991663 }, { status: 401 })
      }
      throw Error('unexpected fetch: ' + target)
    })
    const sending = deliveries.send(id)
    await gate.promise
    await deliveries.eraseDeleted([`src-${mode}`])
    release.resolve()
    const outcome = await sending
    mock.mock.restore()
    assert.equal(outcome.state, 'cancelled')
    assert.deepEqual(outcome.sent, [])
    assert.equal(uploadCalls, mode === 'initial' ? 0 : 1)
    await transport.close()
  }
})

it('preserves mid-send unknown and mid-retry accepted receipts without plaintext when a source is erased', async () => {
  // 1) Mid-send erasure preserves an unknown receipt without plaintext reason.
  const firstEnv = pendingFeishu([{ text: 'synthetic-uncertain' }])
  const started1 = Promise.withResolvers(), finish1 = Promise.withResolvers()
  firstEnv.transport.send = () => { started1.resolve(); return finish1.promise }
  const sending1 = firstEnv.deliveries.send('sample')
  await started1.promise
  await firstEnv.deliveries.eraseDeleted(['source'])
  finish1.resolve({ state: 'unknown', reason: 'synthetic-uncertain network drop' })
  const res1 = await sending1
  assert.equal(res1.state, 'cancelled')
  assert.deepEqual(res1.sent, [{ state: 'unknown' }])
  assert.doesNotMatch(JSON.stringify(firstEnv.host.load('deliveries.json')), /synthetic-uncertain/)
  await firstEnv.transport.close()

  // 2) Mid-retry erasure settles as unconfirmed (not canceled) and re-settles as accepted when late acceptance arrives.
  const settlements = []
  const secondHost = makeHost({
    mindCall: async (action, args) => {
      if (action === 'settle') settlements.push(args)
      return {}
    },
  })
  const secondDir = secondHost.host.file('channels/feishu')
  const secondTransport = new feishuMod.Feishu({ domain: 'https://demo.invalid' }, secondDir, secondHost.host.log)
  secondTransport.status = () => ({ state: 'connected' })
  secondTransport.send = async () => ({ state: 'unknown', reason: 'timeout' })
  secondTransport.check = async () => ({ state: 'unknown' })
  const channels = { transport: () => secondTransport, status: () => ({}), onInbound: () => () => {} }
  secondHost.provided.set('kinChannels', channels)
  const contact = contactIndexMod.contact(secondHost.host)
  const secondDeliveries = secondHost.provided.get('kinDeliveries') ?? new deliveriesMod.Deliveries(secondHost.host, () => secondTransport, async delivery => {
    const accepted = delivery.sent.filter(s => s.state === 'accepted')
    const hasUnknown = delivery.sent.some(s => s.state === 'unknown')
    const state = {
      accepted: 'accepted',
      'needs-review': accepted.length ? 'accepted' : 'unconfirmed',
      unknown: 'unconfirmed',
      cancelled: accepted.length ? 'accepted' : hasUnknown ? 'unconfirmed' : 'canceled',
      pending: '',
    }[delivery.state]
    await secondHost.host.mind.call('settle', {
      attempt_id: delivery.id, state,
      ...(state === 'accepted' ? { message_id: accepted[0].platformId } : {}),
      ...(state === 'canceled' ? { aborted_before_send: true } : {}),
    })
  })
  void contact
  secondDeliveries.open({
    id: 'sample-retry', kind: 'contact', key: 'channel', recipient: 'person:friend_a',
    transport: 'feishu', to: { chat: 'room', kind: 'direct' }, parts: [{ text: 'synthetic-retry' }], sourceIds: ['source'],
  })
  await secondDeliveries.send('sample-retry')
  assert.equal(secondDeliveries.get('sample-retry').state, 'unknown')
  const started2 = Promise.withResolvers(), finish2 = Promise.withResolvers()
  secondTransport.send = (_to, _part, _id, retry) => {
    assert.equal(retry, true)
    started2.resolve()
    return finish2.promise
  }
  secondDeliveries.mark('sample-retry', { checkAt: new Date(0).toISOString() })
  const ticking = secondDeliveries.tick(() => true)
  await started2.promise
  await secondDeliveries.eraseDeleted(['source'])
  // Erasure while unknown segment exists must settle Core as unconfirmed (never aborted_before_send/canceled).
  assert.equal(settlements.at(-1).state, 'unconfirmed')
  assert.equal(settlements.at(-1).aborted_before_send, undefined)
  finish2.resolve({ state: 'accepted', platformId: 'om_late_ok', reason: 'synthetic-retry' })
  await ticking
  const res2 = secondDeliveries.get('sample-retry')
  assert.equal(res2.state, 'cancelled')
  assert.equal(res2.sent[0].state, 'accepted')
  assert.equal(res2.sent[0].platformId, 'om_late_ok')
  assert.ok(res2.acceptedAt)
  // Late acceptance re-settles Core from unconfirmed -> accepted!
  assert.equal(settlements.at(-1).state, 'accepted')
  assert.equal(settlements.at(-1).message_id, 'om_late_ok')
  assert.doesNotMatch(JSON.stringify(secondHost.host.load('deliveries.json')), /synthetic-retry/)
  await secondTransport.close()
})
