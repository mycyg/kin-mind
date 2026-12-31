import { KinWordmark } from '../lg/art/index.js'
import { summarizeProgress } from '../lg/words/tools.js'
import type { Checkpoint, CheckpointChanges } from '../../steward/checkpoints.js'
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  api, extractClientKinRefs, useApi, useNowTick, useSensitiveRefs, type FsListData, type OrchestratorConfigData,
  type QuotaResponse, type SpecialistProfile as Profile, type SpecialistQuota, type WorkRoomMessage, type WorkRoomResponse,
  type WorkSummary, type ApprovalMode, type SeatState, type WorkOutput, type OwnerReply,
} from '../api.js'
import { Close, Helper, Swarm } from '../icons.js'
import { detectBrand, SpecialistLogo, specialistLabel } from './brand-icons.js'
import { Orb } from '../Orb.js'
import { PathPicker, truncateMiddle } from '../PathPicker.js'
import { copyText, RichText } from '../RichText.js'
import {
  activeWorkersOf, ago, clock, day, folderName, formatElapsed, formatSize, formatWorkProgress, hasEmbeddedAgyEffort,
  isSpecialistDispatchProgress, needsAttention, quotaBadge, quotaInline, quotaTooltip,
  workFileName, workFileUrl, workFolder, approvals, seatOf, tellAttempt, type LiveWorker, type TellAttempt, type WorkFile, type WorkItem,
} from './work-helpers.js'

type SpecialistProfile = Profile & { displayName?: string }
const filters = { all: '全部', running: '进行中', attention: '待处理', done: '已完成' }
type Filter = keyof typeof filters
type Resolve = (text: string) => string
type Position = { top: number; pinned: boolean; seen: number }
type Draft = { message: string; target?: string; attempt?: TellAttempt; sending?: boolean; error?: string }

// Page owns these across Dock changes. Standalone studios keep their own session.
export function useStudioSession(initialWorkId?: string) {
  return {
    task: useState(''), label: useState(''), folder: useState(''), git: useState(false),
    trees: useState(true), query: useState(''), members: useState<string[]>(), advanced: useState(false),
    busy: useState(false), error: useState<string>(), probe: useState(false), selection: useRef(0),
    attempt: useRef<{ body: string; requestId: string }>(),
    seatDrafts: useState(() => new Map<string, SeatDraft>()),
    answers: useState(() => new Map<string, AskDraft>()),
    drafts: useState(() => new Map<string, Draft>()),
    selected: useState(initialWorkId), created: useState<WorkItem>(),
    positions: useRef(new Map<string, Position>()), railTop: useRef(0), launchTop: useRef(0),
    filter: useState<Filter>('all'), limit: useState(30), detail: useState(!!initialWorkId),
    refresh: useRef<(includeConfig?: boolean) => void>(),
  }
}
type StudioSession = ReturnType<typeof useStudioSession>

const nameOf = (id: string) => specialistLabel(id)
function expertName(id: string, profiles: SpecialistProfile[]) {
  const alias = profiles.find(p => p.id === id)?.displayName?.trim()
  if (alias) return alias
  return profiles.some(p => p.id !== id && p.id.toLowerCase() === id.toLowerCase())
    ? nameOf(id) + ' (' + id + ')' : nameOf(id)
}
const verdicts: Record<string, string> = {
  passed: '复核通过', needs_revision: '需要修改', worktree_merge_conflict: '合并冲突', failed: '复核未完成', interrupted: '复核未完成',
}

function statusOf(item: WorkItem) {
  if (item.blind) return '盲评中 · 已完成 ' + item.blind.completed + '/' + item.blind.total
  if (item.awaitingAdjustment || item.adjustment) return '门禁待调整'
  if (item.asks?.length) return item.asks[0].kind === 'question' ? '等你回答' : '待人工确认'
  if (item.pendingApprovalCount || item.waiting?.length || item.pendingApproval) return '待人工确认'
  const verdict = verdicts[item.gateVerdict ?? '']
  if (verdict && item.gateVerdict !== 'passed') return verdict
  if (item.state === 'failed') return '执行失败'
  if (item.state === 'interrupted') return '执行中断'
  const workers = activeWorkersOf(item)
  if (workers.length) {
    const first = workers[0]!
    const base = first.stepText && !first.independent
      ? `${nameOf(first.specialistId)} · ${first.stepText}`
      : first.waitText && !first.independent
        ? `${nameOf(first.specialistId)} · ${first.waitText}`
        : first.title
    return workers.length > 1 ? `${base} 等 ${workers.length} 位专家` : base
  }
  if (item.state === 'running') {
    const activeCrew = item.crew?.members.filter(m => m.status === 'running' || m.status === 'provisioning')
    if (activeCrew?.length) {
      return activeCrew.map(m => (m.name === 'lead' ? '队长' : m.name)).slice(0, 2).join('、') + ' 工作中'
    }
    const friendly = formatWorkProgress(item.progress)
    return friendly || (item.swarm ? 'Kin · 总指挥处理中' : '进行中')
  }
  return item.state === 'done' ? '已完成' : '已停止'
}

function issueReasonOf(item: WorkItem): string | undefined {
  if (item.blind || item.label === '（内容已撤回）') return undefined
  const raw = item.gateVerdict && item.gateVerdict !== 'passed'
    ? (item.gateReason || item.failureReason)
    : (item.state === 'failed' || item.state === 'interrupted')
      ? (item.failureReason || item.gateReason)
      : undefined
  return raw?.trim() || undefined
}

function failure(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

interface StudioProps {
  initialWorkId?: string
  onSelect?: (id?: string) => void
  onOpenSettings?: () => void
  onRefresh?: () => void
  warmth?: number
}

export function SwarmStudio(props: StudioProps & { session?: StudioSession } = {}) {
  return props.session ? <Studio {...props} session={props.session} /> : <Standalone {...props} />
}

function Standalone(props: StudioProps) {
  const session = useStudioSession(props.initialWorkId)
  return <Studio {...props} session={session} />
}

function Studio({ session, onSelect, onOpenSettings, onRefresh, warmth = .5 }: StudioProps & { session: StudioSession }) {
  const config = useApi<OrchestratorConfigData>('api/kin/orchestrator/config', 30_000)
  const showQuota = !!(config.data?.swarmEnabled && (config.data?.showSpecialistQuota ?? true))
  const quota = useApi<QuotaResponse>(showQuota ? 'api/kin/orchestrator/quota' : undefined, 60_000)
  const quotaMap = new Map<string, SpecialistQuota>((showQuota ? quota.data?.quotas : [])?.map(q => [q.specialistId, q]) ?? [])
  const { filter: [filter, setFilter], limit: [limit, setLimit], positions, railTop } = session
  const [filterInstant, setFilterInstant] = useState(false)
  // Refetch the whole visible prefix. Changes in server priority cannot strand duplicates between pages.
  const route = `api/kin/work?scope=all&state=${filter}&limit=${limit}&offset=0`
  const list = useApi<WorkSummary>(route, d =>
    d?.summary?.running || d?.work?.some(i => i.state === 'running') ? 1_500 : 6_000)
  const last = useRef<{ filter: Filter; data: WorkSummary }>()
  useEffect(() => {
    if (list.data) last.current = { filter, data: list.data }
  }, [list.data])
  const page = list.data ?? (last.current?.filter === filter ? last.current.data : undefined)
  const items = [...new Map(page?.work.map(item => [item.id, item])).values()]
  const [selected, setSelected] = session.selected
  const [detail, setDetail] = session.detail
  const [created, setCreated] = session.created
  const rail = useRef<HTMLDivElement>(null)
  const recent = useRef<string[]>([])
  const projects = [...new Set([...items.filter(i => workFolder(i) !== '临时工作区' && !i.creation && !i.tainted).map(i => i.folder), ...recent.current])].slice(0, 3)
  useEffect(() => { if (filter === 'all' && page) recent.current = projects }, [page])
  // Keep the selected row in place when another task starts or changes priority.
  const anchor = useRef<{ id: string; filter: Filter; index: number }>()
  const index = items.findIndex(i => i.id === selected)
  const match = items[index]
  if (match && anchor.current?.id === match.id && anchor.current.filter === filter) {
    items.splice(index, 1)
    items.splice(anchor.current.index, 0, match)
  }
  useLayoutEffect(() => {
    if (!selected) anchor.current = undefined
    else if (index >= 0 && (anchor.current?.id !== selected || anchor.current.filter !== filter)) {
      anchor.current = { id: selected, filter, index }
    }
  }, [selected, filter, index])
  // Exact lookup also covers notification targets beyond the visible page.
  const [dockId, setDockId] = useState<string>()
  const exact = selected && page && (!match || dockId === selected || page.summary?.priorityWorkId === selected || index >= 12)
  const outside = useApi<WorkSummary>(exact ? 'api/kin/work?id=' + encodeURIComponent(selected) : undefined, d =>
    d?.work?.some(i => i.state === 'running') ? 1_500 : 6_000)
  const located = outside.data?.work?.find(i => i.id === selected)
  const newest = match && located && (match.generation ?? 1) === (located.generation ?? 1)
    ? ((match.recipeRevision ?? 0) > (located.recipeRevision ?? 0) ? match : located)
    : match && (match.generation ?? 1) > (located?.generation ?? 0) ? match : located ?? match
  // The host's attention filter excludes gates waiting for Kin to revise a plan.
  const running = page?.summary?.running ?? 0
  const incomplete = running > items.filter(i => i.state === 'running').length
  const activePage = useApi<WorkSummary>(incomplete
    ? 'api/kin/work?scope=all&state=running&limit=' + running : undefined, 2_000)
  const listed = new Set(items.map(i => i.id))
  const dockItems = items.concat(activePage.data?.work?.filter(i => !listed.has(i.id)) ?? [])
  const priority = page?.summary?.priorityWorkId
  const missing = priority && priority !== selected && !dockItems.some(i => i.id === priority)
  const priorityView = useApi<WorkSummary>(missing ? 'api/kin/work?id=' + encodeURIComponent(priority) : undefined, 4_000)
  const urgent = priorityView.data?.work?.find(i => i.id === priority)
  const previous = useRef<WorkItem>()
  const prior = previous.current?.id === selected ? previous.current : undefined
  const current = newest && prior && (prior.generation ?? 1) > (newest.generation ?? 1) ? prior : newest
  useLayoutEffect(() => {
    if (current) previous.current = current
    if (current && created?.id === current.id && (created.generation ?? 1) <= (current.generation ?? 1)) setCreated(undefined)
  }, [current, created])
  const loading = !page || (!!exact && !outside.data)
  const item = created && created.id === selected && (created.generation ?? 1) > (current?.generation ?? 0)
    ? created : current ?? (loading ? prior : undefined)
  const runningCount = Math.max(running, dockItems.filter(i => i.state === 'running').length, item?.state === 'running' ? 1 : 0)
  const now = useNowTick(runningCount > 0)
  const { resolve } = useSensitiveRefs(items.flatMap(i => [
    i.labelRef, i.label,
    ...(i.blind ? [] : [i.progress, i.failureReason, i.gateReason, ...activeWorkersOf(i).flatMap(w => [w.stepText, w.waitText])]),
  ]))
  useLayoutEffect(() => {
    if (rail.current?.clientHeight) rail.current.scrollTop = railTop.current
  }, [detail, !!page])
  function select(id?: string) {
    setDetail(true)
    setSelected(id)
    onSelect?.(id)
  }
  useLayoutEffect(() => {
    session.refresh.current = includeConfig => {
      void list.reload()
      void outside.reload()
      void priorityView.reload()
      void activePage.reload()
      if (includeConfig) {
        void config.reload()
        if (showQuota) void quota.reload()
      }
      onRefresh?.()
    }
    return () => { session.refresh.current = undefined }
  }, [list.reload, outside.reload, priorityView.reload, activePage.reload, config.reload, quota.reload, showQuota, onRefresh])
  const refresh = () => session.refresh.current?.()
  const error = list.error || outside.error || priorityView.error || activePage.error
  return (
    <div className="kin-studio" data-detail={detail ? '' : undefined}>
      <aside className="ks-rail" aria-label="任务列表">
        <div className="ks-rail-top">
          <div className="ks-row">
            <Swarm size={20} />
            <strong>蜂群</strong>
            <span>{config.data ? config.data.swarmEnabled ? '已开启' : '未开启' : config.error ? '状态未知' : '读取中…'}</span>
          </div>
          {config.error && <button className="ks-btn" onClick={() => void config.reload()}>读取设置失败，重试</button>}
          {config.data && !config.data.swarmEnabled && <button className="ks-btn" onClick={onOpenSettings}>设置 → 模型与权限</button>}
          <button className="ks-btn ks-primary" onClick={() => select()}>＋ 新建任务</button>
          <div className="ks-filters" role="group" aria-label="筛选任务" data-instant={filterInstant ? '' : undefined}
            style={{ '--ks-filter-i': Math.max(0, (Object.keys(filters) as Filter[]).indexOf(filter)) } as CSSProperties}>
            <span className="ks-filter-thumb" aria-hidden="true" />
            {(Object.keys(filters) as Filter[]).map(key => <button key={key} aria-pressed={key === filter}
              onClick={e => {
                if (filter === key) return
                setFilterInstant(e.detail === 0)
                setFilter(key)
                setLimit(30)
                railTop.current = 0
                if (rail.current) rail.current.scrollTop = 0
              }}>{filters[key]}</button>)}
          </div>
        </div>
        {error && <button className="ks-btn ks-danger" title={error} onClick={refresh}>任务刷新失败，重试</button>}
        <div className="ks-tasks" ref={rail} onScroll={e => { if (e.currentTarget.clientHeight) railTop.current = e.currentTarget.scrollTop }}>
          <DockStack items={dockItems} selected={item} priority={urgent} runningCount={runningCount} now={now} select={id => {
            setDockId(id)
            select(id)
          }} />
          {items.map(row => {
            const reason = issueReasonOf(row)
            const isRowRunning = row.state === 'running'
            return (
              <button key={row.id} className="ks-task" aria-current={row.id === selected}
                data-running={isRowRunning ? '' : undefined} onClick={() => select(row.id)}>
                <strong>{isRowRunning && <span className="ks-live-dot" aria-hidden="true" />}{resolve(row.labelRef ?? row.label)}</strong>
                <time>{isRowRunning ? (formatElapsed(row.still?.since ?? row.started, now) || ago(row.started)) : ago(row.ended ?? row.started)}</time>
                <span data-attention={needsAttention(row) || undefined} title={reason ? resolve(reason) : undefined}>
                  {resolve(statusOf(row))}{reason ? ' · ' + resolve(reason) : ''}
                </span>
              </button>
            )
          })}
          {!items.length && !error && <p className="ks-muted">{!page ? '正在读取任务…' : filter === 'all' ? '还没有任务' : '这里暂时没有任务'}</p>}
          {page?.hasMore && <button className="ks-btn" disabled={!list.data} onClick={() => setLimit(n => n + 30)}>加载更多</button>}
        </div>
      </aside>
      <section className="ks-space" aria-label="蜂群工作台">
        <button className="ks-btn ks-back" onClick={() => setDetail(false)}>← 返回任务列表</button>
        <Launch warmth={warmth} session={session} hidden={!!selected} config={config.data} quotas={quotaMap} recent={projects} openSettings={onOpenSettings}
          onLaunch={next => {
            // A pruned launch can return just its original ID.
            setCreated(next.folder || next.scratch ? next : undefined)
            setFilter('all')
            setLimit(30)
            select(next.id)
            refresh()
          }} />
        {item ? <Room key={JSON.stringify([item.id, item.generation])} item={item} config={config.data} quotas={quotaMap} warmth={warmth} now={now} positions={positions.current}
          session={session} error={error} />
          : selected && <p className="ks-muted">{error ? '暂时无法读取任务' : loading ? '正在读取任务…' : '任务已不在列表中'}</p>}
      </section>
    </div>
  )
}


function plainPreview(text: string) {
  return text
    .replace(/\[([^\]]+)\]\((?:<[^>]+>|[^)]+)\)/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function Progress({ item, now }: { item: WorkItem; now?: number }) {
  const workers = activeWorkersOf(item)
  const lines = item.blind ? [] : workers.map(run =>
    [nameOf(run.specialistId), run.stepText || run.phaseLabel, run.waitText].filter(Boolean).join(' · '),
  )
  const recent = !item.blind ? item.recent?.message : undefined
  const { resolve } = useSensitiveRefs([...lines, recent, item.blind ? undefined : item.progress])
  if (item.blind) return <>
    <span>{statusOf(item)}</span>
    {item.state === 'running' && <small>已进行 {formatElapsed(item.still?.since ?? item.started, now)}</small>}
  </>
  return <>
    {lines.length ? lines.map((line, index) => <span key={index}>{resolve(line)}</span>) : <span>{resolve(statusOf(item))}</span>}
    {recent && <span>最近 · {plainPreview(resolve(recent))}</span>}
    {item.still?.running && <small>仍在运行 · {formatElapsed(item.still.since, now)}</small>}
  </>
}

function DockStack({ items, selected, priority, runningCount, now, select }: {
  items: WorkItem[]; selected?: WorkItem; priority?: WorkItem; runningCount: number; now: number; select: (id: string) => void
}) {
  const rows = new Map(items.map(i => [i.id, i]))
  if (priority) rows.set(priority.id, priority)
  if (selected) rows.set(selected.id, selected)
  const active = selected?.state === 'running' ? selected : items.find(i => i.state === 'running') ?? selected ?? items[0]
  const pending = [...rows.values()].filter(i => i.awaitingAdjustment || i.adjustment || i.pendingApprovalCount || cardsFor(i).length)
  const { resolve } = useSensitiveRefs([...rows.values()].map(i => i.labelRef ?? i.label))
  return <div className="ks-dock-stack">
    <section className="ks-dock-card" aria-label="当前进展" data-live={active?.state === 'running' ? '' : undefined}>
      <strong>
        {active?.state === 'running' && <span className="ks-live-dot" aria-hidden="true" />}
        当前进展
        {runningCount > 1 && <em className="ks-dock-count">{runningCount} 项进行中</em>}
      </strong>
      {active ? <button onClick={() => select(active.id)}>
        <b>{resolve(active.labelRef ?? active.label)}</b>
        <Progress item={active} now={now} />
      </button> : <span>暂无任务</span>}
    </section>
    <section className="ks-dock-card" aria-label="需处理的事项" data-pending={pending.length ? '' : undefined}>
      <strong>需处理 · {pending.length} 项任务</strong>
      {pending.length ? pending.map(row => {
        const labels: string[] = cardsFor(row).map(a => a.kind === 'question' ? '提问' : a.gate ? '门禁审批' : '审批')
        if (row.awaitingAdjustment || row.adjustment) labels.push('门禁待调整')
        return <button key={row.id} onClick={() => select(row.id)}>
          <b>{resolve(row.labelRef ?? row.label)}</b>
          <span>{labels.join(' · ') || statusOf(row)}</span>
        </button>
      }) : <span>暂无待处理事项</span>}
    </section>
  </div>
}

function Dialog({ title, children, close, panel }: { title: string; children: ReactNode; close: () => void; panel?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    node.showModal?.()
    const pane = node.closest('.kin-studio')
    if (!panel || !pane) return () => node.close?.()
    // A modal dialog sits in the viewport's top layer. Align it to the embedded Kin pane.
    const align = () => {
      const rect = pane.getBoundingClientRect()
      node.style.setProperty('--ks-top', rect.top + 'px')
      node.style.setProperty('--ks-right', window.innerWidth - rect.right + 'px')
      node.style.setProperty('--ks-height', rect.height + 'px')
    }
    align()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(align)
    observer?.observe(pane)
    window.addEventListener('resize', align)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', align)
      node.close?.()
    }
  }, [panel])
  return <dialog ref={dialog} className={panel ? 'ks-dialog ks-preview' : 'ks-dialog'} aria-label={title}
    onCancel={e => { e.preventDefault(); close() }} onClick={e => {
      if (e.target !== e.currentTarget) return
      const box = e.currentTarget.getBoundingClientRect()
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) close()
    }}>
    <header className="ks-row"><strong>{title}</strong><button className="ks-btn" aria-label="关闭" onClick={close}><Close /></button></header>
    {children}
  </dialog>
}

function effort(p: SpecialistProfile) {
  if (p.backend === 'kin-ephemeral' || (p.backend === 'dsh-route' && p.model.startsWith('kin/'))) return '跟随 Kin 通道设置'
  if (p.backend === 'agy-cli' && hasEmbeddedAgyEffort(p.model)) return '模型内置强度'
  return p.reasoningEffort || '默认强度'
}

function Launch({ session, config, quotas, hidden, recent, onLaunch, openSettings, warmth }: {
  session: StudioSession; warmth: number; quotas?: Map<string, SpecialistQuota>
  config?: OrchestratorConfigData; hidden: boolean; recent: string[]; onLaunch: (item: WorkItem) => void; openSettings?: () => void
}) {
  const {
    task: [task, setTask], label: [label, setLabel], folder: [folder, setFolder], git: [git, setGit],
    trees: [trees, setTrees], query: [query, setQuery], members: [members, setMembers], advanced: [advanced, setAdvanced],
    busy: [busy, setBusy], error: [error, setError], probe: [probing, setProbing], selection, attempt,
  } = session
  const pane = useRef<HTMLDivElement>(null)
  const [detail] = session.detail
  useLayoutEffect(() => {
    if (!hidden && pane.current?.clientHeight) pane.current.scrollTop = session.launchTop.current
  }, [hidden, detail])
  const [choosing, setChoosing] = useState(false)
  const [picking, setPicking] = useState(false)
  const enabled = config?.specialists.filter(p => p.enabled) ?? []
  const selected = enabled.filter(p => !members || members.includes(p.id))
  const wechatQuery = query.trim() || undefined
  const sensitive = !!extractClientKinRefs(task + ' ' + label).length || (!!wechatQuery && config?.wechatBrokerMode !== 'brokered')
  const canTree = !!(folder && git && config?.enableGitWorktrees && !sensitive)
  const invalid = !!config && !sensitive && (!selected.length || (!!members && members.length !== selected.length))
  const disabled = busy || picking || probing || !config?.swarmEnabled || !task.trim() || invalid
  const memberLabel = members ? `本次使用 ${selected.length} 位专家` : '跟随全局设置'
  const selectFolder = (path: string, checkGit = false) => {
    selection.current++
    setError(undefined)
    setFolder(path)
    setGit(false)
    setProbing(checkGit)
    return selection.current
  }
  const pickRecent = async (path: string) => {
    const request = selectFolder(path, true)
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    try {
      const result = await api<FsListData>('api/kin/fs/list?kind=directory&purpose=project-folder&path=' + encodeURIComponent(parent))
      if (selection.current === request) setGit(result.entries.some(entry => entry.path === path && entry.isGit))
    } catch { if (selection.current === request) setError('无法确认 Git 仓库，可重新选择项目。') }
    finally { if (selection.current === request) setProbing(false) }
  }
  const launch = async () => {
    if (disabled) return
    const payload = { task: task.trim(), label: label.trim() || undefined, ...(folder ? { folder } : { scratch: true }),
      allowedSpecialists: sensitive ? undefined : members, enableWorktrees: canTree && trees, wechatQuery }
    const body = JSON.stringify(payload)
    if (attempt.current?.body !== body) attempt.current = { body, requestId: crypto.randomUUID() }
    setBusy(true)
    setError(undefined)
    try {
      const result = await api<{ work?: WorkItem }>('api/kin/work/launch', { ...payload, requestId: attempt.current.requestId })
      const work = result?.work
      if (typeof work?.id !== 'string' || !work.id.trim()) throw Error('未收到有效的任务编号，请重试。')
      attempt.current = undefined
      session.launchTop.current = 0
      setTask('')
      setLabel('')
      selectFolder('')
      setQuery('')
      setMembers(undefined)
      setAdvanced(false)
      setTrees(true)
      onLaunch(work)
    } catch (reason) { setError(failure(reason)) }
    finally { setBusy(false) }
  }
  return <div className="ks-launch" hidden={hidden} ref={pane}
    onScroll={e => { if (e.currentTarget.clientHeight) session.launchTop.current = e.currentTarget.scrollTop }}>
    <fieldset disabled={busy}>
      <h2>想让大家一起做什么？</h2>
      <div className="ks-roster" role="group" aria-label="任务成员">
        <span className="ks-commander"><Orb size={24} warmth={warmth} /> Kin · 总指挥</span>
        {!sensitive && <>
          {selected.map(p => {
            const labelText = expertName(p.id, enabled)
            const q = quotas?.get(p.id)
            const badge = quotaBadge(q)
            return <button key={p.id} className="ks-btn" title={badge ? quotaTooltip(labelText, q) : undefined} onClick={() => setChoosing(true)}>
              <SpecialistLogo {...p} size={22} />
              {labelText}
              {badge && <span className="ks-quota" data-low={badge.low ? '' : undefined} aria-label={'订阅剩余 ' + badge.text}>{badge.text}</span>}
            </button>
          })}
          <button className="ks-btn" onClick={() => setChoosing(true)} aria-haspopup="dialog">
            <Helper /> {selected.length} 位专家
          </button>
        </>}
      </div>
      <div className="ks-box">
        <textarea value={task} rows={5} aria-label="任务描述" placeholder="描述你想完成的事情……"
          onChange={e => setTask(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void launch()
            }
          }} />
        <div className="ks-row ks-tools">
          <input className="ks-title" aria-label="短标题" placeholder="短标题（可选，默认自动生成）" value={label} onChange={e => setLabel(e.target.value)} />
          <button className="ks-btn" aria-label="高级选项" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>···</button>
        </div>
      </div>
      <div className="ks-row ks-recent">
        <strong>工作环境</strong>
        <div className="ks-workspace" role="group" aria-label="工作环境">
          <button className="ks-btn" aria-pressed={!folder} disabled={picking} onClick={() => selectFolder('')}>临时沙箱</button>
          <div className="ks-project" role="group" aria-label="指定项目" data-active={!!folder}>
            <PathPicker value={folder} kind="directory" purpose="project-folder" inputMode="pill" buttonLabel={folder ? '更换项目' : '选择项目'}
              allowReveal={false} onBusyChange={setPicking} onChange={value => selectFolder(value)} onPicked={result => setGit(!!result.isGitRepo)} />
          </div>
        </div>
        {recent.length > 0 && <span>最近项目</span>}
        {recent.map(path => <button key={path} className="ks-btn" title={path} aria-pressed={folder === path}
          disabled={picking} onClick={() => void pickRecent(path)}>{truncateMiddle(folderName(path), 24)}</button>)}
      </div>
      <p className="ks-workspace-status" role="status">
        {!folder ? selected.some(p => p.approvalMode === 'yolo') ? '当前使用临时工作区' : '当前在临时沙箱运行（独立隔离，不影响本地项目）'
          : sensitive ? '当前绑定项目目录，已启用隐私隔离'
          : canTree && trees ? '当前绑定项目目录，支持直接编辑与 Worktree 并发'
          : '当前绑定项目目录，可直接编辑项目文件'}
      </p>
      {selected.some(p => p.approvalMode === 'yolo') && <p className="ks-notice">全权执行的专家可访问工作区以外的文件。</p>}
      {advanced && <div className="ks-advanced">
        <span>同一任务只能选蜂群或原生团队中的一种。</span>
        <label><input type="checkbox" disabled={!canTree} checked={canTree && trees} onChange={e => setTrees(e.target.checked)} /> Git Worktree</label>
        {!canTree && !sensitive && <span>{!config?.enableGitWorktrees ? '需在模型与权限中开启' : '请选择 Git 仓库'}</span>}
        <input className="ks-input" placeholder="微信检索（可选）" aria-label="微信检索" value={query} onChange={e => setQuery(e.target.value)} />
      </div>}
      {wechatQuery && !sensitive && <p className="kin-dim" role="status">
        总指挥 Kin 将在过程中只读查阅微信工作上下文，把提炼后的结论与澄清告知小弟（原聊天库对外部专家不可见）。
      </p>}
      {sensitive ? <p className="ks-notice">隐私隔离模式：仅本地可撤回执行器，停用外部 CLI 与 Worktree</p>
        : invalid ? <p role="alert">请选择可用专家</p>
        : selected.length === 1 && selected[0].backend === 'kin-ephemeral' && <p className="ks-notice">仅使用本地临时执行器，不支持自动独立终审。</p>}
      {error && <p className="ks-danger" role="alert">{error}</p>}
      <div className="ks-row ks-start">
        {config && !config.swarmEnabled ? <button className="ks-btn" onClick={openSettings}>设置 → 模型与权限</button>
          : <span>{sensitive ? '隐私隔离模式' : memberLabel}</span>}
        <button className="ks-btn ks-primary" onClick={launch} disabled={disabled} aria-keyshortcuts="Meta+Enter">
          {busy ? '正在启动…' : '开始任务'} <kbd>⌘↵</kbd>
        </button>
      </div>
    </fieldset>
    {choosing && <Dialog title="参与专家" close={() => setChoosing(false)}>
      <div className="ks-row"><strong>{memberLabel}</strong>
        {members && <button className="ks-btn" onClick={() => setMembers(undefined)}>跟随全局设置</button>}
      </div>
      {enabled.map(p => {
        const inline = quotaInline(quotas?.get(p.id))
        return <label key={p.id} className="ks-member">
          <input type="checkbox" checked={selected.includes(p)} onChange={e => {
            const ids = selected.map(member => member.id)
            setMembers(e.target.checked ? [...ids, p.id] : ids.filter(id => id !== p.id))
          }} />
          <SpecialistLogo {...p} />
          <span><strong>{expertName(p.id, enabled)}</strong> · {approvals[p.approvalMode ?? 'auto']}
            <small>{p.model || p.backend} · {effort(p)}{inline ? ' · ' + inline : ''}</small></span>
        </label>
      })}
      {!enabled.length && <p>暂无已启用的专家</p>}
      {selected.length === 1 && selected[0].backend === 'kin-ephemeral' && <p>不支持自动独立终审</p>}
      <button className="ks-btn ks-primary" disabled={!selected.length} onClick={() => setChoosing(false)}>完成</button>
    </Dialog>}
  </div>
}

function Checkpoints({ workId, running, refresh }: { workId: string; running: boolean; refresh: () => void }) {
  const route = 'api/kin/steward/checkpoints?workId=' + encodeURIComponent(workId)
  const list = useApi<{ checkpoints: Checkpoint[] }>(route, running ? 15_000 : undefined)
  const [preview, setPreview] = useState<{ tree: string; at: number; diff: CheckpointChanges }>()
  const [undo, setUndo] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const inspect = async (tree: string, at: number) => {
    setBusy(true)
    setError(undefined)
    try {
      const { diff } = await api<{ diff?: CheckpointChanges }>(route + '&tree=' + encodeURIComponent(tree))
      if (!diff) throw Error('暂时无法比较这份快照。')
      setPreview({ tree, at, diff })
    } catch (e) { setError(failure(e)) }
    finally { setBusy(false) }
  }
  const restore = async (tree: string) => {
    setBusy(true)
    setError(undefined)
    try {
      const { before } = await api<{ before: Checkpoint }>('api/kin/steward/checkpoints/restore', { workId, tree })
      setUndo(before.tree)
      setPreview(undefined)
      await list.reload()
      refresh()
    } catch (e) { setError(failure(e)) }
    finally { setBusy(false) }
  }
  const entries = list.data?.checkpoints
  if (!entries?.length) return null
  return <details className="ks-timeline">
    <summary>代码快照（Checkpoint） · {entries.length}</summary>
    {undo && <div className="ks-row" role="status">已恢复快照
      <button className="ks-btn" disabled={busy || running} onClick={() => restore(undo)}>撤销恢复</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {running && <small>任务结束后可恢复快照。</small>}
    {entries.slice().reverse().map(({ tree, at, label }, index) => <div key={tree + at + index}>
      <div className="ks-row">
        <time>{day(at)} {clock(at)}</time>
        <span>{label === 'before restore' ? '恢复前' : label}</span>
        <button className="ks-btn" disabled={busy} onClick={() => inspect(tree, at)}>预览差异</button>
      </div>
      {preview?.tree === tree && preview.at === at && <div>
        <small>快照至今 · {preview.diff.files} 个文件 · +{preview.diff.insertions} / −{preview.diff.deletions}</small>
        <ul>{preview.diff.paths.map(path => <li key={path}>{path}</li>)}</ul>
        {preview.diff.patch && <pre style={{ maxHeight: '32vh', overflow: 'auto' }}>{preview.diff.patch}</pre>}
        {!!preview.diff.files && <button className="ks-btn" disabled={busy || running} onClick={() => restore(tree)}>恢复此快照（可撤销）</button>}
      </div>}
    </div>)}
  </details>
}

function RecipeChip({ workId, recipeRevision }: { workId: string; recipeRevision?: number }) {
  const route = 'api/kin/skills/recipes'
  const { data, reload } = useApi<{ readyRecipes: { id: string }[] }>(route + '?workId=' + encodeURIComponent(workId))
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<string>()
  const [error, setError] = useState<string>()
  const lastRev = useRef(recipeRevision)
  const savedRef = useRef(saved)
  savedRef.current = saved
  useEffect(() => {
    if (lastRev.current === recipeRevision) return
    lastRev.current = recipeRevision
    if (!savedRef.current) void reload()
  }, [recipeRevision, reload])
  const recipe = data?.readyRecipes?.[0]
  if (saved) return <small role="status">已保存 Skill · {saved}</small>
  if (!recipe) return null
  const save = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const result = await api<{ name: string }>(route, { workId, recipeId: recipe.id })
      if (!result.name) throw Error('未收到技能保存回执。')
      setSaved(result.name)
    } catch (e) { setError(failure(e)) }
    finally { setBusy(false) }
  }
  return <div className="ks-row">
    <button className="ks-btn ks-chip" disabled={busy} onClick={save}>{busy ? '正在整理流程…' : '沉淀为可复用 Skill'}</button>
    {error && <small role="alert">{error}</small>}
  </div>
}

function LiveBanner({ item, workers, profiles, asksCount, warmth, now, resolve }: {
  item: WorkItem; workers: LiveWorker[]; profiles: SpecialistProfile[]; asksCount: number; warmth: number; now: number; resolve: Resolve
}) {
  if (item.state !== 'running' || item.label === '（内容已撤回）') return null
  const totalElapsed = formatElapsed(item.still?.since ?? item.started, now)
  if (item.blind) {
    return <div className="ks-live-bar" data-blind="" role="status" aria-live="polite">
      <div className="ks-live-bar-head">
        <span className="ks-live-dot" aria-hidden="true" />
        <strong>{statusOf(item)}</strong>
        {totalElapsed && <time className="ks-live-timer">已进行 {totalElapsed}</time>}
      </div>
    </div>
  }
  if (workers.length) {
    return <div className="ks-live-bar" data-active-workers={workers.length} role="status" aria-live="polite">
      <div className="ks-live-bar-head">
        <span className="ks-live-dot" aria-hidden="true" />
        <strong>{workers.length > 1 ? `${workers.length} 位专家并行工作中` : '专家正在工作中'}</strong>
        {totalElapsed && <time className="ks-live-timer">已进行 {totalElapsed}</time>}
      </div>
      <div className="ks-live-pills">
        {workers.map(w => {
          const profile = profiles.find(p => p.id === w.specialistId)
          const step = w.stepText ? resolve(w.stepText) : w.waitText ? resolve(w.waitText) : w.roleLabel
          const runElapsed = formatElapsed(w.startedAt, now)
          return <span key={w.runId} className="ks-live-pill" data-state={w.state} data-brand={detectBrand(profile ?? w.specialistId)}>
            <SpecialistLogo id={w.specialistId} backend={profile?.backend} model={profile?.model} size={17} />
            <b>{expertName(w.specialistId, profiles)}</b>
            <span className="ks-live-phase">{w.phaseLabel}</span>
            <details className="ks-live-step"><summary>{summarizeProgress(step)}</summary>{step}</details>
            {runElapsed && <time className="ks-live-timer">{runElapsed}</time>}
          </span>
        })}
      </div>
    </div>
  }
  const activeCrew = item.crew?.members.filter(m => m.status === 'running' || m.status === 'provisioning') ?? []
  if (activeCrew.length) {
    return <div className="ks-live-bar" data-active-workers={activeCrew.length} role="status" aria-live="polite">
      <div className="ks-live-bar-head">
        <span className="ks-live-dot" aria-hidden="true" />
        <strong>团队成员工作中</strong>
        {totalElapsed && <time className="ks-live-timer">已进行 {totalElapsed}</time>}
      </div>
      <div className="ks-live-pills">
        {activeCrew.map(m => <span key={m.name} className="ks-live-pill" data-state="running">
          <span className="ks-live-dot" aria-hidden="true" />
          <b>{m.name === 'lead' ? '队长' : m.name}</b>
          {m.job && <span className="ks-live-step">{m.job}</span>}
        </span>)}
      </div>
    </div>
  }
  const waiting = asksCount > 0 || !!(item.awaitingAdjustment || item.adjustment)
  const leadStep = asksCount > 0
    ? '等待你的确认或答复'
    : (item.awaitingAdjustment || item.adjustment)
      ? '等待按门禁意见调整方案'
      : formatWorkProgress(resolve(item.progress ?? '')) || (item.swarm ? '正在思考与统筹安排' : '正在处理任务')
  return <div className="ks-live-bar" data-lead="" data-waiting={waiting ? '' : undefined} role="status" aria-live="polite">
    <div className="ks-live-bar-head">
      {item.swarm ? <Orb size={18} warmth={warmth} busy={!waiting} /> : <span className="ks-live-dot" aria-hidden="true" />}
      <strong>{item.swarm ? 'Kin · 总指挥' : '帮手工作中'}</strong>
      {!waiting && item.progress?.startsWith('在用 ')
        ? <details className="ks-live-step"><summary>{summarizeProgress(item.progress, leadStep)}</summary>{resolve(item.progress)}</details>
        : <span className="ks-live-step">{leadStep}</span>}
      {totalElapsed && <time className="ks-live-timer">已进行 {totalElapsed}</time>}
    </div>
  </div>
}

function Room({ item, config, quotas, warmth, now, positions, session, error }: {
  item: WorkItem; config?: OrchestratorConfigData; quotas?: Map<string, SpecialistQuota>; warmth: number; now: number; positions: Map<string, Position>
  session: StudioSession; error?: string
}) {
  const { id, generation = 1, files = [], stagedInputs = [] } = item
  const asks = cardsFor(item)
  const withdrawn = item.label === '（内容已撤回）'
  const concealed = withdrawn || !!item.blind
  const running = item.state === 'running'
  const room = useApi<WorkRoomResponse>(item.swarm && !concealed ? 'api/kin/work/room?id=' + encodeURIComponent(id) : undefined, running ? 1_500 : 12_000)
  const messages = !concealed && room.data?.workId === id && room.data.generation === generation ? room.data.messages : []
  const workers = concealed ? [] : activeWorkersOf(item)
  const { resolve } = useSensitiveRefs([item.labelRef, item.label, ...(concealed ? [] : [item.progress, item.resultRef, item.result, item.failureReason, item.gateReason,
    ...workers.flatMap(w => [w.stepText, w.waitText])]),
    ...asks.flatMap(q => [q.summary, q.reason, q.detail]), ...messages.flatMap(m => [m.message, m.approval?.action, m.approval?.reason])])
  const [stopping, setStopping] = useState<number>()
  const [stopError, setStopError] = useState<string>()
  const [details, setDetails] = useState(false)
  const [preview, setPreview] = useState<string>()
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => { setPreview(undefined) }, [generation, concealed])
  const folder = workFolder(item)
  const allowed = item.swarm && !item.tainted && !concealed
    ? config?.specialists.filter(p => p.enabled && (item.seatStates ? !!seatOf(item, p.id)
      : !item.allowedSpecialists || item.allowedSpecialists.includes(p.id)))
      .map(p => ({ ...p, approvalMode: seatOf(item, p.id)?.mode ?? p.approvalMode })) ?? [] : []
  const artifact = files.find(file => file.path === preview)
  const verdict = verdicts[item.gateVerdict ?? '']
  const issueReason = concealed ? undefined : issueReasonOf(item)
  const reload = (includeConfig = false) => { session.refresh.current?.(includeConfig); void room.reload() }
  const stop = async () => {
    setStopping(generation)
    setStopError(undefined)
    try {
      await api('api/kin/work/stop', { id, expectedGeneration: generation })
    } catch (reason) {
      setStopping(undefined)
      setStopError(failure(reason))
    } finally { reload() }
  }
  const note = item.blind ? statusOf(item) : item.state === 'running' ? item.progress : item.resultRef ?? item.result
  const profiles = config?.specialists ?? []
  const mentions = buildMentionMap(profiles)
  const openFile = (href: string, label: string) => {
    const clean = href.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').replace(/\\/g, '/')
    const match = files.find(f => clean === f.path || clean.endsWith('/' + f.path))
      ?? (() => {
        const byName = files.filter(f => f.name === label || clean.endsWith('/' + f.name))
        return byName.length === 1 ? byName[0] : undefined
      })()
    return match ? () => setPreview(match.path) : undefined
  }
  const activeBySpecialist = new Map(workers.map(w => [w.specialistId, w]))
  return <div className="ks-room">
    <header className="ks-head" data-scrolled={scrolled ? '' : undefined}>
      <div className="ks-row">
        <h2 title={resolve(item.labelRef ?? item.label)}>{resolve(item.labelRef ?? item.label)}</h2>
        {!concealed && <button className="ks-btn" onClick={() => setPreview('')}>产物 {files.length}</button>}
        <button className="ks-btn" aria-label="任务详情与刷新" onClick={() => setDetails(true)}>
          {!concealed && !!item.seatStates?.length ? '帮手与详情' : '详情'}
        </button>
        {running ? <button className="ks-btn ks-danger" onClick={stop} disabled={stopping === generation}>
          {stopping === generation ? '正在停止…' : '停下'}
        </button> : <span title={issueReason ? resolve(issueReason) : undefined}>{resolve(statusOf(item))}</span>}
      </div>
      <div className="ks-row">
        {item.swarm && !concealed && <div className="ks-room-roster" role="group" aria-label="群成员">
          <span className="ks-room-lead" data-working={running && !workers.length && !asks.length ? 'running' : undefined} title="Kin · 总指挥">
            <Orb size={20} warmth={warmth} busy={running && !workers.length && !asks.length} /><em>Kin · 总指挥</em>
          </span>
          {allowed.map(p => {
            const labelText = expertName(p.id, allowed)
            const q = quotas?.get(p.id)
            const w = activeBySpecialist.get(p.id)
            const tip = [quotaTooltip(labelText, q), w ? `${w.phaseLabel}${w.stepText ? ' · ' + resolve(w.stepText) : ''}` : ''].filter(Boolean).join('\n')
            return <span key={p.id} data-working={w ? w.state : undefined} title={tip}>
              <SpecialistLogo {...p} size={22} />
            </span>
          })}
        </div>}
        <span className="ks-cut" title={issueReason ? resolve(issueReason) : undefined}>{folder} · 第 {generation} 轮{workers.length ? ' · ' + workers.map(a => a.title).join('、') : ''}
          {!concealed && stagedInputs.length > 0 && ` · 已投喂 ${stagedInputs.length} 份资料`}
          {!running && issueReason && ` · ${resolve(issueReason)}`}</span>
        {(room.error || error || stopError) && <button className="ks-btn ks-danger" title={stopError || room.error || error}
          onClick={() => { setStopError(undefined); reload() }}>{stopError ? '叫停失败' : '刷新中断'}，重试刷新</button>}
      </div>
    </header>
    <LiveBanner item={item} workers={workers} profiles={profiles} asksCount={asks.length} warmth={warmth} now={now} resolve={resolve} />
    {details && <Dialog panel title="任务详情" close={() => setDetails(false)}>
      <h3>{resolve(item.labelRef ?? item.label)}</h3>
      <div className="ks-progress"><Progress item={item} now={now} /></div>
      {!concealed && issueReason && (
        <div className="ks-issue-callout" role="status">
          <strong>{item.gateVerdict && item.gateVerdict !== 'passed' ? '复核说明' : '失败原因'}</strong>
          <p>{resolve(issueReason)}</p>
          {item.failureCode && <small>错误码：{item.failureCode}</small>}
        </div>
      )}
      {!concealed && <>
        <p>{folder === '临时工作区' ? folder : item.folder}</p>
        <p>{item.swarm ? '总指挥 · Kin（主脑统筹）' : item.team || item.crew ? '历史原生团队任务（已停止新建，仅保留记录与收尾）' : '单人后台任务'}</p>
        {item.tainted ? <p>隐私隔离模式</p> : item.swarm && <p>允许参与 · {allowed.map(p => expertName(p.id, allowed)).join('、') || '暂无'}</p>}
        <p>正在执行 · {workers.map(a => a.title + (a.stepText ? ' · ' + resolve(a.stepText) : '')).join('、') || '暂无'}</p>
        <p>已发言 · {item.spokenSpecialists?.map(nameOf).join('、') || '暂无'}</p>
        {!item.tainted && item.seatStates?.map(seat => <Seat key={seat.specialistId}
          item={item} seat={seat} quota={quotas?.get(seat.specialistId)} session={session} refresh={reload} />)}
        {!item.tainted && <Checkpoints key={id + '-' + generation} workId={id} running={running} refresh={reload} />}
        <Timeline item={item} messages={messages} resolve={resolve} />
        {stagedInputs.length > 0 && <section>
          <strong>已投喂只读材料 · {stagedInputs.length} 个</strong>
          <ul>{stagedInputs.map(({ name, bytes, note }, index) => (
            <li key={index}>{name} <small className="kin-dim">{formatSize(bytes) || '0 B'}{note && ' · ' + note}</small></li>
          ))}</ul>
        </section>}
      </>}
      <button className="ks-btn ks-primary" onClick={() => reload(true)}>刷新</button>
    </Dialog>}
    <Feed id={id} profiles={profiles} positions={positions} messages={messages} resolve={resolve} warmth={warmth} mentions={mentions} openFile={openFile} onScrolled={setScrolled}>
      {note && !messages.some(m => m.message === note) && (item.blind ? (
        <div className="ks-blind-wait" role="status">
          <Orb size={28} warmth={warmth} busy />
          <strong>{resolve(note)}</strong>
          <small>各位专家正在独立思考，全部完成后同时揭晓{running ? ` · 已进行 ${formatElapsed(item.still?.since ?? item.started, now)}` : ''}</small>
        </div>
      ) : running ? (
        !workers.length || isSpecialistDispatchProgress(note) ? null : <div className="ks-live-note">{formatWorkProgress(resolve(note))}</div>
      ) : (
        <article className="kin-room-message" data-from="kin">
          <Orb size={32} warmth={warmth} />
          <div className="ks-body">
            <header>
              <strong><KinWordmark /></strong>
              {item.swarm && <span className="ks-role-badge">总指挥</span>}
              {item.ended && <time>{clock(item.ended)}</time>}
            </header>
            <RichText text={resolve(note)} mentions={mentions} openFile={openFile} />
          </div>
        </article>
      ))}
      {!concealed && !room.data && item.swarm && !room.error && <p className="ks-muted">正在读取任务群…</p>}
      {!messages.length && !note && !workers.length && !running && !room.error && (room.data || !item.swarm) && <p className="ks-muted">还没有消息</p>}
      {workers.map(run => {
        const profile = profiles.find(p => p.id === run.specialistId)
        const runElapsed = formatElapsed(run.startedAt, now)
        return <div key={run.runId} className="ks-live-worker" data-state={run.state} data-brand={detectBrand(profile ?? run.specialistId)} role="status">
          <span className="ks-live-avatar" aria-hidden="true">
            <SpecialistLogo id={run.specialistId} backend={profile?.backend} model={profile?.model} size={32} />
          </span>
          <div className="ks-live-worker-body">
            <div className="ks-live-worker-head">
              <span className="ks-live-dot" aria-hidden="true" />
              <strong>{run.title}</strong>
              {run.independent && <small className="ks-live-independent">使用全新{run.mode !== 'yolo' && '只读'}会话，不沿用刚才的工作上下文</small>}
            </div>
            <div className="ks-live-worker-meta">
              <span className="ks-live-phase">{run.phaseLabel}</span>
              {run.stepText && <details className="ks-live-step"><summary>{summarizeProgress(resolve(run.stepText))}</summary>{resolve(run.stepText)}</details>}
              {run.waitText && <span className="ks-live-wait">{resolve(run.waitText)}</span>}
              {run.mode && <small>{approvals[run.mode]}</small>}
              {runElapsed && <span className="ks-live-timer">已进行 {runElapsed}</span>}
            </div>
          </div>
        </div>
      })}
      {running && !concealed && !workers.length && !asks.length && !messages.length && (
        <div className="ks-live-worker" data-from="kin" data-state="running" role="status">
          <span className="ks-live-avatar ks-live-avatar-dot" aria-hidden="true">
            <span className="ks-live-dot" />
          </span>
          <div className="ks-live-worker-body">
            <div className="ks-live-worker-head">
              <strong>{item.swarm ? 'Kin · 总指挥正在统筹' : '帮手正在工作中'}</strong>
            </div>
            <div className="ks-live-worker-meta">
              <span className="ks-live-step">{formatWorkProgress(resolve(note ?? '')) || (item.swarm ? '正在分析任务上下文并安排下一步' : '正在处理任务')}</span>
              <span className="ks-live-timer">已进行 {formatElapsed(item.still?.since ?? item.started, now)}</span>
            </div>
          </div>
        </div>
      )}
      {!concealed && verdict && (!issueReason || item.gateVerdict === 'passed') && <p className="ks-action">{verdict}</p>}
      {!concealed && !running && issueReason && (
        <div className="ks-issue-callout" role="status">
          <strong>{resolve(statusOf(item))}</strong>
          <p>{resolve(issueReason)}</p>
        </div>
      )}
      {!concealed && !!files.length && <Files files={files} id={id} open={setPreview} />}
      {!concealed && !item.tainted && item.state === 'done' && <RecipeChip key={id + '-' + generation} workId={id} recipeRevision={item.recipeRevision} />}
    </Feed>
    {!withdrawn && <Approval item={item} asks={asks} session={session} refresh={reload} resolve={resolve} openSeats={() => setDetails(true)} />}
    {!concealed && <Composer item={item} experts={allowed} profiles={config?.specialists ?? []} warmth={warmth} session={session} refresh={reload} />}
    {!concealed && preview !== undefined && <Dialog panel title={preview ? '产物预览' : '任务产物'} close={() => setPreview(undefined)}>
      {preview && <button className="ks-btn" onClick={() => setPreview('')}>← 全部产物</button>}
      {preview ? <Artifact key={JSON.stringify([generation, preview, artifact?.size, artifact?.mtimeMs])} file={artifact} files={files} id={id} />
        : files.length ? <Files files={files} id={id} open={setPreview} /> : <p>暂时没有产物</p>}
    </Dialog>}
  </div>
}


type SeatRequest = {
  id: string; expectedGeneration: number; specialistId: string; expectedSeatRev: number
  configVersion: number; mode: ApprovalMode; requestId: string
}
type SeatDraft = { mode?: ApprovalMode; attempt?: SeatRequest; pending?: boolean; error?: string; receipt?: SeatState }

const seatTiers: { value: ApprovalMode; short: string }[] = [
  { value: 'yolo', short: '全权' },
  { value: 'auto', short: '自动' },
  { value: 'kin-approve', short: 'Kin' },
  { value: 'human-approve', short: '人工' },
]

function Seat({ item, seat, quota, session, refresh }: {
  item: WorkItem; seat: SeatState; quota?: SpecialistQuota; session: StudioSession; refresh: (includeConfig?: boolean) => void
}) {
  const { id, generation = 1, configVersion } = item
  const { specialistId, seatRev } = seat
  const key = JSON.stringify([id, generation, specialistId])
  const [drafts, setDrafts] = session.seatDrafts
  const draft = drafts.get(key) ?? {}
  const update = (next: SeatDraft) => setDrafts(all => new Map(all).set(key, next))
  const mode = draft.mode ?? seat.mode
  const rolesHere = activeWorkersOf(item).filter(run => run.specialistId === specialistId)
    .map(run => ({ work: '执行', audit: '复核', polish: '润色' })[run.role] + (run.stepText ? ` · ${run.stepText}` : ` · ${run.phaseLabel}`))
  const apply = async () => {
    if (!configVersion || draft.pending || !draft.mode) return
    const attempt = draft.attempt ?? { id, expectedGeneration: generation, specialistId,
      expectedSeatRev: seatRev, configVersion, mode, requestId: crypto.randomUUID() }
    update({ mode, attempt, pending: true })
    try {
      const result = await api<SeatState>('api/kin/work/seat', attempt)
      if (result?.specialistId !== specialistId || result.mode !== mode || !Number.isSafeInteger(result.seatRev)
        || result.seatRev !== attempt.expectedSeatRev + 1) throw Error('未收到匹配的权限变更回执，请重试。')
      update({ receipt: result })
    } catch (error) {
      const conflict = (error as { status?: number }).status === 409
      update({ mode, attempt: conflict ? undefined : attempt,
        error: conflict ? '帮手设置有变，已保留你的选择。请刷新核对后重新确认。' : failure(error) })
    } finally { refresh(true) }
  }
  const inlineQuota = quotaInline(quota)
  const lowQuota = quota?.state === 'low' || quota?.state === 'limited' || (quota?.remainingPercent !== undefined && quota.remainingPercent < 20)
  return <section className="ks-seat">
    <strong>{nameOf(specialistId)} · {rolesHere?.join('、') || '未派发'}</strong>
    <span>当前 · {approvals[seat.mode]}{inlineQuota ? <> · <span className="ks-quota" data-low={lowQuota ? '' : undefined}>{inlineQuota}</span></> : null}</span>
    {item.state === 'running' && configVersion !== undefined && <>
      <div className="ks-row ks-seat-controls">
        <div className="ks-seat-tiers" role="group" aria-label={nameOf(specialistId) + ' 权限档位'}>
          {seatTiers.map(tier => <button key={tier.value} type="button" title={approvals[tier.value]}
            aria-pressed={mode === tier.value} disabled={draft.pending}
            onClick={() => update({ mode: tier.value })}>{tier.short}</button>)}
        </div>
        <select className="ks-seat-select-sr" aria-label={nameOf(specialistId) + ' 帮手权限'} value={mode} disabled={draft.pending}
          onChange={e => update({ mode: e.target.value as ApprovalMode })}>
          {Object.entries(approvals).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <button className="ks-btn ks-primary" disabled={draft.pending || (!draft.attempt && mode === seat.mode)}
          onClick={apply}>{draft.pending ? '调整中…' : '确认调整'}</button>
      </div>
      {mode === 'yolo' && <small>全权执行可在工作区外操作。</small>}
      {draft.error && <p className="ks-danger" role="alert">{draft.error}</p>}
      {draft.receipt && draft.receipt.seatRev >= seatRev && <small role="status">已调整为{approvals[draft.receipt.mode]}</small>}
    </>}
  </section>
}

function Output({ item, runId }: { item: WorkItem; runId: string }) {
  const [output, setOutput] = useState<WorkOutput>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const read = async () => {
    if (loading) return
    const offset = output?.nextOffset
    setLoading(true)
    setError(undefined)
    try {
      const page = await api<WorkOutput>('api/kin/work/output', { id: item.id,
        expectedGeneration: item.generation ?? 1, runId, offset })
      if (page?.runId !== runId || typeof page.text !== 'string' || !Number.isSafeInteger(page.codePoints))
        throw Error('全文回执不完整')
      const size = Array.from(page.text).length
      const end = (offset ?? 0) + size
      if (size > 4000 || end > page.codePoints || (output && page.codePoints !== output.codePoints)
        || (end === page.codePoints ? page.nextOffset !== undefined : !size || page.nextOffset !== end))
        throw Error('全文分页不完整')
      setOutput({ ...page, text: (output?.text ?? '') + page.text })
    } catch (reason) {
      const status = (reason as { status?: number }).status
      if (status && status < 500) setOutput(undefined)
      setError('未能读取全文。' + failure(reason))
    } finally { setLoading(false) }
  }
  return <div className="ks-output">
    {output && <pre>{output.text}</pre>}
    {error && <p className="ks-danger" role="alert">{error}</p>}
    {(!output || output.nextOffset !== undefined) && <button className="ks-btn" disabled={loading} onClick={read}>
      {loading ? '读取中…' : output ? '加载更多' : '查看全文'}
    </button>}
    {output && <button className="ks-btn" disabled={loading} onClick={() => setOutput(undefined)}>收起全文</button>}
  </div>
}

function Timeline({ item, messages, resolve }: { item: WorkItem; messages: WorkRoomMessage[]; resolve: Resolve }) {
  const events = messages.filter(m => m.generation === (item.generation ?? 1))
  const rows: { event: WorkRoomMessage; count: number }[] = []
  for (const event of events) {
    const last = rows.at(-1)
    if (last && event.kind === 'status' && !event.approval && last.event.kind === 'status' && !last.event.approval &&
        last.event.runId === event.runId && last.event.specialistId === event.specialistId && last.event.message === event.message)
      last.count++
    else rows.push({ event, count: 1 })
  }
  const recent = item.recent
  const missing = recent && recent.runId !== item.auditRunId && !events.some(e => e.seq === recent.seq)
  return <>
    {!!item.gateRejections && <p>本轮门禁已拒绝 {item.gateRejections} 次{item.awaitingAdjustment && ' · 待调整'}</p>}
    {item.auditRunId && <section><strong>终审报告</strong><Output key={item.auditRunId} item={item} runId={item.auditRunId} /></section>}
    {missing && recent.runId && resolve(recent.message) !== '（内容已撤回）' && <Output key={recent.runId} item={item} runId={recent.runId} />}
    <details className="ks-timeline">
      <summary>时间线 · {events.length} 条</summary>
      {rows.map(({ event, count }) => {
        const text = resolve(event.message)
        const readable = !event.retracted && text !== '（内容已撤回）' && event.kind === 'speech' &&
          !['master', 'owner', 'kin', 'kin-approver'].includes(event.specialistId) &&
          (!event.seatOutcome || event.seatOutcome === 'ok') && event.runId !== item.auditRunId
        return <div key={event.seq}>
          <strong>{nameOf(event.specialistId)}</strong>
          {event.timestamp && <time>{clock(event.timestamp)}</time>}
          <p>{text}{count > 1 && <b> ×{count}</b>}</p>
          {readable && <Output key={event.runId} item={item} runId={event.runId} />}
        </div>
      })}
    </details>
  </>
}

type FeedGroup =
  | { kind: 'status'; items: WorkRoomMessage[] }
  | { kind: 'blind'; batchId: string; items: WorkRoomMessage[] }
  | { kind: 'single'; items: [WorkRoomMessage] }

const seatOutcomeText: Record<string, string> = {
  failed: '执行失败', timeout: '已超时', aborted: '已中止',
}

function groups(messages: WorkRoomMessage[]): FeedGroup[] {
  const result: FeedGroup[] = []
  for (const message of messages) {
    const last = result.at(-1)
    if (last?.kind === 'status' && message.kind === 'status' && !message.approval
      && message.timestamp && !separator(last.items.at(-1), message)) {
      last.items.push(message)
    } else if (message.kind === 'status' && !message.approval) {
      result.push({ kind: 'status', items: [message] })
    } else if (message.kind === 'speech' && !message.approval && message.batchId) {
      if (last?.kind === 'blind' && last.batchId === message.batchId && !separator(last.items.at(-1), message)) {
        last.items.push(message)
      } else {
        result.push({ kind: 'blind', batchId: message.batchId, items: [message] })
      }
    } else {
      result.push({ kind: 'single', items: [message] })
    }
  }
  return result
}

function separator(prev: WorkRoomMessage | undefined, event: WorkRoomMessage) {
  const date = event.timestamp == null ? '' : day(event.timestamp)
  return [date && (prev?.timestamp == null || day(prev.timestamp) !== date) ? date : '',
    prev?.generation !== event.generation ? `第 ${event.generation} 轮` : ''].filter(Boolean).join(' · ')
}

function buildMentionMap(profiles: SpecialistProfile[]) {
  const map = new Map<string, string>([
    ['kin', 'Kin'],
    ['master', 'Kin'],
    ['总指挥', 'Kin'],
    ['claude', 'Claude Code'],
    ['claude code', 'Claude Code'],
    ['codex', 'Codex'],
    ['agy', 'Antigravity'],
    ['antigravity', 'Antigravity'],
  ])
  for (const p of profiles) {
    const label = expertName(p.id, profiles)
    map.set(p.id.toLowerCase(), label)
    map.set(label.toLowerCase(), label)
  }
  return map
}

function Feed({ id, profiles, messages, positions, resolve, warmth, mentions, openFile, onScrolled, children }: {
  profiles: SpecialistProfile[]
  id: string; messages: WorkRoomMessage[]; positions: Map<string, Position>; resolve: Resolve; warmth: number
  mentions: ReadonlyMap<string, string>; openFile: (path: string, label: string) => (() => void) | undefined
  onScrolled?: (scrolled: boolean) => void; children: ReactNode
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const pos = useRef(positions.get(id) ?? { top: 0, pinned: true, seen: 0 })
  const [unread, setUnread] = useState(0)
  const [stackedBatches, setStackedBatches] = useState<Record<string, boolean>>({})
  const latest = messages.at(-1)?.seq ?? 0
  const restored = useRef(false)
  const follow = () => {
    const el = scroll.current
    if (!el?.clientHeight) return
    if (pos.current.pinned) el.scrollTop = el.scrollHeight
    else if (!restored.current && latest) el.scrollTop = pos.current.top
    if (latest) restored.current = true
    onScrolled?.(el.scrollTop > 4)
  }
  useLayoutEffect(() => {
    positions.set(id, pos.current)
    follow()
    if (pos.current.pinned) pos.current.seen = latest
    else setUnread(messages.filter(m => m.seq > pos.current.seen).length)
    if (!content.current || !scroll.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(follow)
    observer.observe(content.current)
    observer.observe(scroll.current)
    return () => observer.disconnect()
  }, [latest])
  function jump(seq: number) {
    const node = content.current?.querySelector<HTMLElement>(`[data-seq="${seq}"]`)
    if (!node) return
    pos.current.pinned = false
    const log = node.closest('details')
    if (log) log.open = true
    node.scrollIntoView({ block: 'center' })
    const viewport = scroll.current
    if (viewport) {
      pos.current.pinned = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 12
      onScrolled?.(viewport.scrollTop > 4)
    }
    node.classList.remove('ks-highlight')
    void node.offsetWidth
    node.classList.add('ks-highlight')
  }
  const rows = groups(messages)
  const bySeq = new Map(messages.map(m => [m.seq, m]))
  return <div className="ks-feed">
    <div className="ks-viewport" ref={scroll} role="region" aria-label="任务群" tabIndex={0}
      onScroll={e => {
        const el = e.currentTarget
        if (!el.clientHeight) return
        const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 12
        pos.current.top = el.scrollTop
        pos.current.pinned = pinned
        onScrolled?.(el.scrollTop > 4)
        if (pinned) {
          pos.current.seen = latest
          setUnread(0)
        }
      }}>
      <div className="ks-reading" ref={content} onClickCapture={e => {
        if (!(e.target as Element).closest('summary')) return
        const viewport = scroll.current
        if (!viewport) return
        pos.current.pinned = false
        requestAnimationFrame(() => {
          pos.current.pinned = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 12
        })
      }}>
        {rows.map((group, index) => {
          const event = group.items[0]
          const prev = rows[index - 1]?.items.at(-1)
          const line = separator(prev, event)
          if (group.kind === 'blind' && group.items.length >= 2) {
            const stacked = !!stackedBatches[group.batchId]
            return <Fragment key={event.seq}>
              {line && <div className="ks-divider">{line}</div>}
              <section className="ks-blind-group" aria-label="独立盲评对比" data-stacked={stacked ? '' : undefined}>
                <header className="ks-blind-head">
                  <div className="ks-blind-title">
                    <Orb size={18} warmth={warmth} />
                    <strong>各想各的 · 独立盲评 {group.items.length} 席</strong>
                    <span className="ks-blind-mentions">
                      {group.items.map(m => <span key={m.seq} className="kin-rt-mention">@{expertName(m.specialistId, profiles)}</span>)}
                    </span>
                  </div>
                  <button type="button" className="ks-btn ks-blind-toggle"
                    onClick={() => setStackedBatches(cur => ({ ...cur, [group.batchId]: !cur[group.batchId] }))}>
                    {stacked ? '切为并排对比' : '切为流式展开'}
                  </button>
                </header>
                <div className="ks-blind-cards">
                  {group.items.map(m => {
                    const who = m.specialistId
                    const profile = profiles.find(p => p.id === who)
                    const from = who === 'owner' ? 'owner' : ['master', 'kin', 'kin-approver'].includes(who) ? 'kin' : 'specialist'
                    const outcome = m.seatOutcome && m.seatOutcome !== 'ok' ? seatOutcomeText[m.seatOutcome] : undefined
                    return <article key={m.seq} className="kin-room-message ks-blind-card" data-seq={m.seq}
                      data-from={from} data-brand={from === 'specialist' ? detectBrand(profile ?? who) : undefined}>
                      <div className="ks-body" title={`第 ${m.generation} 轮 · #${m.seq}`}>
                        <header>
                          {from === 'kin' ? <Orb size={20} warmth={warmth} />
                            : from === 'owner' ? <span className="ks-avatar ks-owner ks-owner-sm" aria-hidden="true">你</span>
                            : <SpecialistLogo className="ks-avatar" id={who} backend={profile?.backend} model={profile?.model} size={20} />}
                          <strong>{from === 'kin' ? <KinWordmark /> : nameOf(who)}</strong>
                          {outcome && <span className="ks-blind-outcome">{outcome}</span>}
                          {m.timestamp != null && <time>{clock(m.timestamp)}</time>}
                        </header>
                        <RichText text={resolve(m.message)} mentions={mentions} openFile={openFile} />
                      </div>
                    </article>
                  })}
                </div>
              </section>
            </Fragment>
          }
          const speaker = event.specialistId
          const name = nameOf(speaker)
          const profile = profiles.find(p => p.id === speaker)
          const from = speaker === 'owner' ? 'owner' : ['master', 'kin', 'kin-approver'].includes(speaker) ? 'kin' : 'specialist'
          const receipt = event.approval
          const source = event.source_seq == null ? undefined : bySeq.get(event.source_seq)
          const prevWasBlind = rows[index - 1]?.kind === 'blind' && (rows[index - 1]?.items.length ?? 0) >= 2
          const combined = !!event.timestamp && !line && !prevWasBlind && prev?.specialistId === speaker && prev.kind !== 'status' && event.kind !== 'status'
          const text = resolve(event.message)
          return <Fragment key={event.seq}>
            {line && <div className="ks-divider">{line}</div>}
            {group.kind === 'status' && group.items.length > 1 ? <details className="ks-log">
              <summary>执行记录 · {group.items.length} 条</summary>
              {group.items.map(m => <p key={m.seq} data-seq={m.seq}>{nameOf(m.specialistId)} · {resolve(m.message)}</p>)}
            </details> : receipt && text !== '（内容已撤回）' ? (
              <div className="ks-action" data-seq={event.seq}>
                {receipt.reviewer === 'kin-approver' ? 'Kin' : '你'}
                {receipt.decision === 'allow' ? '已允许' : receipt.decision === 'deny' ? '已拒绝' : '已转交人工确认'}
                {receipt.targetSpecialistId && ' ' + nameOf(receipt.targetSpecialistId)}
                {receipt.action && `（${resolve(receipt.action)}）`}
                {receipt.reason && <small>{resolve(receipt.reason)}</small>}
              </div>
            ) : event.kind === 'status' ? <div className="ks-action" data-seq={event.seq}>{name} · {text}</div> : (
              <article className="kin-room-message" data-seq={event.seq} data-combined={combined || undefined}
                data-from={from} data-brand={from === 'specialist' ? detectBrand(profile ?? speaker) : undefined}>
                {!combined && (from === 'kin' ? <Orb size={32} warmth={warmth} />
                  : from === 'owner' ? <span className="ks-avatar ks-owner" aria-hidden="true">你</span>
                  : <SpecialistLogo className="ks-avatar" id={speaker} backend={profile?.backend} model={profile?.model} size={32} />)}
                <div className="ks-body" title={`第 ${event.generation} 轮 · #${event.seq}`}>
                  {!combined && <header><strong>{from === 'kin' ? <KinWordmark /> : name}</strong>{from === 'kin' && <span className="ks-role-badge">总指挥</span>}{event.timestamp != null && <time>{clock(event.timestamp)}</time>}</header>}
                  {event.kind === 'relay' && <>
                    <button className="ks-quote" disabled={!source} onClick={() => source && jump(source.seq)}>
                      {name}{event.target && ' → ' + nameOf(event.target)} · {source ? resolve(source.message) : '原消息不可用'}
                    </button>
                    {event.chain.length > 2 && <details className="ks-log"><summary>传话路径</summary>{event.chain.map(nameOf).join(' → ')}</details>}
                  </>}
                  <RichText text={text} mentions={mentions} openFile={openFile} />
                </div>
              </article>
            )}
          </Fragment>
        })}
        {children}
      </div>
    </div>
    {unread > 0 && <button className="ks-btn ks-jump" onClick={() => {
      pos.current.pinned = true
      pos.current.seen = latest
      setUnread(0)
      follow()
    }}>↓ {unread} 条新消息</button>}
  </div>
}

const seenApprovals = new Set<string>()


type AskCard = {
  id: string; kind: 'approval' | 'question'; summary: string; detail?: string; reason?: string
  gate?: boolean; specialistId?: string; proposedMode?: ApprovalMode
}
type AskDraft = { text?: string; requestId?: string; pending?: AskCard; error?: string; receipt?: string }

function cardsFor({ asks, waiting, pendingApproval: legacy }: WorkItem): AskCard[] {
  const rows = asks ?? waiting?.map(a => ({ ...a, kind: 'approval' as const }))
  if (!rows?.length && !asks && legacy) return [{ id: legacy.id, kind: 'approval', summary: legacy.question,
    detail: legacy.fullDetail ?? legacy.detail }]
  return (rows ?? []).map((row): AskCard => {
    if (row.kind === 'question') return { ...row, id: row.askId, summary: row.question }
    const same = legacy?.id === row.id ? legacy : undefined
    const extra = same?.detail
    const detail = same?.fullDetail || row.detail || extra
    const reason = extra && detail && extra.endsWith('\n' + detail) ? extra.slice(0, -detail.length - 1)
      : extra && detail && !detail.includes(extra) && extra !== row.summary ? extra : undefined
    return { ...row, detail, reason, gate: row.tool === 'work_run_gate' }
  })
}

function Approval({ item, asks, session, resolve, refresh, openSeats }: {
  item: WorkItem; asks: AskCard[]; session: StudioSession; resolve: Resolve; refresh: () => void; openSeats: () => void
}) {
  const { id, generation = 1 } = item
  const [answers, setAnswers] = session.answers
  const key = (askId: string) => JSON.stringify([id, generation, askId])
  const [selected, setSelected] = useState<string>()
  const unresolved = asks.filter(a => !answers.get(key(a.id))?.receipt)
  const question = unresolved.find(a => a.id === selected) ?? unresolved[0]
  const previous = useRef(question?.id)
  const previousDraft = previous.current && answers.get(key(previous.current))
  const current = (previousDraft && previousDraft.pending) || question
  const card = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!current) return
    previous.current = current.id
    if (seenApprovals.has(current.id) || !card.current) return
    seenApprovals.add(current.id)
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      card.current.animate?.([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 160, easing: 'cubic-bezier(.23, 1, .32, 1)' })
    }
  }, [current?.id])
  const adjusting = item.awaitingAdjustment || item.adjustment
  const adjustment = adjusting && <div className="ks-adjust">门禁待调整 · 已拒绝 {item.gateRejections ?? 0} 次，等 Kin 修改方案</div>
  if (!current) return <div className="ks-receipt" role="status">
    {previousDraft ? previousDraft.receipt || previousDraft.error || '这次确认已失效' : previous.current && '这次确认已失效'}
    {adjustment}
  </div>
  const askId = current.id
  const draft = answers.get(key(askId)) ?? {}
  const pending = !!draft.pending
  const update = (next: AskDraft) => setAnswers(all => new Map(all).set(key(askId), next))
  const text = draft.text?.trim()
  const submit = async (allow?: boolean) => {
    if (pending || (current.kind === 'question' ? !text : allow === undefined)) return
    const requestId = draft.requestId ?? crypto.randomUUID()
    const attempt = { text: draft.text, requestId }
    update({ ...attempt, pending: current })
    try {
      if (current.kind === 'question') {
        const body: OwnerReply = { id, expectedGeneration: generation, askId, requestId, text: text! }
        const res = await api<{ accepted: boolean; askId: string }>('api/kin/work/reply', body)
        if (res?.accepted !== true || res.askId !== askId) throw Error('未收到这道问题的答复回执。')
        update({ receipt: '已答复 Kin' })
      } else {
        const res = await api<{ answered: boolean; allow: boolean }>('api/kin/work/answer',
          { id, approvalId: askId, expectedGeneration: generation, allow })
        if (res?.answered !== true || res.allow !== allow) throw Error('未收到与本次决定一致的审批回执。')
        update({ receipt: allow ? '已允许这一次' : '已拒绝' })
      }
    } catch (error) {
      update({ ...attempt, error: (error as { status?: number }).status === 409 ? '这项请求有变化，请刷新核对。' : failure(error) })
    } finally { refresh() }
  }
  const waitingRun = item.doing?.find(run => run.waits?.some(wait => wait.kind === 'permission' && wait.approvalId === askId))
  const seat = seatOf(item, current.specialistId ?? waitingRun?.specialistId)
  return <div className="ks-approval-wrap">
    {adjustment}
    {unresolved.length > 1 && <div className="ks-ask-tabs" role="group" aria-label="待处理事项">
      {unresolved.map((a, i) => <button key={a.id} className="ks-btn" disabled={pending} aria-pressed={a.id === askId}
        onClick={() => setSelected(a.id)}>{i + 1} · {a.kind === 'question' ? '提问' : a.gate ? '门禁' : '审批'}</button>)}
    </div>}
    <div className="ks-approval" key={askId} role="alert" ref={card}>
      <strong>{current.gate && '门禁审批 · '}{resolve(current.summary)}</strong>
      {current.reason && <p>{resolve(current.reason)}</p>}
      {current.detail && current.detail !== current.summary && <details className="ks-approve-detail">
        <summary>查看完整审批内容</summary>
        <pre>{resolve(current.detail)}</pre>
      </details>}
      {seat && !item.blind && <p>{nameOf(seat.specialistId)} · {approvals[seat.mode]}
        {current.proposedMode && <button className="ks-btn" onClick={openSeats}>建议改为{approvals[current.proposedMode]} · 查看帮手</button>}
      </p>}
      {draft.error && <p>{current.kind === 'question' ? '答复失败，可重试。' : '确认失败，可重试。'}{draft.error}</p>}
      {current.kind === 'question' ? <>
        <textarea rows={2} aria-label="回答 Kin" placeholder="写下你的答复…" value={draft.text ?? ''} disabled={pending}
          onChange={e => update({ text: e.target.value })} />
        <div className="ks-row">
          {current.proposedMode && <span>文字答复不会更改权限。</span>}
          <button className="ks-btn" disabled={pending || !text} onClick={() => submit()}>{pending ? '处理中…' : '发送答复'}</button>
        </div>
      </> : <div className="ks-row">
        <button className="ks-btn" disabled={pending} onClick={() => submit(false)}>拒绝</button>
        <button className="ks-btn" disabled={pending} onClick={() => submit(true)}>{pending ? '处理中…' : '允许这一次'}</button>
      </div>}
    </div>
  </div>
}

function Composer({ item, experts, profiles, warmth, session, refresh }: {
  item: WorkItem; experts: SpecialistProfile[]; profiles: SpecialistProfile[]; warmth: number; session: StudioSession; refresh: (includeConfig?: boolean) => void
}) {
  const { id, generation = 1 } = item
  const [drafts, setDrafts] = session.drafts
  const draft = drafts.get(id) ?? { message: '' }
  const { sending: busy = false, error } = draft
  const update = (next: Draft, requestId?: string) => {
    setDrafts(current => {
      if (requestId && current.get(id)?.attempt?.requestId !== requestId) return current
      return new Map(current).set(id, next)
    })
  }
  const recipientName = (id: string) => expertName(id, profiles)
  const [anchor, setAnchor] = useState<number>()
  const [index, setIndex] = useState(0)
  const box = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const recipients = extractClientKinRefs(draft.message).length ? [] : experts
  const target = recipients.find(p => p.id === draft.target)
  const human = target?.approvalMode === 'human-approve'
  const running = item.state === 'running'
  const open = anchor !== undefined && recipients.length > 0
  const selected = index % (recipients.length || 1)
  const hint = target ? (running ? '将结束当前轮次，' : '将开始新一轮任务，') +
    (human ? `并授权 ${recipientName(target.id)} 执行这一次要求。` : `由 ${recipientName(target.id)} 先处理这条要求。`)
    : running ? '将结束当前轮次，并按新要求重新安排任务。' : '将根据这条要求开始新一轮任务。'
  const change = (message: string, target?: string) => {
    update({ message, target })
  }
  const choose = (p: SpecialistProfile, toggle = false) => {
    const text = draft.message
    const offset = anchor ?? -1
    change(offset < 0 ? text : text.slice(0, offset) + text.slice(offset + 1), toggle && target?.id === p.id ? undefined : p.id)
    setAnchor(undefined)
    box.current?.focus()
    if (offset >= 0) requestAnimationFrame(() => box.current?.setSelectionRange(offset, offset))
  }
  const invalidTarget = !!draft.target && !target
  const disabled = busy || !draft.message.trim() || invalidTarget
  const send = async () => {
    if (disabled) return
    const text = draft.message.trim()
    const attempt = tellAttempt({ ...item, generation }, text, target?.id, human, draft.attempt)
    const { requestId } = attempt
    update({ ...draft, attempt, sending: true, error: undefined })
    setAnchor(undefined)
    try {
      const res = await api<{ sent: boolean }>('api/kin/work/tell', attempt.body)
      if (res?.sent !== true) throw new Error('未收到发送回执，已保留草稿。请核对任务进度后重试。')
      update({ message: '' }, requestId)
      refresh()
    } catch (reason) {
      const conflict = (reason as { status?: number }).status === 409
      const detail = failure(reason)
      const error = detail === 'approval-mode-changed' ? '审批方式已变更，请刷新核对后再发送。'
        : conflict ? '任务已换轮或配置已变更，请刷新核对后重新发送。' + (detail === 'generation-conflict' ? '' : detail) : detail
      update({ ...draft, attempt: conflict ? undefined : attempt, sending: false, error }, requestId)
      refresh(true)
    }
  }
  return <div className="ks-composer">
    <div className="ks-reading">
      <div className="ks-box" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setAnchor(undefined) }}>
        {recipients.length > 0 && <div className="ks-quick-members" role="group" aria-label="@成员">
          <span className="ks-quick-lead" data-active={!draft.target || undefined}>
            <Orb size={15} warmth={warmth} />
            {!draft.target ? '默认由总指挥 Kin 统筹' : '总指挥 Kin'}
          </span>
          {recipients.map(p => <button className="ks-btn" key={p.id} disabled={busy} aria-pressed={target?.id === p.id}
            onMouseDown={e => e.preventDefault()} onClick={() => choose(p, true)}>
            <SpecialistLogo {...p} size={16} />
            @{recipientName(p.id)}
          </button>)}
        </div>}
        {open && <div className="ks-mentions" role="listbox" id="ks-mentions" aria-label="选择收件人">
          {recipients.map((p, i) => <button key={p.id} id={`ks-option-${i}`} role="option" aria-selected={i === selected}
            tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => choose(p)}>
            <SpecialistLogo {...p} size={20} />
            @{recipientName(p.id)} <small>{approvals[p.approvalMode ?? 'auto']}</small>
          </button>)}
        </div>}
        {draft.target && <button className="ks-btn ks-chip" disabled={busy} onClick={() => { change(draft.message); box.current?.focus() }}
          aria-label="移除收件人">
          <SpecialistLogo id={draft.target} backend={target?.backend} model={target?.model} size={16} />
          @{recipientName(draft.target)} {target && item.seatStates && approvals[target.approvalMode ?? 'auto']} <Close size={13} />
        </button>}
        <div className="ks-row">
          {!!recipients.length && <button className="ks-btn" disabled={busy} aria-label="选择收件人" aria-expanded={open}
            onClick={() => { setAnchor(open ? undefined : -1); setIndex(0); box.current?.focus() }}>@</button>}
          <textarea ref={box} value={draft.message} rows={1} aria-label="补充要求"
            placeholder={!running && !item.swarm ? '任务已完成，输入新想法继续下一轮…' : '补充要求…'} disabled={busy}
            aria-controls={open ? 'ks-mentions' : undefined} aria-activedescendant={open ? `ks-option-${selected}` : undefined}
            onCompositionStart={() => { composing.current = true; setAnchor(undefined) }}
            onCompositionEnd={() => { composing.current = false }}
            onChange={e => {
              const { value, selectionStart } = e.currentTarget
              change(value, draft.target)
              const at = selectionStart - 1
              setAnchor(!composing.current && recipients.length && /[@＠]/.test(value[at]) && value.length > draft.message.length ? at : undefined)
              setIndex(0)
            }}
            onKeyDown={e => {
              if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return
              if (open && e.key === 'Escape') {
                e.stopPropagation()
                setAnchor(undefined)
              } else if (open && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                e.preventDefault()
                const next = (selected + (e.key === 'ArrowDown' ? 1 : -1) + recipients.length) % recipients.length
                setIndex(next)
                document.getElementById(`ks-option-${next}`)?.scrollIntoView({ block: 'nearest' })
              } else if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (open) choose(recipients[selected])
                else void send()
              }
            }} />
        </div>
      </div>
      {error && <p className="ks-danger" role="alert">{error}</p>}
      <div className="ks-row ks-start">
        <span role="status" className={invalidTarget ? 'ks-danger' : undefined}>
          {invalidTarget ? '这位专家已不可用，请移除收件人。' : item.swarm ? hint : running ? '给帮手捎句话' : '将沿用原工作区和产物继续新一轮对话。'}
        </span>
        <button className="ks-btn ks-primary" disabled={disabled} onClick={send}>
          {busy ? '发送中…' : human ? '授权并发送' : item.swarm ? '开始下一轮' : running ? '发送' : '继续下一轮'}
        </button>
      </div>
    </div>
  </div>
}

const imageFile = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i
const documentFile = /\.(md|markdown|txt|log|csv|tsv|jsonl?|ya?ml|toml|[mc]?[jt]sx?|css|scss|sh|py|rb|rs|go|java|swift|c|cpp|h|sql|xml|diff|patch)$/i

function Files({ id, files, open }: { id: string; files: WorkFile[]; open: (path: string) => void }) {
  return <div className="ks-files">
    {files.map(file => <button key={file.path} title={workFileName(file, files)} onClick={() => open(file.path)}>
      {imageFile.test(file.name) && <img loading="lazy" src={workFileUrl(id, file)} alt="" />}
      <span>{workFileName(file, files)}</span>
      <small>{formatSize(file.size)}</small>
    </button>)}
  </div>
}

function Artifact({ id, file, files }: { id: string; file?: WorkFile; files: WorkFile[] }) {
  const [text, setText] = useState<string>()
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState<string>()
  const url = file && workFileUrl(id, file)
  const readable = file && documentFile.test(file.name)
  useEffect(() => {
    if (!readable || !url) return
    setText(undefined)
    setError(undefined)
    setCopied(undefined)
    const abort = new AbortController()
    void fetch(url, { signal: abort.signal }).then(response => {
      if (!response.ok) throw Error('文件无法读取')
      return response.text()
    }).then(setText).catch(reason => { if (!abort.signal.aborted) setError(failure(reason)) })
    return () => abort.abort()
  }, [url, readable, file?.size, file?.mtimeMs])
  if (!file || !url) return <p>产物已不可用</p>
  return <>
    <h3>{workFileName(file, files)}</h3>
    <div className="ks-row">
      <a href={url} rel="noopener noreferrer" target="_blank">打开</a>
      <a href={url} download={file.name}>下载</a>
      {text !== undefined && <button className="ks-btn" onClick={async () => setCopied(await copyText(text) ? '已复制' : '复制失败')}>{copied ?? '复制'}</button>}
    </div>
    {imageFile.test(file.name) ? <img src={url} alt={file.name} onError={() => setError('图片无法读取')} />
      : /\.html?$/i.test(file.name) ? <iframe title={file.name} src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" />
      : readable && text !== undefined ? /\.(md|markdown)$/i.test(file.name) ? <RichText text={text} />
        : <pre><code>{text}</code></pre>
      : readable && !error ? <p>正在读取…</p> : null}
    {error && <p role="alert">{error}</p>}
  </>
}
