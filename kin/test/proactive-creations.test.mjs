/**
 * Regression tests for proactive handmade creation sharing (attachments on Desktop & WeChat,
 * erasure propagation, sandboxed media serving) and play-mode read-only access to Kin's creations box.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-proactive-creations-'))
const outDir = join(buildDir, 'dist')

let decide
let DEFAULT_RULES
let Reaching
let Deliveries
let serveMedia
let checkSafeBashCommand
let exploring

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/contact/draft.ts'),
      join(kinRoot, 'src/contact/rules.ts'),
      join(kinRoot, 'src/contact/proactive.ts'),
      join(kinRoot, 'src/contact/deliveries.ts'),
      join(kinRoot, 'src/contact/index.ts'),
      join(kinRoot, 'src/steward/helpers.ts'),
      join(kinRoot, 'src/steward/explore.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  ;({ DEFAULT_RULES } = await import(pathToFileURL(join(outDir, 'contact/rules.js')).href))
  ;({ decide } = await import(pathToFileURL(join(outDir, 'contact/draft.js')).href))
  ;({ Reaching } = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href))
  ;({ Deliveries } = await import(pathToFileURL(join(outDir, 'contact/deliveries.js')).href))
  ;({ serveMedia } = await import(pathToFileURL(join(outDir, 'contact/index.js')).href))
  ;({ checkSafeBashCommand } = await import(pathToFileURL(join(outDir, 'steward/helpers.js')).href))
  ;({ exploring } = await import(pathToFileURL(join(outDir, 'steward/explore.js')).href))
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

function makeHost(dataDir, { conversations = {}, mindCall, llmText, sent = [] } = {}) {
  const store = new Map()
  const routes = new Map()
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
      isErased: () => false,
      sourceIdsIn: () => [],
    },
    mind: {
      call: async (action, args) => mindCall(action, args),
      run: async (action, args) => mindCall(action, args),
    },
    heartbeat: {
      every: () => {},
      note: () => {},
      nudge: () => {},
      frozen: false,
    },
    bridge: {
      serve: (path, fn) => {
        routes.set(path, fn)
        return () => routes.delete(path)
      },
    },
    ctx: {
      effect: (fn) => fn(),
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
        stream: async function* () {
          const text = llmText()
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
    _routes: routes,
    _forgot: async (ids) => {
      ids.forEach((id) => host.model.erased.add(id))
      for (const hook of forgotHooks) await hook(ids)
    },
    _sent: sent,
  }
  return host
}

describe('Proactive creation sharing and play self-revisit', () => {
  it('decide() parses deduplicated files capped at 3 on send decisions', () => {
    const parsed = decide(JSON.stringify({
      action: 'send',
      bubbles: ['刚做好一个小卡片，发你看看！'],
      files: ['/a/1.png', '/a/1.png', '/a/2.html', '/a/3.md', '/a/4.txt', '  '],
      reason: 'share creation',
    }))
    assert.equal(parsed.action, 'send')
    assert.deepEqual(parsed.files, ['/a/1.png', '/a/2.html', '/a/3.md'])
  })

  it('Reaching attaches verified creation files on Desktop, stages erasable copies, blocks hallucinated paths, and enforces WeChat image-only rule', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-proactive-create-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const creationDir = join(dataDir, 'KIN', 'creations', 'p_demo', 's_toy')
    mkdirSync(creationDir, { recursive: true })
    const toyHtml = join(creationDir, 'pocket-toy.html')
    const toyPng = join(creationDir, 'preview.png')
    const checkScript = join(creationDir, 'check.mjs')
    writeFileSync(toyHtml, '<!doctype html><html><body>toy</body></html>')
    writeFileSync(toyPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]))
    writeFileSync(checkScript, 'console.log("test")')
    const outsideSecret = join(dataDir, 'secret.txt')
    writeFileSync(outsideSecret, 'not-offered')

    const nowIso = new Date().toISOString()
    const createdItem = {
      id: 'plan_run_toy1',
      plan_id: 'plan_toy1',
      title: '做一个离线小玩具',
      finished_at: nowIso,
      source_ids: ['src_00000000000000000000000000000001'],
      artifacts: [
        { path: 'p_demo/s_toy/pocket-toy.html', abs_path: toyHtml, name: 'pocket-toy.html', bytes: 42, source_ids: ['src_00000000000000000000000000000002'] },
        { path: 'p_demo/s_toy/preview.png', abs_path: toyPng, name: 'preview.png', bytes: 12, source_ids: ['src_00000000000000000000000000000003'] },
        { path: 'p_demo/s_toy/check.mjs', abs_path: checkScript, name: 'check.mjs', bytes: 20, source_ids: ['src_00000000000000000000000000000004'] },
      ],
    }

    const sentDesktop = []
    const sentWechat = []
    let nextReply = ''
    const conversations = {
      app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' },
      'wechat:friend_1': { sessionId: 'sess_wx', channel: 'wechat', recipient: 'person:friend_1', address: { chat: 'friend_1', kind: 'direct' } },
    }
    const host = makeHost(dataDir, {
      conversations,
      llmText: () => nextReply,
      mindCall: async (action, args) => {
        if (action === 'creations') return { creations: [createdItem] }
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') {
          return {
            state: 'drafting',
            id: `attempt_${args.recipient_person_id}`,
            desires: [{ id: 'des_1', topic: '分享刚做的小玩具', content: '给对方看看刚做好的作品' }],
          }
        }
        if (action === 'memory-context') return { rendered_text: '', recent_dialogue: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle') return { state: args.state }
        return { ok: true }
      },
    })

    const transports = {
      app: {
        id: 'app',
        send: async (_to, part, id) => {
          sentDesktop.push({ id, part })
          return { state: 'accepted', platformId: id }
        },
      },
      wechat: {
        id: 'wechat',
        send: async (_to, part, id) => {
          sentWechat.push({ id, part })
          return { state: 'accepted', platformId: id }
        },
      },
    }
    const deliveries = new Deliveries(host, (id) => transports[id], async () => {})
    const people = {
      people: [
        { id: 'person:person_a', name: '小光', accounts: {}, proactive: true },
        { id: 'person:friend_1', name: '林溪', accounts: { wechat: 'friend_1' }, proactive: true },
      ],
      groups: [],
    }
    const rules = { ...DEFAULT_RULES, enabled: true, maxPerDay: 5, minGapMinutes: 0, quietStart: 0, quietEnd: 0, timeZone: 'UTC' }
    const activities = {
      'person:person_a': { via: 'app', heard: '2026-01-01T00:00:00.000Z' },
      'person:friend_1': { via: 'wechat:friend_1', heard: '2026-01-01T00:00:00.000Z' },
    }
    const reaching = new Reaching(
      host,
      () => people,
      () => rules,
      (id) => activities[id] ?? {},
      (id, ch) => { activities[id] = { ...(activities[id] ?? {}), ...ch } },
      deliveries,
      { queue: (_k, fn) => fn(), backlog: () => [], considered: () => {} },
    )

    // Owner on Desktop: picks HTML + PNG + tries hallucinated outsideSecret + tries helper checkScript.
    nextReply = JSON.stringify({
      action: 'send',
      bubbles: ['做好了一个小玩具，发你玩玩看'],
      files: [toyHtml, toyPng, outsideSecret, checkScript],
      reason: 'share with owner',
    })
    const ownerRes = await reaching.round()
    assert.equal(ownerRes.state, 'complete', ownerRes.reason)
    // Desktop received 1 text bubble + 2 staged files (HTML & PNG); outsideSecret and checkScript were ignored!
    assert.equal(sentDesktop.length, 3)
    assert.equal(sentDesktop[0].part.text, '做好了一个小玩具，发你玩玩看')
    const stagedHtmlPart = sentDesktop[1].part
    const stagedPngPart = sentDesktop[2].part
    assert.equal(stagedHtmlPart.kind, 'file')
    assert.equal(stagedHtmlPart.label, 'pocket-toy.html')
    assert.ok(stagedHtmlPart.file.startsWith(join(dataDir, 'shared')))
    assert.equal(stagedPngPart.kind, 'image')
    assert.equal(stagedPngPart.label, 'preview.png')
    assert.ok(stagedPngPart.file.startsWith(join(dataDir, 'shared')))

    // Sandboxed serveMedia serves the staged HTML as an attachment with CSP sandbox.
    const stagedRel = stagedHtmlPart.file.slice(dataDir.length + 1)
    const mediaRes = serveMedia(new Request(`http://localhost/api/kin/media?file=${encodeURIComponent(stagedRel)}`), dataDir)
    assert.equal(mediaRes.status, 200)
    assert.match(mediaRes.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.equal(mediaRes.headers.get('content-security-policy'), 'sandbox')

    // Friend on WeChat: even if model asked for HTML + PNG, WeChat only sends the PNG image (never unrequested HTML file).
    assert.equal(sentWechat.length, 2)
    assert.equal(sentWechat[0].part.text, '做好了一个小玩具，发你玩玩看')
    assert.equal(sentWechat[1].part.kind, 'image')
    assert.equal(sentWechat[1].part.label, 'preview.png')

    // Erasure of the creation source removes staged desktop copies!
    assert.equal(existsSync(stagedHtmlPart.file), true)
    await host._forgot(['src_00000000000000000000000000000002'])
    assert.equal(existsSync(stagedHtmlPart.file), false, 'forgetting creation source must remove staged desktop copy')
  })

  it('explore.ts mode="play" grants read-only creations-box access while blocking .kin-sensitive and writes', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-play-creations-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const creationsDir = join(dataDir, 'KIN', 'creations')
    const playCwd = join(dataDir, 'explore-tmp')
    mkdirSync(join(creationsDir, 'p1', 's1'), { recursive: true })
    mkdirSync(join(creationsDir, '.kin-sensitive', 'p2'), { recursive: true })
    mkdirSync(playCwd, { recursive: true })

    let capturedTask
    const host = makeHost(dataDir, { mindCall: async () => ({ state: 'idle' }) })
    exploring(host, async (task) => {
      capturedTask = task
      return { state: 'complete', text: '{}', session: 's1', reads: [], fileReads: [], wechatReads: [] }
    })
    const handler = host._routes.get('/v1/kin/helper')
    assert.ok(handler)
    await handler({ mode: 'play', label: '玩手作', prompt: '试玩小玩具', cwd: playCwd, timeout_ms: 5000 }, new AbortController().signal)
    assert.deepEqual(capturedTask.readOnlyRoots, [creationsDir])
    assert.deepEqual(capturedTask.exemptReadOnlyRoots, [creationsDir])
    assert.deepEqual(capturedTask.writableDirs, [playCwd])
    assert.match(capturedTask.prompt, /手作匣只读目录/)

    // checkSafeBashCommand allows reading non-sensitive creations while blocking .kin-sensitive and destructive ops.
    assert.equal(checkSafeBashCommand(`cat "${join(creationsDir, 'p1', 's1', 'toy.html')}"`, {
      dataDir, readOnlyRoots: [creationsDir], exemptReadOnlyRoots: [creationsDir], writableDirs: [playCwd],
    }).ok, true)
    assert.equal(checkSafeBashCommand(`cat "${join(creationsDir, '.kin-sensitive', 'p2', 'priv.md')}"`, {
      dataDir, readOnlyRoots: [creationsDir], exemptReadOnlyRoots: [creationsDir], writableDirs: [playCwd],
    }).ok, false)
    assert.equal(checkSafeBashCommand(`rm "${join(creationsDir, 'p1', 's1', 'toy.html')}"`, {
      dataDir, readOnlyRoots: [creationsDir], exemptReadOnlyRoots: [creationsDir], writableDirs: [playCwd],
    }).ok, false)
    assert.equal(checkSafeBashCommand(`cat "${join(dataDir, 'people.json')}"`, {
      dataDir, readOnlyRoots: [creationsDir], exemptReadOnlyRoots: [creationsDir], writableDirs: [playCwd],
    }).ok, false)
  })
})
