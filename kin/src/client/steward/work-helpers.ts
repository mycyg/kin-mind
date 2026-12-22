import type { ApprovalMode, SpecialistQuota, Work as WorkItem, WorkFile } from '../api.js'
import { ago } from '../time.js'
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

export function formatQuotaReset(resetAt?: string, nowMs = Date.now()): string {
  if (!resetAt) return ''
  const ms = Date.parse(resetAt)
  if (!Number.isFinite(ms) || ms <= nowMs) return ''
  const target = new Date(ms)
  const cur = new Date(nowMs)
  const hh = String(target.getHours()).padStart(2, '0')
  const mm = String(target.getMinutes()).padStart(2, '0')
  if (target.getFullYear() === cur.getFullYear() && target.getMonth() === cur.getMonth() && target.getDate() === cur.getDate()) {
    return `${hh}:${mm}`
  }
  const tomorrow = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1)
  if (target.getFullYear() === tomorrow.getFullYear() && target.getMonth() === tomorrow.getMonth() && target.getDate() === tomorrow.getDate()) {
    return `明天 ${hh}:${mm}`
  }
  const daysDiff = Math.floor((new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime() - new Date(cur.getFullYear(), cur.getMonth(), cur.getDate()).getTime()) / 86_400_000)
  if (daysDiff > 0 && daysDiff < 7) {
    return `${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][target.getDay()]} ${hh}:${mm}`
  }
  return `${target.getMonth() + 1}月${target.getDate()}日 ${hh}:${mm}`
}

export function quotaBadge(q?: SpecialistQuota): { text: string; low: boolean } | undefined {
  if (!q || q.state === 'not-applicable' || q.state === 'unknown' || q.stale) return undefined
  if (q.remainingPercent !== undefined) {
    return { text: `${q.remainingPercent}%`, low: q.state === 'low' || q.state === 'limited' || q.remainingPercent < 20 }
  }
  if (q.state === 'limited') return { text: '受限', low: true }
  return undefined
}

export function quotaInline(q?: SpecialistQuota): string {
  if (!q || q.state === 'not-applicable' || q.state === 'unknown' || q.stale) return ''
  const parts: string[] = []
  for (const w of q.windows) {
    if (w.stale || w.remainingPercent === undefined) continue
    const tag = w.window === '5h' ? '5h' : w.window === 'weekly' ? '周' : w.windowMinutes ? `${Math.round(w.windowMinutes / 60)}h` : '余量'
    parts.push(`${tag} ${w.remainingPercent}%`)
  }
  if (!parts.length && q.state === 'limited') return q.limitReason === 'quota-exhausted' ? '额度已尽' : '暂时受限'
  return parts.join(' · ')
}

export function quotaDetailLine(q?: SpecialistQuota): string {
  if (!q || q.state === 'not-applicable' || q.state === 'unknown' || q.stale) return ''
  const parts: string[] = []
  for (const w of q.windows) {
    if (w.stale || w.remainingPercent === undefined) continue
    const label = w.window === '5h' ? '5 小时' : w.window === 'weekly' ? '本周' : w.windowMinutes ? `${Math.round(w.windowMinutes / 60)} 小时` : '当前窗口'
    const reset = formatQuotaReset(w.resetAt)
    parts.push(`${label}剩 ${w.remainingPercent}%${reset ? `（${reset} 重置）` : ''}`)
  }
  if (q.state === 'limited' && !parts.length) {
    const reset = formatQuotaReset(q.limitedUntil)
    parts.push(`${q.limitReason === 'quota-exhausted' ? '额度已用尽' : '暂时受限'}${reset ? `（${reset} 恢复）` : ''}`)
  }
  if (!parts.length) return ''
  const updated = q.observedAt ? ` · ${ago(q.observedAt)}更新` : ''
  return parts.join(' · ') + updated
}

export function quotaTooltip(name: string, q?: SpecialistQuota): string {
  if (!q || q.state === 'not-applicable' || q.state === 'unknown' || q.stale) return name
  const lines = [`${name} · 订阅余量`]
  for (const w of q.windows) {
    if (w.stale || w.remainingPercent === undefined) continue
    const label = w.window === '5h' ? '5 小时' : w.window === 'weekly' ? '每周' : w.windowMinutes ? `${Math.round(w.windowMinutes / 60)} 小时` : '窗口'
    const reset = formatQuotaReset(w.resetAt)
    lines.push(`${label}剩余 ${w.remainingPercent}%${reset ? ` · ${reset} 重置` : ''}`)
  }
  if (q.state === 'limited') {
    const reset = formatQuotaReset(q.limitedUntil)
    lines.push(`${q.limitReason === 'quota-exhausted' ? '额度已用尽' : '暂时受限'}${reset ? ` · ${reset} 恢复` : ''}`)
  }
  if (q.observedAt) lines.push(`${ago(q.observedAt)}更新`)
  return lines.join('\n')
}
