/* What happened on 微信: with whom, how far it came. Every line of it can be put right where it stands. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { pushToast, useStore } from '../../../store.js'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { More, useHeld, useMenu } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { leave } from '../../../ui/motion.js'
import type { Direction } from '../../../ui/motion.js'
import { Again, Empty, Fold, Waiting } from '../../../ui/Quiet.js'
import { archiveSays, asWritten, fileWord, inARow, known, sayAgo, sayError, sayWhen, syncSays, WORDS } from '../../../words.js'
import type { Tone } from '../../../words.js'
import {
  eventizeWeChatArchive, getWeChatArchiveStatus, getWeChatEvent, getWeChatEvents, mergeWeChatEvents, purgeWeChatArchive,
  operationWords, useKinOperation, syncWeChatArchive, updateWeChatEvent,
} from '../../lg-fetch.js'
import type { WeChatArchiveEvent, WeChatArchiveEventDetail, WeChatEventStatus, WeChatEventUpdate } from '../../lg-fetch.js'
import { Ask } from './Ask.js'
import { Bead } from './Bead.js'
import { glow, leaveRight, useCascade } from './moves.js'
import { Rewrite } from './Rewrite.js'
import { events, roomStore, sorry } from './room.js'
import type { EventFilter } from './room.js'
import { aboutThis, plain } from './say.js'
import { StoryRow } from './StoryRow.js'
import { Thread } from './Thread.js'
import type { Knot } from './Thread.js'
import { arrowsAmong } from './useArrows.js'
import { useMore } from './useMore.js'
import { useLive } from './useLive.js'
import { useSecrets } from './useSecrets.js'

const TONES: Readonly<Record<WeChatEventStatus, Tone>> = { ongoing: 'live', pending: 'warn', resolved: 'ok', archived: 'off' }
const arrows = arrowsAmong('.mem-story-name')
const nameOf = (event: WeChatArchiveEvent): string => asWritten(event.title) || plain(event.summary)
/** What was put away is only among what was put away. */
const fits = (event: WeChatArchiveEvent, filter: EventFilter): boolean =>
  filter === 'all' ? event.status !== 'archived' : filter === 'active' ? event.status === 'ongoing' || event.status === 'pending' : event.status === filter

export function WeChat({ from, onTalk, onBusy, onSettings }: {
  readonly from: Direction; readonly onTalk: (text: string) => void; readonly onBusy: (busy: boolean) => void; readonly onSettings: () => void
}) {
  const { asked, filter } = useStore(roomStore, (room) => room)
  const read = useCallback((offset = 0) => getWeChatEvents({ status: filter, query: asked || undefined, limit: 20, offset, compact: 1 }), [filter, asked])
  const live = useLive(`wechat:${filter}:${asked}`, read, 60_000)
  const more = useMore(live.data, read, event => event.event_id)
  const { over } = events.use()
  const last = useRef<readonly WeChatArchiveEvent[]>()
  if (more.page) last.current = more.page.events
  const behind = !live.data && live.error === undefined
  useEffect(() => { onBusy(behind); return () => onBusy(false) }, [behind, onBusy])
  const all = over(last.current ?? []).filter((event) => nameOf(event) && fits(event, filter)).sort((a, b) => Date.parse(b.last_at) - Date.parse(a.last_at))
  const [open, setOpen] = useState('')
  const list = useRef<HTMLUListElement>(null)
  const menus = useRef(new Map<string, () => MenuList>())
  useCascade(list, '.mem-story', `${filter}:${asked}`, from)
  useHeld(list, '.mem-story', (row) => menus.current.get(row.dataset.key ?? '')?.() ?? [], (row) => row.querySelector('.mem-name')?.textContent ?? undefined, { width: 224 })
  return (
    <>
      {!last.current && (live.error !== undefined ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={4} />)}
      {last.current && !all.length ? <Empty text={asked ? `微信里没人说起「${asked}」。` : filter === 'all' ? '微信里还没有值得记的事。' : '这里还是空的。'} /> : null}
      <ul ref={list} className="mem-events" onKeyDown={arrows}>
        {all.map((event) => (
          <EventItem key={event.event_id} event={event} others={all.filter((other) => other.event_id !== event.event_id)} filter={filter} open={open === event.event_id}
            onToggle={() => setOpen(open === event.event_id ? '' : event.event_id)} onTalk={onTalk} menuRef={(menu) => { menus.current.set(event.event_id, menu) }} />
        ))}
      </ul>
      {more.page?.has_more && <GlassButton busy={more.busy} onClick={more.load}>加载更多</GlassButton>}
      <Watching onLooked={live.reload} onSettings={onSettings} />
    </>
  )
}

/** When she looked last, and that she may look again now. */
function Watching({ onLooked, onSettings }: { readonly onLooked: () => Promise<void>; readonly onSettings: () => void }) {
  const live = useLive('wechat-status', getWeChatArchiveStatus, 60_000)
  const [working, setBusy] = useState(false)
  const [news, setNews] = useState('')
  useEffect(() => {
    if (!news) return undefined
    const timer = setTimeout(() => setNews(''), 6000)
    return () => clearTimeout(timer)
  }, [news])
  const progress = useKinOperation<Awaited<ReturnType<typeof syncWeChatArchive>>>('wechat-archive/sync', result => {
    setNews(syncSays(result?.report))
    void Promise.all([onLooked(), live.reload()])
  }, error => sorry(error, 'act'))
  const busy = working || !!progress
  const status = live.data?.status
  if (!status) return null
  const look = async (again: boolean): Promise<void> => {
    setBusy(true)
    try {
      const { report } = again ? await eventizeWeChatArchive(true) : await syncWeChatArchive()
      setNews(syncSays(report))
      await Promise.all([onLooked(), live.reload()])
    } catch (error) { sorry(error, 'act') } finally { setBusy(false) }
  }
  const words = busy ? operationWords(progress) || '正在同步微信消息' : news || archiveSays(status)
  return (
    <div className="mem-foot" data-busy={busy ? '' : undefined}>
      <p role="status">{words}</p>
      {status.enabled ? <GlassButton tone="bare" icon="refresh" disabled={busy} onClick={() => void look(false)}>立即同步</GlassButton> : <GlassButton tone="bare" onClick={onSettings}>前往设置</GlassButton>}
      <More label="微信归档" width={220} items={[
        !busy && status.enabled && { icon: 'branch', label: '重新整理', run: () => void look(true) },
        { icon: 'settings', label: '已授权会话', run: onSettings },
      ]} />
    </div>
  )
}

type Part = 'timeline' | 'key_decisions' | 'open_items' | 'related_files'
const PARTS: Readonly<Record<Part, { readonly label: string; readonly lead: string; readonly field: string }>> = {
  timeline: { label: '有了进展', lead: '刚刚', field: '后来怎么样了' },
  key_decisions: { label: '说定了什么', lead: '说定了', field: '说定了什么' },
  open_items: { label: '还等着什么', lead: '还等着', field: '还等着什么' },
  related_files: { label: '用到的文件', lead: '用到了', field: '文件叫什么' },
}

function EventItem({ event, others, filter, open, onToggle, onTalk, menuRef }: {
  readonly event: WeChatArchiveEvent; readonly others: readonly WeChatArchiveEvent[]; readonly filter: EventFilter; readonly open: boolean
  readonly onToggle: () => void; readonly onTalk: (text: string) => void; readonly menuRef: (menu: () => MenuList) => void
}) {
  const id = event.event_id
  const live = useLive(open ? `event:${id}` : '', useCallback(() => getWeChatEvent(id), [id]))
  const told = live.data?.event?.event_id === id ? live.data.event : undefined
  const detail: WeChatArchiveEventDetail | undefined = told && events.over([told])[0]
  const [reason, setReason] = useState('')
  const [naming, setNaming] = useState(false)
  const [writing, setWriting] = useState(false)
  const [adding, setAdding] = useState<Part>()
  const [question, setQuestion] = useState<{ readonly join: WeChatArchiveEvent } | 'forget'>()
  const [busy, setBusy] = useState(false)
  const row = useRef<HTMLLIElement>(null)
  const revision = Math.max(event.revision, detail?.revision ?? 0)
  const name = nameOf(event)

  const update = async (patch: Omit<WeChatEventUpdate, 'eventId'>, fields: Partial<WeChatArchiveEventDetail>): Promise<void> => {
    const before = Object.fromEntries(Object.keys(fields).map((key) => [key, (detail ?? event)[key as keyof WeChatArchiveEvent]]))
    events.set(id, revision, fields)
    try {
      await updateWeChatEvent({ changeNote: reason.trim() || undefined, eventId: id, expectedRevision: revision, ...patch })
      if (open) await live.reload()
    } catch (error) {
      events.set(id, revision, before)
      sorry(error)
    }
  }
  const put = async (status: WeChatEventStatus): Promise<void> => {
    const before = event.status as WeChatEventStatus
    if (!fits({ ...event, status }, filter)) await leaveRight(row.current)
    else glow(row.current)
    void update({ status }, { status })
    if (status !== 'archived') return
    pushToast({ message: '已归档', action: { label: '撤销', run: () => void update({ status: before }, { status: before }) } })
  }
  const settle = async (send: () => Promise<unknown>, target?: string): Promise<void> => {
    setBusy(true)
    try {
      await send()
      const other = target && row.current?.parentElement?.querySelector<HTMLElement>(`[data-key="${CSS.escape(target)}"]`)
      if (other && row.current) await leave(row.current, { to: other.offsetTop < row.current.offsetTop ? 'above' : 'below', distance: 40, scale: 0.96 })
      else await leaveRight(row.current)
      events.drop(id)
      if (other) glow(other)
    } catch (error) {
      sorry(error, 'act')
      setBusy(false)
      setQuestion(undefined)
    }
  }
  const write = (run: () => void): void => { if (!open) onToggle(); run() }
  const over = event.status === 'resolved' || event.status === 'archived'
  const menu = (): MenuList => [
    { icon: 'check', label: over ? '恢复进行中' : '标记已结束', run: () => void put(over ? 'ongoing' : 'resolved') },
    { icon: 'plus', label: '补充进展', items: (Object.keys(PARTS) as Part[]).map((part) => ({ label: PARTS[part].label, run: () => write(() => setAdding(part)) })) },
    { icon: 'pencil', label: '重命名', run: () => setNaming(true) },
    { icon: 'diary', label: '编辑', run: () => write(() => setWriting(true)) },
    others.length > 0 && { icon: 'link', label: '合并至其他事件', items: others.map((other) => ({ label: nameOf(other), run: () => setQuestion({ join: other }) })) },
    { icon: 'presence', label: '和她聊聊', run: () => onTalk(aboutThis(name)) },
    '-',
    event.status !== 'archived' && { icon: 'away', label: '归档', run: () => void put('archived') },
    { icon: 'trash', label: '删除', danger: true, run: () => setQuestion('forget') },
  ]
  menuRef(menu)
  const chats = inARow((event.conv_names ?? []).map((chat) => asWritten(chat)))
  return (
    <StoryRow rowRef={row} id={id} name={name} open={open} onToggle={onToggle} menu={menu} naming={naming} under={[chats, sayAgo(event.last_at)].filter(Boolean).join('，')}
      state={known(event.status, WORDS.event) ? { word: known(event.status, WORDS.event)!, tone: TONES[event.status as WeChatEventStatus] } : undefined}
      lead={<Bead id={event.conv_ids?.[0] ?? (chats || id)} name={chats || name} group={(event.conv_names?.length ?? 0) > 1 || (event.participants?.length ?? 3) > 2} />}
      onName={(next) => { setNaming(false); if (next) { glow(row.current); void update({ title: next }, { title: next }) } }}
      question={question === 'forget'
        ? <Ask text="删除后，重新同步微信也不会恢复此事件。" yes="删除" no="保留" danger busy={busy} onYes={() => void settle(() => purgeWeChatArchive({ eventId: id }))} onNo={() => setQuestion(undefined)} />
        : question ? <Ask text={`把它并进「${nameOf(question.join)}」，以后只剩一件，分不开了。`} yes="合并" busy={busy} onNo={() => setQuestion(undefined)}
          onYes={() => void settle(() => mergeWeChatEvents({ progressNote: reason.trim() || undefined, targetEventId: question.join.event_id, expectedRevision: question.join.revision, sourceEventIds: [id] }), question.join.event_id)} /> : null}>
      <details><summary>修改或合并的说明</summary><input className="input" aria-label="修改原因" placeholder="可选" value={reason} onChange={event => setReason(event.target.value)} /></details>
      {detail
        ? <EventInside detail={detail} writing={writing} adding={adding} onWritten={() => setWriting(false)} onAdd={setAdding} update={update} />
        : live.error !== undefined ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={3} />}
    </StoryRow>
  )
}

function EventInside({ detail, writing, adding, onWritten, onAdd, update }: {
  readonly detail: WeChatArchiveEventDetail; readonly writing: boolean; readonly adding: Part | undefined; readonly onWritten: () => void
  readonly onAdd: (part: Part | undefined) => void; readonly update: (patch: Omit<WeChatEventUpdate, 'eventId'>, fields: Partial<WeChatArchiveEventDetail>) => Promise<void>
}) {
  const menu = useMenu()
  const { summary, open_items: waits, related_files: files } = detail
  const settled = detail.key_decisions ?? []
  const steps = [...detail.timeline ?? []].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const parts = detail.episodes ?? []
  const secrets = useSecrets([summary, ...steps.map((step) => step.note), ...settled, ...waits, ...parts.map((part) => part.summary)])
  const say = (text: string): string => plain(text, secrets.show)

  /* each kind of line is one list on the other side; what is taken away can come back */
  const change = (part: Part, list: readonly string[] | typeof steps): Promise<void> => {
    if (part === 'timeline') return update({ timeline: list as typeof steps }, { timeline: list as typeof steps })
    const words = list as string[]
    return part === 'key_decisions' ? update({ keyDecisions: words }, { key_decisions: words })
      : part === 'open_items' ? update({ openItems: words }, { open_items: words }) : update({ relatedFiles: words }, { related_files: words })
  }
  const listOf = (part: Part): readonly string[] | typeof steps => part === 'timeline' ? steps : part === 'key_decisions' ? settled : part === 'open_items' ? waits : files
  const take = async (part: Part, index: number, node: HTMLElement | null): Promise<void> => {
    const before = listOf(part)
    await leaveRight(node)
    void change(part, (before as unknown[]).filter((_, at) => at !== index) as typeof before)
    pushToast({ message: '已删除', action: { label: '撤销', run: () => void change(part, before) } })
  }
  const line = (part: 'key_decisions' | 'open_items', kind: Knot['kind'], words: readonly string[]): Knot[] => words.map((text, index) => ({
    key: `${part}:${text}`, kind, lead: PARTS[part].lead, text: say(text),
    onRewrite: (next) => void change(part, words.map((each, at) => (at === index ? secrets.hide(next) : each))),
    onRemove: (node) => void take(part, index, node),
  }))
  const knots = [
    ...steps.map((step, index): Knot => ({
      key: `step:${step.at}:${index}`, kind: 'step', lead: sayWhen(step.at), text: say(step.note),
      onRewrite: (next) => void change('timeline', steps.map((each, at) => (at === index ? { ...each, note: secrets.hide(next) } : each))),
      onRemove: (node) => void take('timeline', index, node),
    })),
    ...line('key_decisions', 'tied', settled), ...line('open_items', 'open', waits),
  ].filter((knot) => knot.text)

  const add = (text: string | null): void => {
    const part = adding
    onAdd(undefined)
    if (!part || !text) return
    if (part !== 'timeline') { void change(part, [...listOf(part) as string[], text]); return }
    void update({ addProgress: { note: text } }, { timeline: [...steps, { at: new Date().toISOString(), note: text, source: 'manual' }] })
  }
  return (
    <>
      {writing
        ? <Rewrite className="mem-gist" text={secrets.show(summary)} label="编辑事件" onDone={(next) => { onWritten(); if (next) void update({ summary: secrets.hide(next) }, { summary: secrets.hide(next) }) }} />
        : say(summary) ? <p className="mem-gist">{say(summary)}</p> : null}
      {knots.length ? <Thread knots={knots} label="事件进展" /> : null}
      {adding ? (
        <div className="mem-knot" data-kind={adding === 'open_items' ? 'open' : adding === 'key_decisions' ? 'tied' : 'step'} data-fresh="">
          <span className="mem-lead">{PARTS[adding].lead}</span><i aria-hidden="true" />
          <Rewrite key={adding} className="mem-knot-text" text="" label={PARTS[adding].field} placeholder={PARTS[adding].field} onDone={add} />
        </div>
      ) : null}
      <div className="mem-extras">
        {files.map((file, index) => (
          <button key={file} type="button" className="chip" aria-haspopup="menu" onClick={(event) => {
            const chip = event.currentTarget
            menu.open(chip, { title: file, width: 150, items: [{ icon: 'close', label: '删除', run: () => void take('related_files', index, chip) }] })
          }}>
            <GlassIcon name="file" size={14} />{fileWord(file)}<small>{file.split(/[\\/]/).at(-1)}</small>
          </button>
        ))}
        {adding ? null : <GlassButton tone="bare" icon="plus" onClick={(event) => {
          menu.open(event.currentTarget, { title: '补充进展', width: 170, items: (Object.keys(PARTS) as Part[]).map((part) => ({ label: PARTS[part].label, run: () => onAdd(part) })) })
        }}>补充进展</GlassButton>}
      </div>
      {parts.length ? (
        <Fold label="当时怎么说的" className="mem-fold">
          <ul className="mem-parts">
            {parts.map((part) => <li key={part.episode_id}><small>{[asWritten(part.conv_name), sayWhen(part.start_at)].filter(Boolean).join('，')}</small><p>{say(part.summary)}</p></li>)}
          </ul>
        </Fold>
      ) : null}
    </>
  )
}
