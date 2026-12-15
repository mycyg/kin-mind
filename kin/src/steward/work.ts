/**
 * The owner's work, done in DSH. When the owner asks KIN for real work — files to sort out, code to write,
 * something to look into — she hands it to a worker: a DSH session of its own in the owner's folder, running
 * the owner's own coding preset on her task lane, with the permission the owner chose for her helpers
 * (permission.ts). The owner can open the session there like any other. She follows it, can add a
 * word, have it carry on or stop it (steward/preset.ts), and when it ends the result comes back to the
 * conversation that asked, where she tells it in her own words. Each outcome joins her memory as
 * something that happened (a `task-result` runtime event), and work a restart cut off is told to her
 * rather than lost.
 *
 * Work worth splitting she hands to a team: the worker is then the Lead of a DSH Agent Team in that folder
 * (her crew preset, cordis.patch.yml), calls teammates of its own and shares a task board with them. The
 * teammates are its children: DSH gives them its preset, its model route and its permission. A team's work
 * ends when the whole team has gone quiet, and a stop stops all of it.
 *
 * While work runs she is kept in the picture without asking: a worker that waits for the owner's approval in
 * DSH is told to her after a short while, and the owner may answer it to her instead of in DSH (`answer`); each
 * of her turns starts with what has changed in the work that conversation handed out (`brief`).
 *
 * Beside DSH's `subagent` tool, which she keeps for quick help inside a conversation: a subagent lives
 * under her conversation and never asks, while a worker is a session the owner can open and answer.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-team'
import type {} from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subagent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { BadRequestError, type Host } from '../index.js'
import { PROVIDER } from '../models.js'
import { attachmentPathsOf } from '../turn.js'
import { attachWechatCli, wechatHint, WORKER_PRESET, textOf } from './helpers.js'
import type { Permit } from './permission.js'
import { skillsGuide } from './skills.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinSteward: Steward
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A fact about her delegated work, told to her by the host. */
    'kin-steward': { readonly kind: 'kin-steward'; readonly form: 'notice'; readonly summary: string }
  }
}

export interface Work {
  /** The worker's DSH session. */
  id: string
  /** The conversation it was asked in, which its result goes back to. */
  session: string
  label: string
  folder: string
  state: 'running' | 'done' | 'stopped' | 'failed' | 'interrupted'
  started: string
  ended?: string
  /** Isolated temporary scratch workspace (background research/writing without an owner project folder). */
  scratch?: boolean
  /** The worker leads a DSH Agent Team: teammates of its own in the same folder. */
  team?: boolean
  /** The worker's approvals she has been told are waiting, by DSH's id for each. */
  told?: string[]
  /** The worker's closing message. */
  result?: string
  /** Local paths of files/images created or returned by this work (persisted for scratch tasks). */
  files?: string[]
  /** What its ending still owes: its place in her memory (how it ended, in Core's word) and word of it in the conversation that asked. */
  owed?: { memory?: string; word?: true }
  /** For running work: the last thing the worker said or did. */
  progress?: string
  /** For a running team: its members and task board. */
  crew?: Crew
}

/** A team as DSH has it now: who is on it, and its shared task board. */
export interface Crew {
  members: { name: string; status: 'running' | 'inactive' | 'provisioning' | 'failed'; job?: string }[]
  tasks: { title: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted'; owner?: string }[]
}

/** What the KIN preset's steward plugin (steward/preset.ts) uses. */
export interface Steward {
  /**
   * Start a worker in `folder` on `task`, for the conversation `session`; with `team`, as the lead of a team
   * (the returned work says whether this DSH could give it one). Throws what she should hear.
   */
  delegate(request: { session: string; label: string; task: string; folder: string; team?: boolean; wechatQuery?: string }): Promise<Work>
  /**
   * Run general non-folder work (research, fact-checking, web fetching, synthesis) asynchronously on the
   * background `kin/task` lane in an isolated scratch workspace; delivers the result back when done.
   */
  background(request: { session: string; label: string; task: string; team?: boolean; wechatQuery?: string }): Promise<Work>
  /** Open work first, then what ended lately, newest first. */
  list(): Work[]
  /** A word to a worker: steers it while it works, sets it going again once it has stopped. */
  tell(id: string, text: string): Promise<void>
  stop(id: string): void
  /**
   * What changed in the work this conversation handed out since she was last told here, in a few lines for
   * her context as a turn starts (preset.ts); nothing when nothing did.
   */
  brief(session: string): string
  /**
   * The owner's answer, given in the conversation `session`, to one approval she was told a worker of that
   * conversation waits for (`approval`: the number she was told it by): allowed once or refused, as a click in
   * DSH's prompt would. An approval no longer waiting is never answered as another one. Returns how it went, in a line for her.
   */
  answer(session: string, approval: string, allow: boolean): Promise<string>
  /** Puts the owner's 帮手的权限 on one of her conversations. */
  permit: Permit
}

const KEPT = 40
const ENDINGS: Record<string, Work['state']> = { completed: 'done', aborted: 'stopped', interrupted: 'interrupted' }
const SAID: Record<Work['state'], string> = { running: '还在做', done: '做完了', stopped: '停下了', failed: '没做成', interrupted: '断在了半路' }
/** Her crew's preset (cordis.patch.yml): the owner's coding tools and DSH's Agent Teams, for a team's lead and its teammates. */
const TEAM_PRESET = 'kin-crew'
/** An approval may wait this long before she is told: the owner may be sitting right in front of DSH. */
const APPROVAL_GRACE_MS = 20_000
/** A team's work has ended once the whole team has been quiet this long: a teammate's closing word wakes its lead again. */
const QUIET_MS = 5_000
/** How often what an ending still owes is tried again, and for how long. */
const OWED_RETRY_MS = 60_000
const OWED_KEEP_MS = 24 * 3_600_000
const LEAD = '（这件活由你带队：能拆开并行做的部分，用 subagent 或 subagent_fork 叫队友分头做、用任务板分工；等队友都做完、你检查过，再收尾。）\n'
const MEMBER: Record<Crew['members'][number]['status'], string> = { running: '在做', inactive: '歇着', provisioning: '刚叫来', failed: '没叫来' }

export function work(host: Host, permit: Permit, skillsDir?: string) {
  const { ctx, mind } = host
  const ledger = host.load<Record<string, Work>>('work.json', {})
  const worksRoot = () => resolve(host.file('works'))
  const save = () => {
    const ended = Object.values(ledger).filter((item) => item.state !== 'running').sort((a, b) => (b.ended ?? '').localeCompare(a.ended ?? ''))
    const root = worksRoot()
    const legacyRoot = resolve(join(tmpdir(), 'kin-bg'))
    for (const old of ended.slice(KEPT)) {
      delete ledger[old.id]
      if (old.scratch && old.folder) {
        const target = resolve(old.folder)
        if (target.startsWith(root + sep) || target.startsWith(legacyRoot + sep)) {
          try { rmSync(target, { recursive: true, force: true }) } catch {}
        }
      }
    }
    host.save('work.json', ledger)
  }
  const controller = () => ctx.get('sessionController')!
  const live = (id: string) => ctx.get('agents')?.get(id as SessionId)
  const agentOf = async (id: string) => {
    const resolved = await controller().resolveAgent(id as SessionId)
    if (!('agent' in resolved)) throw new Error('帮手的会话打不开了：' + resolved.error.code)
    return resolved.agent
  }
  // DSH's team service as a worker has it: the owner's own Agent Teams when that is switched on, else her crew preset's.
  const teams = (agent: Agent) => ctx.get('agentTeams') ?? ctx.get('agentPresets')?.serviceFor(agent, 'agentTeams')

  interface RosterMember {
    id: string
    role: 'lead' | 'teammate'
    name: string
    status: Crew['members'][number]['status']
    description?: string
  }

  /** A team's members from its subagent catalog, lead first; none for single-worker work or an unloaded lead. */
  const roster = (item: Work): RosterMember[] => {
    const lead = item.team ? live(item.id) : undefined
    if (!lead) return []
    try {
      const catalog = ctx.get('sessionProjections')?.snapshot(lead.session, ['subagentCatalog']).values.subagentCatalog ?? []
      const teammates: RosterMember[] = catalog
        .filter((entry) => entry.mode === 'continuable' || entry.mode === 'one-shot' || entry.mode === 'external')
        .map((entry) => ({
          id: entry.id,
          role: 'teammate',
          name: ('name' in entry && entry.name) ? entry.name : entry.id.slice(0, 8),
          status: live(entry.id)?.status === 'running' ? 'running' : 'inactive',
          ...(entry.label ? { description: entry.label } : {}),
        }))
      return [
        { id: lead.session.id, role: 'lead', name: 'lead', status: lead.status === 'running' ? 'running' : 'inactive' },
        ...teammates,
      ]
    } catch {
      return []
    }
  }
  const crewOf = (item: Work): Crew | undefined => {
    const members = roster(item)
    const lead = live(item.id)
    const team = lead && teams(lead)
    if (!members.length || !lead || !team) return
    let tasks: Crew['tasks'] = []
    try {
      tasks = team.listTasks(lead).map(({ subject, status, ownerName, ownerId }) => ({
        title: subject, status, ...((ownerName ?? ownerId) ? { owner: ownerName ?? ownerId } : {}),
      }))
    } catch {
      tasks = []
    }
    return {
      members: members.map(({ name, status, description }) => ({ name, status, ...(description ? { job: description } : {}) })),
      tasks,
    }
  }

  // Teams being stopped, the quiet each running team is waiting out, approvals waiting out their grace, and
  // what each running work last read as when she was briefed on it.
  const stopping = new Set<string>()
  const wechatTasks = new Map<string, () => void>()
  const releaseWechat = (id: string) => {
    const release = wechatTasks.get(id)
    wechatTasks.delete(id)
    try { release?.() } catch (error) { host.log('wechat worker cleanup: ' + (error as Error).message) }
  }
  const prepareWechat = async (item: Work, term?: string) => {
    const archive = ctx.get('kinWechatArchive')
    if (!archive?.isEnabled()) return ''
    const markdown = term ? await archive.prefetchContextMarkdown(term).catch((error: Error) => {
      host.log('wechat worker context: ' + error.message)
      return ''
    }) : ''
    if (!archive.isEnabled() || stopping.has(item.id)) return ''
    const temp = host.file('wechat-tmp')
    mkdirSync(temp, { recursive: true, mode: 0o700 })
    const path = join(temp, 'worker-' + randomUUID() + '.mjs')
    const access = await archive.issueScopedAccess(item.id)
    const release = attachWechatCli(access, path)
    let contextFile: string | undefined
    wechatTasks.set(item.id, () => {
      release()
      if (contextFile) rmSync(contextFile, { force: true })
    })
    const hint = wechatHint("node '" + path.replaceAll("'", "'\\''") + "'")
    if (!markdown) return hint
    if (!item.scratch) return hint + markdown.slice(0, 2000) + '\n'
    const dir = join(item.folder, '.kin-context')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    contextFile = join(dir, 'wechat-context.md')
    writeFileSync(contextFile, markdown, { mode: 0o600 })
    return hint + '相关事件和讨论见 .kin-context/wechat-context.md。\n'
  }
  const quiet = new Map<string, NodeJS.Timeout>()
  const asking = new Map<string, { workId: string; timer: NodeJS.Timeout }>()
  const briefed = new Map<string, string>()
  const clearAskingFor = (workId: string) => {
    for (const [askId, pending] of asking) {
      if (pending.workId !== workId) continue
      clearTimeout(pending.timer)
      asking.delete(askId)
    }
  }
  ctx.effect(() => () => {
    for (const id of wechatTasks.keys()) releaseWechat(id)
    for (const timer of quiet.values()) clearTimeout(timer)
    for (const pending of asking.values()) clearTimeout(pending.timer)
  }, 'kin steward waits')

  const isRegularFile = (filePath: string) => {
    try { return existsSync(filePath) && statSync(filePath).isFile() } catch { return false }
  }

  /** Find the owning Work ledger entry for a lead session or any descendant teammate/subagent session. */
  const ownerWorkOf = (session: Session, agent?: Agent): Work | undefined => {
    if (ledger[session.id]) return ledger[session.id]
    const resolvedAgent = agent ?? live(session.id)
    if (resolvedAgent) {
      try {
        const rootId = ctx.get('subagents')?.rootOf(resolvedAgent).session.id
        if (rootId && ledger[rootId]) return ledger[rootId]
      } catch {}
    }
    let parentId = session.header.parentSession
    const seen = new Set<string>([session.id])
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      if (ledger[parentId]) return ledger[parentId]
      parentId = live(parentId)?.session.header.parentSession
    }
    return undefined
  }

  /** Collect tool-returned attachments and non-empty scratch outputs (persisting legacy /tmp workspaces into <dataDir>/works). */
  const harvestFiles = (item: Work, session?: Session): string[] => {
    const out: string[] = []
    const store = ctx.get('attachments')
    const sessions: Session[] = session ? [session] : []
    for (const member of roster(item)) {
      if (member.role === 'teammate') {
        const sub = live(member.id)?.session
        if (sub) sessions.push(sub)
      }
    }
    for (const s of sessions) {
      for (let seq = 0; seq < Number(s.seq); seq++) {
        const event = s.eventAt(SessionSeq(seq))
        if (event?.type === 'tool/result' && !event.data.message.isError) {
          for (const att of attachmentPathsOf(event.data.message.content, store)) {
            if (isRegularFile(att.path)) out.push(att.path)
          }
        }
      }
    }
    if (item.scratch && item.folder && existsSync(item.folder)) {
      const scratchFiles: string[] = []
      const walk = (dir: string, depth: number) => {
        if (depth > 3 || scratchFiles.length >= 12) return
        let entries: Dirent<string>[]
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) walk(full, depth + 1)
          else if (entry.isFile()) {
            try {
              const st = statSync(full)
              if (st.size > 0 && st.size <= 50 * 1024 * 1024) scratchFiles.push(full)
            } catch {}
          }
          if (scratchFiles.length >= 12) break
        }
      }
      walk(item.folder, 0)
      const root = worksRoot()
      const alreadyPersistent = resolve(item.folder).startsWith(root + sep)
      if (scratchFiles.length) {
        if (alreadyPersistent) {
          for (const src of scratchFiles) if (isRegularFile(src)) out.push(src)
        } else {
          const destBase = join(root, item.id)
          for (const src of scratchFiles) {
            try {
              const dest = join(destBase, relative(item.folder, src))
              mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
              copyFileSync(src, dest)
              if (isRegularFile(dest)) out.push(dest)
            } catch {}
          }
        }
      }
    }
    return [...new Set(out)].slice(0, 16)
  }

  /** The outcome joins her memory as something that happened. */
  const remember = async (item: Work, status: string) => {
    const scope = ctx.get('kin')?.scopeOf(item.session)
    const files = (item.files ?? []).filter(isRegularFile)
    for (const [idx, fp] of files.entries()) {
      await mind.call('runtime-event', {
        id: `work:${item.id}:artifact:${idx}`, kind: 'artifact-created', at: item.ended,
        task_id: item.id, session: item.session, ...scope,
        artifact: { path: fp }, text: `帮手「${item.label}」产出的文件：${fp}`, no_appraisal: true,
      }).catch(() => {})
    }
    const base = item.result || item.label
    const text = files.length ? `${base}\n产出的文件路径：${files.join('；')}` : base
    const verified = item.state === 'done' && status === 'completed' && Boolean(item.result?.trim() || files.length)
    return mind.call('runtime-event', {
      id: `work:${item.id}:${item.ended}`, kind: 'task-result', at: item.ended, task_id: item.id, session: item.session,
      ...scope, operation_status: status, account_basis: 'model',
      ...(verified ? { verified: true } : {}),
      label: item.label, folder: item.folder, text,
      ...(files[0] ? { artifact: { path: files[0] } } : {}),
    })
  }

  /** She hears of it in the conversation that asked (how it ended, unless said otherwise), and says it in her own words. */
  const tellHer = async (item: Work, what: string, summary = SAID[item.state]) => {
    const agent = await agentOf(item.session)
    const where = item.scratch ? `（后台帮手 ${item.id}）` : `（在 ${item.folder}，帮手 ${item.id}）`
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `宿主事实：你交给帮手的「${item.label}」${where}${what}` }],
      source: { kind: 'kin-steward', form: 'notice', summary: `交给帮手的「${item.label}」${summary}` },
    }))
    await ctx.get('sessions')?.flush(agent.session)
  }

  /** How an ending is told to her. */
  const closing = (item: Work) => {
    if (item.state === 'interrupted') {
      return '因为 DSH 重启停在了半路，没有做完。要它接着做，用 kin_work_tell 跟它说一声；要不要接着做、要不要告诉对方，你来定。'
    }
    const extra = item.files?.length ? '\n产出的文件路径：\n' + item.files.map((f) => `- ${f}`).join('\n') : ''
    return `${SAID[item.state]}。${item.result ? `它最后说：\n${item.result}` : '它没留下话。'}${extra}`
  }

  // An ending reaches her memory and the conversation that asked. What did not get through (her mind away, the
  // conversation not open) stays owed on the work itself and is tried again each minute, for a day.
  const concluding = new Set<string>()
  const conclude = async (item: Work, again = false) => {
    const owed = item.owed
    if (!owed || concluding.has(item.id)) return
    concluding.add(item.id)
    const missed = (what: string) => (error: Error) => { if (!again) host.log(`work result not ${what} yet: ${error.message}`) }
    try {
      await Promise.all([
        owed.memory && remember(item, owed.memory).then(() => { delete owed.memory }, missed('remembered')),
        owed.word && tellHer(item, closing(item)).then(() => { delete owed.word }, missed('told')),
      ])
      const late = Date.now() - Date.parse(item.ended!) > host.ms(OWED_KEEP_MS)
      if (late) host.log(`work result given up after a day: ${item.id}`)
      if (late || (!owed.memory && !owed.word)) delete item.owed
      save()
    } finally {
      concluding.delete(item.id)
    }
  }
  const owing = setInterval(() => { for (const item of Object.values(ledger)) void conclude(item, true) }, host.ms(OWED_RETRY_MS))
  owing.unref()
  ctx.effect(() => () => clearInterval(owing), 'kin steward owed results')

  const settle = (item: Work, session?: Session) => {
    releaseWechat(item.id)
    clearTimeout(quiet.get(item.id))
    quiet.delete(item.id)
    clearAskingFor(item.id)
    briefed.delete(item.id)
    const ending = session ? lastTurn(session) : undefined
    const teamFailed = item.team && roster(item).some((member) => member.status === 'failed') && !ending?.said.trim()
    const files = harvestFiles(item, session)
    const wasStopping = stopping.delete(item.id)
    Object.assign(item, {
      // A stopped team's lead may have ended its own last turn well before the stop.
      state: wasStopping ? 'stopped' : teamFailed ? 'failed' : ENDINGS[ending?.reason.kind ?? ''] ?? 'failed', ended: new Date().toISOString(),
      result: ending?.said.slice(0, 2000) || undefined, ...(files.length ? { files } : {}),
      owed: { memory: wasStopping ? 'aborted' : teamFailed ? 'failed' : ending?.reason.kind ?? 'unknown', word: true },
    })
    // Scratch workspaces under <dataDir>/works/<id> stay available for `kin_work_tell` follow-ups
    // and are removed only when evicted past retention in `save()`.
    save()
    void conclude(item)
  }

  // A worker that was set going and is quiet again has ended its work, however it went. A team has when its
  // lead and every teammate are quiet and stay so: a teammate's turns count as its team's.
  ctx.on('agent/status', ({ agent, status }) => {
    const item = ledger[agent.session.id]
    if (status === 'running' && item) agent.model.select({ provider: PROVIDER, model: 'task' })
    let rootId = agent.session.header.parentSession ?? ''
    try { rootId = ctx.get('subagents')?.rootOf(agent).session.id ?? rootId } catch {}
    const work = item ?? ledger[rootId]
    if (work?.state !== 'running') return
    if (!work.team) {
      if (status === 'idle' && item) settle(item, agent.session)
      return
    }
    clearTimeout(quiet.get(work.id))
    // Whatever sets a stopped team going again (a teammate's closing word reaching its lead) ends as it starts.
    if (status === 'running' && stopping.has(work.id)) return agent.cancel({ kind: 'user' })
    if (status !== 'idle') return
    quiet.set(work.id, setTimeout(() => void agentOf(work.id).then(async (lead) => {
      if (work.state !== 'running' || lead.status === 'running') return
      const busy = await ctx.get('subagents')?.waitForTreeWork(lead).catch(() => false)
      if (!busy && work.state === 'running'
        && !roster(work).some((member) => member.status === 'running' || member.status === 'provisioning')) settle(work, lead.session)
    }, (error: Error) => host.log('team work not settled: ' + error.message)), host.ms(QUIET_MS)).unref())
  })

  // A worker (or any descendant teammate) waiting for the owner's approval in DSH would wait unnoticed:
  // once it has waited a while she is told where the work was asked for, each approval once.
  ctx.on('session/event', (session, event) => {
    const item = ownerWorkOf(session)
    if (!item) return
    if (event.type === 'approval/decided') {
      const pending = asking.get(event.data.id)
      if (pending) clearTimeout(pending.timer)
      asking.delete(event.data.id)
    } else if (event.type === 'approval/asked' && item.state === 'running' && !item.told?.includes(event.data.id) && !asking.has(event.data.id)) {
      const { id, reason } = event.data
      const timer = setTimeout(() => {
        asking.delete(id)
        if (item.state !== 'running' || item.told?.includes(id)) return
        void tellHer(item, `停下来在等批准（批准编号 ${handle(id)}）：它要${use(session, event.data)}${reason ? `，缘由：${reason}` : ''}。`
          + '要小光答复它才会接着做：他可以在 DSH 里打开这个帮手的会话点同意或拒绝，也可以就在这儿说让不让；他在这儿说了，你用 kin_work_answer 带上这个批准编号替他答复。', '在等小光批准')
          .then(() => {
            if (!item.told?.includes(id)) {
              item.told = [...(item.told ?? []), id]
              save()
            }
          })
          .catch((error: Error) => host.log('waiting approval not told: ' + error.message))
      }, host.ms(APPROVAL_GRACE_MS))
      timer.unref()
      asking.set(id, { workId: item.id, timer })
    }
  })

  // DSH answers an approval only inside its `approval/request` waterfall, and withdraws its prompt only when the
  // ask's signal aborts. So a worker's (or teammate's) ask goes on to DSH's prompt as a copy under a signal of hers:
  // whichever answers first, the prompt or the owner's word to her (`answer`), settles it and withdraws the other.
  const waiting = new Map<string, {
    item: Work
    session: Session
    asked: { toolName: string; callId?: string; reason?: string }
    askedAt: number
    settle: (outcome: ApprovalOutcome) => void
  }>()
  const relayed = new WeakSet<object>()
  ctx.on('approval/request', function (req, next) {
    const item = relayed.has(req) ? undefined : ownerWorkOf(req.agent.session, req.agent)
    const asked = item?.state === 'running' && askedFor(req.agent.session, req, waiting)
    if (!item || !asked) return next()
    const withdraw = new AbortController()
    const prompt = { ...req, signal: req.signal ? AbortSignal.any([req.signal, withdraw.signal]) : withdraw.signal }
    relayed.add(prompt)
    const here = new Promise<ApprovalOutcome>((settle) => waiting.set(asked.id, {
      item, session: req.agent.session, asked, askedAt: Date.now(), settle,
    }))
    return Promise.race([ctx.waterfall(this, 'approval/request', prompt, async () => 'unavailable' as const), here]).finally(() => {
      waiting.delete(asked.id)
      withdraw.abort()
    })
  }, { prepend: true })

  const progress = (id: string) => {
    const session = live(id)?.session
    let answered = false
    for (let seq = Number(session?.seq ?? 0) - 1; session && seq >= 0; seq--) {
      const event = session.eventAt(SessionSeq(seq))
      if (event?.type === 'approval/decided') answered = true
      if (event?.type === 'approval/asked' && !answered) return '在等小光批准一个操作'
      if (event?.type === 'assistant/message') {
        const said = textOf(event.data.message.content)
        if (said) return said.slice(-160)
      }
      if (event?.type === 'tool/call') return '在用 ' + event.data.name
    }
  }

  const launch = async ({ session, label, folder, task, team, scratch, wechatQuery }: {
    session: string; label: string; folder: string; task: string; team?: boolean; scratch?: boolean; wechatQuery?: string
  }): Promise<Work> => {
    // A lead needs DSH's team tools. With the owner's own Agent Teams on, every session has them; otherwise her
    // crew preset carries them, when this DSH could load it.
    const crew = !team ? undefined : ctx.get('agentTeams') ? WORKER_PRESET
      : await ctx.get('agentPresets')?.resolve(TEAM_PRESET).then((preset) => (preset.id === TEAM_PRESET && !preset.broken ? TEAM_PRESET : undefined), () => undefined)
    const { sessionId } = await controller().create({ cwd: folder, agentPreset: crew ?? WORKER_PRESET })
    const item: Work = { id: sessionId, session, label, folder, ...(scratch ? { scratch: true } : {}), state: 'running', started: new Date().toISOString() }
    // In the ledger before its first request, so that request goes to her task lane.
    ledger[sessionId] = item
    save()
    try {
      await controller().rename({ sessionId, title: label })
      const agent = await agentOf(sessionId)
      permit(agent.session)
      const teamService = crew ? teams(agent) : undefined
      if (teamService) {
        await teamService.setEnabled(agent, true)
        item.team = true
        save()
      }
      const scratchRule = scratch
        ? '（如任务涉及读取小光桌面/文档原稿，请只读参考、绝不覆盖或删除原文件，所有改稿/报告/脚本和产物都写进当前工作区文件夹以便自动收集。）\n'
        : ''
      const wechatNote = await prepareWechat(item, wechatQuery?.trim() || label)
      if (item.state !== 'running' || stopping.has(item.id)) {
        releaseWechat(item.id)
        return item
      }
      const skillHint = skillsDir ? skillsGuide(skillsDir) + '\n' : ''
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: task + '\n\n' + (item.team ? LEAD : '') + scratchRule + skillHint + wechatNote + '（做完时用几句话说清楚做了什么、结果放在哪。）' }],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: session as SessionId },
      }))
      return item
    } catch (error) {
      releaseWechat(sessionId)
      delete ledger[sessionId]
      save()
      throw error
    }
  }

  ctx.provide('kinSteward', {
    async delegate({ session, label, task, folder, team, wechatQuery }) {
      if (!isAbsolute(folder) || !existsSync(folder) || !statSync(folder).isDirectory()) {
        throw new Error(`没有「${folder}」这个文件夹。问清楚小光要在哪个文件夹做（绝对路径）再交出去。`)
      }
      const realData = realpathSync(host.config.dataDir)
      const realFolder = realpathSync(resolve(folder))
      if (realFolder === realData || realFolder.startsWith(realData + sep) || realData.startsWith(realFolder + sep)) {
        throw new Error('这是你自己的数据目录（或包含了它），不是干活的地方。问清楚小光要在哪个文件夹做。')
      }
      return launch({ session, label, folder, task, team, wechatQuery })
    },
    async background({ session, label, task, team, wechatQuery }) {
      const folder = join(worksRoot(), randomUUID())
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      try {
        return await launch({ session, label, folder, task, team, scratch: true, wechatQuery })
      } catch (error) {
        try { rmSync(folder, { recursive: true, force: true }) } catch {}
        throw error
      }
    },
    list: () => Object.values(ledger)
      .sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.started.localeCompare(a.started))
      .map((item) => {
        if (item.state !== 'running') return item
        const crew = crewOf(item)
        return { ...item, progress: progress(item.id), ...(crew ? { crew } : {}) }
      }),
    async tell(id, text) {
      const item = ledger[id]
      if (!item) throw new Error('没有这个帮手。')
      if (item.scratch && item.folder && !existsSync(item.folder)) {
        mkdirSync(item.folder, { recursive: true, mode: 0o700 })
      }
      const agent = await agentOf(id)
      const message = (note = '') => createUserMessage({
        content: [{ type: 'text', text: text + note }], source: { kind: 'agent-message', form: 'relay', senderSessionId: item.session as SessionId },
      })
      if (agent.status === 'running') return agent.send(message(), 'next-step', true)
      // A word after a stop means carry on; a team's lead may be quiet while its work still runs.
      stopping.delete(id)
      const note = wechatTasks.has(id) ? '' : await prepareWechat(item)
      if (item.state !== 'running') {
        Object.assign(item, { state: 'running', started: new Date().toISOString() })
        delete item.ended
        save()
      }
      try { agent.followup(message(note)) } catch (error) {
        releaseWechat(id)
        throw error
      }
    },
    stop(id) {
      const item = ledger[id]
      if (item?.state !== 'running') throw new Error('这件活已经不在做了。')
      releaseWechat(id)
      const lead = live(id)
      // A team stops whole: each teammate's turn ends too, and the quiet that follows settles the work.
      if (item.team) {
        stopping.add(id)
        if (lead) void ctx.get('subagents')?.drainDescendants([lead]).catch(() => {})
        for (const member of roster(item)) if (member.role === 'teammate') live(member.id)?.cancel({ kind: 'user' })
      }
      const anyRunning = lead?.status === 'running'
        || (item.team && roster(item).some((member) => member.status === 'running' || member.status === 'provisioning'))
      if (!anyRunning) {
        // Reconcile already-dead or idle ledger entries cleanly instead of leaving them stuck running.
        stopping.add(id)
        settle(item, lead?.session)
        return
      }
      // It ends its turn; the idle that follows settles it and she is told.
      stopping.add(id)
      lead?.cancel({ kind: 'user' }, { keepInbox: true })
    },
    async answer(session, approval, allow) {
      // Only what she was told of, in this conversation, and still waiting: the owner's word was about that one.
      const open = [...waiting].filter(([id, { item }]) => item.session === session && item.state === 'running' && item.told?.includes(id))
      const others = (left: typeof open) => (left.length ? `还在等批准的：${left.map(([id, { asked, session: worker }]) => `${handle(id)}（${use(worker, asked)}）`).join('；')}。` : '')
      const found = open.find(([id]) => handle(id) === handle(approval.trim()))
      if (!found) return `没有答复：批准编号 ${approval} 已经不在等了（在 DSH 里处理过了，或者帮手停了）。` + (others(open) || '这段对话交出去的活里，眼下没有在等批准的。')
      const [id, { item, session: worker, asked, settle }] = found
      waiting.delete(id)
      settle(allow ? 'allowed-once' : 'rejected')
      return (allow ? `同意了：「${item.label}」的帮手这一次可以${use(worker, asked)}。` : `拒绝了：「${item.label}」的帮手不能${use(worker, asked)}。`)
        + others(open.filter((ask) => ask !== found))
    },
    brief(session) {
      const lines = Object.values(ledger).flatMap((item) => {
        if (item.session !== session || item.state !== 'running') return []
        const crew = crewOf(item)
        const now = [progress(item.id), crew && crewWords(crew)].filter(Boolean).join('；')
        if (!now || briefed.get(item.id) === now) return []
        briefed.set(item.id, now)
        return [`- 「${item.label}」：${now}`]
      })
      return lines.length ? '你交给帮手的活，眼下：\n' + lines.join('\n') : ''
    },
    permit,
  } satisfies Steward)

  // Work a previous run of DSH left going has no turn any more: she hears of it in the conversation
  // that asked, and decides whether to have it carry on.
  // An ending a previous run still owed her is given now as well.
  void host.ready.then(async () => {
    for (const item of Object.values(ledger)) {
      if (item.state === 'running' && live(item.id)?.status !== 'running') {
        const session = live(item.id)?.session ?? await agentOf(item.id).then((agent) => agent.session, () => undefined)
        const files = harvestFiles(item, session)
        Object.assign(item, {
          state: 'interrupted', ended: new Date().toISOString(),
          ...(files.length ? { files } : {}),
          owed: { memory: 'interrupted', word: true },
        })
        save()
      }
      await conclude(item)
    }
  }).catch((error: Error) => host.log(`steward: catching up after a restart: ${error.message}`))

  const WORK_FILE_TYPES: Record<string, string> = {
    '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.py': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8',
  }

  const workFilesView = (item: Work) => {
    const folderReal = item.folder && existsSync(item.folder)
      ? (() => { try { return realpathSync(item.folder) } catch { return undefined } })()
      : undefined
    return (item.files ?? []).flatMap((filePath) => {
      if (!isRegularFile(filePath)) return []
      let size: number | undefined
      let real = filePath
      try {
        real = realpathSync(filePath)
        size = statSync(real).size
      } catch {
        return []
      }
      const rel = folderReal && real.startsWith(folderReal + sep)
        ? relative(folderReal, real)
        : basename(real)
      return [{
        name: basename(real),
        path: rel,
        ...(size !== undefined ? { size } : {}),
        url: `/api/kin/work/file?id=${encodeURIComponent(item.id)}&file=${encodeURIComponent(rel)}`,
      }]
    })
  }

  const pendingApprovalView = (workId: string) => {
    for (const [id, entry] of waiting) {
      if (entry.item.id !== workId || entry.item.state !== 'running') continue
      return {
        id,
        question: use(entry.session, entry.asked),
        ...(entry.asked.reason ? { detail: entry.asked.reason } : {}),
        askedAt: entry.askedAt,
      }
    }
    return null
  }

  // Her page: the work she has going, output files, inline approvals, tell, stop, and hardened file serving.
  host.route('/api/kin/work', {
    GET: async () => ({
      work: ctx.kinSteward.list().slice(0, 12).map((item) => ({
        ...item,
        files: workFilesView(item),
        pendingApproval: pendingApprovalView(item.id),
      })),
    }),
  })
  host.route('/api/kin/work/stop', {
    POST: async (request) => {
      const { id } = await host.body<{ id: string }>(request)
      ctx.kinSteward.stop(id ?? '')
      return { stopping: true }
    },
  })
  host.route('/api/kin/work/tell', {
    POST: async (request) => {
      const { id, message } = await host.body<{ id: string; message: string }>(request)
      if (typeof id !== 'string' || !id.trim()) throw new BadRequestError('缺少帮手编号')
      if (typeof message !== 'string' || !message.trim()) throw new BadRequestError('写一句要捎给帮手的话')
      if (!ledger[id.trim()]) throw new BadRequestError('没有这个帮手')
      await ctx.kinSteward.tell(id.trim(), message.trim())
      return { ok: true, sent: true }
    },
  })
  host.route('/api/kin/work/answer', {
    POST: async (request) => {
      const { id, approvalId, allow } = await host.body<{ id: string; approvalId: string; allow: boolean }>(request)
      if (typeof id !== 'string' || !id.trim()) throw new BadRequestError('缺少帮手编号')
      if (typeof approvalId !== 'string' || !approvalId.trim()) throw new BadRequestError('缺少批准编号')
      if (typeof allow !== 'boolean') throw new BadRequestError('allow 需要是布尔值')
      const item = ledger[id.trim()]
      if (!item) throw new BadRequestError('没有这个帮手')
      const wantedId = approvalId.trim()
      const found = [...waiting].find(([waitId, entry]) => entry.item.id === item.id
        && entry.item.state === 'running'
        && (waitId === wantedId || handle(waitId) === handle(wantedId)))
      if (!found) throw new BadRequestError('这个批准已经不在等了')
      const [waitId, entry] = found
      waiting.delete(waitId)
      const pendingTimer = asking.get(waitId)
      if (pendingTimer) {
        clearTimeout(pendingTimer.timer)
        asking.delete(waitId)
      }
      entry.settle(allow ? 'allowed-once' : 'rejected')
      return {
        ok: true,
        answered: true,
        allow,
        message: allow
          ? `已同意「${item.label}」${use(entry.session, entry.asked)}`
          : `已拒绝「${item.label}」${use(entry.session, entry.asked)}`,
      }
    },
  })
  host.route('/api/kin/work/file', {
    GET: async (request) => {
      const params = new URL(request.url).searchParams
      const id = (params.get('id') ?? '').trim()
      const rel = (params.get('file') ?? '').trim()
      if (!id || !rel) throw new BadRequestError('缺少帮手编号或文件路径')
      const item = ledger[id]
      if (!item) throw new BadRequestError('没有这个帮手')
      let target: string | undefined
      if (item.folder && existsSync(item.folder)) {
        try {
          const base = realpathSync(item.folder)
          const candidate = realpathSync(resolve(base, rel))
          if (candidate.startsWith(base + sep)) target = candidate
        } catch {}
      }
      if (!target && item.files?.length) {
        for (const recorded of item.files) {
          if (!isRegularFile(recorded)) continue
          try {
            const real = realpathSync(recorded)
            if (basename(real) === rel || recorded === rel) {
              target = real
              break
            }
          } catch {}
        }
      }
      if (!target) throw new BadRequestError('not a work file')
      const stat = statSync(target)
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new BadRequestError('file unavailable')
      const ext = extname(target).toLowerCase()
      const headers: Record<string, string> = {
        'content-type': WORK_FILE_TYPES[ext] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
      }
      if (ext === '.html' || ext === '.htm' || ext === '.svg') {
        headers['content-security-policy'] = "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:"
      }
      return new Response(readFileSync(target), { headers })
    },
  })
}

/** A team in a few words: who is on it, how its task board stands, and what is being done. */
export function crewWords(crew: Crew): string {
  const members = crew.members.map((member) => `${member.name === 'lead' ? '队长' : member.name}${MEMBER[member.status]}`).join('、')
  const doing = crew.tasks.filter((task) => task.status === 'in_progress').slice(0, 3).map((task) => task.title.slice(0, 30) + (task.owner ? `（${task.owner}）` : ''))
  const done = crew.tasks.filter((task) => task.status === 'completed').length
  return `队里${members}` + (crew.tasks.length ? `；任务板 ${crew.tasks.length} 件、做完 ${done} 件` : '') + (doing.length ? `，在做：${doing.join('、')}` : '')
}

/** An approval as she is told it and names it back: the start of DSH's id for it. */
const handle = (id: string) => id.slice(0, 8)

/** What an approval is for: its tool, and the call's arguments as the worker wrote them. */
function use(session: Session, { toolName, callId }: { toolName: string; callId?: string }): string {
  const call = callId ? wanted(session, callId) : ''
  return `用 ${toolName}${call ? `（${call}）` : ''}`
}

/**
 * The ask DSH logged for this request just before putting it to the answerers: this turn's oldest one for the
 * same tool and call that is neither decided nor taken.
 */
function askedFor(session: Session, { toolName, callId }: { toolName: string; callId?: string }, taken: Map<string, unknown>) {
  const decided = new Set<string>()
  let asked
  for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'turn/start') break
    if (event?.type === 'approval/decided') decided.add(event.data.id)
    if (event?.type === 'approval/asked' && event.data.toolName === toolName && event.data.callId === callId
      && !decided.has(event.data.id) && !taken.has(event.data.id)) asked = event.data
  }
  return asked
}

/** What a tool call of this turn asked for, as the worker wrote it, cut short. */
function wanted(session: Session, callId: string): string {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'tool/call' && event.data.callId === callId) return event.data.arguments.slice(0, 200)
    if (event?.type === 'turn/start') break
  }
  return ''
}

/** How a session's last turn ended and what it last said. */
function lastTurn(session: Session) {
  let reason: { kind: string } | undefined
  for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (!reason && event?.type === 'turn/end') reason = event.data.reason
    if (reason && event?.type === 'assistant/message') {
      const said = textOf(event.data.message.content)
      if (said) return { reason, said }
    }
    if (reason && event?.type === 'turn/start') return { reason, said: '' }
  }
  return reason && { reason, said: '' }
}
