/**
 * 此刻: whom she reaches out to and why not, in words. Each person and group with what held her back this
 * minute (her own choice, or the owner's rules), what has gone quiet too long, and what she sent lately.
 */
import { useState } from 'react'
import { api, invalidateApi, useApi } from './api.js'
import { OWNER, type Rules } from './People.js'
import { ago, clock, day, soon } from './time.js'

interface Reach { state: string; reason?: string; at: string }
interface Delivery {
  id: string; kind: string; name: string; state: string; at: string; excerpt?: string; notBefore?: string; checkAt?: string; reason?: string
  sent?: { state: string }[]
  partCount?: number
  withdrawn?: boolean
}
interface Contact {
  rules: Rules
  status: Record<string, Reach>
  activity: Record<string, { reached?: string[]; quietUntil?: string }>
  alerts: string[]
  deliveries: Delivery[]
  people: Record<string, { name: string; group: boolean }>
}

// Why she did not reach someone this minute, said the way she would.
const WHY: Record<string, string> = {
  off: '你让她先别主动找人',
  'proactive-off': '没让她主动找',
  'not-acquainted': '还没在哪儿说过话',
  'quiet-hours': '安静时段，她不出声',
  'asked-to-wait': '对方让她先别找',
  'waiting-for-reply': '在等回上一条',
  'just-talked': '刚聊过不久',
  'enough-today': '今天找得够多了',
  paused: '接连出了几次技术问题，先缓一缓',
  'no-actionable-desire': '心里暂时没有想说的',
  'action-appraisal-pending': '还在想要不要说',
  'attempt-in-progress': '有一条正在发',
  'draft-decision': '想了想，决定先不说',
  'chose-to-wait': '想了想，没插话',
  'nothing-new': '群里没有新话',
  'draft-failed': '想说的话没写成',
  'Draft or delivery conditions changed': '对方刚说了话，先听着',
}
const KINDS: Record<string, string> = { reply: '回复', contact: '主动', chime: '插话', relay: '转告', reminder: '提醒', notice: '系统通知' }
function deliveryStatus({ state, sent, partCount, reason, withdrawn }: Delivery) {
  const confirmed = sent?.filter(part => part.state === 'accepted').length ?? 0
  const uncertain = state === 'unknown' || sent?.some(part => part.state === 'unknown')
  const partial = confirmed > 0 && (partCount !== undefined ? confirmed < partCount
    : state === 'needs-review' || state === 'pending' || confirmed < (sent?.length ?? 0))
  const progress = partial ? '已确认部分送达' : confirmed ? `已确认 ${confirmed} 段送达` : ''
  if (confirmed && confirmed === partCount) return '送到了'
  if (state === 'cancelled' || withdrawn) {
    if (uncertain || !sent || /未知|未确认|待核对|unknown/i.test(reason ?? '')) {
      return [progress, '已取消后续发送', '结果待核对'].filter(Boolean).join('，')
    }
    return confirmed ? progress + '，已取消后续发送' : '未发出'
  }
  if (uncertain) return partial ? progress + '，其余结果待核对' : '结果待核对'
  if (state === 'needs-review') return progress || '结果待核对'
  if (state === 'pending') return progress ? progress + '，其余等着发' : '等着发'
  return state === 'accepted' ? (partial ? progress : '送到了') : state
}

export function Contact() {
  const { data, reload } = useApi<Contact>('api/kin/contact', 30_000)
  const [clearing, setClearing] = useState<string>()
  const [acting, setActing] = useState<string>()
  const [problem, setProblem] = useState<string>()
  if (!data) return null
  const targets = Object.entries(data.people)
  const sent = data.deliveries.filter((delivery) => delivery.kind !== 'reply').slice(0, 6)
  const clearWait = (id: string) => {
    if (clearing === id) return
    setClearing(id)
    setProblem(undefined)
    void api('api/kin/contact/wait', { id })
      .then(() => { invalidateApi('api/kin/contact'); return reload() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setClearing((now) => (now === id ? undefined : now)))
  }
  const deliveryAct = (id: string, action: 'retry' | 'cancel' | 'dismiss') => {
    if (acting === id) return
    setActing(id)
    setProblem(undefined)
    void api('api/kin/contact/delivery', { action, id })
      .then(() => { invalidateApi('api/kin/contact'); return reload() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setActing((now) => (now === id ? undefined : now)))
  }
  return (
    <section className="kin-card kin-reach">
      <h3 className="kin-card-title">主动联系</h3>
      {data.alerts.length ? <p className="kin-reach-alert">{data.alerts.join(' · ')}</p> : null}
      <ul className="kin-list kin-list-scroll" tabIndex={0}>
        {targets.map(([id, { name, group }]) => {
          const status = data.status[id]
          const last = data.activity[id]?.reached?.at(-1)
          // A wait they asked of her themselves (kin_quiet); the owner can take it back here.
          const until = data.activity[id]?.quietUntil
          const wait = until && Date.parse(until) > Date.now() ? until : undefined
          const note = !status ? '还没轮到她想'
            : status.state === 'complete' ? '刚刚找过'
            : status.state === 'failed' ? `出了点问题：${status.reason ?? ''}`
            : group && status.reason === 'proactive-off' ? '只在有人 @ 她时说话'
            : WHY[status.reason ?? ''] ?? status.reason ?? '在等合适的时候'
          return (
            <li key={id} className="kin-reach-row">
              <span className="kin-reach-name">{name}{group ? <span className="kin-tag">群</span> : id === OWNER ? <span className="kin-tag">你</span> : null}</span>
              <span className="kin-dim" title={status?.reason}>
                {wait ? `${id === OWNER ? '你' : '对方'}说了先别找，到${day(wait) === '今天' ? '' : day(wait)} ${clock(wait)}` : note}
                {wait ? <> · <button type="button" className="kin-link" disabled={clearing === id} onClick={() => clearWait(id)}>{clearing === id ? '取消中…' : '不用等了'}</button></> : null}
              </span>
              <span className="kin-dim">{last ? `上次 ${ago(last)}` : ''}</span>
            </li>
          )
        })}
      </ul>
      {problem ? <p className="kin-error">{problem}</p> : null}
      {sent.length ? (
        <ul className="kin-list kin-sent kin-list-scroll" tabIndex={0}>
          {sent.map((delivery) => {
            const actionable = delivery.state === 'pending' || delivery.state === 'unknown' || delivery.state === 'needs-review'
            const busy = acting === delivery.id
            return (
              <li key={delivery.id} className="kin-sent-row">
                <div>
                  <span className="kin-tag">{KINDS[delivery.kind] ?? delivery.kind}</span>
                  <span>给{delivery.name}</span>
                  {delivery.excerpt ? <span className="kin-sent-words">「{delivery.excerpt}」</span> : null}
                  <span className="kin-dim"> · {deliveryStatus(delivery)}
                    {delivery.state === 'pending' && delivery.notBefore ? `，${soon(delivery.notBefore)}发` : ''}
                    {delivery.state === 'unknown' && delivery.checkAt ? `，${soon(delivery.checkAt)}再问` : ''}
                    {' · '}{clock(delivery.at)}</span>
                </div>
                {actionable ? (
                  <span className="kin-sent-acts">
                    {delivery.state === 'needs-review' ? (
                      <button type="button" className="kin-link" disabled={busy} onClick={() => deliveryAct(delivery.id, 'dismiss')}>忽略</button>
                    ) : (
                      <>
                        <button type="button" className="kin-link" disabled={busy} onClick={() => deliveryAct(delivery.id, 'retry')}>重试</button>
                        <button type="button" className="kin-link kin-channel-danger" disabled={busy} onClick={() => deliveryAct(delivery.id, 'cancel')}>取消</button>
                      </>
                    )}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      <p className="kin-dim kin-reach-rules">
        {data.rules.enabled ? `安静时段 ${data.rules.quietStart}:00–${data.rules.quietEnd}:00 · 每人每天最多 ${data.rules.maxPerDay} 次` : '你让她先别主动找人'}
      </p>
    </section>
  )
}
