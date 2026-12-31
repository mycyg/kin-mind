import { summarizeProgress } from '../lg/words/tools.js'
/**
 * 手头的活: what she has handed to her helpers for the owner (src/steward/work.ts) — what, in which
 * folder, how far, inline approvals, output files, a quick "捎句话" input, and a way to stop it;
 * for work a team does, who is on the team and its task board. Nothing shows while there is nothing to show.
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { api, invalidateApi, useApi, useNowTick, useSensitiveRefs, type OrchestratorStatusData, type WorkSummary, type WorkRoomResponse } from '../api.js'
import {
  activeWorkersOf, ago, clock, day, formatElapsed, formatSize, formatWorkProgress, isSpecialistDispatchProgress,
  workFileName, workFileUrl, workFolder, MEMBERS, STATES, TASKS, VERDICTS, approvals, seatOf, tellAttempt,
  type TellAttempt, type WorkItem,
} from './work-helpers.js'
import { SpecialistLogo, specialistLabel } from './brand-icons.js'
export * from './work-helpers.js'

const mention = /^@([\w-][\w.-]*)(?:\s+|$)/

export function Work() {
  const { data, reload } = useApi<WorkSummary>('api/kin/work', d =>
    d?.work?.some(i => i.state === 'running') ? 2_000 : 10_000)
  const [stopping, setStopping] = useState<string>()
  const [answering, setAnswering] = useState<string>()
  const [telling, setTelling] = useState<Record<string, boolean>>({})
  const [tellOpen, setTellOpen] = useState<Record<string, boolean>>({})
  const [tellDraft, setTellDraft] = useState<Record<string, string>>({})
  const [tellStatus, setTellStatus] = useState<Record<string, string>>({})
  const tellReqRef = useRef<Record<string, TellAttempt>>({})
  const [error, setError] = useState<string>()
  const items = data?.work ?? []
  const hasRunning = items.some(item => item.state === 'running')
  const now = useNowTick(hasRunning)
  const [roomOpen, setRoomOpen] = useState<Record<string, boolean>>({})
  const { resolve } = useSensitiveRefs(items.flatMap(item => [
    item.labelRef, item.label, ...(item.blind ? [] : [item.resultRef, item.result, item.progress,
      ...activeWorkersOf(item).flatMap(w => [w.stepText, w.waitText])]),
    item.pendingApproval?.question, item.pendingApproval?.detail, item.pendingApproval?.fullDetail,
  ]))
  const choosing = items.some(item => item.swarm && !item.blind && tellOpen[item.id])
  const { data: status, error: statusError, reload: reloadStatus } = useApi<OrchestratorStatusData>(choosing ? 'api/kin/orchestrator/status' : undefined)
  if (!items.length) return null

  const refresh = () => {
    invalidateApi('api/kin/work')
    if (choosing) void reloadStatus()
    void reload()
  }

  const failed = (reason: Error & { status?: number }) => {
    if (/approval-mode-changed|审批方式/.test(reason.message)) {
      setError('这位专家需要人工审批。请进入「蜂群」，打开该任务，选择专家后点击「授权并发送」。')
      refresh()
    } else if (reason.status === 409 || /generation-conflict|\b409\b/.test(reason.message)) {
      setError('任务已换轮或帮手设置有变，请刷新并核对后再试。')
      refresh()
    } else setError(reason.message)
  }

  const stop = (item: WorkItem) => {
    const { id } = item
    setStopping(id)
    setError(undefined)
    void api('api/kin/work/stop', { id, expectedGeneration: item.generation })
      .then(() => refresh())
      .catch(failed)
      .finally(() => setStopping(undefined))
  }

  const answer = (item: WorkItem, approvalId: string, allow: boolean) => {
    const { id } = item
    const key = `${id}:${approvalId}`
    if (answering === key) return
    setAnswering(key)
    setError(undefined)
    void api<{ answered?: boolean; allow?: boolean }>('api/kin/work/answer', { id, approvalId, allow, expectedGeneration: item.generation })
      .then((res) => {
        if (res?.answered !== true || res.allow !== allow) throw new Error('未收到与本次决定一致的审批回执。')
        refresh()
      })
      .catch(failed)
      .finally(() => setAnswering((now) => (now === key ? undefined : now)))
  }

  const tell = (item: WorkItem) => {
    const { id } = item
    const draft = (tellDraft[id] ?? '').trim()
    const member = item.swarm ? draft.match(mention) : null
    const target = member?.[1]
    const message = draft.slice(member?.[0].length ?? 0)
    if (!message || telling[id]) return
    const attempt = tellAttempt(item, message, target, false, tellReqRef.current[id])
    tellReqRef.current[id] = attempt
    setTelling((now) => ({ ...now, [id]: true }))
    setError(undefined)
    void api<{ sent?: boolean }>('api/kin/work/tell', attempt.body)
      .then((res) => {
        if (res?.sent !== true) throw new Error('未收到发送确认回执，请重试。')
        delete tellReqRef.current[id]
        setTellDraft((now) => ({ ...now, [id]: '' }))
        setTellStatus((now) => ({ ...now, [id]: target ? `已捎话给 @${specialistLabel(target)}` : '已捎话给帮手' }))
        refresh()
      })
      .catch(reason => {
        if (reason.status === 409) delete tellReqRef.current[id]
        failed(reason)
      })
      .finally(() => setTelling((now) => ({ ...now, [id]: false })))
  }

  return (
    <section className="kin-card">
      <h3 className="kin-card-title">手头的活</h3>
      <ul className="kin-list kin-list-scroll" tabIndex={0}>
        {items.map((item) => {
          const where = workFolder(item)
          const label = resolve(item.labelRef ?? item.label)
          const workers = activeWorkersOf(item)
          const rawNote = item.blind ? '盲评中 · 已完成 ' + item.blind.completed + '/' + item.blind.total : item.state === 'running' ? item.progress : item.resultRef ?? item.result
          const note = item.state === 'running' && !item.blind
            ? (workers.length && isSpecialistDispatchProgress(rawNote) ? undefined : formatWorkProgress(rawNote ? resolve(rawNote) : undefined) || undefined)
            : rawNote ? resolve(rawNote) : undefined
          const toolLine = item.state === 'running' && !item.blind && rawNote?.startsWith('在用 ') && note
            ? <details><summary>{summarizeProgress(rawNote, note)}</summary>{rawNote}</details> : undefined
          const runningElapsed = item.state === 'running' ? formatElapsed(item.still?.since ?? item.started, now) : ''
          const draft = tellDraft[item.id] ?? ''
          const changeDraft = (value: string) => {
            delete tellReqRef.current[item.id]
            setTellDraft(now => ({ ...now, [item.id]: value }))
            setTellStatus(now => ({ ...now, [item.id]: '' }))
          }
          const isTemp = where === '临时工作区'
          const approval = item.pendingApproval
          const approvalKey = approval ? `${item.id}:${approval.id}` : ''
          return (
            <li key={item.id} className="kin-work" data-state={item.state}>
              <div className="kin-work-main">
                <p className="kin-work-what">
                  <span className="kin-tag">
                    {item.state === 'running' && <span className="kin-live-dot" aria-hidden="true" />}
                    {STATES[item.state]}
                  </span>
                  {item.swarm ? <>
                    <span className="kin-tag kin-swarm-tag">蜂群 · g{item.generation ?? 1}</span>
                    {item.gateVerdict ? <span className="kin-tag kin-gate" data-verdict={item.gateVerdict}>
                      {VERDICTS[item.gateVerdict] ?? item.gateVerdict}
                    </span> : null}
                  </> : null}
                  {label}
                </p>
                <p className="kin-work-where" title={isTemp ? undefined : item.folder}>
                  {where} · {item.state === 'running' ? (runningElapsed ? `已进行 ${runningElapsed}` : `${ago(item.started)}开始`) : ago(item.ended)}
                </p>
                {item.state === 'running' && !item.blind && (workers.length > 0 || item.swarm) ? (
                  <div className="kin-work-live" role="status">
                    {workers.length > 0 ? workers.map(w => {
                      const runElapsed = formatElapsed(w.startedAt, now)
                      const detail = w.stepText ? resolve(w.stepText) : w.waitText ? resolve(w.waitText) : w.roleLabel
                      return <span key={w.runId} className="kin-work-live-pill" data-state={w.state}>
                        <span className="kin-live-dot" aria-hidden="true" />
                        <SpecialistLogo id={w.specialistId} size={15} />
                        <strong>{specialistLabel(w.specialistId)}</strong>
                        <details><summary>{w.phaseLabel} · {summarizeProgress(detail).replace(/^正在/, '') || detail}</summary>{detail}</details>
                        {runElapsed ? <time>{runElapsed}</time> : null}
                      </span>
                    }) : (
                      <span className="kin-work-live-pill" data-state="running">
                        <span className="kin-live-dot" aria-hidden="true" />
                        <strong>Kin · 总指挥</strong>
                        {toolLine ?? <span>{note || '正在统筹处理'}</span>}
                      </span>
                    )}
                  </div>
                ) : null}
                {note && !(item.state === 'running' && !item.blind && item.swarm && !workers.length) ? toolLine ?? <p className="kin-work-note">{note}</p> : null}
                {approval ? (
                  <div className="kin-work-approval" role="alert">
                    <p className="kin-work-approval-q"><strong>需要你点头：</strong>{resolve(approval.question)}</p>
                    {approval.detail ? <p className="kin-dim">{resolve(approval.detail)}</p> : null}
                    {approval.fullDetail && approval.fullDetail !== approval.detail && approval.fullDetail !== approval.question ? (
                      <details className="ks-approve-detail">
                        <summary>查看完整审批内容</summary>
                        <pre>{resolve(approval.fullDetail)}</pre>
                      </details>
                    ) : null}
                    <div className="kin-work-approval-acts">
                      <button type="button" className="kin-btn" data-primary="" disabled={answering === approvalKey}
                        onClick={() => answer(item, approval.id, true)}>允许</button>
                      <button type="button" className="kin-btn" disabled={answering === approvalKey}
                        onClick={() => answer(item, approval.id, false)}>拒绝</button>
                    </div>
                  </div>
                ) : null}
                {!item.blind && item.files?.length ? (
                  <div className="kin-work-files" aria-label="产物文件">
                    {item.files.map((file) => {
                      const href = workFileUrl(item.id, file)
                      const sz = formatSize(file.size)
                      return (
                        <a key={file.path} className="kin-chip kin-work-file" href={href} target="_blank" rel="noopener noreferrer">
                          {workFileName(file, item.files!)}{sz ? ` · ${sz}` : ''}
                        </a>
                      )
                    })}
                  </div>
                ) : null}
                {item.crew ? <Crew {...item.crew} /> : null}
                {item.swarm && !item.blind ? <>
                  <button type="button" className="kin-chip kin-room-toggle" aria-expanded={!!roomOpen[item.id]}
                    onClick={() => setRoomOpen(now => ({ ...now, [item.id]: !now[item.id] }))}>
                    {roomOpen[item.id] ? '收起任务群' : '任务群'}{item.roomCount ? ` · ${item.roomCount}` : ''}
                  </button>
                  {roomOpen[item.id] ? <Room key={item.id} item={item} /> : null}
                </> : null}
                {!item.blind && tellOpen[item.id] ? <>
                  {item.swarm ? <div className="kin-room-members" aria-label="选择收话成员">
                    {statusError ? <span className="kin-error">成员列表读取失败，可直接输入 @成员 和消息。</span> : null}
                    {status?.specialists?.filter(p => p.enabled && (!item.seatStates || seatOf(item, p.id))).map(p => {
                      const seat = seatOf(item, p.id)
                      const active = draft.match(mention)?.[1] === p.id
                      return <button type="button" className="kin-chip" key={p.id} aria-pressed={active}
                        data-active={active ? '' : undefined} disabled={telling[item.id]}
                        onClick={() => changeDraft((active ? '' : '@' + p.id + ' ') + draft.replace(mention, ''))}>
                        <SpecialistLogo id={p.id} backend={p.backend} model={p.model} size={18} />
                        @{specialistLabel(p.id, p.backend)}
                        {active && seat && ' · ' + approvals[seat.mode]}
                      </button>
                    })}
                  </div> : null}
                  <div className="kin-inline-form kin-work-tell">
                    <input value={draft} disabled={telling[item.id]} placeholder={item.swarm ? '捎句话，或 @成员 指定收话人' : '给帮手捎句话…'}
                      aria-label={`给「${label}」捎句话`} onChange={e => changeDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) tell(item) }} />
                    <button type="button" className="kin-btn" data-primary=""
                      disabled={telling[item.id] || !(item.swarm ? draft.trim().replace(mention, '') : draft.trim())}
                      onClick={() => tell(item)}>
                      {telling[item.id] ? '发送中…' : '发送'}
                    </button>
                  </div>
                </> : null}
                {tellStatus[item.id] ? <p className="kin-dim">{tellStatus[item.id]}</p> : null}
              </div>
              {!item.blind && item.label !== '（内容已撤回）' ? (
                <div className="kin-work-btns">
                  <button type="button" className="kin-link" onClick={() => setTellOpen((now) => ({ ...now, [item.id]: !now[item.id] }))}>
                    {tellOpen[item.id] ? '收起' : '捎句话'}
                  </button>
                  {item.state === 'running' ? <button type="button" className="kin-btn" disabled={stopping === item.id} onClick={() => stop(item)}>
                    {stopping === item.id ? '在叫停…' : '停下'}
                  </button> : null}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
      {error ? <p className="kin-error">{error}</p> : null}
    </section>
  )
}

function Room({ item }: { item: WorkItem }) {
  const running = item.state === 'running'
  const { data, error, reload } = useApi<WorkRoomResponse>(`api/kin/work/room?id=${encodeURIComponent(item.id)}`, running ? 2_000 : 12_000)
  const messages = !error && data?.workId === item.id && data.generation === (item.generation ?? 1) ? data.messages : []
  const workers = activeWorkersOf(item)
  const now = useNowTick(running)
  const { resolve } = useSensitiveRefs([...messages.map(event => event.message), ...workers.flatMap(w => [w.stepText, w.waitText])])
  const list = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useLayoutEffect(() => {
    if (list.current && pinned.current) list.current.scrollTop = list.current.scrollHeight
  }, [messages.length, workers.length, resolve])
  return (
    <div ref={list} className="kin-room" role="region" aria-label="任务群" tabIndex={0}
      onScroll={e => {
        const { scrollTop, scrollHeight, clientHeight } = e.currentTarget
        pinned.current = scrollHeight - scrollTop - clientHeight < 12
      }}>
      {error ? <p className="kin-error">{error} <button type="button" className="kin-link" onClick={() => void reload()}>重试</button></p>
        : !messages.length && !running ? <p className="kin-dim">{data ? '还没有群消息' : '正在读取任务群…'}</p> : null}
      {messages.map(event => (
        <article key={event.seq} className="kin-room-message">
          <header>
            <strong>{specialistLabel(event.specialistId)}</strong>
            <span>{{ speech: '发言', relay: '传话', status: '进度' }[event.kind]}</span>
            <span>g{event.generation} · #{event.seq}</span>
            {event.timestamp != null ? <time>{day(event.timestamp)} {clock(event.timestamp)}</time> : null}
          </header>
          {event.chain.length > 1 ? <div className="kin-dim">{event.chain.map(id => specialistLabel(id)).join(' → ')}</div> : null}
          <p>{resolve(event.message)}</p>
        </article>
      ))}
      {running && !item.blind ? (
        <div className="kin-room-live" role="status">
          <span className="kin-live-dot" aria-hidden="true" />
          <span>{workers.length
            ? workers.map(w => `${specialistLabel(w.specialistId)} · ${w.stepText ? resolve(w.stepText) : w.roleLabel}${w.startedAt ? ` (${formatElapsed(w.startedAt, now)})` : ''}`).join('；')
            : `Kin · 总指挥正在推进（${formatElapsed(item.still?.since ?? item.started, now)}）`}</span>
        </div>
      ) : null}
    </div>
  )
}

/** A team at work: its members (a dot beats on the ones working) and the shared task board. */
function Crew({ members, tasks }: NonNullable<WorkItem['crew']>) {
  return (
    <div className="kin-crew">
      <p className="kin-crew-members" aria-label="队里的帮手">
        {members.map((member) => (
          <span key={member.name} className="kin-crew-member" data-status={member.status}
            title={[member.job, MEMBERS[member.status]].filter(Boolean).join(' · ')}>
            <i aria-hidden="true" />{member.name === 'lead' ? '队长' : member.name}
          </span>
        ))}
      </p>
      {tasks.length ? (
        <ul className="kin-crew-tasks" aria-label="任务板">
          {tasks.map((task, index) => (
            <li key={index} data-status={task.status} title={TASKS[task.status]}>
              <span className="kin-crew-task">{task.title}</span>
              {task.owner ? <span className="kin-dim">{task.owner === 'lead' ? '队长' : task.owner}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
