import type { ActiveSpecialistRun } from '../api.js'
export { ago, clock, day } from '../time.js'

export interface WorkFile { name: string; path: string; size?: number; mtimeMs?: number; url?: string }
export interface WorkApproval { id: string; question: string; detail?: string; fullDetail?: string; askedAt: number }
export interface WaitingApproval { id: string; tool: string; summary: string; detail?: string }

export const hasEmbeddedAgyEffort = (modelId: string) => /-(?:none|minimal|xhigh|high|medium|low|max|ultra|persistent)$/i.test(modelId.trim())

export interface WorkItem {
  id: string
  label: string
  generation?: number
  swarm?: boolean
  scratch?: boolean
  allowedSpecialists?: string[]
  activeRuns?: ActiveSpecialistRun[]
  spokenSpecialists?: string[]
  enableWorktrees?: boolean
  auditMode?: 'cross-specialist' | 'independent-session'
  pendingApprovalCount?: number
  tainted?: 'wechat-sensitive' | false
  labelRef?: string
  resultRef?: string
  gateVerdict?: string
  roomCount?: number
  folder: string
  state: 'running' | 'done' | 'stopped' | 'failed' | 'interrupted'
  started: string
  ended?: string
  result?: string
  progress?: string
  files?: WorkFile[]
  stagedInputs?: Array<{ name: string; bytes: number; note?: string; stagedAt?: string }>
  waiting?: WaitingApproval[]
  pendingApproval?: WorkApproval | null
  crew?: {
    members: { name: string; status: 'running' | 'inactive' | 'provisioning' | 'failed'; job?: string }[]
    tasks: { title: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted'; owner?: string }[]
  }
}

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
  return item.scratch ? '临时工作区' : folderName(item.folder)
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
  return !!(item.pendingApprovalCount || item.waiting?.length || item.pendingApproval) || item.state === 'failed' || item.state === 'interrupted'
    || item.gateVerdict === 'needs_revision' || item.gateVerdict === 'worktree_merge_conflict'
}
