import type { ApprovalMode, Work as WorkItem, WorkFile } from '../api.js'
export type { Work as WorkItem, WorkFile, WorkApproval, WaitingApproval } from '../api.js'
export { ago, clock, day } from '../time.js'

export const hasEmbeddedAgyEffort = (modelId: string) => /-(?:none|minimal|xhigh|high|medium|low|max|ultra|persistent)$/i.test(modelId.trim())

export const STATES: Record<WorkItem['state'], string> = { running: '在做', done: '做完了', stopped: '停下了', failed: '没做成', interrupted: '断在半路' }
export const MEMBERS = { running: '在做', inactive: '歇着', provisioning: '刚叫来', failed: '没叫来' }
export const TASKS = { pending: '还没开始', in_progress: '在做', completed: '做完了', deleted: '' }
export const formatSize = (bytes?: number) => (!bytes ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`)

export const VERDICTS: Record<string, string> = {
  passed: '审核通过', needs_revision: '需要修改', worktree_merge_conflict: '合并冲突', failed: '审核失败', interrupted: '审核中断',
}

/** Friendly label for scratch temp workspaces; otherwise last two path segments. */
export function folderName(path: string): string {
  path = path.replaceAll('\\', '/')
  if (/\/(?:kin-bg|works)\/[0-9a-f-]{8,}(?:\/|$)/i.test(path)) return '临时工作区'
  const parts = path.split('/').filter(Boolean)
  return parts.length ? (parts.length > 2 ? '…/' + parts.slice(-2).join('/') : '/' + parts.join('/')) : path
}

export function workFolder(item: WorkItem) {
  return item.scratch ? '临时工作区' : item.creation ? '自主创作' : folderName(item.folder)
}

export function workFileName(file: WorkFile, files: WorkFile[]) {
  return files.some(other => other.name === file.name && other.path !== file.path) ? file.path : file.name
}

export function workFileUrl(id: string, file: WorkFile) {
  const url = file.url || `api/kin/work/file?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file.path)}`
  const base = url.startsWith('/api/kin/') ? url.slice(1) : url
  if (file.mtimeMs == null && file.size == null) return base
  return `${base}${base.includes('?') ? '&' : '?'}v=${file.mtimeMs ?? 0}-${file.size ?? 0}`
}

export function needsAttention(item: WorkItem) {
  return !!(item.awaitingAdjustment || item.adjustment || item.asks?.length || item.pendingApprovalCount || item.waiting?.length || item.pendingApproval) || item.state === 'failed' || item.state === 'interrupted'
    || item.gateVerdict === 'needs_revision' || item.gateVerdict === 'worktree_merge_conflict'
}

export const approvals: Record<ApprovalMode, string> = {
  yolo: '全权执行', auto: '工作区自动编辑', 'kin-approve': 'Kin 审批', 'human-approve': '人工审批',
}

export function seatOf(item: WorkItem, target?: string) {
  return item.seatStates?.find(seat => seat.specialistId === target)
}

// A transport retry reuses the exact confirmation, including its original seat revision.
// After a conflict the next explicit send creates a new confirmation.
export function tellAttempt(item: WorkItem, text: string, target: string | undefined, approveHuman: boolean,
  previous?: TellAttempt): TellAttempt {
  const { id, generation: expectedGeneration } = item
  const expectedSeatRev = seatOf(item, target)?.seatRev ?? 0
  const intent = JSON.stringify([id, text, target, approveHuman, item.swarm])
  if (previous?.intent === intent) return previous
  const requestId = crypto.randomUUID()
  const body = item.swarm
    ? { id, text, target, structuredTarget: true, approveHuman, expectedGeneration, requestId,
        ...(expectedSeatRev ? { expectedSeatRev } : {}) }
    : { id, message: text, expectedGeneration, requestId }
  return { intent, requestId, body }
}

export interface TellAttempt {
  intent: string
  requestId: string
  body: { id: string; requestId: string; expectedGeneration?: number; expectedSeatRev?: number
    message?: string; text?: string; target?: string; structuredTarget?: boolean; approveHuman?: boolean }
}
