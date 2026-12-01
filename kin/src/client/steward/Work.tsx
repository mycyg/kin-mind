/**
 * 手头的活: what she has handed to her helpers for the owner (src/steward/work.ts) — what, in which
 * folder, how far, inline approvals, output files, a quick "捎句话" input, and a way to stop it;
 * for work a team does, who is on the team and its task board. Nothing shows while there is nothing to show.
 */
import { useState } from 'react'
import { api, invalidateApi, useApi } from '../api.js'
import { ago } from '../time.js'

export interface WorkFile { name: string; path: string; size?: number; url?: string }
export interface WorkApproval { id: string; question: string; detail?: string; askedAt: number }

export interface WorkItem {
  id: string
  label: string
  folder: string
  state: 'running' | 'done' | 'stopped' | 'failed' | 'interrupted'
  started: string
  ended?: string
  result?: string
  progress?: string
  files?: WorkFile[]
  pendingApproval?: WorkApproval | null
  crew?: {
    members: { name: string; status: 'running' | 'inactive' | 'provisioning' | 'failed'; job?: string }[]
    tasks: { title: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted'; owner?: string }[]
  }
}

const STATES: Record<WorkItem['state'], string> = { running: '在做', done: '做完了', stopped: '停下了', failed: '没做成', interrupted: '断在半路' }
const MEMBERS = { running: '在做', inactive: '歇着', provisioning: '刚叫来', failed: '没叫来' }
const TASKS = { pending: '还没开始', in_progress: '在做', completed: '做完了', deleted: '' }
const formatSize = (bytes?: number) => (!bytes ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`)

export function Work() {
  const { data, reload } = useApi<{ work: WorkItem[] }>('api/kin/work', 10_000)
  const [stopping, setStopping] = useState<string>()
  const [answering, setAnswering] = useState<string>()
  const [telling, setTelling] = useState<Record<string, boolean>>({})
  const [tellOpen, setTellOpen] = useState<Record<string, boolean>>({})
  const [tellDraft, setTellDraft] = useState<Record<string, string>>({})
  const [tellStatus, setTellStatus] = useState<Record<string, string>>({})
  const [error, setError] = useState<string>()
  const items = data?.work ?? []
  if (!items.length) return null

  const refresh = () => {
    invalidateApi('api/kin/work')
    void reload()
  }

  const stop = (id: string) => {
    setStopping(id)
    setError(undefined)
    void api('api/kin/work/stop', { id })
      .then(() => refresh())
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setStopping(undefined))
  }

  const answer = (id: string, approvalId: string, allow: boolean) => {
    const key = `${id}:${approvalId}`
    if (answering === key) return
    setAnswering(key)
    setError(undefined)
    void api('api/kin/work/answer', { id, approvalId, allow })
      .then(() => refresh())
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setAnswering((now) => (now === key ? undefined : now)))
  }

  const tell = (id: string) => {
    const msg = (tellDraft[id] ?? '').trim()
    if (!msg || telling[id]) return
    setTelling((now) => ({ ...now, [id]: true }))
    setError(undefined)
    void api('api/kin/work/tell', { id, message: msg })
      .then(() => {
        setTellDraft((now) => ({ ...now, [id]: '' }))
        setTellStatus((now) => ({ ...now, [id]: '已捎话给帮手' }))
        refresh()
      })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setTelling((now) => ({ ...now, [id]: false })))
  }

  return (
    <section className="kin-card">
      <h3 className="kin-card-title">手头的活</h3>
      <ul className="kin-list kin-list-scroll" tabIndex={0}>
        {items.map((item) => {
          const where = folderName(item.folder)
          const isTemp = where === '临时工作区'
          const approval = item.pendingApproval
          const approvalKey = approval ? `${item.id}:${approval.id}` : ''
          return (
            <li key={item.id} className="kin-work" data-state={item.state}>
              <div className="kin-work-main">
                <p className="kin-work-what">
                  <span className="kin-tag">{STATES[item.state]}</span>{item.label}
                </p>
                <p className="kin-work-where" title={isTemp ? undefined : item.folder}>
                  {where} · {item.state === 'running' ? `${ago(item.started)}开始` : ago(item.ended)}
                </p>
                {item.state === 'running' ? (item.progress ? <p className="kin-work-note">{item.progress}</p> : null)
                  : item.result ? <p className="kin-work-note">{item.result}</p> : null}
                {approval ? (
                  <div className="kin-work-approval" role="alert">
                    <p className="kin-work-approval-q"><strong>需要你点头：</strong>{approval.question}</p>
                    {approval.detail ? <p className="kin-dim">{approval.detail}</p> : null}
                    <div className="kin-work-approval-acts">
                      <button type="button" className="kin-btn" data-primary="" disabled={answering === approvalKey}
                        onClick={() => answer(item.id, approval.id, true)}>允许</button>
                      <button type="button" className="kin-btn" disabled={answering === approvalKey}
                        onClick={() => answer(item.id, approval.id, false)}>拒绝</button>
                    </div>
                  </div>
                ) : null}
                {item.files?.length ? (
                  <div className="kin-work-files" aria-label="产物文件">
                    {item.files.map((file) => {
                      const rawHref = file.url || `api/kin/work/file?id=${encodeURIComponent(item.id)}&file=${encodeURIComponent(file.path)}`
                      const href = rawHref.startsWith('/api/kin/') ? rawHref.slice(1) : rawHref
                      const sz = formatSize(file.size)
                      return (
                        <a key={file.path} className="kin-chip kin-work-file" href={href} target="_blank" rel="noopener noreferrer">
                          {file.name}{sz ? ` · ${sz}` : ''}
                        </a>
                      )
                    })}
                  </div>
                ) : null}
                {item.crew ? <Crew {...item.crew} /> : null}
                {item.state === 'running' && tellOpen[item.id] ? (
                  <div className="kin-inline-form kin-work-tell">
                    <input value={tellDraft[item.id] ?? ''} placeholder="给帮手捎句话…" aria-label={`给「${item.label}」捎句话`}
                      onChange={(e) => { setTellDraft((now) => ({ ...now, [item.id]: e.target.value })); setTellStatus((now) => ({ ...now, [item.id]: '' })) }}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) tell(item.id) }} />
                    <button type="button" className="kin-btn" data-primary="" disabled={Boolean(telling[item.id]) || !(tellDraft[item.id] ?? '').trim()}
                      onClick={() => tell(item.id)}>
                      {telling[item.id] ? '发送中…' : '发送'}
                    </button>
                  </div>
                ) : null}
                {tellStatus[item.id] ? <p className="kin-dim">{tellStatus[item.id]}</p> : null}
              </div>
              {item.state === 'running' ? (
                <div className="kin-work-btns">
                  <button type="button" className="kin-link" onClick={() => setTellOpen((now) => ({ ...now, [item.id]: !now[item.id] }))}>
                    {tellOpen[item.id] ? '收起' : '捎句话'}
                  </button>
                  <button type="button" className="kin-btn" disabled={stopping === item.id} onClick={() => stop(item.id)}>
                    {stopping === item.id ? '在叫停…' : '停下'}
                  </button>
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

/** Friendly label for scratch temp workspaces; otherwise last two path segments. */
export function folderName(path: string): string {
  if (/\/(?:kin-bg|works)\/[0-9a-f-]{8,}(?:\/|$)/i.test(path)) return '临时工作区'
  const parts = path.split('/').filter(Boolean)
  return parts.length ? (parts.length > 2 ? '…/' + parts.slice(-2).join('/') : '/' + parts.join('/')) : path
}
