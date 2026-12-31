/* What she made of it: one thing after another, each with where it stands. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { GlassIcon, Input } from '../../../ui/Controls.js'
import { useHeld, type MenuList } from '../../../ui/Menu.js'
import { asWritten, known, sayWhen, WORDS } from '../../../words.js'
import { getWeChatEvents, useDebouncedQuery, type WeChatArchiveEvent as Event, type WeChatEventStatus } from '../../lg-fetch.js'
import { useRead, type SectionProps } from '../kit.js'
import { Choose, Reading, Spot, type Option } from '../work/parts.js'
import { KeptCard } from './KeptCard.js'

type Filter = WeChatEventStatus | 'all'
const FILTERS: readonly Option<Filter>[] = (['all', 'ongoing', 'pending', 'resolved', 'archived'] as const).map((value) => ({ value, label: WORDS.event[value] }))
/** From here on one looks for a thing by its name. */
const MANY = 3

export function Kept({ round, again, paneRef }: Pick<SectionProps, 'paneRef'> & { round: number; again: () => Promise<unknown> }) {
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const query = useDebouncedQuery(search)
  const events = useRead(useCallback(() => getWeChatEvents({ status: filter, query, limit: 30 }), [filter, query]))
  useEffect(() => { if (round > 0) void events.reload() }, [round])
  const [opened, open] = useState<{ readonly event: Event; readonly from: HTMLElement } | null>(null)
  const [shown, setShown] = useState(false)
  const root = useRef<HTMLUListElement>(null)
  /* while one is typing, what was found before stands there until the new answer is in */
  const found = useRef(events.data)
  found.current = events.data ?? found.current
  const list = found.current?.events ?? []
  const look = (event: Event, from: HTMLElement) => { open({ event, from }); setShown(true) }
  useHeld(root, 'li', (row): MenuList => {
    const event = list.find(({ event_id: id }) => id === row.dataset.key)
    return event ? [{ label: '查看详情', run: () => look(event, row) }] : []
  }, (row) => row.querySelector('b')?.textContent ?? undefined)

  const narrow = filter !== 'all' || !!query
  const fresh = opened && (list.find(({ event_id: id }) => id === opened.event.event_id) ?? opened.event)
  return <Spot id="events" title="已整理事件" end={(narrow || list.length > MANY) && <div className="kept-find">
    <div className="search"><GlassIcon name="search"/><Input type="search" label="搜索事件" placeholder="搜索事件" value={search} onChange={setSearch}/></div>
    <Choose label="事件状态" value={filter} options={FILTERS} change={setFilter}/>
  </div>}>
    <Reading read={{ ...events, data: found.current }} lines={2}>{() => list.length === 0
      ? <p className="quiet-line">{narrow ? '未找到匹配事件' : '暂无事件'}</p>
      : <ul className="kept" ref={root}>{list.map((event) => <li key={event.event_id} data-key={event.event_id}>
        <button type="button" onClick={(click) => look(event, click.currentTarget)}>
          <span><b>{asWritten(event.title) || '未命名事件'}</b><small>{[known(event.status, WORDS.event), sayWhen(event.last_at)].filter(Boolean).join('，')}</small></span>
          <GlassIcon name="chev-right" size={15}/>
        </button>
      </li>)}</ul>}</Reading>
    {fresh && opened && <KeptCard key={fresh.event_id} event={fresh} others={list.filter(({ event_id: id }) => id !== fresh.event_id)} from={opened.from} open={shown} paneRef={paneRef}
      onClose={() => setShown(false)} onClosed={() => open(null)} again={again}/>}
  </Spot>
}
