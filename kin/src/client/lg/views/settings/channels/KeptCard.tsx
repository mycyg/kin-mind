/* One of the things she made of what was said: what it is, what is settled, what is not, and how it went. */
import { useEffect, useState } from 'react'
import { pushToast } from '../../../store.js'
import { Area, GlassButton, IconButton, Input } from '../../../ui/Controls.js'
import { More as Dots } from '../../../ui/Menu.js'
import { Again, Waiting } from '../../../ui/Quiet.js'
import { Unfold } from '../../../ui/Unfold.js'
import { asWritten, beside, fileWord, inARow, known, msOf, sayWhen, WORDS } from '../../../words.js'
import {
  apiErrorStatus, getWeChatEvent, mergeWeChatEvents, purgeWeChatArchive, updateWeChatEvent,
  type WeChatArchiveEvent as Event, type WeChatArchiveEventDetail as Detail, type WeChatEventStatus,
} from '../../lg-fetch.js'
import type { SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Choose, Named, useQuestion } from '../work/parts.js'

const STATES = (['ongoing', 'pending', 'resolved', 'archived'] as const).map((value) => ({ value, label: WORDS.event[value] }))
const linesOf = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean)

interface KeptCardProps extends Pick<SectionProps, 'paneRef'> {
  readonly event: Event
  readonly others: readonly Event[]
  readonly from: HTMLElement
  readonly open: boolean
  readonly onClose: () => void
  readonly onClosed: () => void
  readonly again: () => Promise<unknown>
}

export function KeptCard({ event, others, from, open, paneRef, onClose, onClosed, again }: KeptCardProps) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [missed, setMissed] = useState(false)
  const [editing, edit] = useState(false)
  const { doing, run } = useDoing()
  const [ask, question] = useQuestion(paneRef)
  const id = event.event_id
  const now = detail ?? event
  const where = inARow((now.conv_names ?? []).map((name) => asWritten(name)))
  const load = () => {
    setMissed(false)
    getWeChatEvent(id).then((found) => found.event ? setDetail(found.event) : setMissed(true), () => setMissed(true))
  }
  useEffect(load, [id, event.revision])

  /** Writes something down. Somebody else may have been quicker: then the newer version is fetched first. */
  const change = (work: () => Promise<unknown>, done?: string) => run('change', async () => {
    try { await work() } catch (error) {
      if (apiErrorStatus(error) === 409) { await again(); load() }
      throw error
    }
    edit(false)
    await again()
    if (done) { pushToast(done); onClose() }
  }, 'save')
  const move = (status: WeChatEventStatus, done: string) => change(() => updateWeChatEvent({ eventId: id, status, expectedRevision: now.revision }), done)
  const join = (target: Event) => change(() => mergeWeChatEvents({ targetEventId: target.event_id, expectedRevision: target.revision, sourceEventIds: [id] }), beside('已合并至', `「${asWritten(target.title)}」`))
  return <>
    <Unfold kinRef={paneRef} open={open} sourceEl={from} label={asWritten(event.title) || '未命名事件'} width={560} onClose={onClose} onClosed={onClosed}>
      <h2 className="u-title">{asWritten(now.title) || '未命名事件'}</h2>
      <p className="u-sub">{[known(now.status, WORDS.event), where && beside(where, '中的消息'), sayWhen(now.last_at)].filter(Boolean).join('，')}</p>
      {missed && <Again onClick={load}/>}
      {editing && detail ? <Editing detail={detail} busy={doing === 'change'} onKeep={(input) => void change(() => updateWeChatEvent(input))} onLeave={() => edit(false)}/> : <>
        {now.summary && <p className="kept-says">{now.summary}</p>}
        <Listed title="决议" items={now.key_decisions}/>
        <Listed title="待办事项" items={now.open_items}/>
        {!detail && !missed && <Waiting lines={2}/>}
        {!!detail?.timeline?.length && <section><h3 className="u-h">事件进展</h3><ol className="kept-way">
          {[...detail.timeline].sort((a, b) => (msOf(b.at) ?? 0) - (msOf(a.at) ?? 0)).map((step, i) => <li key={i}><small>{sayWhen(step.at)}</small><p>{asWritten(step.note)}</p></li>)}
        </ol></section>}
        {!!now.related_files.length && <p className="u-sub">{beside('相关文件', inARow(now.related_files.map((file) => fileWord(file.split(/[\\/]/).pop() ?? ''))))}。</p>}
        <div className="u-acts">
          {['ongoing', 'pending'].includes(now.status) && <GlassButton busy={doing === 'change'} onClick={() => void move('resolved', '事件已结束')}>标记已结束</GlassButton>}
          <GlassButton disabled={!detail} onClick={() => edit(true)}>编辑</GlassButton>
          <Dots label={asWritten(now.title) || '该事件'} align="start" items={[
            now.status !== 'archived' && { label: '归档', run: () => void move('archived', '已归档') },
            now.status === 'archived' && { label: '恢复', run: () => void move('ongoing', '已恢复') },
            others.length > 0 && { label: '合并至其他事件', items: others.map((other) => ({ label: asWritten(other.title) || '未命名事件', run: () => void join(other) })) },
            '-',
            { label: '删除事件', danger: true, run: (anchor) => ask({ anchor, act: '删除', text: '删除后无法恢复，重新同步也不会生成该事件。', run: () => void change(() => purgeWeChatArchive({ eventId: id }), '已删除') }) },
          ]}/>
        </div>
      </>}
    </Unfold>
    {question}
  </>
}

function Listed({ title, items }: { title: string; items: readonly string[] | undefined }) {
  const said = (items ?? []).map((item) => asWritten(item)).filter(Boolean)
  return said.length ? <section><h3 className="u-h">{title}</h3><ul className="kept-list">{said.map((item) => <li key={item}>{item}</li>)}</ul></section> : null
}

function Editing({ detail, busy, onKeep, onLeave }: { detail: Detail; busy: boolean; onKeep: (input: Parameters<typeof updateWeChatEvent>[0]) => void; onLeave: () => void }) {
  const [title, setTitle] = useState(detail.title)
  const [status, setStatus] = useState(detail.status as WeChatEventStatus)
  const [summary, setSummary] = useState(detail.summary)
  const [decisions, setDecisions] = useState((detail.key_decisions ?? []).join('\n'))
  const [open, setOpen] = useState(detail.open_items.join('\n'))
  const [timeline, setTimeline] = useState(detail.timeline ?? [])
  const [progress, setProgress] = useState('')
  const keep = () => onKeep({
    eventId: detail.event_id, expectedRevision: detail.revision, title: title.trim(), status, summary: summary.trim(), keyDecisions: linesOf(decisions), openItems: linesOf(open),
    timeline: timeline.length === (detail.timeline ?? []).length ? undefined : timeline, addProgress: progress.trim() ? { note: progress.trim() } : undefined,
  })
  return <form className="fields kept-form" onSubmit={(event) => { event.preventDefault(); keep() }}>
    <Named label="事件名称" wide><Input data-autofocus="" label="事件名称" value={title} onChange={setTitle}/></Named>
    <Named label="事件状态" wide><Choose label="事件状态" value={status} options={STATES} change={setStatus}/></Named>
    <Named label="事件摘要" wide><Area label="事件摘要" rows={2} value={summary} onChange={setSummary}/></Named>
    <Named label="决议，一行一条" wide><Area label="决议" rows={2} value={decisions} onChange={setDecisions}/></Named>
    <Named label="待办事项，一行一条" wide><Area label="待办事项" rows={2} value={open} onChange={setOpen}/></Named>
    {timeline.length > 0 && <Named label="事件进展" wide><ul className="kept-steps">{timeline.map((step, i) => <li key={step.at + i}><span>{asWritten(step.note)}</span>
      <IconButton name="close" size={14} label="移除进展" onClick={() => setTimeline(timeline.filter((_, j) => j !== i))}/></li>)}</ul></Named>}
    <Named label="补充进展" wide><Input label="补充进展" value={progress} onChange={setProgress}/></Named>
    <div className="u-acts whole"><GlassButton type="submit" tone="solid" busy={busy} disabled={!title.trim()}>保存</GlassButton><GlassButton tone="bare" onClick={onLeave}>取消</GlassButton></div>
  </form>
}
