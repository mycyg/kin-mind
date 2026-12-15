/**
 * Her own making (PARITY 2, after core/adapters/autonomous-creator.mjs). A step of one of her plans
 * that she decided to carry out is claimed from Core (`plan-claim`), made by a DSH helper on her task
 * lane in the step's own workspace, kept leased while it runs (`plan-renew`), and its files go to
 * Core's completion review (`plan-result`), which settles the step and keeps the work and the result
 * in her memory. A step that cannot finish goes back to her plan with the reason (`plan-interrupt`).
 * A creation runs beside the owner's chat; her decision, a stop or a shutdown ends it.
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, createReadStream, mkdirSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { Host } from '../index.js'
import { runWithWechat, type Helpers } from './helpers.js'
import type { Outing } from './explore.js'
import { skillsGuide } from './skills.js'
import { DEFAULT_WORKSPACE_WATCH, normalizeWorkspaceConfig, scanWorkspaceActivity, WORKSPACE_WATCH_FILE, type WorkspaceWatchConfig } from './workspace-watch.js'

const RENEW_MS = 20_000
const RENEW_MAX_FAILURES = 3
const TIMEOUT_MS = 1_200_000
/** How often a completion review that found no free model slot is asked again, keeping the lease. */
const REVIEW_RETRIES = 15

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolveSleep) => {
    const onAbort = () => { clearTimeout(timer); resolveSleep() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolveSleep() }, ms)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectHash)
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

function sha256FileSync(filePath: string): string {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(64 * 1024)
  try {
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null)
      if (read <= 0) break
      hash.update(read === buf.length ? buf : buf.subarray(0, read))
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

export const CREATION_SCHEMA: ObjectJsonSchema = {
  type: 'object', additionalProperties: false, required: ['summary', 'artifacts', 'verification', 'remaining'],
  properties: {
    summary: { type: 'string' },
    artifacts: {
      type: 'array', items: { type: 'string' },
      description: '产物路径（相对当前工作区，必填 1 到 24 个实际写出的非空文件；不能传空数组，纯文字草图或笔记也要先写成工作区内的 .txt 或 .md 文件）',
    },
    verification: { type: 'array', items: { type: 'string' } },
    remaining: { type: 'array', items: { type: 'string' } },
  },
}

const BRIEF = '请在这个工作区里完成下面选定的创作、工作协助或计算步骤。附带的记忆背景只用来参考，别往外发消息、读渠道密钥，也别改动共同记忆、人设或权限。\n'
  + '如果小光开启了白名单工作目录（见下方 workspace_activity），你可以用 read / read_image / glob / grep 或通用 bash（如 Python 与 DSH 内置 office 技能）只读查阅她的文档、PPT、表格、PDF 或代码；但严禁修改、覆盖或删除小光原文件——所有改稿、审阅批注、竞品/文献简报、图表、脚本等交付物一律写入当前工作区。\n'
  + '如果文件夹里已有做到一半的内容，先核对已有回执接着往下做，没改过的成果直接复用，只补缺的检查步骤，不用推翻重来。本步只把眼下这件做好，后面的对外交付和对方回应留给后续步骤。\n'
  + '每次创作必须在当前工作区内写出至少 1 个非空产物文件（哪怕只是纯文字点阵、草图或推演笔记，也要存成工作区里的 .txt/.md 等文件；若步骤提到“只做文字/不写文件”，指的是不碰工作区外的文件，绝不是让 artifacts 为空）。\n'
  + '如果这件小作品是随笔、小诗、灵感卡片、手写信或有趣的创意草稿，尽量带着 Kin 自己鲜活、自然的口吻和人味去写；如果是帮小光分担工作的审阅/调研/改稿/脚本，务必扎实、结构清晰、可直接拿来用。\n'
  + '缺参考细节时可以顺手联网查证，做好后用本地工具检查一遍。完成后调用 structured_output 交回结果：产物路径写成相对工作区的路径，没解决的条件如实留在 remaining。\n'

interface Claimed {
  state: string
  run: { id: string; fence: number }
  plan: { id: string; goal: string; motivation?: string }
  step: { id: string; goal: string }
  brief: unknown
}

export function creating(host: Host, run: Helpers, skillsDir?: string): Outing {
  const { mind } = host
  // Core's own setting (mind.ts): it checks every artifact is inside it; never fall back to CWD.
  const configuredRoot = host.load<{ creation_directory?: string }>('mind-config.json', {}).creation_directory?.trim()
  const root = configuredRoot || join(host.config.dataDir, 'KIN', 'creations')
  const readWatchConfig = () => normalizeWorkspaceConfig(
    typeof host.load === 'function' ? host.load<WorkspaceWatchConfig>(WORKSPACE_WATCH_FILE, DEFAULT_WORKSPACE_WATCH) : DEFAULT_WORKSPACE_WATCH,
  )
  // This plugin's own lease name: a run a previous one left is Core's to take back (plan-recover).
  const owner = 'kin-creator-' + randomBytes(4).toString('hex')
  let current: { title: string; since: string; stop: AbortController } | null = null
  let last: ReturnType<Outing['last']> = null
  host.ctx.effect(() => () => current?.stop.abort('host-closing'), 'kin creation')

  host.heartbeat.every('creation', async () => {
    const claimed = await mind.call<Claimed>('plan-claim', { actor: 'create', owner })
    if (claimed.state !== 'claimed') return
    const { run: lease, plan, step } = claimed
    const fence = { run_id: lease.id, owner, fence: lease.fence }
    const stop = new AbortController()
    current = { title: plan.goal, since: new Date().toISOString(), stop }
    host.heartbeat.note('creation', { state: 'running' })
    let renewFailures = 0
    const renew = setInterval(() => {
      mind.call('plan-renew', fence)
        .then((answer) => {
          renewFailures = 0
          if (answer.state !== 'renewed') stop.abort('plan-changed')
        })
        .catch((error: Error) => {
          renewFailures++
          host.log(`creation: plan-renew transient failure (${renewFailures}/${RENEW_MAX_FAILURES}): ${error.message}`)
          if (renewFailures >= RENEW_MAX_FAILURES) stop.abort('lease-lost')
        })
    }, RENEW_MS)
    renew.unref()
    try {
      const workspace = join(root, digest(plan.id), digest(step.id))
      mkdirSync(workspace, { recursive: true, mode: 0o700 })
      const begun = Date.now()
      const watchCfg = readWatchConfig()
      const readOnlyRoots = watchCfg.enabled ? watchCfg.roots : []
      const workspaceActivity = readOnlyRoots.length ? scanWorkspaceActivity(watchCfg) : null
      const writableDirs = skillsDir ? [workspace, skillsDir] : [workspace]
      const skillHint = skillsDir ? `\n${skillsGuide(skillsDir)}\n` : ''
      const wechat = host.ctx.get?.('kinWechatArchive')?.pulseSnapshot()
      const made = await runWithWechat(host, run, {
        label: '创作：' + plan.goal, cwd: workspace, timeoutMs: TIMEOUT_MS, signal: stop.signal, outputSchema: CREATION_SCHEMA,
        readOnlyRoots, writableDirs, allowBash: true,
        prompt: BRIEF + skillHint + JSON.stringify({
          plan: { id: plan.id, goal: plan.goal, motivation: plan.motivation }, step, brief: claimed.brief,
          ...(workspaceActivity?.roots.length ? {
            workspace_activity: {
              roots: workspaceActivity.roots,
              recent_files: workspaceActivity.recent_files.slice(0, 12).map((f) => ({ path: f.path, rel: f.rel, mtime: f.mtime })),
            },
          } : {}),
          ...(wechat ? { wechat_events_pulse: wechat } : {}),
          host_verification_capabilities: { static_html_render: false },
        }),
        onStarted: () => void mind.call('plan-started', fence).catch((error: Error) => host.log('creation start not recorded: ' + error.message)),
      })
      const receipt = {
        executor: 'dsh-helper', model: 'kin/task', run_id: lease.id, thread_id: made.session, exit_code: made.state === 'complete' ? 0 : null,
        ...(made.wechatReads?.length ? { wechat_reads: made.wechatReads } : {}),
        workspace, elapsed_ms: Date.now() - begun,
      }
      const checked = stop.signal.aborted ? null : await inspectCreationOutputAsync(made.structured, workspace, lease.id, receipt)
      const result = stop.signal.aborted ? { state: 'interrupted', reason: String(stop.signal.reason), receipt, checkpoint: workspace }
        : checked?.ok ? checked.result
        : { state: 'failed', reason: made.state === 'complete' ? checked!.reason : 'native-run-incomplete', receipt, checkpoint: workspace }
      // Core reviews the files against the step's goal; a review with no free model slot is asked again.
      let settled = await mind.run('plan-result', { ...fence, result })
      for (let tries = 0; settled.state === 'waiting' && tries < REVIEW_RETRIES && !stop.signal.aborted; tries++) {
        await sleepWithAbort(RENEW_MS, stop.signal)
        if (stop.signal.aborted) break
        settled = await mind.run('plan-result', { ...fence, result })
      }
      if (settled.state === 'waiting') throw Object.assign(new Error('completion review unavailable'), { code: 'completion-review-unavailable' })
      last = { title: plan.goal, state: settled.state, at: new Date().toISOString(), summary: settled.result?.summary, folder: workspace }
      // A finished step is hers to think over, and a plan may go on.
      host.heartbeat.nudge()
      return { state: settled.state === 'completed' ? 'complete' : settled.state, reason: settled.result?.reason ?? undefined }
    } catch (error) {
      // A mind action's own failure code (MindError), or the one this round gave.
      const code = (error as { detail?: { code?: string } }).detail?.code ?? (error as { code?: string }).code
      const reason = typeof code === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(code) ? code : 'creation-executor-failed'
      await mind.call('plan-interrupt', { ...fence, reason }).catch(() => {})
      return { state: 'interrupted', reason }
    } finally {
      clearInterval(renew)
      current = null
    }
  }, { everyMinutes: 2 })

  return {
    current: () => (current ? { title: current.title, since: current.since } : null),
    last: () => last,
    stop: () => current?.stop.abort('owner-stop'),
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

function classifyInvalidCreation(value: unknown) {
  const raw = value as { artifacts?: unknown } | null | undefined
  if (raw && typeof raw === 'object' && Array.isArray(raw.artifacts) && raw.artifacts.length === 0) {
    return { ok: false as const, reason: 'empty-artifacts' as const }
  }
  return { ok: false as const, reason: 'invalid-result-shape' as const }
}

function validateArtifactFiles(value: unknown, workspace: string) {
  const answer = value as { summary?: unknown; artifacts?: unknown; verification?: unknown; remaining?: unknown } | undefined
  const paths = answer?.artifacts
  if (!answer || typeof answer.summary !== 'string' || !Array.isArray(paths) || !paths.length || paths.length > 24) return undefined
  const base = realpathSync(workspace)
  const seen = new Set<string>()
  let total = 0
  const files: { index: number; file: string; relative: string; bytes: number }[] = []
  for (const [index, path] of paths.entries()) {
    if (typeof path !== 'string' || isAbsolute(path)) return undefined
    let file: string
    try {
      file = realpathSync(resolve(base, path))
    } catch {
      return undefined
    }
    const size = statSync(file)
    total += size.size
    if (!file.startsWith(base + sep) || seen.has(file) || !size.isFile() || !size.size || total > 128 * 1024 * 1024) return undefined
    seen.add(file)
    files.push({ index, file, relative: relative(base, file), bytes: size.size })
  }
  return { answer: { summary: answer.summary, verification: answer.verification ?? [], remaining: answer.remaining ?? [] }, files }
}

/** Async streaming artifact verification used during live creation runs (no 128 MB sync buffer). */
export async function inspectCreationOutputAsync(value: unknown, workspace: string, runId: string, receipt: object) {
  const checked = validateArtifactFiles(value, workspace)
  if (!checked) return classifyInvalidCreation(value)
  const artifacts = await Promise.all(checked.files.map(async (entry) => ({
    artifact_id: `${runId}:artifact:${entry.index}`, path: entry.file, relative: entry.relative, bytes: entry.bytes,
    sha256: await sha256File(entry.file),
  })))
  return {
    ok: true as const,
    result: {
      state: 'produced', produced_at: new Date().toISOString(), receipt, artifacts,
      summary: checked.answer.summary, verification: checked.answer.verification, remaining: checked.answer.remaining,
    },
  }
}

/** Distinguish empty `artifacts` from other malformed creation answers so the review knows files were omitted. */
export function inspectCreationOutput(value: unknown, workspace: string, runId: string, receipt: object) {
  const checked = validateArtifactFiles(value, workspace)
  if (!checked) return classifyInvalidCreation(value)
  const artifacts = checked.files.map((entry) => ({
    artifact_id: `${runId}:artifact:${entry.index}`, path: entry.file, relative: entry.relative, bytes: entry.bytes,
    sha256: sha256FileSync(entry.file),
  }))
  return {
    ok: true as const,
    result: {
      state: 'produced', produced_at: new Date().toISOString(), receipt, artifacts,
      summary: checked.answer.summary, verification: checked.answer.verification, remaining: checked.answer.remaining,
    },
  }
}
