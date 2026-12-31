import { describe, it, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { loadUi, installEnv, ok, findOne, findAll, findButton, field, textOf } from './helpers/ui-wechat-loader.mjs'

const root = 'api/kin/memories'
const list = root + '/events?query=&limit=30'
const revise = root + '/event/revise'
const at = '2026-06-10T08:00:00Z'

describe('Kin memory events', () => {
  let ui, app, env, gets, posts, events

  before(async () => {
    ui = await loadUi("export { World } from './World.tsx'")
  })

  beforeEach(async () => {
    ui.apiMod.invalidateApi()
    env = installEnv()
    gets = []
    posts = []
    events = [
      { id: 'graph_a', title: '展览计划', occurred_at: at, revision: 3 },
      { id: 'graph_b', title: '展览布置', text: '安排样品位置', occurred_at: at, revision: 7 },
      { id: 'graph_c', title: '周末 & 展览', occurred_at: at, revision: 12 },
    ]
    globalThis.fetch = async (url, init) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push({ url, body })
        if (url !== revise) throw new Error('Unexpected POST ' + url)
        if (body.action === 'correct') {
          const event = events.find((item) => item.id === body.id)
          event.title = body.title
          event.text = body.text
          event.revision++
        } else if (body.action === 'merge') {
          events = events.filter((item) => item.id !== body.id)
          events.find((item) => item.id === body.targetId).revision++
        }
        return ok({ ok: true })
      }
      gets.push(url)
      if (url === root + '/topics') return ok({ topics: [{ id: 'topic-a', title: '展览' }] })
      if (url.startsWith(root + '/events?')) {
        const params = new URLSearchParams(url.split('?')[1])
        return ok({ events: events.filter((item) => item.title.includes(params.get('query'))) })
      }
      if (url === root + '/event?id=graph_a') {
        return ok({ event: {
          ...events[0],
          narrative: [{ text: '先选场地', basis: '示例记录' }, { text: '再确认日期' }],
          conclusions: [{ text: '采用室内场地' }],
          pending: [{ text: '预订展柜' }],
          corrections: [{ text: '开场改到下午' }],
          unresolved: ['展品数量待核实'],
        } })
      }
      throw new Error('Unexpected GET ' + url)
    }
    app = ui.fakeReact.mount(() => ui.fakeReact.jsx(ui.World, {
      place: 'memories', go() {}, openSettings() {}, talk() {},
    }))
    await app.flush()
  })

  afterEach(() => {
    app?.unmount()
    env.restore()
  })

  const row = (title) => findOne(app.tree, (n) => n.type === 'li' && textOf(n).startsWith(title))
  const form = () => findOne(app.tree, (n) => n.type === 'form')
  async function click(label, tree = app.tree) {
    const button = findButton(tree, label)
    assert.ok(button, 'Missing button ' + label)
    assert.ok(!button.props.disabled, 'Disabled button ' + label)
    if (button.props.type === 'submit') form().props.onSubmit({ preventDefault() {} })
    else button.props.onClick()
    await app.flush()
  }

  async function change(input, value) {
    input.props.onChange({ target: { value } })
    await app.flush()
  }

  it('defaults to recall, loads events on demand and keeps the recall query when switching back', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    assert.equal(findButton(app.tree, '回忆检索').props['aria-pressed'], true)
    assert.deepEqual(gets, [root + '/topics'])
    await change(findOne(app.tree, (n) => n.props['aria-label'] === '回忆'), '示例检索')
    await click('事件脉络')
    assert.equal(findButton(app.tree, '事件脉络').props['aria-pressed'], true)
    assert.equal(gets.at(-1), list)
    assert.match(textOf(row('展览计划')), /\d{2}:\d{2} · 第 3 版/)
    const input = findOne(app.tree, (n) => n.props.placeholder === '搜索 Kin 记下的事件…')
    const before = gets.length
    await change(input, '周末')
    t.mock.timers.tick(150)
    await change(input, '周末 & 展览')
    t.mock.timers.tick(299)
    await app.flush()
    assert.equal(gets.length, before)
    assert.equal(input.props.value, '周末 & 展览')
    t.mock.timers.tick(1)
    await app.flush()
    assert.equal(gets.length, before + 1)
    assert.equal(gets.at(-1), root + '/events?query=' + encodeURIComponent('周末 & 展览') + '&limit=30')
    assert.equal(row('展览计划'), undefined)
    assert.ok(row('周末 & 展览'))
    assert.equal(findButton(app.tree, '合并到'), undefined)
    await click('回忆检索')
    assert.equal(findOne(app.tree, (n) => n.props['aria-label'] === '回忆').props.value, '示例检索')
  })

  it('reads the selected event in narrative order, including basis, conclusions, pending items and corrections', async () => {
    await click('事件脉络')
    await click('展开详情', row('展览计划'))
    assert.equal(gets.at(-1), root + '/event?id=graph_a')
    const detail = row('展览计划')
    assert.match(textOf(detail), /先选场地.*再确认日期.*采用室内场地.*预订展柜.*开场改到下午.*展品数量待核实/s)
    assert.equal(textOf(findOne(detail, (n) => n.props.className === 'kin-tag')), '示例记录')
    await click('收起', detail)
    assert.doesNotMatch(textOf(app.tree), /预订展柜/)
  })

  it('corrects the title with the displayed revision, omits missing text and reloads the list', async () => {
    await click('事件脉络')
    await click('编辑', row('展览计划'))
    await change(field(form(), '标题'), '春季展览计划')
    await change(field(form(), '修改原因'), '补充展期')
    await click('保存', form())
    const cleanupCheck = { url: root + '/action', body: { action: 'cleanup-status' } }
    assert.deepEqual(posts, [cleanupCheck, { url: revise, body: {
      action: 'correct', id: 'graph_a', expectedRevision: 3, title: '春季展览计划', reason: '补充展期',
    } }])
    assert.equal(gets.filter((url) => url === list).length, 2)
    assert.match(textOf(row('春季展览计划')), /第 4 版/)
    assert.equal(form(), undefined)
  })

  it('uses the selected target and both revisions only after a separate merge confirmation', async () => {
    await click('事件脉络')
    await click('合并到…', row('展览计划'))
    const select = field(form(), '合并到')
    assert.deepEqual(findAll(select, (n) => n.type === 'option').map(textOf), ['展览布置', '周末 & 展览'])
    await change(select, 'graph_c')
    await change(field(form(), '合并原因'), '同一场展览')
    await click('合并', form())
    const cleanupCheck = { url: root + '/action', body: { action: 'cleanup-status' } }
    assert.deepEqual(posts, [cleanupCheck])
    assert.match(textOf(form()), /将「展览计划」合并到「周末 & 展览」/)
    await click('取消', form())
    assert.deepEqual(posts, [cleanupCheck])
    await click('合并', form())
    await click('确认合并', form())
    assert.deepEqual(posts, [cleanupCheck, { url: revise, body: {
      action: 'merge', id: 'graph_a', expectedRevision: 3, targetId: 'graph_c', targetRevision: 12, reason: '同一场展览',
    } }])
    assert.equal(row('展览计划'), undefined)
    assert.match(textOf(row('周末 & 展览')), /第 13 版/)
    assert.equal(gets.filter((url) => url === list).length, 2)
  })

  it('keeps the edited content visible when the server rejects a stale revision', async () => {
    await click('事件脉络')
    await click('编辑', row('展览布置'))
    assert.equal(field(form(), '内容').props.value, '安排样品位置')
    await change(field(form(), '内容'), '调整展柜位置')
    globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: '事件刚更新过，请刷新后再试' }) })
    await click('保存', form())
    assert.match(textOf(form()), /事件刚更新过/)
    assert.equal(field(form(), '内容').props.value, '调整展柜位置')
  })

  it('drops confirmation and selects a valid target when a list refresh removes the previous target', async () => {
    await click('事件脉络')
    await click('合并到…', row('展览计划'))
    await change(field(form(), '合并到'), 'graph_c')
    await click('合并', form())
    assert.ok(findButton(form(), '确认合并'))
    events.pop()
    await click('编辑', row('展览布置'))
    const other = findOne(row('展览布置'), n => n.type === 'form')
    await change(field(other, '标题'), '展览准备')
    other.props.onSubmit({ preventDefault() {} })
    await app.flush()
    assert.equal(field(form(), '合并到').props.value, 'graph_b')
    assert.equal(findButton(form(), '确认合并'), undefined)
    assert.ok(!posts.some(({ body }) => body.action === 'merge'))
    await click('合并', form())
    assert.match(textOf(form()), /将「展览计划」合并到「展览准备」/)
  })
})
