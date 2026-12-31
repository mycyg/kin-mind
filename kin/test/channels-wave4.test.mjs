import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-channels-w4-'))
const outDir = join(tempRoot, 'dist')

let stickersMod
let channelsIndexMod
let voiceMod
let storeMod
let wechatMod
let feishuMod
let contactIndexMod
let deliveriesMod
let proactiveMod

const OWNER = 'person:person_a'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

function makeValidWav(samples = 320) {
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'latin1')
  buf.write('fmt ', 12, 'latin1')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'latin1')
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

function makeHost(t, dataDir, { conversations = {}, mindCall, transports, sessionEvents } = {}) {
  mkdirSync(dataDir, { recursive: true })
  const routes = new Map()
  const services = new Map()
  if (transports) services.set('kinTransports', transports)

  const eventsBySession = sessionEvents ?? new Map()
  const sessionOf = (sessionId) => {
    if (!eventsBySession.has(sessionId)) eventsBySession.set(sessionId, [])
    const list = eventsBySession.get(sessionId)
    return {
      id: sessionId,
      get seq() { return list.length },
      get surface() { return { nodes: list.map((_, idx) => idx) } },
      eventAt: (seq) => list[Number(seq)],
      append: (type, data) => {
        const ev = { type, data, seq: list.length, time: Date.now() }
        list.push(ev)
        return ev
      },
      events: list,
    }
  }
  // Pre-seed system head so assertReceiptSurfaceReady passes cleanly in unit tests.
  const ensureHead = (sessionId) => {
    const s = sessionOf(sessionId)
    if (!s.events.length) s.append('system/message', {})
    return s
  }
  for (const conv of Object.values(conversations)) ensureHead(conv.sessionId)

  services.set('sessions', { flush: async () => {} })
  services.set('sessionController', {
    resolveAgent: async (sessionId) => {
      const session = ensureHead(sessionId)
      return {
        agent: {
          session,
          whenIdle: async () => {},
          runMaintenance: async (fn) => fn(),
          steer: () => {},
          cancel: () => {},
        },
      }
    },
  })
  services.set('kin', {
    scopeOf: (sessionId) => {
      const found = Object.entries(conversations).find(([, c]) => c.sessionId === sessionId)
      if (found) {
        return {
          conversation_key: found[0],
          channel: found[1].channel,
          recipient_person_id: found[1].recipient ?? OWNER,
        }
      }
      return { conversation_key: 'app', channel: 'app', recipient_person_id: OWNER }
    },
  })

  const ctx = {
    get: (name) => services.get(name),
    provide: (name, value) => services.set(name, value),
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') t.after(async () => {
        const close = await dispose()
        if (typeof close === 'function') await close()
      })
    },
    inject: (deps, fn) => {
      if (deps.every((d) => services.has(d))) {
        const proxy = Object.fromEntries(deps.map((d) => [d, services.get(d)]))
        fn({ ...ctx, ...proxy })
      }
    },
  }

  const host = {
    ctx,
    config: { dataDir, coreSource: join(kinRoot, '..', 'core', 'src'), python: 'python3' },
    file: (name) => join(dataDir, name),
    load: (name, empty) => (existsSync(join(dataDir, name)) ? JSON.parse(readFileSync(join(dataDir, name), 'utf8')) : structuredClone(empty)),
    save: (name, value) => writeFileSync(join(dataDir, name), JSON.stringify(value, null, 2) + '\n'),
    log: () => {},
    ready: Promise.resolve(),
    ms: (ms) => ms,
    replying: () => false,
    introduce: () => {},
    conversations: () => conversations,
    conversation: async (key, meta) => {
      if (!conversations[key]) {
        const sessionId = `sess:${key}`
        conversations[key] = { sessionId, ...meta }
        ensureHead(sessionId)
      }
      return conversations[key]
    },
    leave: (key) => { delete conversations[key] },
    heartbeat: { every: () => {}, nudge: () => {}, frozen: false },
    timeline: { begin: () => {}, landed: () => {} },
    mind: {
      call: async (action, args) => (mindCall ? mindCall(action, args) : {}),
      run: async () => ({}),
    },
    route: (path, handlers) => routes.set(path, handlers),
    body: async (req) => req.json(),
    routes,
    services,
    eventsBySession,
  }
  return host
}

before(async () => {
  await build({
    entryPoints: [
      'src/channels/stickers.ts',
      'src/channels/index.ts',
      'src/channels/voice.ts',
      'src/channels/store.ts',
      'src/channels/wechat.ts',
      'src/channels/feishu.ts',
      'src/contact/index.ts',
      'src/contact/deliveries.ts',
      'src/contact/proactive.ts',
    ].map((p) => join(kinRoot, p)),
    outdir: outDir,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    logLevel: 'warning',
  })
  const load = (rel) => import(pathToFileURL(join(outDir, rel)).href)
  stickersMod = await load('channels/stickers.js')
  channelsIndexMod = await load('channels/index.js')
  voiceMod = await load('channels/voice.js')
  storeMod = await load('channels/store.js')
  wechatMod = await load('channels/wechat.js')
  feishuMod = await load('channels/feishu.js')
  contactIndexMod = await load('contact/index.js')
  deliveriesMod = await load('contact/deliveries.js')
  proactiveMod = await load('contact/proactive.js')
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('Wave 4: /api/kin/memes CRUD, upload security & /api/kin/media?path=', () => {
  it('supports GET, upload, update, delete with magic-byte/size/symlink checks and serves via ?path=', async (t) => {
    const dataDir = join(tempRoot, 'memes-api')
    const host = makeHost(t, dataDir)
    channelsIndexMod.channels(host)
    const route = host.routes.get('/api/kin/memes')
    assert.ok(route, 'expected /api/kin/memes route')

    // Initially empty
    const empty = await route.GET()
    assert.deepEqual(empty, { items: [] })

    // Upload valid PNG via dataURL
    const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`
    const uploaded = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upload', dataUrl, filename: 'cat.png', description: '一只乖巧小猫', tags: ['卖萌', '乖巧'] }),
    }))
    assert.equal(uploaded.ok, true)
    assert.equal(uploaded.item.description, '一只乖巧小猫')
    assert.deepEqual(uploaded.item.tags, ['卖萌', '乖巧'])
    const page = await route.GET(new Request('https://host.invalid/api/kin/memes?limit=1&offset=1'))
    assert.deepEqual(page, { items: [], total: 1, has_more: false })
    assert.equal(uploaded.item.width, 1)
    assert.equal(uploaded.item.height, 1)
    assert.match(uploaded.item.url, /^\/api\/kin\/media\?path=memes%2Foriginals%2F/)

    // GET lists the uploaded sticker and serveMedia resolves ?path= and ?file=
    const listed = await route.GET()
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0].id, uploaded.item.id)
    const viaPath = contactIndexMod.serveMedia(new Request('http://localhost' + listed.items[0].url), dataDir)
    assert.equal(viaPath.status, 200)
    assert.equal(viaPath.headers.get('content-type'), 'image/png')
    const viaFile = contactIndexMod.serveMedia(
      new Request(`http://localhost/api/kin/media?file=${encodeURIComponent('memes/originals/' + listed.items[0].file)}`),
      dataDir,
    )
    assert.equal(viaFile.status, 200)

    // Reject forged non-image bytes masquerading as PNG
    const badMagic = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'upload',
        dataUrl: `data:image/png;base64,${Buffer.from('not-an-image').toString('base64')}`,
        description: '假图',
      }),
    }))
    assert.equal(badMagic.status, 400)

    // Reject malformed dataUrl
    const badUrl = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upload', dataUrl: 'https://example.invalid/x.png', description: '坏格式' }),
    }))
    assert.equal(badUrl.status, 400)

    // Update description and tags
    const updated = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update', id: uploaded.item.id, description: '开心转圈的小猫', tags: ['开心', '好耶'] }),
    }))
    assert.equal(updated.ok, true)
    assert.equal(updated.item.description, '开心转圈的小猫')
    assert.deepEqual(updated.item.tags, ['开心', '好耶'])

    // Missing id -> 404
    const missing = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update', id: 'no-such-meme', description: '测试' }),
    }))
    assert.equal(missing.status, 404)

    // Symlink escape on delete must be blocked and leave outside target untouched
    const secretFile = join(tempRoot, 'outside-secret.txt')
    writeFileSync(secretFile, 'keep-me')
    const evilLink = join(dataDir, 'memes', 'originals', 'evil.png')
    symlinkSync(secretFile, evilLink)
    const idxPath = join(dataDir, 'memes', 'index.json')
    const idx = JSON.parse(readFileSync(idxPath, 'utf8'))
    idx.items['meme-evil'] = { id: 'meme-evil', file: 'evil.png', state: 'ready', description: 'symlink' }
    writeFileSync(idxPath, JSON.stringify(idx))
    const blockedDel = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id: 'meme-evil' }),
    }))
    assert.equal(blockedDel.status, 400)
    assert.equal(existsSync(secretFile), true)

    // Legitimate delete removes index entry and unlinks original file
    const origFile = join(dataDir, 'memes', 'originals', uploaded.item.file)
    assert.equal(existsSync(origFile), true)
    const deleted = await route.POST(new Request('http://localhost/api/kin/memes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id: uploaded.item.id }),
    }))
    assert.equal(deleted.ok, true)
    assert.equal(existsSync(origFile), false)
  })
})

describe('Wave 4: Expanded sticker semantic matching, embedding boost & send compression', () => {
  it('lifts recall >=95% across everyday Chinese intents (including 摸鱼 & 无语), avoids single-char noise, supports embedding boost & skips compression of small stickers', async () => {
    const memesDir = join(tempRoot, 'memes-match', 'memes')
    const originals = join(memesDir, 'originals')
    mkdirSync(originals, { recursive: true })

    const fixtures = [
      ['m-slack', '小猫趴着偷懒摆烂', ['划水']],
      ['m-speechless', '一只翻白眼沉默的小熊', ['尴尬']],
      ['m-happy', '蹦跶转圈好耶', ['高兴']],
      ['m-sad', '瘪嘴哭唧唧求安慰', ['难过']],
      ['m-hug', '伸手贴贴拥抱', ['安慰']],
      ['m-sleepy', '趴在桌上打哈欠想睡', ['犯困']],
      ['m-cheer', '举起拳头冲鸭努力', ['打气']],
      ['m-laugh', '捂嘴偷笑笑死', ['大笑']],
      ['m-shock', '目瞪口呆惊呆了', ['惊讶']],
      ['m-shy', '捂脸脸红不好意思', ['心动']],
      ['m-angry', '气鼓鼓炸毛锤桌', ['恼火']],
      ['m-shrug', '无奈耸肩没办法', ['随便']],
      ['m-morning', '早起招手打招呼', ['起床']],
      ['m-thanks', '鞠躬感谢辛苦了', ['收到']],
      ['m-daze', '放空发愣满头问号', ['疑惑']],
      ['m-gossip', '暗中观察围观看戏', ['探头']],
      ['m-like', '竖起大拇指鼓掌夸夸', ['真棒']],
      ['m-cute', '眨眼星星眼卖萌', ['装乖']],
      ['m-eat', '捧着奶茶干饭真香', ['好吃']],
      ['m-tease', '挑眉吐舌调皮鬼脸', ['吐槽']],
    ]
    const items = {}
    for (const [id, description, tags] of fixtures) {
      const file = `${id}.png`
      writeFileSync(join(originals, file), PNG_1X1)
      items[id] = { id, file, state: 'ready', description, tags, useCount: 0 }
    }
    writeFileSync(join(memesDir, 'index.json'), JSON.stringify({ schema: 1, items }))

    // Verify key prompt intents and >=95% overall recall
    const probes = [
      ['摸鱼', 'm-slack'],
      ['偷懒', 'm-slack'],
      ['无语', 'm-speechless'],
      ['开心', 'm-happy'],
      ['委屈', 'm-sad'],
      ['抱抱', 'm-hug'],
      ['摸头', 'm-hug'],
      ['困', 'm-sleepy'],
      ['晚安', 'm-sleepy'],
      ['加油', 'm-cheer'],
      ['哈哈', 'm-laugh'],
      ['震惊', 'm-shock'],
      ['害羞', 'm-shy'],
      ['生气', 'm-angry'],
      ['摊手', 'm-shrug'],
      ['叹气', 'm-shrug'],
      ['早安', 'm-morning'],
      ['谢谢', 'm-thanks'],
      ['发呆', 'm-daze'],
      ['吃瓜', 'm-gossip'],
      ['点赞', 'm-like'],
      ['撒娇', 'm-cute'],
    ]
    let hits = 0
    for (const [query, expectedId] of probes) {
      const matched = stickersMod.stickers(memesDir, query)
      if (matched.length > 0) hits++
      if (query === '摸鱼' || query === '无语') {
        assert.equal(matched[0]?.id, expectedId, `expected "${query}" to match ${expectedId}, got ${matched[0]?.id}`)
      }
    }
    assert.ok(hits / probes.length >= 0.95, `expected >=95% recall, got ${hits}/${probes.length}`)

    // Unrelated long sentence must not false-match via single filler characters
    assert.equal(stickersMod.stickers(memesDir, '今天去菜市场买了两个西红柿和一把青菜').length, 0)

    // Optional local embedding boost via KIN_EMBEDDING_URL
    const embedServer = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        const { input } = JSON.parse(body)
        const data = input.map((text) => ({
          embedding: text.includes('午休摸鱼暗号') || text.includes('偷懒摆烂') ? [1, 0, 0] : [0, 1, 0],
        }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data }))
      })
    })
    await new Promise((r) => embedServer.listen(0, '127.0.0.1', r))
    const prevUrl = process.env.KIN_EMBEDDING_URL
    try {
      const { port } = embedServer.address()
      process.env.KIN_EMBEDDING_URL = `http://127.0.0.1:${port}/v1/embeddings`
      const boosted = await stickersMod.stickersAsync(memesDir, '午休摸鱼暗号xyz')
      assert.equal(boosted[0]?.id, 'm-slack')

      // Silent fallback when embedding service is unreachable
      process.env.KIN_EMBEDDING_URL = 'http://127.0.0.1:1/v1/embeddings'
      const fallback = await stickersMod.stickersAsync(memesDir, '无语')
      assert.equal(fallback[0]?.id, 'm-speechless')
    } finally {
      if (prevUrl === undefined) delete process.env.KIN_EMBEDDING_URL
      else process.env.KIN_EMBEDDING_URL = prevUrl
      embedServer.close()
    }

    const smallPath = join(originals, 'm-happy.png')
    assert.equal(await stickersMod.prepareStickerForSend(memesDir, smallPath), smallPath)
  })

  async function compressLargeSticker(ffmpeg) {
    const memesDir = join(mkdtempSync(join(tempRoot, 'compress-')), 'memes')
    const originals = join(memesDir, 'originals')
    mkdirSync(originals, { recursive: true })
    const bigPath = join(originals, 'big.png')
    writeFileSync(bigPath, Buffer.concat([PNG_1X1, Buffer.alloc(300 * 1024)]))
    const prepared = await stickersMod.prepareStickerForSend(memesDir, bigPath, ffmpeg)
    assert.notEqual(prepared, bigPath)
    assert.equal(dirname(prepared), join(memesDir, 'send'))
    assert.ok(statSync(prepared).size < statSync(bigPath).size)
    return { memesDir, bigPath, prepared }
  }

  it('uses ffmpeg for PNG stickers over 256 KiB without sips and reuses the smaller copy', async (t) => {
    const ffmpeg = join(tempRoot, 'ffmpeg')
    writeFileSync(ffmpeg, `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.writeFileSync(process.argv[1] + '.args', JSON.stringify(args))
fs.writeFileSync(args.at(-1), fs.readFileSync(args[args.indexOf('-i') + 1]).subarray(0, ${PNG_1X1.length}))
`, { mode: 0o755 })
    const exists = fs.existsSync
    const probe = t.mock.method(fs, 'existsSync', path => path !== '/usr/bin/sips' && exists(path))
    syncBuiltinESMExports()
    try {
      const { memesDir, bigPath, prepared } = await compressLargeSticker(ffmpeg)
      const args = JSON.parse(readFileSync(ffmpeg + '.args', 'utf8'))
      assert.equal(args[args.indexOf('-i') + 1], bigPath)
      assert.match(args[args.indexOf('-vf') + 1], /scale=.*512/)
      assert.deepEqual(readFileSync(prepared), PNG_1X1)
      assert.equal(await stickersMod.prepareStickerForSend(memesDir, bigPath), prepared)
    } finally {
      probe.mock.restore()
      syncBuiltinESMExports()
    }
  })

  it('compresses PNG stickers over 256 KiB with macOS sips', {
    skip: process.platform !== 'darwin' || !existsSync('/usr/bin/sips'),
  }, async () => {
    await compressLargeSticker()
  })
})

describe('Wave 4: /api/kin/channels/hearing & voice referenceAudio/referenceText', () => {
  it('persists and clears referenceAudio/referenceText on voice and local ASR config on hearing', async (t) => {
    const dataDir = join(tempRoot, 'channels-settings')
    const host = makeHost(t, dataDir)
    channelsIndexMod.channels(host)

    const channelsGet = host.routes.get('/api/kin/channels').GET
    const voicePost = host.routes.get('/api/kin/channels/voice').POST
    const hearingPost = host.routes.get('/api/kin/channels/hearing').POST
    assert.ok(hearingPost, 'expected /api/kin/channels/hearing route')

    // Save local voice with referenceAudio & referenceText
    const v1 = await voicePost(new Request('http://localhost/api/kin/channels/voice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'local', python: '/usr/bin/python3', model: '/tmp/model', ffmpeg: '/usr/bin/ffmpeg',
        voice: 'serena', referenceAudio: '/tmp/ref.wav', referenceText: '你好呀',
      }),
    }))
    assert.equal(v1.voice.referenceAudio, '/tmp/ref.wav')
    assert.equal(v1.voice.referenceText, '你好呀')

    // Clear referenceAudio & referenceText via empty strings while keeping local voice active
    const v2 = await voicePost(new Request('http://localhost/api/kin/channels/voice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'local', python: '/usr/bin/python3', model: '/tmp/model', ffmpeg: '/usr/bin/ffmpeg',
        referenceAudio: '', referenceText: '',
      }),
    }))
    assert.equal(v2.voice.referenceAudio, undefined)
    assert.equal(v2.voice.referenceText, undefined)

    // Hearing validation: missing python returns 400
    const hBad = await hearingPost(new Request('http://localhost/api/kin/channels/hearing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'whisper-small' }),
    }))
    assert.equal(hBad.status, 400)

    // Save hearing config including optional ffmpeg
    const hSaved = await hearingPost(new Request('http://localhost/api/kin/channels/hearing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ python: '/opt/asr/python3', model: 'whisper-medium', ffmpeg: '/opt/bin/ffmpeg' }),
    }))
    assert.deepEqual(hSaved.hearing, { python: '/opt/asr/python3', model: 'whisper-medium', ffmpeg: '/opt/bin/ffmpeg' })

    const view = await channelsGet()
    assert.deepEqual(view.hearing, { python: '/opt/asr/python3', model: 'whisper-medium', ffmpeg: '/opt/bin/ffmpeg' })
    const persisted = JSON.parse(readFileSync(join(dataDir, 'channels.json'), 'utf8'))
    assert.deepEqual(persisted.hearing, { python: '/opt/asr/python3', model: 'whisper-medium', ffmpeg: '/opt/bin/ffmpeg' })

    // Empty ffmpeg clears only ffmpeg while preserving python and model
    const hNoFfmpeg = await hearingPost(new Request('http://localhost/api/kin/channels/hearing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ffmpeg: '' }),
    }))
    assert.deepEqual(hNoFfmpeg.hearing, { python: '/opt/asr/python3', model: 'whisper-medium' })

    // Clear hearing config
    const hCleared = await hearingPost(new Request('http://localhost/api/kin/channels/hearing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clear: true }),
    }))
    assert.equal(hCleared.hearing, null)
  })
})

describe('Wave 4: SILK v3 decode, WeChat m4a/ref_msg media & Feishu parent_id LRU', () => {
  it('detects SILK v3, gives clear error without decoder, and decodes via pilk python hook', async () => {
    const silkA = Buffer.concat([Buffer.from('#!SILK_V3', 'latin1'), Buffer.alloc(16)])
    const silkB = Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3', 'latin1'), Buffer.alloc(16)])
    assert.equal(voiceMod.isSilkV3(silkA), true)
    assert.equal(voiceMod.isSilkV3(silkB), true)
    assert.equal(voiceMod.isSilkV3(Buffer.from('OggS1234567890')), false)

    const silkFile = join(tempRoot, 'sample.silk')
    const wavOut = join(tempRoot, 'sample.wav')
    writeFileSync(silkFile, silkB)
    await assert.rejects(
      () => voiceMod.decodeSilkToWav(silkFile, wavOut, { python: '/nonexistent/python', ffmpeg: '/nonexistent/ffmpeg' }),
      /SILK v3/,
    )

    // Fake python decoder simulating pilk producing valid WAV
    const fakePy = join(tempRoot, 'fake-pilk.sh')
    const validWavB64 = makeValidWav().toString('base64')
    writeFileSync(fakePy, `#!/bin/sh\n"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], Buffer.from('${validWavB64}', 'base64'))" "$4"\n`)
    chmodSync(fakePy, 0o755)
    await voiceMod.decodeSilkToWav(silkFile, wavOut, { python: fakePy, ffmpeg: '/nonexistent/ffmpeg' })
    assert.equal(voiceMod.isPcm16Wav(readFileSync(wavOut)), true)
  })

  it('transcodes WeChat outbound voice to KIN语音-HHMM.m4a (with ogg fallback) and retains ref_msg media', async () => {
    const cdn = new Map()
    const sent = []
    let msgSeq = 100
    const encrypt = (bytes) => {
      const key = randomBytes(16)
      const cipher = createCipheriv('aes-128-ecb', key, null)
      const enc = Buffer.concat([cipher.update(bytes), cipher.final()])
      const param = `p-${cdn.size + 1}`
      cdn.set(param, enc)
      return { encrypt_query_param: param, aes_key: Buffer.from(key.toString('hex')).toString('base64') }
    }

    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        if (url.pathname === '/cdn/download') {
          const data = cdn.get(url.searchParams.get('encrypted_query_param'))
          res.writeHead(data ? 200 : 404)
          return res.end(data ?? '')
        }
        if (url.pathname === '/cdn/upload') {
          const param = `up-${cdn.size + 1}`
          cdn.set(param, raw)
          res.writeHead(200, { 'x-encrypted-param': param })
          return res.end('ok')
        }
        if (url.pathname === '/ilink/bot/getuploadurl') {
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ ret: 0, upload_param: 'tok' }))
        }
        if (url.pathname === '/ilink/bot/sendmessage') {
          const body = JSON.parse(raw.toString('utf8'))
          sent.push(body.msg)
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ ret: 0, message_id: ++msgSeq }))
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: 0 }))
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      // Fake ffmpeg that writes a non-empty .m4a file at its final argument
      const fakeFfmpeg = join(tempRoot, 'fake-ffmpeg.sh')
      writeFileSync(fakeFfmpeg, `#!/bin/sh\nfor last; do :; done\nprintf 'FAKE_M4A_AAC' > "$last"\n`)
      chmodSync(fakeFfmpeg, 0o755)

      const wxDir = join(tempRoot, 'wx-m4a')
      const wx = new wechatMod.WeChat(
        { baseUrl: base, cdnBaseUrl: `${base}/cdn`, token: 'tok' },
        wxDir,
        () => {},
        () => {},
        undefined,
        () => fakeFfmpeg,
      )
      const received = []
      wx.inbound = (msg) => received.push(msg)

      // Inbound ref_msg with quoted image downloads image and preserves [图片], plus file ref
      const refImageMedia = encrypt(PNG_1X1)
      await wx.take({
        message_id: 'wx-ref-1',
        from_user_id: 'wx-u1',
        message_type: 1,
        context_token: 'ctx-1',
        item_list: [
          {
            type: 1,
            text_item: { text: '看这张图' },
            ref_msg: { title: '小光', message_item: { type: 2, image_item: { media: refImageMedia } } },
          },
          {
            type: 1,
            text_item: { text: '还有这个文件' },
            ref_msg: { title: '小光', message_item: { type: 4, file_item: { file_name: 'plan.pdf' } } },
          },
        ],
      })
      assert.equal(received.length, 1)
      assert.match(received[0].text, /\[引用: 小光 \| \[图片\]\]/)
      assert.match(received[0].text, /\[引用: 小光 \| \[文件：plan\.pdf\]\]/)
      assert.equal(received[0].files?.length, 1)
      assert.equal(received[0].files[0].kind, 'image')
      assert.equal(readFileSync(received[0].files[0].path).equals(PNG_1X1), true)

      // Outbound voice transcodes .ogg -> KIN语音-HHMM.m4a
      const oggFile = join(tempRoot, 'clip.ogg')
      writeFileSync(oggFile, Buffer.from('OggS-fake-voice'))
      const resM4a = await wx.send({ chat: 'wx-u1', kind: 'direct' }, { file: oggFile, kind: 'voice' }, 'wx-v1')
      assert.equal(resM4a.state, 'accepted')
      assert.match(sent.at(-1).item_list[0].file_item.file_name, /^KIN语音-\d{4}\.m4a$/)

      // Graceful fallback to .ogg when ffmpeg fails
      const wxFallback = new wechatMod.WeChat(
        { baseUrl: base, cdnBaseUrl: `${base}/cdn`, token: 'tok' },
        wxDir,
        () => {},
        () => {},
        undefined,
        () => '/nonexistent/ffmpeg',
      )
      const resOgg = await wxFallback.send({ chat: 'wx-u1', kind: 'direct' }, { file: oggFile, kind: 'voice' }, 'wx-v2')
      assert.equal(resOgg.state, 'accepted')
      assert.equal(sent.at(-1).item_list[0].file_item.file_name, 'clip.ogg')
      await wx.close()
      await wxFallback.close()
    } finally {
      server.close()
    }
  })

  it('fetches and LRU-caches Feishu parent_id quoted snippets on inbound replies', async () => {
    let parentFetches = 0
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok-fs', expire: 7200 }))
      }
      if (url.pathname === '/open-apis/im/v1/messages/om_parent_1') {
        parentFetches++
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({
          code: 0,
          data: { items: [{ message_id: 'om_parent_1', msg_type: 'text', body: { content: JSON.stringify({ text: '明天下午三点开会' }) } }] },
        }))
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 99, msg: 'not found' }))
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const domain = `http://127.0.0.1:${server.address().port}`
    try {
      const fsDir = join(tempRoot, 'feishu-quote')
      const feishu = new feishuMod.Feishu({ appId: 'app', appSecret: 'sec', domain }, fsDir, () => {})
      const received = []
      feishu.inbound = (msg) => received.push(msg)

      await feishu.take({
        id: 'om_child_1', chat: 'oc_1', kind: 'direct', type: 'text',
        content: JSON.stringify({ text: '收到！' }), sender: 'ou_1', fromBot: false, mentions: [], at: Date.now(),
        parentId: 'om_parent_1',
      })
      await feishu.take({
        id: 'om_child_2', chat: 'oc_1', kind: 'direct', type: 'text',
        content: JSON.stringify({ text: '我也参加' }), sender: 'ou_1', fromBot: false, mentions: [], at: Date.now(),
        parentId: 'om_parent_1',
      })
      assert.equal(parentFetches, 1, 'second reply referencing same parent_id should hit LRU cache')
      assert.equal(received.length, 2)
      assert.match(received[0].text, /^\[回复引用：明天下午三点开会\]\n收到！$/)
      assert.match(received[1].text, /^\[回复引用：明天下午三点开会\]\n我也参加$/)
      await feishu.close()
    } finally {
      server.close()
    }
  })
})

describe('Wave 4: Desktop kin_send_file, HEIC detection & shared media serving', () => {
  it('delivers image and PDF files in Desktop chat without throwing and serves staged files safely', async (t) => {
    const dataDir = join(tempRoot, 'desktop-files')
    const eventsRecorded = []
    const host = makeHost(t, dataDir, {
      conversations: { app: { sessionId: 'sess:app', channel: 'app', recipient: OWNER } },
      mindCall: async (action, args) => { eventsRecorded.push({ action, args }); return {} },
    })
    contactIndexMod.contact(host)
    const svc = host.services.get('kinContact')

    const imgFile = join(tempRoot, 'photo.png')
    const pdfFile = join(tempRoot, 'notes.pdf')
    writeFileSync(imgFile, PNG_1X1)
    writeFileSync(pdfFile, '%PDF-1.4 synthetic\n')

    // Send image in Desktop chat
    const imgReply = await svc.send('sess:app', 'c-img', imgFile, true)
    assert.equal(imgReply, '发到桌面聊天里了。')
    // Send PDF in Desktop chat
    const pdfReply = await svc.send('sess:app', 'c-pdf', pdfFile, true)
    assert.equal(pdfReply, '发到桌面聊天里了。')

    // Wait for non-deadlocking same-session pendingDesktop promises to flush
    for (let i = 0; i < 50 && svc.sending; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(svc.sending, false)

    const sessionEvents = host.eventsBySession.get('sess:app')
    const imgEv = sessionEvents.find((e) => e.data?.source?.id === 'file:sess:app:c-img')
    const pdfEv = sessionEvents.find((e) => e.data?.source?.id === 'file:sess:app:c-pdf')
    assert.ok(imgEv, 'expected image kin-said event in Desktop session')
    assert.equal(imgEv.data.source.media?.kind, 'image')
    assert.ok(imgEv.data.source.media.file.startsWith('shared/'))
    assert.ok(imgEv.data.source.text.length > 0)

    assert.ok(pdfEv, 'expected pdf kin-said event in Desktop session')
    assert.equal(pdfEv.data.source.media, undefined, 'PDF must NOT set media (Chat.tsx renders non-image media as VoiceBubble)')
    assert.equal(pdfEv.data.source.attachment?.kind, 'file')
    assert.equal(pdfEv.data.source.attachment?.name, 'notes.pdf')
    assert.match(pdfEv.data.source.text, /notes\.pdf/)

    // Both staged files are served cleanly by serveMedia
    const imgRes = contactIndexMod.serveMedia(
      new Request(`http://localhost/api/kin/media?file=${encodeURIComponent(imgEv.data.source.media.file)}`),
      dataDir,
    )
    assert.equal(imgRes.status, 200)
    assert.equal(imgRes.headers.get('content-type'), 'image/png')

    const pdfRes = contactIndexMod.serveMedia(
      new Request(`http://localhost/api/kin/media?file=${encodeURIComponent(pdfEv.data.source.attachment.file)}`),
      dataDir,
    )
    assert.equal(pdfRes.status, 200)
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf')
    assert.match(pdfRes.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.equal(pdfRes.headers.get('content-security-policy'), 'sandbox')
    assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff')

    // Core runtime-events recorded for both Desktop file deliveries
    assert.ok(eventsRecorded.some((e) => e.action === 'runtime-event' && e.args.delivery_id === 'file:sess:app:c-img'))
    assert.ok(eventsRecorded.some((e) => e.action === 'runtime-event' && e.args.delivery_id === 'file:sess:app:c-pdf'))

    // HEIC detection by extension and ftyp header
    assert.equal(storeMod.isHeic('/tmp/pic.HEIC'), true)
    assert.equal(storeMod.isHeic('/tmp/pic.heif'), true)
    assert.equal(storeMod.isHeic('/tmp/pic.bin', Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])), true)
    assert.equal(storeMod.isHeic('/tmp/pic.png', PNG_1X1), false)
  })
})

describe('Wave 4: Smart self-relay, dynamic quiet hours, failover, pacing & delivery API', () => {
  it('bypasses quiet hours for active owner self-relay while deferring friend relays, reconciles quiet changes & handles delivery controls', async (t) => {
    const dataDir = join(tempRoot, 'contact-wave4')
    mkdirSync(dataDir, { recursive: true })
    // Configure quiet hours covering the current local hour
    const nowHour = new Date().getHours()
    writeFileSync(join(dataDir, 'contact.json'), JSON.stringify({
      enabled: true, quietStart: (nowHour + 23) % 24, quietEnd: (nowHour + 2) % 24, maxPerDay: 5, minGapMinutes: 30,
    }))
    writeFileSync(join(dataDir, 'people.json'), JSON.stringify({
      people: [
        { id: OWNER, name: '小光', accounts: { wechat: 'wx-owner', feishu: 'oc-owner' }, proactive: true },
        { id: 'person:ming', name: '小明', accounts: { wechat: 'wx-ming', feishu: 'oc-ming' }, proactive: true },
      ],
      groups: [],
    }))

    const sentLog = []
    const mindLog = []
    const statusByChannel = { wechat: { state: 'connected' }, feishu: { state: 'connected' } }
    const makeTransport = (id) => ({
      id,
      status: () => statusByChannel[id],
      send: async (to, part, partId) => {
        sentLog.push({ id, to, part, partId })
        return { state: 'accepted', platformId: `pm-${sentLog.length}` }
      },
      typing: async () => {},
    })
    const transports = {
      get: (id) => (statusByChannel[id] ? makeTransport(id) : undefined),
      onInbound: () => () => {},
      onConnected: () => () => {},
      onRemoved: () => () => {},
      stickers: () => [],
      usedSticker: () => {},
    }
    const conversations = {
      app: { sessionId: 'sess:app', channel: 'app', recipient: OWNER },
      'wechat:wx-owner': { sessionId: 'sess:wx-owner', channel: 'wechat', recipient: OWNER, address: { chat: 'wx-owner', kind: 'direct' } },
      'feishu:oc-owner': { sessionId: 'sess:fs-owner', channel: 'feishu', recipient: OWNER, address: { chat: 'oc-owner', kind: 'direct' } },
      'wechat:wx-ming': { sessionId: 'sess:wx-ming', channel: 'wechat', recipient: 'person:ming', address: { chat: 'wx-ming', kind: 'direct' } },
      'feishu:oc-ming': { sessionId: 'sess:fs-ming', channel: 'feishu', recipient: 'person:ming', address: { chat: 'oc-ming', kind: 'direct' } },
    }
    const host = makeHost(t, dataDir, {
      conversations,
      transports,
      mindCall: async (action, args) => { mindLog.push({ action, args }); return {} },
    })
    host.ms = () => 0
    contactIndexMod.contact(host)
    const svc = host.services.get('kinContact')

    // 1) Active owner turn on WeChat self-relays text & file to owner's Feishu during quiet hours -> immediate send!
    const selfText = await svc.tell('sess:wx-owner', 'c-self-text', '小光', '同步到飞书', '飞书')
    assert.equal(selfText, '已经告诉小光了。')
    assert.ok(sentLog.some((s) => s.id === 'feishu' && s.to.chat === 'oc-owner' && s.part.text === '同步到飞书'))

    const sampleImg = join(tempRoot, 'relay.png')
    writeFileSync(sampleImg, PNG_1X1)
    const selfFile = await svc.send('sess:wx-owner', 'c-self-file', sampleImg, true, '小光', '飞书')
    assert.equal(selfFile, '发过去了。')
    assert.ok(sentLog.some((s) => s.id === 'feishu' && s.to.chat === 'oc-owner' && s.part.file === sampleImg))

    // 2) Active owner turn relaying to friend 小明 during quiet hours STILL defers!
    const friendText = await svc.tell('sess:wx-owner', 'c-ming-quiet', '小明', '明早见', '微信')
    assert.match(friendText, /安静时段/)
    assert.equal(sentLog.some((s) => s.to.chat === 'wx-ming'), false)

    // 3) Changing quiet hours via POST /api/kin/contact disables quiet window -> clears notBefore and dispatches immediately
    const contactRoute = host.routes.get('/api/kin/contact')
    await contactRoute.POST(new Request('http://localhost/api/kin/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quietStart: 0, quietEnd: 0 }),
    }))
    for (let i = 0; i < 40 && !sentLog.some((s) => s.to.chat === 'wx-ming'); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(sentLog.some((s) => s.to.chat === 'wx-ming' && s.part.text === '明早见'), true)

    // 4) POST /api/kin/contact/delivery: retry, cancel & dismiss
    const deliveryRoute = host.routes.get('/api/kin/contact/delivery')
    assert.ok(deliveryRoute, 'expected /api/kin/contact/delivery route')

    // Put WeChat offline so a new relay stays pending, then test retry & cancel
    statusByChannel.wechat = { state: 'failed', reason: 'offline' }
    await svc.tell('sess:app', 'c-ming-retry', '小明', '重试我', '微信')
    await svc.tell('sess:app', 'c-ming-cancel', '小明', '取消我', '微信')

    // Reconnect WeChat and trigger manual retry on c-ming-retry
    statusByChannel.wechat = { state: 'connected' }
    const retried = await deliveryRoute.POST(new Request('http://localhost/api/kin/contact/delivery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry', id: 'relay:sess:app:c-ming-retry' }),
    }))
    assert.equal(retried.ok, true)
    for (let i = 0; i < 40 && !sentLog.some((s) => s.part.text === '重试我'); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(sentLog.some((s) => s.part.text === '重试我'), true)

    // Cancel c-ming-cancel
    const cancelled = await deliveryRoute.POST(new Request('http://localhost/api/kin/contact/delivery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', id: 'relay:sess:app:c-ming-cancel' }),
    }))
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.delivery.state, 'cancelled')

    // Dismiss cancelled delivery removes it; dismissing missing id returns 404
    const dismissed = await deliveryRoute.POST(new Request('http://localhost/api/kin/contact/delivery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', id: 'relay:sess:app:c-ming-cancel' }),
    }))
    assert.equal(dismissed.ok, true)
    const notFound = await deliveryRoute.POST(new Request('http://localhost/api/kin/contact/delivery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', id: 'relay:sess:app:c-ming-cancel' }),
    }))
    assert.equal(notFound.status, 404)

    // 5) Freeze-respect guard: channel reconnect and unquiet changes must not tick deliveries while host.heartbeat.frozen is true
    const connectedListeners = []
    const frozenDir = join(tempRoot, 'frozen-guard')
    mkdirSync(frozenDir, { recursive: true })
    writeFileSync(join(frozenDir, 'contact.json'), JSON.stringify({
      enabled: true, quietStart: (nowHour + 23) % 24, quietEnd: (nowHour + 2) % 24, maxPerDay: 5, minGapMinutes: 30,
    }))
    writeFileSync(join(frozenDir, 'people.json'), JSON.stringify({
      people: [
        { id: OWNER, name: '小光', accounts: { wechat: 'wx-owner' }, proactive: true },
        { id: 'person:ming', name: '小明', accounts: { wechat: 'wx-ming' }, proactive: true },
      ],
      groups: [],
    }))
    const frozenSends = []
    const frozenStatus = { wechat: { state: 'failed' } }
    const frozenTransports = {
      get: (id) => (id === 'wechat' ? {
        id: 'wechat',
        status: () => frozenStatus.wechat,
        send: async (to, part) => { frozenSends.push({ to, part }); return { state: 'accepted', platformId: 'f1' } },
      } : undefined),
      onInbound: () => () => {},
      onConnected: (fn) => { connectedListeners.push(fn); return () => {} },
      onRemoved: () => () => {},
      stickers: () => [],
      usedSticker: () => {},
    }
    const frozenHost = makeHost(t, frozenDir, {
      conversations: {
        app: { sessionId: 'sess:f-app', channel: 'app', recipient: OWNER },
        'wechat:wx-ming': { sessionId: 'sess:f-ming', channel: 'wechat', recipient: 'person:ming', address: { chat: 'wx-ming', kind: 'direct' } },
      },
      transports: frozenTransports,
    })
    frozenHost.ms = () => 0
    contactIndexMod.contact(frozenHost)
    const frozenSvc = frozenHost.services.get('kinContact')
    await frozenSvc.tell('sess:f-app', 'c-frozen', '小明', '冻结期间不许发', '微信')

    // Freeze heartbeat, reconnect WeChat, and disable quiet hours -> still zero sends!
    frozenHost.heartbeat.frozen = true
    frozenStatus.wechat = { state: 'connected' }
    for (const listener of connectedListeners) listener('wechat')
    await frozenHost.routes.get('/api/kin/contact').POST(new Request('http://localhost/api/kin/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quietStart: 0, quietEnd: 0 }),
    }))
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(frozenSends.length, 0, 'reconnect & unquiet must not dispatch deliveries while frozen')

    // Once thawed, reconnect dispatches cleanly
    frozenHost.heartbeat.frozen = false
    for (const listener of connectedListeners) listener('wechat')
    for (let i = 0; i < 40 && frozenSends.length === 0; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(frozenSends.length, 1)
  })

  it('fails over in placeOf() away from login-required/failed channels, prunes >30d needs-review, and paces multi-bubble sends', async (t) => {
    const dataDir = join(tempRoot, 'failover-pacing')
    mkdirSync(dataDir, { recursive: true })
    const oldDate = new Date(Date.now() - 35 * 86_400_000).toISOString()
    const freshDate = new Date().toISOString()
    writeFileSync(join(dataDir, 'deliveries.json'), JSON.stringify({
      'd-old-review': {
        id: 'd-old-review', kind: 'relay', key: 'wechat:wx-ming', recipient: 'ming', transport: 'wechat',
        to: { chat: 'wx-ming', kind: 'direct' }, parts: [{ text: 'old' }], sent: [], state: 'needs-review', at: oldDate,
      },
      'd-fresh-review': {
        id: 'd-fresh-review', kind: 'relay', key: 'wechat:wx-ming', recipient: 'ming', transport: 'wechat',
        to: { chat: 'wx-ming', kind: 'direct' }, parts: [{ text: 'fresh' }], sent: [], state: 'needs-review', at: freshDate,
      },
    }))

    const states = { wechat: 'login-required', feishu: 'connected' }
    const typingCalls = []
    const makeTransport = (id) => ({
      id,
      status: () => ({ state: states[id] }),
      send: async () => ({ state: 'accepted', platformId: 'p1' }),
      typing: async (_to, on) => { typingCalls.push({ id, on }) },
    })
    const host = makeHost(t, dataDir, {
      conversations: {
        'wechat:wx-owner': { sessionId: 's1', channel: 'wechat', recipient: OWNER, address: { chat: 'wx-owner', kind: 'direct' } },
        'feishu:oc-owner': { sessionId: 's2', channel: 'feishu', recipient: OWNER, address: { chat: 'oc-owner', kind: 'direct' } },
        'wechat:wx-ming': { sessionId: 's3', channel: 'wechat', recipient: 'person:ming', address: { chat: 'wx-ming', kind: 'direct' } },
        'feishu:oc-ming': { sessionId: 's4', channel: 'feishu', recipient: 'person:ming', address: { chat: 'oc-ming', kind: 'direct' } },
      },
      transports: { get: (id) => makeTransport(id) },
    })

    // Presence-aware failover in Reaching.placeOf()
    const deliveries = new deliveriesMod.Deliveries(host, (id) => makeTransport(id), async () => {})
    const reaching = new proactiveMod.Reaching(
      host,
      () => ({ people: [], groups: [] }),
      () => ({ enabled: true, quietStart: 23, quietEnd: 8, maxPerDay: 5, minGapMinutes: 30, waitForReply: true, timeZone: 'UTC' }),
      (id) => ({ via: id === OWNER ? 'wechat:wx-owner' : 'wechat:wx-ming' }),
      () => {},
      deliveries,
      {},
    )
    // WeChat is login-required, Feishu is connected -> both owner & ming fail over to Feishu
    assert.equal(reaching.placeOf(OWNER)?.channel, 'feishu')
    assert.equal(reaching.placeOf('person:ming')?.channel, 'feishu')
    // Both WeChat and Feishu dead -> owner fails over to Desktop app
    states.feishu = 'failed'
    assert.equal(reaching.placeOf(OWNER)?.channel, 'app')

    // Natural pacing between bubbles (real-time host.ms, KIN_FAST_PACING unset) vs fast mode
    states.feishu = 'connected'
    const prevFast = process.env.KIN_FAST_PACING
    delete process.env.KIN_FAST_PACING
    try {
      const paced = deliveries.open({
        id: 'd-paced', kind: 'reply', key: 'feishu:oc-owner', recipient: OWNER, transport: 'feishu',
        to: { chat: 'oc-owner', kind: 'direct' }, parts: [{ text: '第一句' }, { text: '第二句' }],
      })
      const t0 = Date.now()
      await deliveries.send(paced.id)
      const elapsed = Date.now() - t0
      assert.ok(elapsed >= 320, `expected natural inter-bubble pacing >=320ms, got ${elapsed}ms`)
      assert.ok(typingCalls.some((c) => c.id === 'feishu' && c.on === true), 'expected typing(true) refreshed between bubbles')

      // Aged >30d needs-review delivery was auto-pruned on save while fresh stayed
      assert.equal(deliveries.get('d-old-review'), undefined)
      assert.ok(deliveries.get('d-fresh-review'))

      // KIN_FAST_PACING=1 skips pacing immediately
      process.env.KIN_FAST_PACING = '1'
      const fast = deliveries.open({
        id: 'd-fast', kind: 'reply', key: 'feishu:oc-owner', recipient: OWNER, transport: 'feishu',
        to: { chat: 'oc-owner', kind: 'direct' }, parts: [{ text: '快一' }, { text: '快二' }],
      })
      const t1 = Date.now()
      await deliveries.send(fast.id)
      assert.ok(Date.now() - t1 < 150, 'expected KIN_FAST_PACING=1 to skip inter-bubble delay')
    } finally {
      if (prevFast === undefined) delete process.env.KIN_FAST_PACING
      else process.env.KIN_FAST_PACING = prevFast
    }
  })
})

it('voice settings preserve local fields on speaker-only saves and clear a stale DeepSeek ffmpeg path', async t => {
  const dataDir = join(tempRoot, 'voice-partial')
  const host = makeHost(t, dataDir)
  channelsIndexMod.channels(host)
  const voice = host.routes.get('/api/kin/channels/voice')
  const post = patch => voice.POST(new Request('http://localhost/', { method: 'POST', body: JSON.stringify(patch) }))
  await post({ provider: 'local', python: 'python', model: 'model', ffmpeg: 'ffmpeg' })
  assert.equal((await post({ voice: 'speaker' })).voice.voice, 'speaker')
  await assert.rejects(post({ provider: 'local', python: '' }), /Python/)
  assert.equal((await post({ voice: '' })).voice.model, 'model')
  const rename = t.mock.method(fs, 'renameSync', () => { throw Error('read only') })
  syncBuiltinESMExports()
  try {
    await assert.rejects(post({ provider: 'deepseek', ffmpeg: '' }), /read only/)
    const current = await host.routes.get('/api/kin/channels').GET()
    assert.equal(current.voice.provider, 'local')
    assert.equal(current.voice.ffmpeg, 'ffmpeg')
  } finally { rename.mock.restore(); syncBuiltinESMExports() }
  const cloud = await post({ provider: 'deepseek', ffmpeg: '' })
  assert.equal(cloud.voice.ffmpeg, undefined)
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'channels.json'))).voice.ffmpeg, undefined)
})

it('SILK detection reads only the leading 16 bytes before invoking local transcription', async t => {
  const dir = join(tempRoot, 'silk-header')
  const host = makeHost(t, dir)
  const file = join(dir, 'sample.audio')
  writeFileSync(file, Buffer.alloc(64000))
  host.save('channels.json', { voice: { provider: 'local' }, hearing: { python: join(dir, 'absent') } })
  channelsIndexMod.channels(host)
  const read = fs.readSync
  const lengths = []
  const spy = t.mock.method(fs, 'readSync', (...args) => {
    lengths.push(args[3])
    return read(...args)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(host.services.get('kinTransports').hear(file), { code: 'ENOENT' })
    assert.deepEqual(lengths, [16])
  } finally { spy.mock.restore(); syncBuiltinESMExports() }
})
