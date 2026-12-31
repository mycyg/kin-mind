/* 日历册 › 书页: a shelf on which everything lies on paper of its own. Touched, a page grows into the reader and goes back to its place. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import { flushSync } from 'react-dom'
import { pushToast, useErrand } from '../../store.js'
import { Fence } from '../../ui/Fence.js'
import { GlassButton, GlassIcon, IconButton, Input } from '../../ui/Controls.js'
import { useHeld, useMenu } from '../../ui/Menu.js'
import type { MenuList } from '../../ui/Menu.js'
import { Again, Empty, Waiting } from '../../ui/Quiet.js'
import { Unfold } from '../../ui/Unfold.js'
import { msOf, outingSays, tidySays, WORDS } from '../../words.js'
import { consolidateTraits, stopOuting } from '../lg-fetch.js'
import type { OutingData, OutingKind } from '../lg-fetch.js'
import type { AlmanacViewProps } from '../types.js'
import { complain, menuOf, talkAbout } from './pages/acts.js'
import type { Desk } from './pages/acts.js'
import { walkTheShelf } from './pages/arrows.js'
import { dayAhead } from './pages/days.js'
import { HowSheWanders } from './pages/HowSheWanders.js'
import { Foot, Inside, shapeOf } from './pages/Inside.js'
import { Leaf } from './pages/Leaf.js'
import { useLater } from './pages/later.js'
import { hasUnsaid, WriteLetter } from './pages/Letters.js'
import { usePlace } from './pages/place.js'
import { Reader } from './pages/Reader.js'
import type { ReaderHandle } from './pages/Reader.js'
import { countOf, iconOf, onShelf, SHELVES } from './pages/shelf.js'
import type { Page, Shelf } from './pages/shelf.js'
import { NewSticker, pictureIn, PICTURES } from './pages/Stickers.js'
import { usePages } from './pages/usePages.js'
import type { ShelfReads } from './pages/usePages.js'
import { useSift } from './pages/useSift.js'

export type { Shelf } from './pages/shelf.js'

export interface PagesTabProps extends AlmanacViewProps {
  readonly shelf: Shelf
  readonly select: (shelf: Shelf) => void
  /** Goes to a day of the almanac, as YYYY-MM-DD. */
  readonly toDay?: ((day: string) => void) | undefined
}

type Opened = { readonly what: 'page'; readonly id: string } | { readonly what: 'letter' } | { readonly what: 'sticker'; readonly file: File }
/** So many stickers are easier to search than to look through. */
const MANY = 12
/** So many pages lie on the shelf at first; the older ones are fetched from below. */
const SHELF_FULL = 36

export function PagesTab({ paneRef, ambient, onNavigate, onOpenDialogue, shelf, select, toDay }: PagesTabProps) {
  const place = usePlace(ambient)
  const zone = useMemo(() => ({ tz: place.tz }), [place.tz])
  const reads = usePages(zone)
  const later = useLater()
  const [opened, setOpened] = useState<Opened | null>(null)
  const [query, setQuery] = useState('')
  const [most, setMost] = useState(SHELF_FULL)
  const [how, setHow] = useState<{ readonly open: boolean; readonly from: HTMLElement } | null>(null)
  const [dropping, setDropping] = useState(false)
  const [doubted, doubt] = useState('')
  const [awaited, setAwaited] = useState('')
  const root = useRef<HTMLElement | null>(null)
  const shelfRef = useRef<HTMLDivElement | null>(null)
  const reader = useRef<ReaderHandle | null>(null)
  const homeOf = useRef<() => HTMLElement | null>(() => null)
  const menu = useMenu()

  const pages = useMemo(() => reads.pages.filter((page) => !later.gone.has(page.id)), [reads.pages, later.gone])
  const wanted = query.trim().toLowerCase()
  const lying = useMemo(() => {
    const all = onShelf(pages, shelf)
    if (shelf !== 'memes' || !wanted) return all
    return all.filter((page) => page.paper === 'sticker' && [page.sticker.description, page.sticker.file, ...(page.sticker.tags ?? [])].some((words) => words.toLowerCase().includes(wanted)))
  }, [pages, shelf, wanted])
  useSift(shelfRef, '.leaf', later.gone)

  const choose = (next: Shelf): void => {
    setQuery('')
    setMost(SHELF_FULL)
    select(next)
    const head = root.current
    const view = head?.closest<HTMLElement>('.view')
    if (head && view && head.getBoundingClientRect().top < view.getBoundingClientRect().top) view.scrollTo({ top: view.scrollTop + head.getBoundingClientRect().top - view.getBoundingClientRect().top - 90 })
  }
  const settings = (): void => onNavigate('settings', { section: 'features' })
  const talk = useCallback((seedText: string): void => {
    reader.current?.close()
    onOpenDialogue({ seedText })
  }, [onOpenDialogue])
  const goToDay = (at: string): void => {
    const ms = msOf(at, zone)
    if (ms !== null) toDay?.(dayAhead(ms, 0, place.tz))
  }
  const desk: Desk = { pane: paneRef, place, zone, now: reads.now, later, again: reads.again, talk, settings, doubted, doubt, fold: () => reader.current?.close(), toDay: toDay && goToDay }

  const leafOf = (id: string): HTMLElement | null => shelfRef.current?.querySelector<HTMLElement>(`.leaf[data-key="${CSS.escape(id)}"]`) ?? null
  const open = (next: Opened, from: () => HTMLElement | null): void => {
    homeOf.current = from
    doubt('')
    setHow(null)
    setOpened(next)
  }
  const openPage = (page: Page): void => {
    if (page.paper === 'sheet') choose('memes')
    else if (page.paper === 'self') choose('traits')
    else open({ what: 'page', id: page.id }, () => leafOf(page.id))
  }
  const latestOpen = useRef(openPage)
  useEffect(() => { latestOpen.current = openPage })
  const onOpen = useCallback((page: Page): void => latestOpen.current(page), [])
  const write = (): void => {
    if (reads.all.letters?.enabled === false) pushToast({ message: '时光信未启用', action: { label: '前往设置', run: settings } })
    else open({ what: 'letter' }, () => root.current?.querySelector<HTMLElement>('.write-letter') ?? null)
  }
  const latestWrite = useRef(write)
  useEffect(() => { latestWrite.current = write })
  useErrand('new-letter', () => latestWrite.current())
  const newSticker = (file: File | undefined): void => {
    if (file) open({ what: 'sticker', file }, () => root.current?.querySelector<HTMLElement>('.add-sticker, .leaf[data-paper="sheet"]') ?? null)
    else pushToast({ message: '图片格式不支持，请选择 PNG、JPG、WebP 或 GIF', tone: 'warn' })
  }

  const items = (leaf: HTMLElement): MenuList => {
    const page = lying.find((one) => one.id === leaf.dataset.key)
    if (!page) return []
    const sealed = page.paper === 'letter' && page.letter.state !== 'opened'
    return [
      { label: sealed ? '看一眼' : '打开', icon: iconOf(page.kind), run: () => openPage(page) },
      !sealed && { label: '和她聊聊', icon: 'presence', run: () => talk(talkAbout(page, desk.zone)) },
      ...menuOf(page, desk),
    ]
  }
  useHeld(shelfRef, '.leaf', items, (leaf) => lying.find((page) => page.id === leaf.dataset.key)?.title)

  /* the open page: the one of this moment, or what it was when it went away under one's eyes */
  const current = opened?.what === 'page' ? pages.find((page) => page.id === opened.id) : undefined
  const last = useRef<Page | undefined>(undefined)
  useLayoutEffect(() => { if (current) last.current = current })
  const page = opened?.what === 'page' ? current ?? last.current : undefined
  const at = page ? lying.findIndex((one) => one.id === page.id) : -1
  /** The next one that can be read; a sheet of stickers is passed over. */
  const near = (by: 1 | -1): Page | undefined => {
    for (let i = at + by; at >= 0 && lying[i]; i += by) if (lying[i]?.paper !== 'sheet' && lying[i]?.paper !== 'self') return lying[i]
    return undefined
  }
  const turn = (by: 1 | -1): void => {
    const next = near(by)
    if (!next) return
    setMost((now) => Math.max(now, lying.indexOf(next) + 1))
    homeOf.current = () => leafOf(next.id)
    setOpened({ what: 'page', id: next.id })
  }

  const canDrop = shelf === 'memes' || shelf === 'all'
  const drop = canDrop ? {
    onDragOver: (event: DragEvent) => {
      if (![...event.dataTransfer.types].includes('Files')) return
      event.preventDefault()
      setDropping(true)
    },
    onDragLeave: (event: DragEvent) => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDropping(false) },
    onDrop: (event: DragEvent) => {
      if (event.dataTransfer.files.length === 0) return
      event.preventDefault()
      setDropping(false)
      newSticker(pictureIn(event.dataTransfer.files))
    },
  } : {}

  const count = countOf(pages, shelf)
  return (
    <section ref={root} className="pages" data-dropping={dropping ? '' : undefined} data-drops={canDrop ? '' : undefined} aria-label="书页" {...drop}>
      <header className="pages-head">
        <h2>
          <button
            type="button" className="pages-kind" aria-haspopup="menu" aria-label={`${WORDS.shelf[shelf]}，${count} 件，换一种看`}
            onClick={(event) => menu.open(event.currentTarget, {
              title: '看哪一种', value: shelf, width: 224,
              items: SHELVES.map(([value, icon]) => ({ value, icon, label: WORDS.shelf[value], end: String(countOf(pages, value) || ''), run: () => { if (value !== shelf) choose(value) } })),
            })}
          >
            <span key={shelf}>{WORDS.shelf[shelf]}</span>
            {count > 0 && <small>{count}</small>}
            <GlassIcon name="chev-down" size={15} />
          </button>
        </h2>
        <KindKey shelf={shelf} desk={desk} onHow={(from) => setHow({ open: true, from })} onSticker={newSticker} />
        <GlassButton icon="letter" className="write-letter" onClick={write}>写时光信</GlassButton>
      </header>
      {(shelf === 'all' || shelf === 'outing' || shelf === 'creations') && <Outside outing={reads.all.outing} kinds={shelf === 'all' ? ['exploration', 'creation'] : shelf === 'outing' ? ['exploration'] : ['creation']} again={reads.again} />}
      {shelf === 'memes' && countOf(pages, 'memes') > MANY && (
        <div className="search pages-search">
          <GlassIcon name="search" size={17} />
          <Input type="search" label="搜索表情" placeholder="搜索表情" value={query} onChange={setQuery} />
          {query && <IconButton name="close" label="取消" size={15} onClick={() => setQuery('')} />}
        </div>
      )}
      {shelf === 'traits' && reads.all.traits?.traits.some(item => item.status === 'revoked') &&
        <details><summary>已撤销的性格特质</summary>{reads.all.traits.traits.filter(item => item.status === 'revoked').map(item => <p key={item.id}>{item.text}</p>)}</details>}
      {!reads.ready ? <Waiting lines={3} height={252} className="shelf-waiting" /> : <>
        <div ref={shelfRef} className="shelf" data-shelf={shelf} data-one={lying.length === 1 ? '' : undefined} onKeyDown={(event) => walkTheShelf(event, '.leaf')}>
          {lying.slice(0, most).map((one) => <Fence key={one.id} says={null}><Leaf page={one} place={place} awaited={one.id === awaited} onOpen={onOpen} /></Fence>)}
        </div>
        <Rest shelf={shelf} reads={reads} count={lying.length} more={lying.length > most ? () => setMost(most + SHELF_FULL) : undefined} searching={wanted !== ''} settings={settings} write={write} />
      </>}
      {dropping && <p className="pages-drop" role="status">松开添加表情</p>}

      {page && (
        <Reader
          ref={reader} paneRef={paneRef} pageKey={page.id} paper={page.paper} label={page.title} icon={iconOf(page.kind)} noted={page.noted} shape={shapeOf(page)} home={() => homeOf.current()}
          beside={{ before: near(-1) !== undefined, after: near(1) !== undefined, turn }}
          foot={<Foot page={page} desk={desk} />}
          onGone={() => setOpened(null)}
        >
          <Inside page={page} desk={desk} replies={reads.all.diary?.replies === 'enabled'} />
        </Reader>
      )}
      {opened?.what === 'letter' && (
        <Reader
          ref={reader} paneRef={paneRef} pageKey="write" paper="write" label="时光信" icon="letter" noted="时光信" shape={{ width: 640, height: 640, drawn: true, whole: true }} home={() => homeOf.current()}
          onGone={() => {
            setOpened(null)
            setAwaited('')
            if (hasUnsaid()) pushToast('时光信未封存，稍后可继续写')
          }}
        >
          <WriteLetter
            desk={desk}
            onFolding={(id) => {
              setAwaited(id)
              reader.current?.root()?.setAttribute('data-sealing', '')
              reader.current?.shrink(420, 300)
            }}
            onSealed={(id) => {
              if (shelf !== 'all' && shelf !== 'letters') flushSync(() => choose('letters'))
              const leaf = leafOf(id)
              leaf?.getAnimations().forEach((animation) => animation.finish())
              leaf?.scrollIntoView({ block: 'nearest' })
              homeOf.current = () => leafOf(id)
              reader.current?.root()?.setAttribute('data-landing', '')
              reader.current?.close()
              // from here on its place is held by the envelope that flies there
              setAwaited('')
              pushToast('已封存，无法提前拆封')
            }}
          />
        </Reader>
      )}
      {opened?.what === 'sticker' && (
        <Reader ref={reader} paneRef={paneRef} pageKey="sticker" paper="sticker" label="新的表情" icon="sticker" noted="新的表情" shape={{ width: 520, height: 720, drawn: true }} home={() => homeOf.current()} onGone={() => setOpened(null)}>
          <NewSticker file={opened.file} desk={desk} onKept={(item) => {
            if (shelf !== 'memes') flushSync(() => choose('memes'))
            homeOf.current = () => leafOf(item.id)
            reader.current?.close()
          }} />
        </Reader>
      )}
      {how && reads.all.explore && (
        <Unfold kinRef={paneRef} open={how.open} sourceEl={how.from} label="自主探索" width={560} className="how" onClose={() => setHow({ ...how, open: false })} onClosed={() => setHow(null)}>
          <HowSheWanders explore={reads.all.explore} desk={desk} />
        </Unfold>
      )}
    </section>
  )
}

/** The one quiet key that belongs to the kind one is looking at. */
function KindKey({ shelf, desk, onHow, onSticker }: { readonly shelf: Shelf; readonly desk: Desk; readonly onHow: (from: HTMLElement) => void; readonly onSticker: (file: File | undefined) => void }) {
  const [busy, setBusy] = useState(false)
  const file = useRef<HTMLInputElement | null>(null)
  if (shelf === 'outing') return <GlassButton tone="bare" icon="settings" className="pages-key" onClick={(event) => onHow(event.currentTarget)}>自主探索</GlassButton>
  if (shelf === 'memes') {
    return <>
      <GlassButton tone="bare" icon="plus" className="pages-key add-sticker" onClick={() => file.current?.click()}>添加表情</GlassButton>
      <input ref={file} type="file" hidden accept={PICTURES} aria-label="选择图片" onChange={(event) => {
        const picked = event.target.files?.[0]
        event.target.value = ''
        if (picked) onSticker(picked)
      }} />
    </>
  }
  if (shelf !== 'traits') return null
  const tidy = async (): Promise<void> => {
    setBusy(true)
    try {
      const result = await consolidateTraits()
      await desk.again(['traits'])
      pushToast(tidySays(result))
    } catch (error) {
      complain(error)
    }
    setBusy(false)
  }
  return <GlassButton tone="bare" icon="refresh" className="pages-key" busy={busy} onClick={() => void tidy()}>整理</GlassButton>
}

/** While she is out: one living line, and the way to call her back. */
function Outside({ outing, kinds, again }: { readonly outing: OutingData | undefined; readonly kinds: readonly OutingKind[]; readonly again: ShelfReads['again'] }) {
  const [called, setCalled] = useState('')
  const out = kinds.flatMap((kind) => {
    const now = outing?.[kind]?.current
    return now ? [{ kind, since: now.since, words: outingSays({ [kind]: { current: now } }) }] : []
  })
  if (out.length === 0) return null
  const call = async (kind: OutingKind, since: string): Promise<void> => {
    setCalled(since)
    try {
      await stopOuting(kind)
      await again(['outing'])
    } catch (error) {
      setCalled('')
      complain(error)
    }
  }
  return <>{out.map(({ kind, since, words }) => (
    <div key={kind} className="outside" role="status">
      <i className="outside-light" aria-hidden="true" />
      <span>{called === since ? (kind === 'exploration' ? '正在停止探索' : '正在停止创作') : words}</span>
      {called !== since && <GlassButton onClick={() => void call(kind, since)}>{kind === 'exploration' ? '停止探索' : '停止创作'}</GlassButton>}
    </div>
  ))}</>
}

const NOTHING: Readonly<Record<Shelf, string>> = {
  all: '架子还空着，等她写点什么。', creations: '她还没做过什么。', outing: '她还没出过门。', memes: '还没有表情，拖一张图片进来就行。', diary: '她还没写过日记。',
  letters: '还没有时光信。', dreams: '她还没梦见什么。', moments: '聊完一段，她会留一张便签在这儿。', traits: '她还没想好自己是什么样。',
}

/** Below what lies there: what could not be read, that there is nothing, or that there is more. */
function Rest({ shelf, reads, count, more, searching, settings, write }: { readonly shelf: Shelf; readonly reads: ShelfReads; readonly count: number; readonly more: (() => void) | undefined; readonly searching: boolean; readonly settings: () => void; readonly write: () => void }) {
  const { all, missing, again, olderDiary } = reads
  const failed = shelf === 'all' ? missing : missing.filter((kind) => kind === shelf)
  if (failed.length > 0) {
    const text = shelf !== 'all' || failed.length > 2 ? undefined : `${failed.map((kind) => WORDS.shelf[kind]).join('和')}没读到，再试一次`
    return <div className="shelf-rest" data-alone={count === 0 ? '' : undefined}><Again text={text} onClick={() => void again(failed)} /></div>
  }
  if (count > 0) {
    if (more) return <div className="shelf-rest"><GlassButton tone="bare" onClick={more}>显示更多</GlassButton></div>
    if (!olderDiary || (shelf !== 'diary' && shelf !== 'all')) return null
    return <div className="shelf-rest"><GlassButton tone="bare" busy={olderDiary.busy} onClick={olderDiary.run}>加载更早的日记</GlassButton></div>
  }
  const off = (shelf === 'letters' && all.letters?.enabled === false) || (shelf === 'dreams' && all.dreams?.generation_enabled === false) || (shelf === 'moments' && all.notes?.enabled === false)
  if (searching) return <Empty text="没有这样的表情。" />
  if (off) return <Empty text={`${WORDS.shelf[shelf]}未启用。`} action={{ label: '前往设置', run: settings }} />
  return <Empty text={shelf === 'outing' && all.explore?.controls.paused ? '自主探索未启用。' : NOTHING[shelf]} action={shelf === 'letters' ? { label: '写时光信', icon: 'letter', run: write } : undefined} />
}
