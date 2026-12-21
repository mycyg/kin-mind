import { useEffect, useRef, useState } from 'react'
import type { OpinionSelection } from '../steward/swarm-contracts.js'
import { api, useApi, type ApprovalMode, type OrchestratorStatusData, type WorkOutput } from './api.js'
import { RichText } from './RichText.js'
import { SpecialistLogo, specialistLabel } from './steward/brand-icons.js'
import { approvals } from './steward/work-helpers.js'

const route = 'api/kin/chat/second-opinion'

interface Review {
  requestId: string
  specialistId: string
  state: 'running' | 'completed' | 'failed' | 'cancelled'
  runId?: string
  summary?: string
  truncated?: boolean
  codePoints?: number
  reason?: string
  delivered?: boolean
  approval?: { approvalId: string; role: string; backend?: string; model?: string; approvalMode?: ApprovalMode }
}
type Output = Pick<WorkOutput, 'text' | 'nextOffset'>

// Chat keys this component by the original selection, even when DSH replaces the same row.
export function SecondOpinion({ selection, choosing, close }: {
  selection: OpinionSelection; choosing: boolean; close: () => void
}) {
  const { sessionId } = selection
  const [reviews, setReviews] = useState<Review[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [starting, setStarting] = useState(false)
  const latest = useRef(0)
  const status = useApi<OrchestratorStatusData>(choosing ? 'api/kin/orchestrator/status' : undefined)
  const seats = status.data?.specialists ?? []
  const experts = seats.filter(p => p.enabled && !(status.data?.externalExecDisabled && p.backend.endsWith('-cli'))
    && !['master', 'owner', 'kin', 'kin-approver', 'system', 'all'].includes(p.id.toLowerCase())
    && !seats.some(other => other !== p && other.id.toLowerCase() === p.id.toLowerCase()))

  async function restore() {
    const seq = ++latest.current
    setLoading(true)
    try {
      const { requests } = await api<{ requests: Review[] }>(route, { action: 'list', sessionId, selection })
      if (seq !== latest.current) return
      if (!Array.isArray(requests)) throw Error('复核记录读取不完整')
      setReviews(requests)
      setError(undefined)
      return requests
    } catch (e) {
      if (seq === latest.current) { setReviews([]); setError((e as Error).message) }
    } finally {
      if (seq === latest.current) setLoading(false)
    }
  }
  useEffect(() => {
    void restore()
    return () => { latest.current++ }
  }, [choosing])

  const hasResults = reviews.some(row => row.state === 'completed')
  useEffect(() => {
    if (!hasResults) return
    const refresh = () => void restore()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [hasResults])

  async function start(specialistId: string) {
    if (starting || loading) return
    const requestId = crypto.randomUUID()
    setStarting(true)
    try {
      const result = await api<Pick<Review, 'requestId' | 'state'>>(route, { action: 'start', selection, specialistId, requestId })
      if (result.requestId !== requestId) throw Error('复核回执不一致')
      // A start receipt has no approval or output. Read the same request even if it finished immediately.
      const review = await api<Review>(route, { action: 'status', sessionId, requestId })
      if (review.requestId !== requestId) throw Error('复核状态与请求不匹配')
      setReviews(rows => [...rows.filter(r => r.requestId !== requestId), review])
      close()
    } catch (e) {
      const restored = await restore()
      if (restored?.some(r => r.requestId === requestId)) close()
      else setError((e as Error).message)
    } finally { setStarting(false) }
  }

  return <>
    {choosing && <section className="kin-card kin-so-card kin-so-picker" aria-label="选择复核专家">
      <div className="kin-so-head">
        <strong>叫别的 Agent 看看</strong>
        <button type="button" className="kin-so-ghost" onClick={close}>收起</button>
      </div>
      {error && <div role="alert" className="kin-error">{error} <button type="button" className="kin-so-ghost"
        onClick={() => void restore()}>重新读取</button></div>}
      {status.error ? <button type="button" className="kin-so-ghost" onClick={status.reload}>专家列表读取失败，重试</button>
        : loading || !status.data ? <span className="kin-dim">正在读取…</span>
        : !status.data.swarmEnabled ? <span className="kin-dim">请先在「模型与权限」中开启蜂群。</span>
        : !experts.length ? <span className="kin-dim">当前没有可用专家。</span>
        : <div className="kin-so-experts">{experts.map(p => <button type="button" className="kin-chip kin-so-expert" key={p.id}
          disabled={starting || !!error} onClick={() => void start(p.id)}>
          <SpecialistLogo id={p.id} backend={p.backend} model={p.model} size={18} />
          <span>{[specialistLabel(p.id), p.model, p.approvalMode && approvals[p.approvalMode]].filter(Boolean).join(' · ')}</span>
        </button>)}</div>}
    </section>}
    {reviews.map(r => <ReviewCard key={r.requestId} review={r} sessionId={sessionId}
      update={next => setReviews(rows => rows.map(row => row.requestId === next.requestId ? next : row))}
      restore={restore} />)}
  </>
}

function ReviewCard({ review, sessionId, update, restore }: {
  review: Review; sessionId: string; update: (row: Review) => void; restore: () => Promise<Review[] | undefined>
}) {
  const { requestId, state, approval, delivered } = review
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [output, setOutput] = useState<Output>()
  const [collapsed, setCollapsed] = useState(false)
  const scope = { sessionId, requestId }
  useEffect(() => {
    if (state !== 'running' || busy) return
    let stopped = false
    let reading = false
    const poll = async () => {
      if (reading) return
      reading = true
      try {
        const row = await api<Review>(route, { ...scope, action: 'status' })
        if (!stopped) { update(row); setError(undefined) }
      } catch (e) {
        if (!stopped) {
          if ((e as { status?: number }).status === 410) void restore()
          else setError((e as Error).message)
        }
      } finally { reading = false }
    }
    const timer = setInterval(poll, 3000)
    window.addEventListener('focus', poll)
    return () => { stopped = true; clearInterval(timer); window.removeEventListener('focus', poll) }
  }, [review, busy])

  async function act(action: 'approve' | 'cancel' | 'tell' | 'output', allow?: boolean) {
    setBusy(action)
    setError(undefined)
    try {
      if (action === 'output') {
        // The summary is already page one. Offsets count code points, including supplementary characters.
        const prefix = output?.text ?? review.summary ?? ''
        const offset = output?.nextOffset ?? Array.from(prefix).length
        const page = await api<WorkOutput>(route, { ...scope, action, offset })
        if (typeof page.text !== 'string' || (review.runId && page.runId !== review.runId)) throw Error('全文读取失败，请重试')
        setOutput({ text: prefix + page.text, nextOffset: page.nextOffset })
      } else if (action === 'tell') {
        const receipt = await api<{ requestId: string; delivered: boolean }>(route, { ...scope, action })
        if (receipt.requestId !== requestId || receipt.delivered !== true) throw Error('还没有收到送达回执')
        update({ ...review, delivered: true })
      } else {
        update(await api<Review>(route, { ...scope, action, ...(action === 'approve' && { approvalId: approval?.approvalId, allow }) }))
      }
    } catch (e) {
      const restored = await restore()
      if (action !== 'tell' || !restored?.some(row => row.requestId === requestId && row.delivered)) setError((e as Error).message)
    } finally { setBusy(undefined) }
  }

  return <section className="kin-card kin-so-card" aria-label="复核意见" data-state={state}>
    <div className="kin-so-head">
      <span className="kin-so-who">
        <SpecialistLogo id={review.specialistId} backend={approval?.backend} model={approval?.model} size={18} />
        <strong>{specialistLabel(review.specialistId)}</strong>
        <span className="kin-so-status" role="status">{state === 'completed' ? '复核意见' : state === 'cancelled' ? '已取消'
          : state === 'failed' ? '复核未完成' : approval ? '等待批准' : '正在复核…'}</span>
      </span>
      <span className="kin-so-head-acts">
        {state === 'completed' && <button type="button" className="kin-so-ghost" aria-expanded={!collapsed}
          onClick={() => setCollapsed(value => !value)}>{collapsed ? '查看意见' : '收起意见'}</button>}
        {state === 'running' && <button type="button" className="kin-so-ghost" disabled={!!busy} onClick={() => void act('cancel')}>取消</button>}
      </span>
    </div>
    {state === 'running' && approval && <div className="kin-so-approval">
      <span>{[approval.role, approval.backend, approval.model, approval.approvalMode && approvals[approval.approvalMode]].filter(Boolean).join(' · ')}</span>
      <span className="kin-so-approval-acts">
        <button type="button" className="kin-so-ghost" disabled={!!busy} onClick={() => void act('approve', false)}>拒绝</button>
        <button type="button" className="kin-chip kin-so-tell" disabled={!!busy} onClick={() => void act('approve', true)}>允许本次复核</button>
      </span>
    </div>}
    {state === 'completed' && !collapsed && <>
      <div className="kin-list-scroll kin-so-body"><RichText text={output?.text ?? review.summary ?? ''} /></div>
      <div className="kin-so-foot">
        <span className="kin-so-more">
          {review.truncated && <>
            {(!output || output.nextOffset !== undefined) && <button type="button" className="kin-so-ghost" disabled={!!busy}
              onClick={() => void act('output')}>{output ? '继续读取' : '展开全文'}</button>}
            {output && <button type="button" className="kin-so-ghost" disabled={!!busy} onClick={() => setOutput(undefined)}>收起全文</button>}
            <span className="kin-dim">共 {review.codePoints} 字符</span>
          </>}
        </span>
        {delivered ? <span className="kin-so-sent" role="status">已告诉 Kin</span> : <button type="button" className="kin-chip kin-so-tell" disabled={!!busy}
          onClick={() => void act('tell')}>{busy === 'tell' ? '等待送达…' : '告诉 Kin'}</button>}
      </div>
    </>}
    {(error || review.reason) && <div role="alert" className="kin-error">{error || (review.reason === 'permission-denied'
      ? '本次复核未获批准' : review.reason)}</div>}
  </section>
}
