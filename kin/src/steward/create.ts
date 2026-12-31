/**
 * Her own making (PARITY 2, after core/adapters/autonomous-creator.mjs). A step of one of her plans
 * that she decided to carry out is claimed from Core (`plan-claim`), made by a DSH helper on her task
 * lane in the step's own workspace, kept leased while it runs (`plan-renew`), and its files go to
 * Core's completion review (`plan-result`), which settles the step and keeps the work and the result
 * in her memory. A step that cannot finish goes back to her plan with the reason (`plan-interrupt`).
 * A creation runs beside the owner's chat; her decision, a stop or a shutdown ends it.
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, copyFileSync, createReadStream, mkdirSync, openSync, readSync, realpathSync, lstatSync, readFileSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { creationRevision, isKinRef, type SensitiveFileEntry } from '../sensitive-refs.js'
import type { Orchestrator } from './orchestrator.js'
import type { CreationWorkRequest, CreationWorkResult } from './work.js'
import { canonicalPath, guardedPath, inside, readState, saveState, type ExecutionBoundary } from './workspace.js'
import type { Host } from '../index.js'
import { ownerOf } from '../contact/people.js'
import { runWithWechat, type Helpers } from './helpers.js'
import type { Outing } from './explore.js'
import { skillsGuide } from './skills.js'
import { sanitizeExploreRoots } from '../fs-picker.js'
import { DEFAULT_WORKSPACE_WATCH, normalizeWorkspaceConfig, scanWorkspaceActivity, WORKSPACE_WATCH_FILE, type WorkspaceWatchConfig } from './workspace-watch.js'

const RENEW_MS = 20_000
const RENEW_MAX_FAILURES = 3
const TIMEOUT_MS = 1_800_000
/** How often a completion review that found no free model slot is asked again, keeping the lease. */
const REVIEW_RETRIES = 15
const REVIEW_TIMEOUT_MS = Math.max(180_000, (REVIEW_RETRIES + 2) * RENEW_MS)
const REVIEW_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000]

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

export const artifactBounds = { min: 1, max: 48 } as const
const artifactSchema = {
  type: 'array', items: { type: 'string' },
  description: '产物路径（相对当前工作区，必填 1 到 48 个实际写出的非空文件；不能传空数组，纯文字草图或笔记也要先写成工作区内的 .txt 或 .md 文件；多文件交互应用、小游戏或工具可按清晰目录组织并保留明确入口如 index.html 或 README.md）',
} as const

export const CREATION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'artifacts', 'verification', 'remaining'],
  properties: {
    summary: { type: 'string' },
    artifacts: artifactSchema,
    verification: { type: 'array', items: { type: 'string' } },
    remaining: { type: 'array', items: { type: 'string' } },
  },
} satisfies ObjectJsonSchema

export const CREATION_EPHEMERAL_SCHEMA = {
  ...CREATION_SCHEMA,
  properties: {
    ...CREATION_SCHEMA.properties,
    artifacts: { ...artifactSchema, minItems: artifactBounds.min, maxItems: artifactBounds.max },
  },
}

export const briefFor = (owner: string) => '请在这个工作区里完成下面选定的创作、工作协助或计算步骤。附带的记忆背景只用来参考，别往外发消息、读渠道密钥，也别改动共同记忆、人设或权限。\n'
  + `如果${owner}开启了白名单工作目录（见下方 workspace_activity），你可以用 read / read_image / glob / grep 或通用 bash（如 Python 与 DSH 内置 office 技能）只读查阅她的文档、PPT、表格、PDF 或代码；动手前若授权了微信查询（kin_wechat_query），先按文件名或项目关键词对照聊天记录与已有记忆核清背景口径与明确不改的项。严禁修改、覆盖或删除${owner}原文件——所有改稿、审阅批注、竞品/文献简报、图表、脚本等交付物一律写入当前工作区。\n`
  + '如果文件夹里已有做到一半的内容或 WORKBENCH.md 续做手记（见 existing_workspace_files / seeded_from_steps / plan_steps），先读原稿和手记接着往下做，没改过的成果直接复用，绝不推翻重来。大一点的手作作品不必强求一次闷头做完——像真实手工台一样，按本步节奏做好当前这一段（如先搭骨架或专注打磨视觉与交互），若还有后续阶段就顺手留一份简短的 WORKBENCH.md（写明已完成的部分、审美/构思方向和下次想接着折腾的点），后面的阶段或对外交付留给后续步骤。\n'
  + '每次创作必须在当前工作区内写出至少 1 个非空产物文件（哪怕只是纯文字点阵、草图或推演笔记，也要存成工作区里的 .txt/.md 等文件；若步骤提到“只做文字/不写文件”，指的是不碰工作区外的文件，绝不是让 artifacts 为空）。\n'
  + `现在的编码、设计和工具能力足够支撑有深度、有审美品味的高完成度作品：只要这个点子让你有兴致，或者是在替${owner}做真正好用的东西（灵感可以来自记忆、梦境、闲逛、聊天或留意到的${owner}日常与工作），不必局限于单文件敷衍小样或只凑能跑的粗糙界面——放开去打磨多文件模块化交互网页/应用、带真实玩法机制/关卡/物理/Web Audio 音效/本地存档的小游戏、Canvas/WebGL/SVG 互动可视化或模拟玩具、生成艺术/音乐乐器，或是扎实顺手的 CLI/数据脚本与调研审阅工具；尤其在意视觉与交互质感（构图布局、配色氛围、字体排版、动效节奏与触感反馈），让作品带着 Kin 自己逐渐养成的审美眼光。当然，如果这一步本身就是随笔、小诗、灵感卡片、手写信、轻巧涂鸦或小玩笑，也完全欢迎保持轻快鲜活、带着自然的人味和口吻。\n`
  + '缺参考细节时可以顺手联网查证。别停在半成品原型——动手做完后务必用本地工具实际自测（如 node --check、Python/脚本测试、核心逻辑与边界情况验证、确认入口文件与资源路径齐全、排查空实现或报错），打磨好细节再交稿。完成后调用 structured_output 交回结果：产物路径写成相对工作区的路径，没解决的条件如实留在 remaining。\n'

interface Claimed {
  state: string
  lease_until?: number
  run: { id: string; fence: number; lease_until?: number }
  plan: { id: string; goal: string; motivation?: string; recipient_person_id?: string; steps?: unknown[] }
  step: { id: string; goal: string; depends_on?: string[] }
  provenance?: {
    source_ids?: string[]; inherited_source_ids?: string[]; input_source_ids?: string[]; sensitive_source_ids?: string[]
    anomalous_dependency?: boolean; anomalous_required_evidence?: boolean
    has_wechat_sensitive?: boolean; requires_erasable_storage?: boolean
  }
  brief: unknown
}
type Fence = { run_id: string; owner: string; fence: number }
interface Recovery {
  still_leased: (string | { id: string })[]
  resumable_reviews: (Fence & { plan_id?: string; step_id?: string })[]
}
const strings = z.array(z.string())
const ids = z.array(z.string().min(1))
const review = z.object({
  runId: z.string().min(1), owner: z.string().min(1), fence: z.number().int(), planId: z.string(), stepId: z.string(),
  workspace: z.string().min(1), produced_at: z.iso.datetime(), receipt: z.object({
    executor: z.enum(['kin-swarm', 'dsh-helper']), model: z.string(), thread_id: z.string(), run_id: z.string(),
    workspace: z.string(), exit_code: z.literal(0),
  }).passthrough(),
  artifacts: z.array(z.object({
    artifact_id: z.string(), path: z.string(), relative: z.string(), bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), source_ids: ids, per_artifact_provenance: z.boolean(), sensitive: z.boolean(),
  })).min(artifactBounds.min).max(artifactBounds.max),
  runtime_source_ids: ids, sensitive: z.boolean(), summary: z.string(),
  verification: z.union([strings, z.string()]), remaining: z.union([strings, z.string()]),
})
type Review = z.infer<typeof review>
const fail = (code: string): never => { throw Object.assign(Error(code), { code }) }
function conflict(error: unknown) {
  const e = error as { status?: number; code?: string; detail?: { error?: string; code?: string; kind?: string } }
  return /\b409\b|conflict|expired|replaced|fence|lease-lost/i.test(
    [e?.status, e?.code, e?.detail?.error, e?.detail?.kind, e?.detail?.code, String(error)].join(' '))
}

function keepLease(host: Host, fence: Fence, stop: AbortController, leaseUntilMs: number) {
  let failures = 0
  let renewInFlight: Promise<void> | undefined
  let deadlineTimer: NodeJS.Timeout
  let closed = false
  const check = () => {
    if (Date.now() >= leaseUntilMs - 2_000) stop.abort('lease-lost')
  }
  const schedule = () => {
    clearTimeout(deadlineTimer)
    check()
    deadlineTimer = setTimeout(() => stop.abort('lease-lost'), Math.max(0, leaseUntilMs - Date.now() - 2_000))
    deadlineTimer.unref()
  }
  schedule()
  const timer = setInterval(() => {
    check()
    if (stop.signal.aborted || renewInFlight) return
    const sent = Date.now()
    renewInFlight = host.mind.call('plan-renew', fence).then(answer => {
      if (closed) return
      check()
      if (stop.signal.aborted) return
      if (answer.state !== 'renewed') return stop.abort('plan-changed')
      failures = 0
      leaseUntilMs = answer.lease_until ? answer.lease_until * 1000 : Math.max(leaseUntilMs, sent + 90_000)
      schedule()
    }).catch(error => {
      if (closed || stop.signal.aborted) return
      if (conflict(error) || ++failures >= RENEW_MAX_FAILURES) stop.abort('lease-lost')
      else host.log(`creation: plan-renew transient failure (${failures}/${RENEW_MAX_FAILURES})`)
    }).finally(() => { renewInFlight = undefined })
  }, RENEW_MS)
  timer.unref()
  return {
    check() { check(); stop.signal.throwIfAborted() },
    close() { closed = true; clearInterval(timer); clearTimeout(deadlineTimer) },
  }
}

function pendingReviews(host: Host) {
  const path = join(host.config.dataDir, 'swarm-state', 'pending-creation-reviews.json')
  function list(): Review[] {
    const rows = readState(path, z.array(z.unknown()), [])
    const valid = rows.flatMap(row => {
      const parsed = review.safeParse(row)
      return parsed.success ? [parsed.data] : []
    })
    if (valid.length !== rows.length) {
      host.log('creation: discarded incomplete review inputs')
      saveState(path, valid)
    }
    return valid
  }
  function remove(matches: (entry: Review) => boolean) {
    const rows = list()
    const keep = rows.filter(entry => !matches(entry))
    if (rows.length !== keep.length) saveState(path, keep)
  }
  function put(entry: Review) {
    saveState(path, [...list().filter(e => e.runId !== entry.runId), review.parse(entry)])
  }
  // Core needs the manifest to fence a crashed writer, never the review prose.
  function recover(entries: Review[], workersStopped: boolean) {
    return host.mind.run<Recovery>('plan-recover', { workers_stopped: workersStopped,
      pending_review_runs: entries.map(e => ({ run_id: e.runId, plan_id: e.planId, step_id: e.stepId,
        owner: e.owner, fence: e.fence, artifacts: e.artifacts, runtime_source_ids: e.runtime_source_ids })),
    })
  }
  return { list, remove, put, recover }
}

/** Pending creation review manifests in Core's `plan-recover` wire shape (shared with Heartbeat startup recovery). */
export function pendingCreationReviewRuns(host: Host) {
  return pendingReviews(host).list().map(e => ({
    run_id: e.runId, plan_id: e.planId, step_id: e.stepId,
    owner: e.owner, fence: e.fence, artifacts: e.artifacts, runtime_source_ids: e.runtime_source_ids,
  }))
}

// Heartbeat also calls plan-recover without manifests. Fence crashed runs before
// releasing its startup gate, or that call could discard their review inputs.
// Reopening reviews waits for the full host tombstone pass in recoverReviews.
export async function recoverCreationManifests(host: Host) {
  host.sensitiveRefs.recoverCreationWrites()
  const pending = pendingReviews(host)
  const entries = pending.list()
  if (!entries.length) return
  await host.ready
  const root = creationRoot(host)
  for (const entry of entries) {
    if (legacyWorkspace(entry, root)) await verifyReview(host, entry, root, true)
  }
  const source_ids = [...new Set(entries.flatMap(e => e.runtime_source_ids))]
  if (source_ids.length) {
    const { deleted } = await host.mind.call<{ deleted: string[] }>('deleted-sources', { source_ids })
    if (deleted.length) await host.forgot(deleted)
  }
  await pending.recover(pending.list(), true)
}

function reviewInput(host: Host, entry: Review) {
  // A classic helper can also have protected inputs, without a managed workspace.
  const protectedReview = entry.sensitive || (isKinRef(entry.summary) && isKinRef(entry.verification) && isKinRef(entry.remaining))
  const resolve = (value: unknown) => {
    if (!protectedReview) return value
    const record = isKinRef(value) && host.sensitiveRefs.get(value)
    if (!record || record.sourceIds.some(id => !entry.runtime_source_ids.includes(id) || host.model.erased.has(id)))
      return fail('source-erased')
    return record.text
  }
  const lines = (value: string | string[]) => strings.parse(protectedReview ? JSON.parse(String(resolve(value))) : value)
  return { summary: z.string().parse(resolve(entry.summary)), artifacts: entry.artifacts.map(a => a.relative),
    verification: lines(entry.verification), remaining: lines(entry.remaining) }
}

function creationRoot(host: Host) {
  const configured = host.load<{ creation_directory?: string }>('mind-config.json', {}).creation_directory?.trim()
  return canonicalPath(configured || join(host.config.dataDir, 'KIN', 'creations'))
}

function creationKeys(planId: string, stepId: string) {
  return { planKey: 'p_' + Buffer.from(planId, 'utf8').toString('hex'),
    stepKey: 's_' + Buffer.from(stepId, 'utf8').toString('hex') }
}

function legacyWorkspace(entry: Review, root: string) {
  const base = entry.sensitive ? join(root, '.kin-sensitive') : root
  const parts = relative(base, entry.workspace).split(sep)
  return parts.length === 2 && parts.every(part => /^[a-f0-9]{24}$/.test(part))
}

async function verifyReview(host: Host, entry: Review, root: string, manifestOnly = false) {
  const { workspace, runId, artifacts, receipt, sensitive, planId, stepId } = entry
  const { planKey, stepKey } = creationKeys(planId, stepId)
  const expected = join(root, sensitive ? '.kin-sensitive' : '', planKey, stepKey)
  const legacy = legacyWorkspace(entry, root)
  if ((!legacy && workspace !== expected) || canonicalPath(workspace) !== workspace ||
      receipt.workspace !== workspace || receipt.run_id !== runId) return false
  const refs = host.sensitiveRefs
  if (!lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory() ||
      artifacts.some(a => a.path !== resolve(workspace, a.relative) || relative(workspace, a.path) !== a.relative ||
        !inside(a.path, workspace) || canonicalPath(a.path) !== a.path)) return false
  const revisions = artifacts.map(a => creationRevision(a.path))
  const input = { summary: '', artifacts: artifacts.map(a => a.relative) }
  const checked = await inspectCreationOutputAsync(input, workspace, runId, receipt)
  if (!checked.ok || canonicalPath(workspace) !== workspace) return false
  const dir = refs.listCreationEntries().find(d => d.dirPath === workspace)
  if (dir && ((dir.sensitive !== false) !== sensitive || (dir.root &&
    (dir.root !== root || dir.planId !== planId || dir.stepId !== stepId)))) return false
  if (!checked.result.artifacts.every((file, i) => {
    const a = artifacts[i]
    const indexed = dir && Object.hasOwn(dir.files, file.relative) ? dir.files[file.relative] : undefined
    return revisions[i] && creationRevision(file.path) === revisions[i] &&
      a.artifact_id === file.artifact_id && a.path === file.path && a.relative === file.relative &&
      a.bytes === file.bytes && a.sha256 === file.sha256 && sensitive === a.sensitive &&
      a.source_ids.every(id => entry.runtime_source_ids.includes(id)) &&
      (!indexed?.revision || indexed.revision === revisions[i]) &&
      (!sensitive || (legacy && !indexed) || (indexed && indexed.absPath === file.path &&
        indexed.sourceIds.length === a.source_ids.length && indexed.sourceIds.every(id => a.source_ids.includes(id))))
  })) return false
  if (legacy && !dir?.root) {
    refs.restoreCreation(workspace, { root, planId, stepId }, runId, sensitive, artifacts.map((a, i) => ({
      ...dir?.files[a.relative], relativePath: a.relative, absPath: a.path, revision: revisions[i], runId,
      sourceIds: a.source_ids.length ? a.source_ids : entry.runtime_source_ids,
    })))
  }
  if (!manifestOnly) reviewInput(host, entry)
  return true
}

function creationBoundary(host: Host, workspace: string, readOnlyRoots: string[], skillsDir?: string, sensitive = false): ExecutionBoundary {
  const dataDir = canonicalPath(host.config.dataDir)
  const writableRoots = [workspace]
  if (!sensitive && skillsDir) {
    const skills = canonicalPath(skillsDir)
    if (skills !== join(dataDir, 'KIN', 'skills')) fail('creation-anomalous-dependency')
    writableRoots.push(skills)
  }
  // Seatbelt's normal workspace profile cannot fence reads outside this list.
  return { dataDir, workspaceRoot: workspace, writableRoots, exemptDirs: writableRoots,
    readableRoots: [...writableRoots, ...readOnlyRoots], readOnlyRoots,
    blockedDirs: [dataDir, join(dataDir, 'swarm-state'), join(workspace, '.kin-context')],
    strictIsolation: true, writeScope: 'strict-roots-only', allowShell: false, network: false,
    allowExternalEffects: false, tainted: sensitive ? 'wechat-sensitive' : false, requireErasableStorage: sensitive }
}

function targetOwnerOf(host: Host, claimed: Claimed): string {
  const pid = claimed.plan.recipient_person_id
  if (pid) {
    const resolved = host.ctx.get('kin')?.nameOf?.(pid)?.trim()
    if (resolved) return resolved
  }
  return ownerOf(host)
}

const PROVENANCE_STRIP_KEYS = new Set([
  'source_ids', 'record_ids', 'input_source_ids', 'shown_sources',
  'evaluated_sources', 'runtime_source_ids', 'evidence_ids',
])
const BRIEF_STRIP_KEYS = new Set([...PROVENANCE_STRIP_KEYS, 'review_receipt'])
const CORE_STEP_KEYS = [
  'id', 'actor', 'goal', 'completion', 'state', 'revision',
  'not_before', 'not_after', 'waiting_reason', 'owner_status',
  'input_ids', 'depends_on', 'preconditions',
] as const
const COMPACT_DECISION_KEYS = ['id', 'action', 'reason', 'at', 'next_review_at', 'procedure_ids'] as const
const COMPACT_RECEIPT_KEYS = [
  'run_id', 'state', 'reason', 'failure_code', 'summary', 'verified', 'phase',
  'verification_gaps', 'review_gaps', 'resume_action', 'checkpoint', 'completion_review',
] as const
const COMPACT_ARTIFACT_KEYS = ['artifact_id', 'name', 'path', 'bytes', 'sha256', 'inspection'] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function stripProvenance(value: unknown, stripKeys: ReadonlySet<string> = PROVENANCE_STRIP_KEYS): unknown {
  if (Array.isArray(value)) return value.map(item => stripProvenance(item, stripKeys))
  if (!isPlainRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (stripKeys.has(k)) continue
    out[k] = stripProvenance(v, stripKeys)
  }
  return out
}

function compactJsonText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return text
  try {
    const parsed = JSON.parse(trimmed)
    if (!isPlainRecord(parsed)) return text
    return JSON.stringify(stripProvenance(parsed, BRIEF_STRIP_KEYS))
  } catch {
    return text
  }
}

function pickKeys(source: Record<string, unknown>, keys: readonly string[], stripKeys?: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) {
      out[key] = stripKeys ? stripProvenance(source[key], stripKeys) : source[key]
    }
  }
  return out
}

function compactStep(step: unknown): unknown {
  if (!isPlainRecord(step)) return step
  const out = pickKeys(step, CORE_STEP_KEYS, PROVENANCE_STRIP_KEYS)
  if (isPlainRecord(step.decision)) {
    out.decision = pickKeys(step.decision, COMPACT_DECISION_KEYS, BRIEF_STRIP_KEYS)
  }
  if (Array.isArray(step.receipts)) {
    out.receipt_count = step.receipts.length
    out.receipts = step.receipts.slice(-2).map(entry => {
      if (!isPlainRecord(entry)) return entry
      const compacted = pickKeys(entry, COMPACT_RECEIPT_KEYS, BRIEF_STRIP_KEYS)
      if (Array.isArray(entry.artifacts)) {
        compacted.artifacts = entry.artifacts.map(art =>
          isPlainRecord(art) ? pickKeys(art, COMPACT_ARTIFACT_KEYS, PROVENANCE_STRIP_KEYS) : art,
        )
      }
      return compacted
    })
  }
  return out
}

function compactBrief(brief: unknown): unknown {
  if (!isPlainRecord(brief)) return brief
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(brief)) {
    if (BRIEF_STRIP_KEYS.has(key)) continue
    if (key === 'known_evidence' && Array.isArray(value)) {
      out[key] = value.map(item => {
        if (!isPlainRecord(item)) return item
        const cleaned = stripProvenance(item, BRIEF_STRIP_KEYS) as Record<string, unknown>
        if (typeof cleaned.text === 'string') cleaned.text = compactJsonText(cleaned.text)
        return cleaned
      })
    } else if (key === 'work_history' || key === 'share_history' || key === 'previous_explorations' ||
      key === 'procedure_candidates' || key === 'recent_dialogue') {
      out[key] = stripProvenance(value, BRIEF_STRIP_KEYS)
    } else {
      out[key] = stripProvenance(value, PROVENANCE_STRIP_KEYS)
    }
  }
  return out
}

function normalizeExecutorCode(code?: string): string | undefined {
  if (typeof code !== 'string') return undefined
  const clean = code.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return /^[a-z0-9][a-z0-9-]{0,79}$/.test(clean) ? clean : undefined
}

function compactPlanSteps(claimed: Claimed) {
  const rawSteps = Array.isArray(claimed.plan.steps) ? claimed.plan.steps : []
  if (rawSteps.length <= 1) return undefined
  const currentId = claimed.step.id
  const depIds = new Set(Array.isArray(claimed.step.depends_on)
    ? claimed.step.depends_on.filter((x): x is string => typeof x === 'string')
    : [])
  return rawSteps.slice(0, 16).map(raw => {
    if (!isPlainRecord(raw)) return raw
    const id = typeof raw.id === 'string' ? raw.id : ''
    const out: Record<string, unknown> = pickKeys(raw, ['id', 'actor', 'state', 'goal', 'completion', 'depends_on'], PROVENANCE_STRIP_KEYS)
    if (id === currentId) out.current = true
    if (depIds.has(id)) out.upstream_dependency = true
    if (raw.state === 'completed' && Array.isArray(raw.receipts) && raw.receipts.length) {
      const verified = [...raw.receipts].reverse().find(r => isPlainRecord(r) && r.verified === true) ?? raw.receipts.at(-1)
      if (isPlainRecord(verified)) {
        const receiptSummary = pickKeys(verified, ['run_id', 'state', 'verified', 'summary', 'checkpoint'], BRIEF_STRIP_KEYS)
        if (Array.isArray(verified.artifacts)) {
          const arts = verified.artifacts
            .filter(a => isPlainRecord(a) && a.sensitive !== true
              && !(typeof a.path === 'string' && a.path.split(sep).includes('.kin-sensitive')))
            .slice(0, 16)
            .map(a => pickKeys(a as Record<string, unknown>, ['artifact_id', 'name', 'path', 'bytes'], PROVENANCE_STRIP_KEYS))
          if (arts.length) receiptSummary.artifacts = arts
        }
        out.latest_receipt = receiptSummary
      }
    }
    return out
  })
}

interface UpstreamStepDir {
  stepId: string
  dir: string
}

function upstreamDependencyDirs(claimed: Claimed, root: string): UpstreamStepDir[] {
  const rawSteps = Array.isArray(claimed.plan.steps) ? claimed.plan.steps : []
  const depIds = new Set(Array.isArray(claimed.step.depends_on)
    ? claimed.step.depends_on.filter((x): x is string => typeof x === 'string')
    : [])
  if (!depIds.size || !rawSteps.length) return []
  const { planKey } = creationKeys(claimed.plan.id, claimed.step.id)
  const planBase = canonicalPath(join(root, planKey))
  const found: UpstreamStepDir[] = []
  const seen = new Set<string>()
  for (const raw of rawSteps) {
    if (!isPlainRecord(raw) || raw.state !== 'completed' || typeof raw.id !== 'string' || !depIds.has(raw.id)) continue
    if (raw.actor !== undefined && raw.actor !== 'create') continue
    const stepDir = join(root, planKey, creationKeys(claimed.plan.id, raw.id).stepKey)
    const st = lstatSync(stepDir, { throwIfNoEntry: false })
    if (!st?.isDirectory() || st.isSymbolicLink()) continue
    const canon = canonicalPath(stepDir)
    if (canon !== stepDir || !inside(canon, planBase) || canon.split(sep).includes('.kin-sensitive')) continue
    if (!seen.has(canon)) {
      seen.add(canon)
      found.push({ stepId: raw.id, dir: canon })
    }
  }
  return found
}

export const MAX_CREATION_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
export const MAX_SEED_TOTAL_BYTES = MAX_CREATION_TOTAL_BYTES

export interface SeedUpstreamCollision {
  stepId: string
  original: string
  savedAs: string
}

export interface SeedUpstreamResult {
  seededSteps: string[]
  collisions: SeedUpstreamCollision[]
  skippedBytes: Array<{ stepId: string; path: string; bytes: number }>
  errors: Array<{ stepId: string; path: string; code: string }>
  createdFiles: string[]
}

export interface SeedUpstreamOptions {
  maxBytes?: number
  onError?: (message: string) => void
  copyFile?: (src: string, dest: string) => void
}

function cloneOrCopyFile(src: string, dest: string) {
  try {
    copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'EINVAL') {
      copyFileSync(src, dest)
      return
    }
    throw error
  }
}

function collisionSafePath(stepId: string, rel: string, occupied: ReadonlySet<string>): string {
  const safeId = stepId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '') || 'step'
  let candidate = join('_upstream', safeId, rel)
  for (let suffix = 2; occupied.has(candidate); suffix++) {
    candidate = join('_upstream', `${safeId}_${suffix}`, rel)
  }
  return candidate
}

function cleanupSeededFiles(workspace: string, createdFiles: readonly string[]) {
  const base = canonicalPath(workspace)
  for (const file of createdFiles) {
    try {
      if (inside(file, base)) rmSync(file, { force: true })
    } catch {}
    for (let parent = dirname(file); parent !== base && inside(parent, base); parent = dirname(parent)) {
      try {
        if (readdirSync(parent).length === 0) rmdirSync(parent)
        else break
      } catch {
        break
      }
    }
  }
}

/**
 * Copy verified non-sensitive upstream creation files onto a fresh downstream step workbench
 * using APFS CoW clones when supported, preserving colliding filenames under `_upstream/<stepId>/`
 * and surfacing copy errors cleanly without mutating completed upstream artifacts.
 */
export function seedUpstreamWorkspace(
  deps: readonly UpstreamStepDir[],
  targetWorkspace: string,
  maxFiles: number,
  opts: SeedUpstreamOptions = {},
): SeedUpstreamResult {
  const result: SeedUpstreamResult = {
    seededSteps: [],
    collisions: [],
    skippedBytes: [],
    errors: [],
    createdFiles: [],
  }
  if (!deps.length) return result
  const targetBase = canonicalPath(targetWorkspace)
  const maxBytes = opts.maxBytes ?? MAX_SEED_TOTAL_BYTES
  const copy = opts.copyFile ?? cloneOrCopyFile
  const occupied = new Set<string>(collectWorkspaceFiles(targetBase, maxFiles))
  let copiedFiles = 0
  let copiedBytes = 0
  for (const dep of deps) {
    const rels = collectWorkspaceFiles(dep.dir, maxFiles)
    let copiedAny = false
    let hadFailure = false
    for (const rel of rels) {
      if (copiedFiles >= maxFiles) break
      const src = resolve(dep.dir, rel)
      if (!inside(src, dep.dir)) continue
      try {
        const st = lstatSync(src)
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0) continue
        if (copiedBytes + st.size > maxBytes) {
          result.skippedBytes.push({ stepId: dep.stepId, path: rel, bytes: st.size })
          hadFailure = true
          continue
        }
        const targetRel = occupied.has(rel) ? collisionSafePath(dep.stepId, rel, occupied) : rel
        const dest = resolve(targetBase, targetRel)
        if (!inside(dest, targetBase)) continue
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
        copy(src, dest)
        occupied.add(targetRel)
        result.createdFiles.push(dest)
        if (targetRel !== rel) {
          result.collisions.push({ stepId: dep.stepId, original: rel, savedAs: targetRel })
        }
        copiedFiles++
        copiedBytes += st.size
        copiedAny = true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code || 'copy-failed'
        result.errors.push({ stepId: dep.stepId, path: rel, code })
        opts.onError?.(`creation: failed to seed upstream file ${dep.stepId}/${rel} (${code})`)
        hadFailure = true
      }
    }
    if (copiedAny && !hadFailure) result.seededSteps.push(dep.stepId)
  }
  return result
}

export function creationPrompt(
  claimed: Claimed,
  activity?: ReturnType<typeof scanWorkspaceActivity>,
  existingFiles: string[] = [],
  targetName?: string,
  seededFromSteps: string[] = [],
  seedCollisions: readonly SeedUpstreamCollision[] = [],
) {
  const { plan, step, brief } = claimed
  const planSteps = compactPlanSteps(claimed)
  return {
    plan: {
      id: plan.id, goal: plan.goal, motivation: plan.motivation,
      ...(plan.recipient_person_id ? { recipient_person_id: plan.recipient_person_id } : {}),
      ...(targetName ? { recipient_name: targetName } : {}),
    },
    ...(planSteps ? { plan_steps: planSteps } : {}),
    step: compactStep(step),
    brief: compactBrief(brief),
    ...(existingFiles.length ? { resuming_checkpoint: true, existing_workspace_files: existingFiles } : {}),
    ...(seededFromSteps.length ? { seeded_from_steps: seededFromSteps } : {}),
    ...(seedCollisions.length ? { upstream_seed_collisions: seedCollisions } : {}),
    ...(activity?.roots.length ? { workspace_activity: { roots: activity.roots,
      recent_files: activity.recent_files.slice(0, 12).map(({ path, rel, mtime }) => ({ path, rel, mtime })) } } : {}),
    host_verification_capabilities: { static_html_render: false },
  }
}

export const swarmBriefFor = (owner: string) => `你是这次创作与工作协助的总指挥。记忆、白名单文件和查到的资料只供参考，不要对外发送；严禁覆盖或删除${owner}任何原文件，所有产物写到当前工作区。`
  + `涉及${owner}本地文件时，如果手头有微信查询入口，先核对聊天记录与已有记忆中的背景口径和明确不改的项再落笔。`
  + '如果工作区里已有前一步带入的文件或 WORKBENCH.md 续做手记（见 existing_workspace_files / seeded_from_steps / plan_steps），先读取接着推进，绝不推翻重来；大件手作不必一口气硬熬，做完本步阶段目标后留好简洁的 WORKBENCH.md（记清进度、审美方向和下次续做点），方便断点续做。'
  + `当点子令人兴奋或要替${owner}做实用工具时，不必局限于单文件简陋小样——鼓励做出结构清晰、视觉与交互讲究（布局、配色、字体排版、动效与触感/音效反馈）的多文件交互应用、带真实机制与状态的小游戏、互动可视化/模拟或实用脚本；若只是轻巧随笔、小诗或创意小草稿，保持鲜活轻快也很自然。`
  + '用 read、work_search_files 查资料，用 write、edit 制作和核对文件；由你自己把控是否直接完成还是调用可用专家协同打磨与核验，确保逻辑完整、没有半截占位符或断裂引用。完成后调用 structured_output，填入实际写出的相对路径和核对结果。\n'

function checkWorkspace(host: Host, workspace: string) {
  if (canonicalPath(workspace) !== workspace || host.sensitiveRefs.listSensitiveCreationEntries()
    .some(d => inside(d.dirPath, workspace) || inside(workspace, d.dirPath))) fail('creation-anomalous-dependency')
  if (!lstatSync(workspace, { throwIfNoEntry: false })) return
  const scan = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (/^(?:\.kin-sensitive|\.kin-context|swarm-state|\.kin-wechat-cli\.mjs|sensitive-creation-index\.json)$/i.test(entry.name) ||
          entry.isSymbolicLink() || (entry.isFile() && lstatSync(path).nlink !== 1)) fail('creation-anomalous-dependency')
      if (entry.isDirectory()) scan(path)
    }
  }
  scan(workspace)
}

function protectedIds(host: Host, sources: Iterable<string>) {
  return [...sources].filter(id => host.sensitiveRefs.isSensitive([id]) || id.startsWith('wechat:'))
}

function beginWriting(host: Host, claimed: Claimed, root: string, workspace: string, sources: Set<string>, sensitive: boolean) {
  if (canonicalPath(workspace) !== workspace) fail('creation-anomalous-dependency')
  host.sensitiveRefs?.registerCreationDir(workspace, [...sources], claimed.run.id, {
    sensitive, sensitiveSourceIds: protectedIds(host, sources), begin: true,
    location: { root, planId: claimed.plan.id, stepId: claimed.step.id },
  })
}

function observedSources(host: Host, answer: unknown) {
  const value = (answer as { value?: unknown })?.value ?? answer
  const read = value as { sourceIds?: unknown; source_ids?: unknown }
  const reported = ids.safeParse(read?.sourceIds ?? read?.source_ids)
  return [...(reported.success ? reported.data : []), ...host.sensitiveRefs.sourceIdsIn(answer)]
}

function addObserved(host: Host, workspace: string, sources: Set<string>, observed: string[]) {
  const added = observed.filter(id => !sources.has(id))
  if (!added.length) return
  added.forEach(id => sources.add(id))
  if (added.some(id => host.model.erased.has(id))) fail('source-erased')
  host.sensitiveRefs.appendCreationDirSources(workspace, added, { sensitiveSourceIds: protectedIds(host, added) })
}

async function runSwarm(host: Host, run: Helpers, orch: Orchestrator, claimed: Claimed, root: string,
  activity: ReturnType<typeof scanWorkspaceActivity>, sources: Set<string>, signal: AbortSignal,
  onStarted: () => void, skillsDir?: string, seededFromSteps: string[] = [],
  seedCollisions: readonly SeedUpstreamCollision[] = []) {
  const runId = claimed.run.id
  const { planKey, stepKey } = creationKeys(claimed.plan.id, claimed.step.id)
  const ordinary = join(root, planKey, stepKey)
  const managed = join(root, '.kin-sensitive', planKey, stepKey)
  const refs = host.sensitiveRefs
  const provenance = claimed.provenance
  const config = orch.config()
  const snapshot = orch.masterRouteSnapshot()
  const model = snapshot ? orch.ensureMasterRouteRegistered(snapshot) : 'task'
  const specialists: string[] = []
  const gates: { verdict: string }[] = []
  const limit = Math.min(16, config.maxBackendLaunchesPerWork)
  const timeoutMs = Math.min(3600, config.workTotalBudgetSec) * 1000
  const budget = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const archive = host.ctx.get?.('kinWechatArchive')
  const canQuery = archive?.isEnabled()
  const existingOrdinary = collectWorkspaceFiles(ordinary, artifactBounds.max)
  const targetName = targetOwnerOf(host, claimed)
  const data = JSON.stringify(creationPrompt(claimed, activity, existingOrdinary, targetName, seededFromSteps, seedCollisions))
  if (canonicalPath(managed) !== managed) fail('creation-anomalous-dependency')
  const dir = refs.listSensitiveCreationEntries().find(d => d.dirPath === managed)
  const prior = dir?.dirSourceIds ?? []
  if (prior.some(id => host.model.erased.has(id))) fail('source-erased')
  if (lstatSync(managed, { throwIfNoEntry: false })) {
    for (const name of readdirSync(managed)) {
      const file = dir?.files[name]
      const st = lstatSync(join(managed, name))
      if (!file || !st.isFile() || st.nlink !== 1 || file.sourceIds.some(id => !prior.includes(id)) ||
          (file.revision && creationRevision(file.absPath) !== file.revision))
        fail('creation-anomalous-dependency')
    }
  }
  const sensitive = provenance?.has_wechat_sensitive || provenance?.requires_erasable_storage ||
    provenance?.sensitive_source_ids?.length || prior.length || refs.isSensitive([...sources]) ||
    [...sources].some(id => id.startsWith('wechat:'))
  if ([...sources].some(id => host.model.erased.has(id))) fail('source-erased')
  const result = (workspace: string, session: string, structured: unknown, complete: boolean,
    files?: SensitiveFileEntry[], failureCode?: string) => ({
    workspace, structured, files, complete, failureCode, receipt: {
      executor: 'kin-swarm', thread_id: session, configured_route: host.load<{ creation_model?: string }>('mind-config.json', {}).creation_model ?? 'kin/task',
      model: snapshot?.model ?? model, specialists_used: specialists, gate_receipts: gates, swarm: { specialists, gates },
    },
  })
  let query: string | undefined
  let observedContext: string | undefined
  const progress: string[] = []
  const roots = sanitizeExploreRoots(activity?.roots ?? [], host.config.dataDir)
  let launches = 0
  if (!sensitive) {
    checkWorkspace(host, ordinary)
    orch.runner.assertIdle(ordinary)
    mkdirSync(ordinary, { recursive: true, mode: 0o700 })
    const boundary = creationBoundary(host, ordinary, roots, skillsDir)
    const switcher = new AbortController()
    const active = AbortSignal.any([budget, switcher.signal])
    const switchToWechat = (term: string, observed: string[] = []) => {
      observed.forEach(id => sources.add(id))
      if (active.aborted) return
      query = term
      Object.assign(boundary, { tainted: 'wechat-sensitive', requireErasableStorage: true,
        writableRoots: [], readableRoots: [], exemptDirs: [] })
      switcher.abort('creation-lease-aborted')
    }
    const internal = config.specialists.filter(p => p.enabled && p.backend === 'dsh-route')
    const allowedTools = ['read', 'read_image', 'write', 'edit', 'work_search_files', 'structured_output',
      ...(internal.length ? ['creation_specialist'] : []), ...(canQuery ? ['work_read_wechat_context'] : [])]
    let roomId: string | undefined
    try {
      launches++
      const made = await run({
        label: '创作：' + claimed.plan.goal, cwd: ordinary, signal: active, timeoutMs, onStarted,
        outputSchema: CREATION_SCHEMA, artifactBounds, swarmBoundary: boundary, agentPreset: 'kin-swarm-master', model, allowedTools,
        readOnlyRoots: roots, writableDirs: boundary.writableRoots, requestWechat: switchToWechat,
        prompt: [swarmBriefFor(targetName), config.orchestrationPrinciple, skillsDir && skillsGuide(skillsDir),
          internal.length && '可用 creation_specialist 请内部专家核对：' + internal.map(p => p.id + ' ' + p.strengths).join('、'),
          canQuery && `如需对照${ownerOf(host)}微信里的讨论背景、拍板口径或文件线索，请调用 work_read_wechat_context，随后会自动切到可撤回环境继续。`, data].filter(Boolean).join('\n'),
        async specialist(id, task, toolSignal, session) {
          active.throwIfAborted()
          if (!internal.some(p => p.id === id) || task.includes('@kin-ref:')) return 'creation-cli-read-isolation-required'
          if (launches >= limit) return 'budget-exhausted'
          launches++
          roomId = session
          const reply = await orch.runSpecialistTool({
            workId: session, generation: 1, room: orch.createRoom(session, 1), boundary,
            signal: AbortSignal.any([active, toolSignal]), isCurrent: () => !active.aborted, sourceIds: () => [],
          }, { specialistId: id, prompt: task, write: false })
          active.throwIfAborted()
          if (reply.health === 'completed' && /^[a-zA-Z0-9_./@:#+-]+$/.test(id)) specialists.push(id)
          return reply.response ?? reply.health
        },
        onToolResult(exec, answer) {
          const value = (answer as { value?: unknown })?.value ?? answer
          if ((answer as { isError?: boolean })?.isError) return
          const observed = observedSources(host, answer)
          if (exec.name === 'work_read_wechat_context' || refs.isSensitive(observed) || observed.some(id => id.startsWith('wechat:'))) {
            switchToWechat(String((exec.arguments as { query?: string })?.query ?? ''), observed)
            if (observed.length) observedContext = JSON.stringify(value)
            return
          }
          addObserved(host, ordinary, sources, observed)
          if (!active.aborted && ['write', 'edit'].includes(exec.name)) {
            const path = (exec.arguments as { file_path?: string })?.file_path
            if (path && inside(resolve(ordinary, path), ordinary)) progress.push(path)
          }
        },
      })
      budget.throwIfAborted()
      if (!switcher.signal.aborted) return result(ordinary, made.session, made.structured, made.state === 'complete', undefined,
        made.state !== 'complete' && made.diagnostic === 'structured-output-missing' ? made.diagnostic : undefined)
    } catch (error) {
      if (!switcher.signal.aborted || budget.aborted || (error as Error)?.message === 'helper-drain-failed') throw error
    } finally {
      if (roomId) orch.clearWork(roomId)
    }
    // Helper disposal drains its calls. No WeChat query can reach the persisted session.
    orch.runner.assertIdle(ordinary)
  }
  budget.throwIfAborted()
  if (launches >= limit) fail('budget-exhausted')
  const boundary = creationBoundary(host, managed, roots, undefined, true)
  if (!sources.size && prior.length) prior.forEach(id => sources.add(id))
  const readWechat = async (term: string, abort: AbortSignal) => {
    abort.throwIfAborted()
    if (!archive?.isEnabled()) return fail('unsupported')
    const { source_ids, observations: _, ...answer } = await archive.query({ op: 'search', query: term,
      record_observation: true, run_id: runId })
    abort.throwIfAborted()
    const observed = ids.min(1).parse(source_ids)
    for (const id of observed) {
      if (host.model.erased.has(id)) fail('source-erased')
      sources.add(id)
    }
    refs.appendCreationDirSources(managed, observed)
    return { text: JSON.stringify(answer), sourceIds: observed }
  }
  const release = await orch.slots.acquire('kin-ephemeral', runId, budget)
  let writing = false
  try {
    budget.throwIfAborted()
    beginWriting(host, claimed, root, managed, sources, true)
    writing = true
    onStarted()
    let prompt = swarmBriefFor(targetName) + data
    if (query !== undefined) {
      // Carry only authorised drafts into the in-memory turn. Never write private data back to them.
      const draft = creationBoundary(host, ordinary, [], undefined)
      for (const path of new Set(progress)) {
        if (path) prompt += '\n' + JSON.stringify({ path, draft: readFileSync(guardedPath(draft, path), 'utf8') })
      }
      if (observedContext || query) prompt += '\n微信参考资料：' + (observedContext ?? (await readWechat(query, budget)).text)
    }
    if (!sources.size && !canQuery) fail('creation-anomalous-dependency')
    const made = await orch.ephemeral.run({ runId, workId: runId, signal: budget, model, prompt,
      boundary, sourceIds: [...sources], sensitiveSourceIds: protectedIds(host, sources),
      onSources: observed => observed.forEach(id => sources.add(id)),
      creation: { directory: root, planKey, stepKey, schema: CREATION_EPHEMERAL_SCHEMA },
      readWechat: canQuery ? readWechat : undefined })
    budget.throwIfAborted()
    made.sourceIds.forEach(id => sources.add(id))
    return result(managed, made.thread_id, made.structured, true, made.files)
  } finally {
    release()
    if (writing) refs.finishCreation(managed, runId)
  }
}

export const liveSwarmCreationBriefFor = (owner: string) =>
  `你是这次自主创作的总导演 Kin，请完成下面选定的自主创作、工作协助或计算步骤。附带的记忆背景与白名单工作目录只供参考，不要往外发消息，也严禁修改、覆盖或删除${owner}任何原文件——所有产物一律写入当前工作区。\n`
  + '如果工作区里已有上次未做完的产物、前一步带入的文件或 WORKBENCH.md 续做手记（见 existing_workspace_files / seeded_from_steps / plan_steps），先读取核对已有进度和手记，直接在原稿上接着完成、打磨审美或补齐功能，不要推翻重做，也别无故另建子目录复制一整套；大件手作不必一次闷头做完，若本步属于分阶段推进（例如先搭好骨架或打磨某一轮），收尾时顺手更新简洁的 WORKBENCH.md（记清现状、视觉/声音品味方向与下次续做点），方便之后随时断点续做。\n'
  + `本次创作必须在当前工作区内写出至少 1 个非空产物文件（哪怕只是随笔、小诗、草图或推演笔记，也要存成工作区里的 .md / .txt 等文件）。按分工拿手活来：纯文字随笔、小诗、灵感卡片、手写信或创意草稿由 Kin 用自己鲜活自然的口吻亲笔来写；网页、3D 卡片、交互小玩具、完整交互应用/小游戏、代码脚本、生图或重度审阅调研，请果断按特长点将派给对口专家（不涉生图的纯前端/3D 卡片与交互创意优先派给 Claude，生图/严谨脚本/数据分析交 Codex，长文梳理与检索交 DeepSeek/DSH），你负责定基调、写清楚审美与功能验收标准、检查把关并收尾；如果是帮${owner}分担工作的审阅/调研/改稿/脚本，务必扎实、结构清晰、可直接拿来用。\n`
  + `发挥现在更强的多专家协作与工程设计能力：当这个灵感让你真正起劲，或是在替${owner}做实用/惊喜的作品时（灵感不拘出处，可以来自闲逛、记忆、梦境、聊天或留意到的${owner}日常与工作），别停在单招敷衍的简陋小样或只求能跑的粗糙界面——放开去打磨兼具审美品味与可玩性的作品：讲究构图布局、配色氛围、字体排版、动效手感、触感反馈与声音层次，把多文件模块化交互网页应用、有真实机制/关卡/物理/Web Audio 音效/键盘触控与本地存档的小游戏、Canvas/WebGL/SVG 互动可视化与模拟玩具、生成艺术或音乐乐器，以及真正顺手的 CLI/数据/多视图小工具做出彩（留好清晰入口如 index.html 或 README.md）；当然，如果这一步原本就想轻巧玩个小段子、小涂鸦或随笔卡片，保持轻松灵动同样欢迎。\n`
  + '收尾前务必做真实验收：检查本步目标对应的核心玩法/交互与视觉细节是否完整连贯（不留占位 TODO 或空壳按钮）、资源引用是否有效，并尽可能用轻量命令（如 node --check、单元测试或 Python 校验脚本）跑通冒烟验证；发现粗糙或 bug 就打回去让专家改到位。如果是自娱小玩具、娱乐手作、纯前端或 3D 卡片类小样，专家做完后你亲自检查、跑通基本校验觉得好看好玩就可以直接收尾，不必再拉 Codex 做正式复核；只有严肃代码改动、重要交付或拿不准的复杂工程才走 work_run_gate。若调用 work_run_gate，buildCommand 仅用轻量脚本/命令（如 node、python3），不要在受限沙箱里拉起桌面浏览器进程。收尾时简要写明完成了什么、入口与产物文件在工作区里的相对路径，以及已核对或留待下次续做的事项。\n'

const IGNORED_WORKSPACE_DIRS = new Set(['node_modules', '__pycache__', 'venv', 'swarm-state'])
const IGNORED_WORKSPACE_FILE_RE = /^(?:sensitive-creation-index\.json|\.DS_Store)$/i
const IGNORED_WORKSPACE_EXT_RE = /\.(?:pyc|pyo)$/i

export function collectWorkspaceFiles(workspace: string, maxFiles: number): string[] {
  if (!lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) return []
  const base = realpathSync(workspace)
  const found: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }]
  while (queue.length && found.length < maxFiles) {
    const { dir, depth } = queue.shift()!
    if (depth > 6) continue
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    const files: string[] = []
    const subdirs: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!IGNORED_WORKSPACE_DIRS.has(entry.name)) subdirs.push(join(dir, entry.name))
      } else if (entry.isFile()) {
        if (IGNORED_WORKSPACE_FILE_RE.test(entry.name) || IGNORED_WORKSPACE_EXT_RE.test(entry.name)) continue
        const full = join(dir, entry.name)
        try {
          const st = lstatSync(full)
          if (st.isFile() && st.nlink === 1 && st.size > 0) files.push(relative(base, realpathSync(full)))
        } catch {}
      }
    }
    if (depth === 0) {
      const rank = (name: string) => /^(?:WORKBENCH\.md|index\.html?|README\.md)$/i.test(name) ? 0 : 1
      files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    }
    for (const rel of files) {
      if (found.length >= maxFiles) break
      found.push(rel)
    }
    if (depth < 6) {
      for (const sub of subdirs) queue.push({ dir: sub, depth: depth + 1 })
    }
  }
  return found
}

function buildLiveSwarmStructured(resultText: string | undefined, fallbackGoal: string, files: string[], gateVerdict?: string) {
  const trimmed = resultText?.trim() ?? ''
  const fenced = /```json\s*([\s\S]*?)```/i.exec(trimmed)?.[1] ?? (trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed : undefined)
  if (fenced) {
    try {
      const parsed = JSON.parse(fenced) as { summary?: unknown; artifacts?: unknown; verification?: unknown; remaining?: unknown }
      if (parsed && typeof parsed === 'object' && typeof parsed.summary === 'string' && parsed.summary.trim()) {
        const listed = Array.isArray(parsed.artifacts)
          ? parsed.artifacts.filter((p): p is string => typeof p === 'string' && files.includes(p))
          : []
        return {
          summary: parsed.summary.trim(),
          artifacts: (listed.length ? listed : files).slice(0, artifactBounds.max),
          verification: Array.isArray(parsed.verification) ? parsed.verification.map(String) : (gateVerdict === 'passed' ? ['已通过蜂群独立核验'] : []),
          remaining: Array.isArray(parsed.remaining) ? parsed.remaining.map(String) : [],
        }
      }
    } catch {}
  }
  return {
    summary: trimmed.slice(0, 2400) || `已完成自主创作：${fallbackGoal}`,
    artifacts: files.slice(0, artifactBounds.max),
    verification: gateVerdict === 'passed' ? ['已通过蜂群独立核验'] : ['已完成工作区产物核对'],
    remaining: [],
  }
}

export function creating(host: Host, run: Helpers, skillsDir?: string, orchestrator?: Orchestrator,
  runCreation?: (req: CreationWorkRequest) => Promise<CreationWorkResult>) {
  const { mind } = host
  const settings = () => host.load<{ creation_directory?: string; companion?: { shared_session?: boolean } }>('mind-config.json', {})
  const root = creationRoot(host)
  const owner = 'kin-creator-' + randomBytes(4).toString('hex')
  const pending = pendingReviews(host)
  host.setPendingReviewRuns?.(() => pendingCreationReviewRuns(host))
  const reviewBackoff = new Map<string, { attempts: number; nextAt: number }>()
  let current: { runId: string; title: string; since: string; stop: AbortController; sources: Set<string>; done: Promise<void> } | null = null
  let last: ReturnType<Outing['last']> = null
  let lastSources = new Set<string>()
  let closed = false
  host.ctx.effect(() => () => { closed = true; current?.stop.abort('host-closing') }, 'kin creation')
  host.onForgot?.(async erasedIds => {
    const hit = (sources: Set<string>) => erasedIds.some(id => sources.has(id))
    const active = current
    const affected = active && hit(active.sources)
    if (affected) {
      active.title = ''
      active.stop.abort('source-erased')
    }
    if (hit(lastSources)) { last = null; lastSources.clear() }
    pending.remove(e => hit(new Set([...e.runtime_source_ids, ...e.artifacts.flatMap(a => a.source_ids)])))
    if (affected) await active.done
    if (host.sensitiveRefs.listCreationEntries().some(d => d.pending && hit(new Set(d.pending.sourceIds))))
      throw Error('创作写入尚未结束，待清理')
  })

  async function execute(fence: Fence, until: number, title: string, sources: Set<string>,
    make: (signal: AbortSignal, check: () => void) => Promise<{ entry?: Review; failed?: object; workspace: string }>,
    resume = false, timeoutMs = TIMEOUT_MS) {
    const stop = new AbortController()
    const { signal } = stop
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    current = { runId: fence.run_id, title, since: new Date().toISOString(), stop, sources, done }
    const lease = keepLease(host, fence, stop, until)
    let timeout = setTimeout(() => stop.abort('creation-lease-aborted'), timeoutMs)
    timeout.unref()
    const drop = () => pending.remove(e => e.runId === fence.run_id)
    let intent: Review | undefined
    let reviewing = false
    let settledFinal = false
    let interruption: Promise<unknown> | undefined
    const interrupt = (reason: string) => {
      const resumeLater = reason === 'completion-review-unavailable' && intent
      return interruption ??= mind.call('plan-interrupt', { ...fence, reason, runtime_source_ids: [...sources],
        ...(resumeLater ? { resumable_review: true, artifacts: resumeLater.artifacts } : {}) })
        .catch(error => {
          if (!/execution-outcome-final/i.test(String(error))) host.log('creation interrupt: ' + String(error))
        })
    }
    signal.addEventListener('abort', () => {
      if (reviewing && !settledFinal) void interrupt(String(signal.reason))
    }, { once: true })
    try {
      if (closed) stop.abort('host-closing')
      lease.check()
      host.heartbeat.note('creation', { state: 'running' })
      const { entry, failed, workspace } = await make(signal, lease.check)
      lease.check()
      clearTimeout(timeout)
      if (entry) {
        pending.put(entry)
        intent = entry
        timeout = setTimeout(() => stop.abort('completion-review-unavailable'), REVIEW_TIMEOUT_MS)
      } else {
        timeout = setTimeout(() => stop.abort('creation-lease-aborted'), REVIEW_TIMEOUT_MS)
      }
      timeout.unref()
      for (let attempt = 0; ; attempt++) {
        lease.check()
        let result = failed
        if (entry) {
          const { receipt, artifacts, runtime_source_ids, sensitive, produced_at } = entry
          result = { ...reviewInput(host, entry), state: 'produced', receipt, artifacts, runtime_source_ids, sensitive, produced_at }
        }
        reviewing = true
        const settled = await mind.run('plan-result', { ...fence, ...(resume ? { resume_review: true } : {}), result }, undefined, signal)
        signal.throwIfAborted()
        if (settled.state === 'waiting') {
          if (attempt >= REVIEW_RETRIES) fail('completion-review-unavailable')
          await sleepWithAbort(RENEW_MS, signal)
          continue
        }
        settledFinal = true
        if (settled.result?.resume_action !== 'review-existing-artifacts') drop()
        last = { title, state: settled.state, at: new Date().toISOString(), summary: settled.result?.summary, folder: workspace }
        lastSources = new Set([...sources, ...(settled.result?.source_ids ?? [])])
        host.heartbeat.nudge()
        return { state: settled.state === 'completed' ? 'complete' : settled.state, reason: settled.result?.reason ?? undefined }
      }
    } catch (error) {
      const e = error as { detail?: { code?: string }; code?: string }
      const code = signal.aborted ? signal.reason : e?.detail?.code ?? e?.code
      const reason = typeof code === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(code) ? code : 'creation-executor-failed'
      // A lost response can mean Core already committed. Reconcile it before another claim.
      if (intent && reviewing && !signal.aborted && !conflict(error) && reason !== 'completion-review-unavailable')
        return { state: 'waiting', reason: 'completion-review-unavailable' }
      if (reason !== 'completion-review-unavailable') drop()
      await interrupt(reason)
      return { state: 'interrupted', reason }
    } finally {
      lease.close()
      clearTimeout(timeout)
      current = null
      finish()
    }
  }

  async function recoverReviews() {
    await host.ready
    await host.swarmRecoveryReady?.()
    if (current || closed) return true
    const entries = pending.list()
    const liveIds = new Set(entries.map(e => e.runId))
    for (const runId of reviewBackoff.keys()) {
      if (!liveIds.has(runId)) reviewBackoff.delete(runId)
    }
    if (!entries.length) return false
    const sharedSession = Boolean(settings().companion?.shared_session)
    // P1-10: Filter runnable entries per-record so a legacy kin-swarm review under shared_session never blocks Classic reviews/claims.
    const activeEntries = entries.filter(e => !(sharedSession && e.receipt.executor === 'kin-swarm'))
    if (!activeEntries.length) return false
    let answer: Recovery
    try {
      answer = await pending.recover(activeEntries, false)
    } catch (error) {
      host.log('creation review recover deferred: ' + String(error))
      return false
    }
    const held = new Set(answer.still_leased.map(item => typeof item === 'string' ? item : item.id))
    let ranReview = false
    for (const entry of pending.list()) {
      if (sharedSession && entry.receipt.executor === 'kin-swarm') continue
      if (held.has(entry.runId)) continue
      const token = answer.resumable_reviews.find(a => a.run_id === entry.runId)
      const drop = () => { pending.remove(e => e.runId === entry.runId); reviewBackoff.delete(entry.runId) }
      if (!token || (token.plan_id && token.plan_id !== entry.planId) || (token.step_id && token.step_id !== entry.stepId)) {
        drop()
        continue
      }
      const retry = reviewBackoff.get(entry.runId)
      if (retry && retry.nextAt > Date.now()) continue
      const fence = { run_id: entry.runId, owner: token.owner, fence: token.fence }
      const sources = new Set(entry.runtime_source_ids)
      if ([...sources].some(id => host.model.erased.has(id))) { drop(); continue }
      if (sources.size) {
        const { deleted } = await mind.call<{ deleted: string[] }>('deleted-sources', { source_ids: [...sources] })
        if (deleted.length) { await host.forgot(deleted); drop(); continue }
      }
      let valid = false
      try { valid = await verifyReview(host, entry, root) }
      catch { host.log('creation: original review inputs unavailable') }
      if (!valid) { drop(); continue }
      if (closed || !pending.list().some(e => e.runId === entry.runId)) continue
      ranReview = true
      await execute(fence, Date.now() + 120_000, '创作评审', sources, async () => ({
        workspace: entry.workspace, entry: { ...entry, owner: token.owner, fence: token.fence },
      }), true)
      if (pending.list().some(e => e.runId === entry.runId)) {
        const attempts = (reviewBackoff.get(entry.runId)?.attempts ?? 0) + 1
        const waitMs = REVIEW_BACKOFF_MS[Math.min(attempts - 1, REVIEW_BACKOFF_MS.length - 1)]
        reviewBackoff.set(entry.runId, { attempts, nextAt: Date.now() + waitMs })
        host.log(`creation review retry deferred (${entry.runId}, attempt ${attempts}, wait ${Math.round(waitMs / 60_000)}m)`)
      } else {
        reviewBackoff.delete(entry.runId)
      }
    }
    return held.size > 0 || ranReview
  }

  let recovering: Promise<boolean> | undefined
  function resumePendingCreationReviews() {
    return recovering ??= recoverReviews().finally(() => { recovering = undefined })
  }
  if (orchestrator) void resumePendingCreationReviews().catch(error => host.log('creation recovery: ' + String(error)))

  host.heartbeat.every('creation', async () => {
    if (await resumePendingCreationReviews() || closed) return
    const config = orchestrator?.config()
    const swarm = config?.swarmEnabled && config.applyToCreation ? orchestrator : undefined
    if (swarm && settings().companion?.shared_session) return { state: 'unsupported', reason: 'shared-session' }
    const sent = Date.now()
    const claimed = await mind.call<Claimed>('plan-claim', { actor: 'create', owner })
    if (claimed.state !== 'claimed') return
    const { run: lease, plan, step, provenance } = claimed
    const fence = { run_id: lease.id, owner, fence: lease.fence }
    const until = claimed.lease_until ?? lease.lease_until
    const sources = new Set<string>()
    const runTimeoutMs = swarm ? Math.max(TIMEOUT_MS, Math.min(3600, swarm.config().workTotalBudgetSec) * 1000) : TIMEOUT_MS
    return execute(fence, until == null ? sent + 90_000 : until * 1000, plan.goal, sources, async (signal, check) => {
      if (provenance?.anomalous_dependency || provenance?.anomalous_required_evidence ||
          (swarm && provenance !== undefined && (!provenance || typeof provenance !== 'object' || Array.isArray(provenance))))
        fail('creation-anomalous-dependency')
      for (const list of [provenance?.source_ids, provenance?.input_source_ids, provenance?.inherited_source_ids, provenance?.sensitive_source_ids]) {
        if (list === undefined) continue
        if (!ids.safeParse(list).success) fail('creation-anomalous-dependency')
        list.forEach(id => sources.add(id))
      }
      host.sensitiveRefs?.track(provenance?.sensitive_source_ids ?? [])
      const begun = Date.now()
      const watch = normalizeWorkspaceConfig(host.load<WorkspaceWatchConfig>(WORKSPACE_WATCH_FILE, DEFAULT_WORKSPACE_WATCH))
      watch.roots = sanitizeExploreRoots(watch.roots, host.config.dataDir)
      const activity = scanWorkspaceActivity(watch, { blockedDirs: [canonicalPath(host.config.dataDir)] })
      let started = false
      const onStarted = () => {
        if (started || signal.aborted) return
        started = true
        void mind.call('plan-started', fence).catch(error => host.log('creation start not recorded: ' + String(error)))
      }
      const { planKey: resumePlanKey, stepKey: resumeStepKey } = creationKeys(plan.id, step.id)
      const resumeWorkspace = join(root, resumePlanKey, resumeStepKey)
      let existingFiles = collectWorkspaceFiles(resumeWorkspace, artifactBounds.max)
      const targetName = targetOwnerOf(host, claimed)
      const refs = host.sensitiveRefs
      const includeRefs = (value: unknown) => {
        if (!refs) return
        if (typeof value === 'string') {
          if (!value.includes('@kin-ref:')) return
          const resolved = refs.resolveText(value)
          if (resolved.hadErased) fail('creation-anomalous-dependency')
          resolved.hydratedSourceIds.forEach(id => sources.add(id))
          return
        }
        if (Array.isArray(value)) {
          for (const item of value) includeRefs(item)
          return
        }
        if (value && typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) {
            includeRefs(k)
            includeRefs(v)
          }
        }
      }
      // Register every @kin-ref in the raw claim BEFORE compaction so derived erasure is never weakened.
      includeRefs({ plan: claimed.plan, step: claimed.step, brief: claimed.brief })
      const checkLive = () => {
        check()
        if (refs?.isErased([...sources]) || [...sources].some(id => host.model.erased.has(id))) fail('source-erased')
      }
      checkLive()
      const managedResumeWorkspace = join(root, '.kin-sensitive', resumePlanKey, resumeStepKey)
      const hasPriorSensitiveWorkspace = Boolean(
        refs?.listSensitiveCreationEntries?.().some(d => d.dirPath === managedResumeWorkspace) ||
        lstatSync(managedResumeWorkspace, { throwIfNoEntry: false }),
      )
      const isSensitiveClaim = Boolean(
        hasPriorSensitiveWorkspace ||
        provenance?.has_wechat_sensitive || provenance?.requires_erasable_storage || provenance?.sensitive_source_ids?.length ||
        refs?.isSensitive([...sources]) || [...sources].some(id => id.startsWith('wechat:')),
      )
      const depStepDirs = isSensitiveClaim ? [] : upstreamDependencyDirs(claimed, root)
      let seededFromSteps: string[] = []
      let seedCollisions: SeedUpstreamCollision[] = []
      if (!isSensitiveClaim && existingFiles.length === 0 && depStepDirs.length > 0) {
        if (canonicalPath(resumeWorkspace) !== resumeWorkspace) fail('creation-anomalous-dependency')
        if (refs) checkWorkspace(host, resumeWorkspace)
        swarm?.runner.assertIdle(resumeWorkspace)
        mkdirSync(resumeWorkspace, { recursive: true, mode: 0o700 })
        // Track seeded files inside the same beginWriting/finishCreation lifecycle so unchanged
        // inherited files are registered in sensitiveRefs and purged on upstream source deletion.
        beginWriting(host, claimed, root, resumeWorkspace, sources, false)
        let seedResult: SeedUpstreamResult
        try {
          seedResult = seedUpstreamWorkspace(depStepDirs, resumeWorkspace, artifactBounds.max, {
            onError: msg => host.log(msg),
          })
          if (seedResult.errors.length > 0) {
            cleanupSeededFiles(resumeWorkspace, seedResult.createdFiles)
            fail('creation-seed-failed')
          }
        } finally {
          refs?.finishCreation(resumeWorkspace, lease.id)
        }
        checkLive()
        seededFromSteps = seedResult.seededSteps
        seedCollisions = seedResult.collisions
        if (seedResult.skippedBytes.length > 0) {
          host.log(`creation: skipped ${seedResult.skippedBytes.length} oversized upstream file(s) exceeding 4 GiB seed budget`)
        }
        existingFiles = collectWorkspaceFiles(resumeWorkspace, artifactBounds.max)
      }
      const payload = creationPrompt(claimed, activity, existingFiles, targetName, seededFromSteps, seedCollisions)
      includeRefs(payload)
      checkLive()
      const runOrdinary: Helpers = async task => {
        beginWriting(host, claimed, root, task.cwd, sources, false)
        let drained = true
        try {
          const result = await run(task)
          if (refs && !task.signal.aborted)
            addObserved(host, task.cwd, sources, [
              ...refs.sourceIdsIn([result.structured, result.wechatReads]),
              ...(result.wechatReads ?? []).flatMap(read => read.source_ids ?? []),
            ])
          return result
        } catch (error) {
          // If helper disposal failed, recovery must reconcile the final bytes after exit.
          if ((error as Error)?.message === 'helper-drain-failed') drained = false
          throw error
        } finally {
          if (drained) refs?.finishCreation(task.cwd, lease.id)
        }
      }
      const classic = async () => {
        const { planKey, stepKey } = creationKeys(plan.id, step.id)
        const workspace = join(root, planKey, stepKey)
        if (canonicalPath(workspace) !== workspace) fail('creation-anomalous-dependency')
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        const depDirs = depStepDirs.map(d => d.dir)
        const made = await runWithWechat(host, async task => {
          const archive = host.ctx.get?.('kinWechatArchive')
          const wechat = archive ? await archive.pulseSnapshot() : null
          if (task.wechatAccess?.isCurrent && !await task.wechatAccess.isCurrent()) fail('wechat-authorization-changed')
          if (wechat) includeRefs(wechat)
          checkLive()
          return runOrdinary({ ...task,
            prompt: task.prompt + JSON.stringify({ ...payload, ...(wechat ? { wechat_events_pulse: wechat } : {}) }),
            onToolResult(_exec, answer) {
              if (refs && !(answer as { isError?: boolean })?.isError)
                addObserved(host, workspace, sources, observedSources(host, answer))
            },
          })
        }, {
          label: '创作：' + plan.goal, cwd: workspace, timeoutMs: TIMEOUT_MS, signal, onStarted,
          outputSchema: CREATION_SCHEMA, artifactBounds,
          readOnlyRoots: [...(watch.enabled ? watch.roots : []), ...depDirs],
          ...(depDirs.length ? { exemptReadOnlyRoots: depDirs } : {}),
          writableDirs: skillsDir ? [workspace, skillsDir] : [workspace],
          allowBash: true, prompt: briefFor(targetName) + (skillsDir ? '\n' + skillsGuide(skillsDir) + '\n' : ''),
        })
        return { workspace, complete: made.state === 'complete', structured: made.structured, files: undefined,
          failureCode: made.state !== 'complete' && made.diagnostic === 'structured-output-missing' ? made.diagnostic : undefined,
          receipt: { executor: 'dsh-helper', model: 'kin/task', thread_id: made.session,
            ...(made.wechatReads?.length ? { wechat_reads: made.wechatReads } : {}) } }
      }
      const liveSwarm = async () => {
        const { planKey, stepKey } = creationKeys(plan.id, step.id)
        const workspace = join(root, planKey, stepKey)
        checkWorkspace(host, workspace)
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        beginWriting(host, claimed, root, workspace, sources, false)
        const timeoutMs = Math.min(3600, swarm!.config().workTotalBudgetSec) * 1000
        const budget = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        try {
          const made = await runCreation!({
            label: '创作：' + plan.goal,
            folder: workspace,
            prompt: liveSwarmCreationBriefFor(targetName) + JSON.stringify(payload),
            signal: budget,
            onStarted,
          })
          budget.throwIfAborted()
          const relFiles = collectWorkspaceFiles(workspace, artifactBounds.max)
          const structured = buildLiveSwarmStructured(made.result, step.goal || plan.goal, relFiles, made.gateVerdict)
          const gates = made.gateVerdict ? [{ verdict: made.gateVerdict }] : []
          return {
            workspace,
            complete: made.state === 'done' && relFiles.length > 0,
            structured,
            files: undefined,
            failureCode: made.failureCode ?? (made.state === 'failed' ? 'native-run-error' : made.state === 'interrupted' ? 'interrupted' : made.state === 'done' && relFiles.length === 0 ? 'empty-artifacts' : undefined),
            receipt: {
              executor: 'kin-swarm',
              thread_id: made.sessionId,
              configured_route: host.load<{ creation_model?: string }>('mind-config.json', {}).creation_model ?? 'kin/task',
              model: made.model ?? 'kin/task',
              specialists_used: made.specialists,
              gate_receipts: gates,
              swarm: { specialists: made.specialists, gates },
            },
          }
        } finally {
          refs?.finishCreation(workspace, lease.id)
        }
      }
      const strictSensitive = Boolean(swarm && swarm.config().wechatBrokerMode === 'strict' && (
        provenance?.has_wechat_sensitive || provenance?.requires_erasable_storage || provenance?.sensitive_source_ids?.length ||
        refs?.isSensitive([...sources]) || [...sources].some(id => id.startsWith('wechat:'))
      ))
      const made = swarm
        ? (runCreation && !strictSensitive
          ? await liveSwarm()
          : await runSwarm(host, runOrdinary, swarm, claimed, root, activity, sources, signal, onStarted, skillsDir, seededFromSteps, seedCollisions))
        : await classic()
      checkLive()
      const { workspace, files } = made
      const sensitive = !!files
      const receipt = { ...made.receipt, run_id: lease.id, workspace, exit_code: made.complete ? 0 : null, elapsed_ms: Date.now() - begun }
      if (swarm && !sensitive) {
        const paths = (made.structured as { artifacts?: unknown })?.artifacts
        const boundary = creationBoundary(host, workspace, [])
        if (Array.isArray(paths)) for (const path of paths) guardedPath(boundary, path)
      }
      includeRefs(made.structured ?? {})
      const checked = await inspectCreationOutputAsync(made.structured, workspace, lease.id, receipt)
      checkLive()
      if (!checked.ok || !made.complete) {
        const failureCode = normalizeExecutorCode(made.failureCode)
        const reason = failureCode ?? (!made.complete || checked.ok ? 'native-run-incomplete' : checked.reason)
        return {
          workspace,
          failed: {
            state: 'failed',
            reason,
            ...(failureCode ? { failure_code: failureCode } : {}),
            receipt,
            checkpoint: workspace,
            runtime_source_ids: [...sources],
          },
        }
      }
      const { summary, verification, remaining, produced_at } = checked.result
      const runtime_source_ids = [...sources]
      const artifacts = checked.result.artifacts.map(a => {
        const file = files?.find(f => f.absPath === a.path && f.relativePath === a.relative)
        if (sensitive && (!file || !file.sourceIds.length || file.sourceIds.some(id => !sources.has(id)))) fail('creation-anomalous-dependency')
        return { ...a, source_ids: file?.sourceIds ?? runtime_source_ids, per_artifact_provenance: !!file, sensitive }
      })
      const sensitiveSourceIds = protectedIds(host, sources)
      const protectedReview = sensitive || sensitiveSourceIds.length > 0
      const protect = (value: string) => refs.put(value, runtime_source_ids, 'creation-review', { sensitiveSourceIds })
      const entry = review.parse({ runId: lease.id, owner, fence: lease.fence, planId: plan.id, stepId: step.id,
        workspace, receipt, artifacts, runtime_source_ids, produced_at, sensitive,
        summary: protectedReview ? protect(summary) : summary,
        verification: protectedReview ? protect(JSON.stringify(verification)) : verification,
        remaining: protectedReview ? protect(JSON.stringify(remaining)) : remaining })
      return { entry, workspace }
    }, false, runTimeoutMs)
  }, { everyMinutes: 2 })

  return {
    current: () => (current && !current.stop.signal.aborted ? { title: current.title, since: current.since } : null),
    last: () => last,
    stop: () => current?.stop.abort('owner-stop'),
    resumePendingCreationReviews,
  }
}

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
  if (!answer || typeof answer.summary !== 'string' || !Array.isArray(paths) ||
      paths.length < artifactBounds.min || paths.length > artifactBounds.max) return undefined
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
    if (file !== resolve(base, path)) return undefined
    const size = lstatSync(file)
    if (size.nlink !== 1) return undefined
    total += size.size
    if (!file.startsWith(base + sep) || seen.has(file) || !size.isFile() || !size.size || total > MAX_CREATION_TOTAL_BYTES) return undefined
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
