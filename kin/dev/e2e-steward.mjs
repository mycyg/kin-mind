// Offline check of KIN as chief steward (M5): a real headless DSH with dsh-kin and DSH's Auto review
// switched on, her chat and task lanes scripted (dev/scenario-steward.mjs), KIN's real mind on a fresh
// synthetic store.
// Usage: node dev/e2e-steward.mjs        (run `npm run build` first; takes several minutes)
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { finishChecks, bootDsh, kinDir, repo } from './env.mjs'

const root = join(repo, '.dev', 'e2e-steward')
const out = join(root, 'report.json')
const dataDir = join(root, 'kin-data')
const kinFiles = {
  'conversation-import.json': { 'app:friend': { channel: 'app', recipient: 'person:friend', title: '朋友的测试对话' } },
  'models.json': { chat: [{ provider: 'kin-test', model: 'chat' }], task: [{ provider: 'kin-test', model: 'scripted' }] },
  // The owner chose 自动审核 for her helpers (left unchosen it is 全权).
  'permission.json': { preset: 'auto' },
  // Work a previous DSH left going, whose worker is gone.
  'work.json': { 'gone-worker': { id: 'gone-worker', session: 'gone-session', label: '旧的活', folder: '/tmp', state: 'running', started: '2026-11-01T00:00:00.000Z' } },
}
const { dsh, mock, url, logs: readLogs } = await bootDsh({ name: 'e2e-steward', kinFiles, extraRows: `- insert:
    - id: auto-review
      name: '@deepseek-ai/dsh-experimental-auto-review'
    - id: kin-e2e-steward
      name: ${JSON.stringify(join(kinDir, 'dev/scenario-steward.mjs'))}
      config: ${JSON.stringify({
        out, dataDir, kinDir, workDir: join(root, 'work'),
        python: join(repo, 'core/.venv/bin/python'), coreSource: join(repo, 'core/src'),
      })}
` })

const deadline = Date.now() + 1_500_000
while (!existsSync(out) && Date.now() < deadline && dsh.exitCode === null) await new Promise((r) => setTimeout(r, 1000))

// Her page's routes, as the browser calls them.
const pages = {}
const hive = {}, hiveChecks = {}
if (existsSync(out)) {
  const login = await fetch(await url, { redirect: 'manual' })
  const cookie = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
  const readPage = async (route) => {
    const response = await fetch(new URL('api/kin/' + route, await url), { headers: { cookie } })
    return { status: response.status, body: await response.json().catch(() => null) }
  }
  for (const route of ['work', 'outing', 'permission', 'home']) {
    pages[route] = await readPage(route)
    if (route !== 'outing') continue
    // Core's completed plan precedes the host's awaited plan-result and page publication.
    // Observe the same HTTP boundary the assertion checks, keeping its final expectations intact.
    const settled = () => pages.outing.status === 200
      && pages.outing.body?.exploration?.last?.state === 'complete' && pages.outing.body.exploration.current === null
      && pages.outing.body?.creation?.last?.state === 'completed' && pages.outing.body.creation.current === null
    const end = Date.now() + 30_000
    while (!settled() && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 100))
      pages.outing = await readPage('outing')
    }
  }
  if (!JSON.parse(readFileSync(out, 'utf8')).error) {
    console.log('Hive uses a real DSH host with scripted kin-test models. No external CLI probes (§13.2).')
    try {
      await runHive(await url, cookie, hive, hiveChecks)
    } catch (error) {
      hive.error = error.stack ?? String(error)
      hiveChecks['Hive · real host scenario completed'] = false
      console.error(hive.error)
    }
  }
}
dsh.kill('SIGTERM')
await Promise.race([new Promise((done) => dsh.once('exit', done)), new Promise((done) => setTimeout(done, 5000))])
if (dsh.exitCode === null && dsh.signalCode === null) dsh.kill('SIGKILL')
await mock.close()
const logs = readLogs()
writeFileSync(join(root, 'dsh.log'), logs)
const kinLog = existsSync(out + '.log') ? readFileSync(out + '.log', 'utf8') : ''
if (!existsSync(out)) {
  console.error('No report. Last DSH log lines:\n' + logs.split('\n').slice(-40).join('\n') + '\nKIN log tail:\n' + kinLog.split('\n').slice(-40).join('\n'))
  process.exit(1)
}
const report = JSON.parse(readFileSync(out, 'utf8'))
if (report.error) {
  console.error('Scenario failed:\n' + report.error + '\n\nKIN log tail:\n' + kinLog.split('\n').slice(-30).join('\n'))
  process.exit(1)
}

writeFileSync(out, JSON.stringify({ ...report, hive, hiveChecks }, null, 2))
const events = (turn) => turn?.events ?? []
const checks = {
  ...hiveChecks,
  'KIN has her steward tools and DSH\'s subagent ones': ['kin_delegate', 'kin_work', 'kin_work_tell', 'kin_work_stop', 'subagent', 'send_message', 'list_agents']
    .every((tool) => report.kinTools.includes(tool)),
  'with no folder named, no worker starts': report.ledgerAfterNoFolder === 0 && events(report.noFolder).some((e) => e.type === 'tool/result'),
  'a worker did the owner\'s work in their folder': report.work?.state === 'done' && report.work.folder === join(root, 'work') && report.file?.includes('周一'),
  'the worker ran on her task lane': report.workerLanes.length > 0 && report.workerLanes.every((model) => model === 'scripted'),
  'its result came back to the conversation that asked, and she told it': typeof report.toldOwner === 'string' && report.toldOwner.includes('整理'),
  'the result joined her memory': typeof report.workInMemory === 'string',
  'a friend’s worker result retains its recipient and source conversation': report.friendWork?.state === 'done' && report.taskEvents.some((event) => event.work_id === report.friendWork.id && event.task_id === `${report.friendWork.id}:g1` && event.recipient_person_id === 'person:friend' && event.conversation_key === 'app:friend'),
  'the worker runs with the owner\'s 帮手的权限 (Auto, as chosen)': report.workerPreset === 'auto',
  'under Auto, a subagent she called wrote in the owner\'s folder, its step reviewed first': report.note?.includes('周五') && report.reviews.some((review) => review.note),
  'work a restart cut off is marked, not lost': report.reconciled === 'interrupted',
  'an exploration ran on a DSH helper and landed in her explorations': report.exploration?.state === 'complete',
  'a plan step was claimed, made and completed': report.creation?.state === 'completed',
  'her page shows the work, her outings and the helpers\' permission': pages.work?.status === 200 && pages.work.body?.work?.some((item) => item.label === '整理笔记')
    && pages.outing?.status === 200 && pages.outing.body?.exploration?.last?.state === 'complete' && pages.outing.body?.creation?.last?.state === 'completed'
    && pages.permission?.body?.current === 'auto' && pages.permission.body.offered.length === 3,
}
for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? '✓' : '✗'} ${name}`)
console.log(`\nseeded: ${JSON.stringify(report.seeded)} · worker's write: ${report.workerWrite ?? null}`)
console.log(`Auto reviews: ${report.reviews?.length ?? 0}, largest ${Math.max(0, ...(report.reviews ?? []).map((review) => review.chars))} chars`)
console.log(`outing: ${JSON.stringify(pages.outing?.body ?? null)}`)
console.log(`report: ${out}`)
await finishChecks(import.meta.filename, checks)
process.exit(Object.values(checks).every(Boolean) ? 0 : 1)


// Exercise the same authenticated HTTP boundary as Studio, with real DSH agents and
// synthetic kin-test models. External CLI execution stays disabled (see §13.2 probes).
async function runHive(base, cookie, evidence, checks) {
  const log = out + '.hive.jsonl'
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const request = async (route, body, expected = 200) => {
    const response = await fetch(new URL('api/kin/' + route, base), {
      headers: { cookie, 'content-type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000),
    })
    const result = await response.json()
    if (response.status !== expected) throw Error(route + ' HTTP ' + response.status + ' ' + JSON.stringify(result).slice(0, 400))
    return result
  }
  let stoppingId
  async function waitFor(label, probe) {
    for (const end = Date.now() + 90_000; Date.now() < end && dsh.exitCode === null;) {
      const failure = events().find(e => e.type === 'error' || (e.isError && e.sessionId !== stoppingId))
      if (failure) throw Error(label + ' ' + JSON.stringify(failure))
      const value = await probe()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw Error('Timeout waiting for ' + label)
  }
  const config = 'orchestrator/config'
  const initial = await request(config)
  const specialists = ['alpha', 'beta', 'gamma', 'reader', 'judge'].map(id => ({
    id, enabled: true, backend: 'dsh-route', model: 'kin-test/hive-' + id,
    approvalMode: id === 'judge' ? 'human-approve' : 'auto', strengths: '', weaknesses: '', notes: '',
  }))
  const single = await request(config, { ...initial, swarmEnabled: true, specialistMcp: true, swarmSentinel: true,
    expectedConfigVersion: initial.configVersion, specialists, masterRoute: [{ provider: 'kin-test', model: 'hive-master' }],
    maxGlobalSlots: 1, maxSlotsPerWork: 2, backendSlots: { ...initial.backendSlots, 'dsh-route': 2 } })
  const launch = async label => (await request('work/launch', { label, task: label, scratch: true, requestId: label })).work
  const { id, generation } = await launch('HIVE-MAIN')
  const identity = { id, expectedGeneration: generation }
  const view = async workId => (await request('work?id=' + encodeURIComponent(workId))).work[0]
  const room = async workId => (await request('work/room?id=' + encodeURIComponent(workId))).messages
  const untilWork = (workId, label, ready) => waitFor(label, async () => {
    const item = await view(workId)
    evidence.lastWork = item
    if (ready(item)) return item
    if (item.state !== 'running') throw Error(label + ' ended early: ' + item.state)
  })
  const main = (label, ready) => untilWork(id, label, ready)
  const first = evidence.single = await main('single slot', item => item.asks?.some(a => a.kind === 'question')
    && ['beta', 'gamma'].every(s => item.doing?.some(r => r.specialistId === s && r.state === 'queued')))
  const alpha = first.doing.find(r => r.specialistId === 'alpha')
  const askId = first.asks.find(a => a.kind === 'question').askId
  checks['Hive · alpha is parked with beta and gamma waiting in a single slot'] = single.maxGlobalSlots === 1 &&
    generation === 1 && first.generation === generation && alpha?.state === 'parked' && alpha.waits.length === 1 &&
    alpha.waits[0].questions[0] === '用哪个版本？' && !events().some(e => ['hive-beta', 'hive-gamma'].includes(e.model))

  const answer = { ...identity, askId, text: '采用乙版', requestId: 'hive-owner-choice' }
  const receipt = evidence.reply = await request('work/reply', answer)
  const replay = evidence.replay = await request('work/reply', answer)
  const again = evidence.parkedAgain = await main('second question in one slot', item =>
    item.asks?.some(a => a.kind === 'question' && a.askId !== askId))
  const second = again.doing?.find(r => r.runId === alpha.runId)
  checks['Hive · the same agent asks again before capacity changes'] =
    again.generation === generation && again.configVersion === single.configVersion && second?.state === 'parked' &&
    second.waits[0].questions[0] === '用哪个颜色？' && second.waits[0].waitId !== alpha.waits[0].waitId &&
    ['beta', 'gamma'].every(s => again.doing.some(r => r.specialistId === s && r.state === 'queued'))

  const expanded = await request(config, { ...single, expectedConfigVersion: single.configVersion, maxGlobalSlots: 2 })
  evidence.expanded = await main('ordered dispatch', item =>
    ['beta', 'gamma'].every(s => item.spokenSpecialists.includes(s)))
  const early = await room(id)
  const launches = events().filter(e => ['hive-beta', 'hive-gamma'].includes(e.model))
  checks['Hive · increasing capacity runs beta before gamma while alpha remains parked'] =
    expanded.maxGlobalSlots === 2 && expanded.configVersion > single.configVersion &&
    launches.map(e => e.model).join() === 'hive-beta,hive-gamma' &&
    early.some(e => e.kind === 'speech' && e.specialistId === 'owner') &&
    early.some(e => e.kind === 'speech' && e.specialistId === 'master' && e.message.startsWith('@beta ')) &&
    early.filter(e => e.kind === 'speech' && !['owner', 'master'].includes(e.specialistId)).slice(0, 2).map(e => e.specialistId).join() === 'beta,gamma'

  const blind = evidence.blind = await main('private review and approval', item =>
    item.blind?.completed === 1 && item.asks?.some(a => a.kind === 'approval' && a.tool === 'work_each'))
  const trace = events()
  const results = name => trace.filter(e => e.type === 'tool/result' && e.name === name)
  const dispatches = results('work_call_specialist').filter(e => e.sessionId === id)
  const detached = dispatches.filter(e => e.result.kind === 'queued')
  checks['Hive · detached calls returned their queued receipts to the master'] =
    detached.map(e => e.result.specialistId).join() === 'beta,gamma' &&
    detached.every(e => e.result.phase === 'waiting-slot' && e.result.blockedBy.includes(alpha.runId))
  const asks = results('ask_kin')
  const questions = results('work_ask_owner')
  const viaChat = results('kin_work_reply')
  const deliveries = trace.filter(e => e.type === 'kin-work-delivery' && e.sessionId === id)
  const completed = deliveries.filter(e => e.event.health === 'completed')
  checks['Hive · both detached results returned exactly once to the same generation'] =
    completed.length === 2 && detached.every(d => completed.some(e => e.generation === generation &&
      e.event.runId === d.result.runId && e.event.specialistId === d.result.specialistId))
  const replies = deliveries.filter(e => e.event.kind === 'owner-reply')
  const parked = dispatches.filter(e => e.result.kind === 'parked')
  const resumed = dispatches.filter(e => e.args.resume)
  checks['Hive · two questions resume the same isolated agent with distinct waits'] =
    asks.length === 2 && asks[0].sessionId === asks[1].sessionId && asks[0].sessionId !== id &&
    asks.map(e => e.args.question).join() === '用哪个版本？,用哪个颜色？' &&
    asks.map(e => e.result.answer).join() === '采用乙版,选蓝色' &&
    parked.length === 2 && resumed.length === 2 && parked[0].result.waits[0].waitId !== parked[1].result.waits[0].waitId &&
    parked.every(({ result }, i) => result.runId === alpha.runId && result.needLoops === i + 1 &&
      resumed[i].args.resume === alpha.runId && resumed[i].args.waitId === result.waits[0].waitId) &&
    resumed[1].result.health === 'completed' && resumed[1].result.runId === alpha.runId
  checks['Hive · HTTP replay and the owner chat tool each deliver one reply in generation one'] =
    receipt.accepted && replay.accepted && receipt.askId === askId && replay.askId === askId &&
    questions.length === 2 && questions[0].result.askId === askId && viaChat.length === 1 &&
    viaChat[0].result.accepted && viaChat[0].result.askId === questions[1].result.askId &&
    replies.length === 2 && questions[1].result.askId === again.asks[0].askId && replies.every((e, i) => e.generation === generation && e.event.askId === questions[i].result.askId &&
      e.event.text === asks[i]?.result.answer) && blind.generation === generation
  const sealed = evidence.sealed = await room(id)
  checks['Hive · one finished seat reveals no private speech while its peer awaits approval'] =
    blind.blind.total === 2 && !sealed.some(e => e.batchId || ['reader', 'judge'].includes(e.specialistId)) &&
    !JSON.stringify(blind).includes('阅'.repeat(100))
  const approvalId = blind.asks.find(a => a.tool === 'work_each').id
  const allowed = await request('work/answer', { ...identity, approvalId, allow: true })
  const finished = evidence.finished = await main('completed review', item => item.state === 'done')
  const finalRoom = evidence.room = await room(id)
  const batch = finalRoom.filter(e => e.batchId)
  const each = events().filter(e => e.sessionId === id && e.name === 'work_each')
  checks['Hive · approval reveals exactly one ordered, contiguous batch and settles the work'] =
    allowed.answered && allowed.allow && finished.generation === generation && !finished.blind && !finished.doing &&
    finished.pendingApprovalCount === 0 && !finished.activeRuns.length && each.length === 1 &&
    batch.length === 2 && batch[1].seq === batch[0].seq + 1 && batch.map(e => e.specialistId).join() === 'judge,reader' &&
    batch.every((e, i) => e.seatIndex === i && e.seatTotal === 2 && e.seatOutcome === 'ok' &&
      e.batchId === each[0].result.batchId && e.runId === each[0].result.seats[i].runId)
  const output = { ...identity, runId: batch.find(e => e.specialistId === 'reader').runId }
  const page = evidence.firstPage = await request('work/output', output)
  const tail = evidence.nextPage = await request('work/output', { ...output, offset: page.nextOffset })
  checks['Hive · output paginates at 4,000 Unicode code points without splitting emoji'] =
    page.runId === output.runId && tail.runId === output.runId && page.codePoints === 4002 && tail.codePoints === 4002 &&
    page.nextOffset === 4000 && Array.from(page.text).length === 4000 && tail.nextOffset === undefined &&
    page.text + tail.text === '阅'.repeat(3999) + '🪐🧭末'

  const cancelled = await launch('HIVE-CANCEL')
  await untilWork(cancelled.id, 'cancel at approval', item => item.asks?.some(a => a.tool === 'work_each'))
  stoppingId = cancelled.id
  const stop = await request('work/stop', { id: cancelled.id, expectedGeneration: cancelled.generation })
  const stopped = evidence.stopped = await untilWork(cancelled.id, 'stopped', item => item.state === 'stopped')
  checks['Hive · cancellation withdraws the open approval without publishing a batch'] =
    stop.stopping && !stopped.pendingApprovalCount && !stopped.blind && !stopped.activeRuns.length &&
    !(await room(cancelled.id)).some(e => e.batchId) && !events().some(e => e.type === 'model' && e.input?.includes('取消前不应执行'))

  const { selection, blocks } = await waitFor('committed chat selection', () => events().find(e => e.type === 'selection'))
  const { sessionId } = selection
  const opinion = (action, args) => request('chat/second-opinion', { action, sessionId, ...args })
  const review = { requestId: 'hive-opinion' }
  const start = await opinion('start', { ...review, selection, specialistId: 'judge' })
  const pending = await waitFor('restore opinion approval', async () =>
    (await opinion('list', { selection })).requests.find(r => r.requestId === start.requestId && r.approval))
  await opinion('approve', { ...review, approvalId: pending.approval.approvalId, allow: true })
  const result = await waitFor('opinion', async () => {
    const r = await opinion('status', review)
    return r.state !== 'running' && r
  })
  const selected = events().filter(e => e.model === 'hive-judge' && e.input.endsWith('\n样本已选蓝色。'))
  checks['Hive · list restores the exact chat block and approval before private review'] =
    blocks.join() === 'reasoning,text' && selection.blockIndex === 1 && viaChat[0]?.sessionId === sessionId &&
    start.requestId === review.requestId && pending.selection.messageId === selection.messageId &&
    pending.selection.blockIndex === 1 && pending.approval.approvalMode === 'human-approve' &&
    selected.length === 1 && !selected[0].tools.length && !selected[0].input.includes('合成校对记录') &&
    result.state === 'completed' && result.summary === '复核通过，保留蓝色'
  const told = evidence.told = await opinion('tell', review)
  const retold = evidence.retold = await opinion('tell', review)
  const after = evidence.opinion = await opinion('list', { selection })
  const followups = events().filter(e => e.type === 'second-opinion-followup' && e.source.requestId === review.requestId)
  checks['Hive · replaying tell yields the original receipt and one committed follow-up'] =
    told.delivered && retold.delivered && told.messageId === retold.messageId && followups.length === 1 &&
    followups[0].id === told.messageId && followups[0].sessionId === sessionId &&
    followups[0].source.messageId === selection.messageId && followups[0].text.includes('样本已选蓝色。\n复核意见\n复核通过，保留蓝色') &&
    after.requests.length === 1 && after.requests[0].delivered

  const notices = async () => (await request('work?id=' + encodeURIComponent(id))).notices ?? []
  const notice = (await notices()).find(n => n.id === id && n.kind === 'completion')
  const claim = { ...identity, eventId: notice.eventId, windowId: 'desk-one' }
  const lease = await request('work/notice', { ...claim, action: 'claim' })
  await request('work/notice', { ...claim, windowId: 'desk-two', action: 'claim' }, 409)
  const ack = evidence.ack = await request('work/notice', { ...claim, action: 'ack', claimId: lease.claimId })
  checks['Hive · one desktop claims the completion, excludes another and acknowledges it'] =
    notice.expectedGeneration === generation && lease.claimed && lease.windowId === claim.windowId && !!lease.claimId &&
    ack.ok && !(await notices()).some(n => n.eventId === notice.eventId)
}
