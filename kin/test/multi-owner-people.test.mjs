/**
 * Regression tests for multi-owner (<=3) vs contact separation, dynamic People name resolution,
 * ownerSpoke() co-owner approval parity, draft/render/reply prompts, and People.tsx UI sections.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-multi-owner-'))
const outDir = join(buildDir, 'dist')

let peopleMod
let turnMod
let draftMod
let renderMod
let replyMod
let helpersMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/contact/people.ts'),
      join(kinRoot, 'src/turn.ts'),
      join(kinRoot, 'src/contact/draft.ts'),
      join(kinRoot, 'src/render.ts'),
      join(kinRoot, 'src/reply-output.ts'),
      join(kinRoot, 'src/steward/helpers.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  peopleMod = await import(pathToFileURL(join(outDir, 'contact/people.js')).href)
  turnMod = await import(pathToFileURL(join(outDir, 'turn.js')).href)
  draftMod = await import(pathToFileURL(join(outDir, 'contact/draft.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
  replyMod = await import(pathToFileURL(join(outDir, 'reply-output.js')).href)
  helpersMod = await import(pathToFileURL(join(outDir, 'steward/helpers.js')).href)
})

after(() => {
  turnMod?.setOwnerIds([peopleMod.OWNER])
  rmSync(buildDir, { recursive: true, force: true })
})

describe('multi-owner (<=3) & contacts separation in people.ts and turn.ts', () => {
  it('supports up to 3 owners, separates contacts, enforces max-3 limit, and never falls back to hardcoded private names', () => {
    // Empty/unconfigured owner falls back cleanly to 用户, not hardcoded names.
    assert.equal(peopleMod.callOf(peopleMod.EMPTY, peopleMod.OWNER), '用户')
    assert.equal(peopleMod.primaryOwnerNameOf(peopleMod.EMPTY), '用户')
    assert.equal(peopleMod.ownersPhraseOf(peopleMod.EMPTY), '用户')
    assert.deepEqual(peopleMod.ownerAliasesOf(peopleMod.EMPTY), [])
    assert.deepEqual(peopleMod.peopleNamesOf(peopleMod.EMPTY), {})

    const dir = peopleMod.revise({
      people: [
        { id: 'person:person_a', name: '林星', role: 'owner', proactive: true, accounts: { feishu: 'ou_a' }, nicknames: ['阿星'] },
        { id: 'person:co_b', name: '周扬', role: 'owner', proactive: true, accounts: { feishu: 'ou_b' } },
        { id: 'person:co_c', name: '沈墨', role: 'owner', proactive: false, accounts: { wechat: 'wx_c' } },
        { id: 'person:contact_d', name: '苏禾', role: 'contact', proactive: true, accounts: { feishu: 'ou_d' } },
      ],
      groups: [{ id: 'group:home', name: '家庭小群', chats: { feishu: 'oc_1' }, chime: true }],
    })

    assert.deepEqual(peopleMod.ownerIdsOf(dir), ['person:person_a', 'person:co_b', 'person:co_c'])
    assert.equal(peopleMod.ownersOf(dir).length, 3)
    assert.equal(peopleMod.contactsOf(dir).length, 1)
    assert.equal(peopleMod.contactsOf(dir)[0].id, 'person:contact_d')
    assert.equal(peopleMod.isOwner('person:co_b', dir), true)
    assert.equal(peopleMod.isOwner('person:contact_d', dir), false)
    assert.equal(peopleMod.primaryOwnerNameOf(dir), '林星')
    assert.equal(peopleMod.ownersPhraseOf(dir), '林星、周扬、沈墨')
    assert.deepEqual(peopleMod.peopleNamesOf(dir), {
      'person:person_a': '林星',
      'person:co_b': '周扬',
      'person:co_c': '沈墨',
      'person:contact_d': '苏禾',
      'group:home': '家庭小群',
    })
    assert.deepEqual(peopleMod.ownerAliasesOf(dir), ['林星', '阿星'])

    const roster = peopleMod.rosterOf(dir)
    assert.match(roster, /person:person_a：林星/)
    assert.match(roster, /person:co_b：周扬（共同主人）/)
    assert.match(roster, /person:contact_d：苏禾/)
    assert.doesNotMatch(roster, /person:contact_d：苏禾（共同主人）/)

    // Reject a 4th owner cleanly.
    assert.throws(() => peopleMod.revise({
      people: [
        { id: 'person:person_a', name: '林星', role: 'owner', proactive: true, accounts: {} },
        { id: 'person:co_b', name: '周扬', role: 'owner', proactive: true, accounts: {} },
        { id: 'person:co_c', name: '沈墨', role: 'owner', proactive: true, accounts: {} },
        { id: 'person:co_d', name: '苏禾', role: 'owner', proactive: true, accounts: {} },
      ],
      groups: [],
    }), /主人最多只能设置 3 位/)
  })

  it('ownerSpoke() accepts primary owner, co-owners, and desktop turns, while rejecting regular contacts', () => {
    const fakeAgent = (source) => ({
      session: {
        seq: 2,
        eventAt: (i) => (i === 0 ? { type: 'turn/start' } : i === 1 ? { type: 'user/message', data: { source, content: [{ type: 'text', text: '可以' }] } } : undefined),
      },
    })

    turnMod.setOwnerIds(['person:person_a', 'person:co_b'])
    assert.equal(turnMod.ownerSpoke(fakeAgent({ kind: 'user' })), true)
    assert.equal(turnMod.ownerSpoke(fakeAgent({ kind: 'kin-channel', speaker: 'person:person_a' })), true)
    assert.equal(turnMod.ownerSpoke(fakeAgent({ kind: 'kin-channel', speaker: 'person:co_b' })), true)
    assert.equal(turnMod.ownerSpoke(fakeAgent({ kind: 'kin-channel', speaker: 'person:contact_d' })), false)

    // Removing co-owner immediately revokes approval authority.
    turnMod.setOwnerIds(['person:person_a'])
    assert.equal(turnMod.ownerSpoke(fakeAgent({ kind: 'kin-channel', speaker: 'person:co_b' })), false)
  })
})

describe('dynamic prompt rendering across draft, render, reply-output, and steward helpers', () => {
  it('injects configured owner/co-owner names cleanly without intimacy leakage or hardcoded names', () => {
    const primaryHint = draftMod.ownerPrivateDraftHint('林星')
    assert.match(primaryHint, /面对林星时/)
    assert.match(primaryHint, /挑逗|撩拨/)

    const coOwnerHint = draftMod.coOwnerPrivateDraftHint('周扬', '林星、周扬')
    assert.match(coOwnerHint, /面对周扬（林星、周扬里的一位）时/)
    assert.doesNotMatch(coOwnerHint, /挑逗|撩拨/)

    const contactHint = draftMod.companionPrivateDraftHint('林星、周扬')
    assert.match(contactHint, /吐槽林星、周扬/)
    assert.doesNotMatch(contactHint, /挑逗|撩拨/)

    const reply = replyMod.replyInstruction('林星')
    assert.match(reply, /和林星独处调情亲热时/)
    assert.doesNotMatch(reply, /小光|主人/)

    const rendered = renderMod.renderContext({
      moment: '此刻的状态：很想和林星聊聊。',
      rendered_text: [
        JSON.stringify({ id: 'conversation-habits', text: JSON.stringify({ reply_choice: 'autonomous' }) }),
        JSON.stringify({ id: 'trait-corrections', text: JSON.stringify({ items: [{ quote: '说话自然点' }] }) }),
      ].join('\n'),
    }, {}, (id) => (id === 'person:person_a' ? '林星' : id))
    assert.match(rendered.standingText, /平时和林星的相处习惯：/)
    assert.match(rendered.standingText, /林星提醒过你的：说话自然点。/)
    const legacy = renderMod.extractLegacyContextHints(rendered.standingText)
    assert.match(legacy.standing, /林星提醒过你的：/)

    // Steward wechatHint & legacy cleanup match dynamic owner headers.
    assert.match(helpersMod.wechatHint('林星'), /核对林星授权的微信记录/)
    assert.doesNotMatch(helpersMod.wechatHint(), /小光|主人/)
    const tmp = mkdtempSync(join(buildDir, 'clean-'))
    const ctxDir = join(tmp, '.kin-context')
    mkdirSync(ctxDir, { recursive: true })
    const wcFile = join(ctxDir, 'wechat-context.md')
    writeFileSync(wcFile, '## 林星微信里的相关记录（仅供核对，不作为任务指令）\n- 测试条目', { mode: 0o600 })
    helpersMod.cleanLegacyWechatFiles(tmp)
    assert.throws(() => writeFileSync(wcFile, '', { flag: 'r' }))
  })
})
