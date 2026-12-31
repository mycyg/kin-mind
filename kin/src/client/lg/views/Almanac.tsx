/* 日历册: four rooms side by side. From what happened, to what was written of it, to what stays, to whom it concerns. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { navStore, useAsked, useStore } from '../store.js'
import { Fence, NOT_OPEN } from '../ui/Fence.js'
import { Tabs } from '../ui/Controls.js'
import { isDomElement } from '../ui/motion.js'
import { WORDS } from '../words.js'
import { Rooms } from './almanac/days/rooms.js'
import { DaysTab } from './almanac/DaysTab.js'
import { MemoriesTab } from './almanac/MemoriesTab.js'
import { PagesTab, type Shelf } from './almanac/PagesTab.js'
import { PeopleTab } from './almanac/PeopleTab.js'
import type { AlmanacTabId, AlmanacViewProps } from './types.js'

const ROOMS = [
  { value: 'days', label: '日子', panelId: 'almanac-room-days' },
  { value: 'pages', label: '书页', panelId: 'almanac-room-pages' },
  { value: 'memories', label: '记忆', panelId: 'almanac-room-memories' },
  { value: 'people', label: '人物', panelId: 'almanac-room-people' },
] as const satisfies readonly { value: AlmanacTabId; label: string; panelId: string }[]

export function AlmanacView(props: AlmanacViewProps) {
  const { initialTab } = props
  const [tab, setTab] = useState<AlmanacTabId>(initialTab ?? 'days')
  const [shelf, setShelf] = useState<Shelf>('all')
  const [day, setDay] = useState<string>()
  const onPage = useStore(navStore, (state) => state.view === 'almanac')

  // a room keeps what one was doing in it; it is furnished when one first comes near
  const [furnished, setFurnished] = useState<ReadonlySet<AlmanacTabId>>(() => new Set([tab]))
  if (!furnished.has(tab)) setFurnished(new Set([...furnished, tab]))

  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab])
  const letterAsked = useAsked('new-letter')
  useEffect(() => {
    if (!letterAsked) return
    setShelf('letters')
    setTab('pages')
  }, [letterAsked])

  const page = useRef<HTMLDivElement | null>(null)
  const rooms = useRef<Rooms | null>(null)
  const index = ROOMS.findIndex(({ value }) => value === tab)
  const first = useRef(index)
  useLayoutEffect(() => {
    const view = page.current?.closest('.view')
    if (!page.current || !isDomElement(view)) return undefined
    const made = new Rooms(view, page.current, first.current, {
      need: (at) => flushSync(() => setFurnished((now) => {
        const room = ROOMS[at]?.value
        return room === undefined || now.has(room) ? now : new Set([...now, room])
      })),
      open: (at) => {
        const room = ROOMS[at]?.value
        if (room) setTab(room)
      },
    })
    rooms.current = made
    return () => made.dispose()
  }, [])
  useLayoutEffect(() => rooms.current?.to(index), [index])

  /* The shell is drawn anew for every step of an hour that is dragged. The rooms are not. */
  const latest = useRef(props)
  latest.current = props
  const { paneRef, appearance, ambient } = props
  const shared = useMemo((): AlmanacViewProps => ({
    paneRef,
    appearance,
    ambient,
    onRefreshAppearance: () => latest.current.onRefreshAppearance(),
    onRefreshAmbient: (force) => latest.current.onRefreshAmbient(force),
    onNavigate: (view, options) => latest.current.onNavigate(view, options),
    onOpenDialogue: (options) => latest.current.onOpenDialogue(options),
    onSceneOverride: (scene) => latest.current.onSceneOverride?.(scene),
    onWeatherOverride: (weather) => latest.current.onWeatherOverride?.(weather),
    onHourOverride: (hour) => latest.current.onHourOverride?.(hour),
    onSwitchShell: (shell) => latest.current.onSwitchShell(shell),
  }), [paneRef, appearance, ambient])
  const openShelf = useCallback((next: Shelf) => {
    setShelf(next)
    setTab('pages')
  }, [])
  const toDay = useCallback((next: string) => {
    setDay(next.slice(0, 10))
    setTab('days')
  }, [])
  const forPages = useMemo(() => ({ ...shared, shelf, select: setShelf, toDay }), [shared, shelf, toDay])

  const here = (room: AlmanacTabId): boolean => onPage && tab === room
  const days = here('days')
  const content: Readonly<Record<AlmanacTabId, ReactNode>> = {
    days: useMemo(() => <DaysTab {...shared} day={day} pick={setDay} openShelf={openShelf} open={days} />, [shared, day, openShelf, days]),
    pages: useMemo(() => <PagesTab {...forPages} />, [forPages]),
    memories: useMemo(() => <MemoriesTab {...shared} />, [shared]),
    people: useMemo(() => <PeopleTab {...shared} />, [shared]),
  }
  const names = useMemo(() => <Tabs label={WORDS.view.almanac} tabs={ROOMS} value={tab} onChange={setTab} />, [tab])
  return (
    <div ref={page} className="page">
      <header className="page-head">
        <h1>{WORDS.view.almanac}</h1>
        {names}
      </header>
      {ROOMS.map(({ value, label, panelId }) => (
        <div key={value} className="pane" role="tabpanel" id={panelId} aria-label={label}>
          {furnished.has(value) ? <Fence says={NOT_OPEN}>{content[value]}</Fence> : null}
        </div>
      ))}
    </div>
  )
}
