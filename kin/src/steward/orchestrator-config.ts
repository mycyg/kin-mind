import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { Route } from '../models.js'
import type { PeerMode } from './swarm-contracts.js'
import { canonicalPath, intersects } from './workspace.js'

export const internalId = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/)
export const backend = z.enum(['claude-cli', 'codex-cli', 'agy-cli', 'dsh-route', 'kin-ephemeral'])
export type Backend = z.infer<typeof backend>
export const approvalMode = z.enum(['yolo', 'auto', 'kin-approve', 'human-approve'])
export type ApprovalMode = z.infer<typeof approvalMode>
const reserved = new Set(['master', 'owner', 'kin', 'kin-approver', 'system', 'all'])
export const SpecialistProfile = z.strictObject({
  id: internalId.refine(id => !reserved.has(id.toLowerCase()), '专家编号与系统身份冲突'),
  displayName: z.string().optional(),
  enabled: z.boolean(), backend, binaryPath: z.string().min(1).optional(),
  approvalMode: approvalMode.default('auto'),
  model: z.string().trim().min(1), reasoningEffort: z.string().optional(),
  strengths: z.string(), weaknesses: z.string(), notes: z.string(),
})
export type SpecialistProfile = z.infer<typeof SpecialistProfile>
export function executionSnapshot({ backend, model, binaryPath, reasoningEffort, approvalMode }: SpecialistProfile) {
  return { backend, model, binaryPath, reasoningEffort, approvalMode }
}
export type ExecutionSnapshot = ReturnType<typeof executionSnapshot>
const profiles: SpecialistProfile[] = [
  { id: 'opus', enabled: true, approvalMode: 'auto', backend: 'claude-cli', model: 'opus', reasoningEffort: 'xhigh',
    strengths: '创意、前端设计、产品规划和批判思考', weaknesses: '复杂实现需要核对实际运行结果',
    notes: '适合推敲方案与使用体验；派活与供料前需先脱敏，避免暴露中国身份/地区及相关线索' },
  { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', reasoningEffort: 'high',
    binaryPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    strengths: '严谨编码、调试、独立终审', weaknesses: '开放创意任务需要明确风格', notes: '终审使用独立会话' },
  { id: 'neon', enabled: true, approvalMode: 'auto', backend: 'agy-cli', model: 'gemini-4-neon-xhigh',
    strengths: '自然语言文案润色、架构清理', weaknesses: '复杂工程细节需核对实际改动', notes: '核对文件实际改动' },
  { id: 'task', enabled: true, approvalMode: 'auto', backend: 'dsh-route', model: 'kin/task',
    strengths: '内部路线分析、拆分与核对', weaknesses: '不能代为发起人工审批', notes: '按需选择已配置的模型' },
]
const count = z.number().int().positive()
export const OrchestratorConfig = z.strictObject({
  swarmEnabled: z.boolean().default(false), enableGitWorktrees: z.boolean().default(true),
  specialistMcp: z.boolean().default(false),
  specialistPeerAsk: z.enum(['off', 'via-kin']).default('off') satisfies z.ZodType<PeerMode>,
  autoCleanupWorktrees: z.boolean().default(false),
  swarmSentinel: z.boolean().default(false),
  kinHostReadAccess: z.enum(['off', 'workspace-watch', 'full-home']).default('off'),
  wechatBrokerMode: z.enum(['strict', 'brokered']).default('strict'),
  kinApprovalPolicy: z.enum(['off', 'safe-auto', 'commander-full']).default('commander-full'),
  kinMasterMemoryRecall: z.boolean().default(false),
  maxWorktreesPerWork: count.max(6).default(4), applyToCreation: z.boolean().default(false),
  quotaAwareDispatch: z.boolean().default(true),
  showSpecialistQuota: z.boolean().default(true),
  externalWorkRoot: z.string().min(1).refine(path => {
    if (!isAbsolute(path) && !path.startsWith('~/')) return false
    const root = canonicalPath(path)
    return !['/tmp', tmpdir()].some(p => intersects(root, canonicalPath(p)))
  }).default(join(homedir(), 'Library/Caches/kin-swarm-runs')),
  maxGlobalSlots: count.default(6), maxSlotsPerWork: count.default(4),
  backendSlots: z.record(backend, count).prefault({
    'claude-cli': 2, 'codex-cli': 3, 'agy-cli': 2, 'dsh-route': 3, 'kin-ephemeral': 2,
  }),
  workTotalBudgetSec: count.default(3600), maxBackendLaunchesPerWork: count.default(24),
  roomRelayLimit: z.number().int().nonnegative().default(8), maxRelayDepth: z.number().int().nonnegative().default(4),
  orchestrationPrinciple: z.string().default('你是总导演，重活和专业实现优先按特长派给专家，自己管方向、审美、验收和收尾。纯娱乐小手工/前端小样看好 OK 就收工，严肃工程和重要交付再走独立核验。'),
  claudeCnDesensitize: z.boolean().default(true),
  claudeSensitiveTerms: z.array(z.string().trim().min(1)).max(128).default([]),
  claudeDesensitizeModel: z.string().trim().min(1).optional(),
  specialists: z.array(SpecialistProfile).refine(p => new Set(p.map(s => s.id.toLowerCase())).size === p.length, '专家编号不能重复（不区分大小写）').prefault(profiles),
  masterRoute: z.array(z.strictObject({ provider: z.string().min(1), model: z.string().min(1), effort: z.string().optional(),
    toolInputLimit: count.optional(), longInputWaitMs: count.optional() })).prefault([]),
})
export type OrchestratorConfig = z.infer<typeof OrchestratorConfig>
export type KinHostReadAccess = OrchestratorConfig['kinHostReadAccess']
export type WechatBrokerMode = OrchestratorConfig['wechatBrokerMode']
export type KinApprovalPolicy = OrchestratorConfig['kinApprovalPolicy']
const storedConfig = OrchestratorConfig.extend({
  specialists: z.array(SpecialistProfile.extend({ id: internalId })).prefault(profiles),
})
export function parseOrchestratorConfigForLoad(raw: unknown) {
  const config = storedConfig.parse(raw)
  const seen = new Map<string, string>()
  const conflictingIds = new Set<string>()
  for (const { id } of config.specialists) {
    const key = id.toLowerCase()
    const previous = seen.get(key)
    if (previous) conflictingIds.add(previous)
    if (previous || reserved.has(key)) conflictingIds.add(id)
    seen.set(key, id)
  }
  return { config, conflictingIds }
}
export const defaultOrchestratorConfig = () => OrchestratorConfig.parse({})

export function validateExternalWorkRoot(path: string, roots: { dataDir: string; mainRepo: string; gitCommonDir: string }) {
  if (!isAbsolute(path) && !path.startsWith('~/')) throw Error('invalid-external-work-root')
  const root = canonicalPath(path)
  if (['/tmp', tmpdir(), roots.dataDir, roots.mainRepo, roots.gitCommonDir].some(p => intersects(root, canonicalPath(p))))
    throw Error('invalid-external-work-root')
  return root
}

/** Call on settings changes, persist on the Work and reuse the snapshot verbatim on restart. */
export function newMasterRouteSnapshot(routes: readonly Route[]) {
  const profileId = randomUUID()
  return Object.freeze({ profileId, model: 'kin/task@' + profileId,
    routes: Object.freeze(routes.map(route => Object.freeze({ ...route }))) })
}
export type MasterRouteSnapshot = ReturnType<typeof newMasterRouteSnapshot>
