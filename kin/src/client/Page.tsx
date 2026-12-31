/** One persistent conversation, shown over a page or as its own destination. */
import { installKinFavicon } from './lg/art/index.js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Context } from '@deepseek-ai/cordis'
import { api, invalidateApi, listKinOperations, resumeKinOperation, useApi, type AppearanceData, type Home, type WorkNotice, type WorkSummary, type WorkSummaryCounts } from './api.js'
import { useWorkSummary } from './lg/views/studio/room/useTasks.js'
import { normalizeFontPack } from '../font-packs.js'
import { useFontPack } from './lg/shell/fonts.js'
import { useManifest } from './lg/shell/world.js'
import { LivingGlassShell } from './lg/Shell.js'
import type { LivingGlassViews } from './lg/Shell.js'
import { LIVING_GLASS_CSS } from './index.js'
import { createChat } from './Chat.js'
import { glide, useDocumentHidden, useNarrow, useSheen, useWindowActive } from './glass.js'
import { Bento, Bubble, Pulse, Sliders, Swarm } from './icons.js'
import { Now } from './Now.js'
import { Orb, warmthOf } from './Orb.js'
import { isDesktopNotifyMuted, Settings, type SettingsTab } from './Settings.js'
import { Sky } from './Sky.js'
import { World, type Place } from './World.js'
import { SwarmStudio, useStudioSession } from './steward/SwarmStudio.js'
import type { WorkItem } from './steward/work-helpers.js'
import { readCachedAppearance, resolveColorMode, themeStyleFor, useHostDarkMode, wallpaperUrlOf, writeCachedAppearance } from './theme.js'

type Section = 'now' | 'swarm' | 'world' | 'chat' | 'settings'
type ChatMode = 'hidden' | 'drawer' | 'full'

const SECTIONS: { id: Section; label: string; icon: typeof Bubble }[] = [
  { id: 'now', label: '此刻', icon: Pulse },
  { id: 'swarm', label: '蜂群', icon: Swarm },
  { id: 'world', label: '小世界', icon: Bento },
  { id: 'chat', label: '聊天', icon: Bubble },
  { id: 'settings', label: '设置', icon: Sliders },
]

const noticeRoute = 'api/kin/work/notice'
const noticeText = {
  approval: '有一项操作等你批准', question: '有个问题等你回答',
  completion: '任务已结束，点击查看结果', stalled: '有位专家还在等待，点击查看进展',
}
const noticeTag = (n: WorkNotice) => JSON.stringify(['kin-work', n.id, n.expectedGeneration, n.eventId])
const canNotify = () => typeof Notification !== 'undefined' && Notification.permission === 'granted' && !isDesktopNotifyMuted()
type Claim = { claimed: boolean; windowId: string; claimId: string; expiresAt: number }
type Delivery = { event: WorkNotice; lease?: Claim; note?: Notification; shown?: boolean }

function matchesEvent(item: WorkItem, n: WorkNotice) {
  if (item.id !== n.id || item.generation !== n.expectedGeneration || (item.tainted && item.label === '（内容已撤回）')) return false
  if (n.kind === 'completion') return item.state !== 'running'
  if (item.state !== 'running') return false
  if (n.kind === 'stalled') return item.doing?.some(run => run.waits.some(w => w.waitId === n.eventId))
  return item.asks?.some(a => a.kind === n.kind && (a.kind === 'question' ? a.askId : a.id) === n.eventId)
    || (n.kind === 'approval' && (item.pendingApproval?.id === n.eventId || item.waiting?.some(a => a.id === n.eventId)))
}

// Only the host owns the queue. Keep a lease until the browser fires "show", not just until construction succeeds.
function desktopSentinel(open: (item: WorkItem, notice: WorkNotice) => void) {
  let windowId: string
  const active = new Map<string, Delivery>()
  let paused = false
  let revision = 0
  const current = (d: Delivery) => active.get(noticeTag(d.event)) === d
  const payload = (d: Delivery, action: 'claim' | 'release' | 'ack') => {
    const { id, expectedGeneration, eventId } = d.event
    return { id, expectedGeneration, eventId, windowId, action, claimId: d.lease?.claimId }
  }
  const report = (error: Error & { status?: number }) => {
    if (error.status !== 409) console.warn('蜂群桌面通知未完成', error)
  }
  function release(d: Delivery) {
    if (!d.lease || d.shown) return
    const body = payload(d, 'release')
    d.lease = undefined
    // The normal API wrapper does not keep a request alive when the document goes away.
    if (paused) void fetch(noticeRoute, { method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(report)
    else void api(noticeRoute, body).catch(report)
  }
  function drop(d: Delivery) {
    if (current(d)) active.delete(noticeTag(d.event))
    release(d)
    d.note?.close()
  }
  const lookup = (n: WorkNotice) => api<WorkSummary>('api/kin/work?id=' + encodeURIComponent(n.id))
  async function claim(d: Delivery) {
    const previous = d.lease
    const lease = await api<Claim>(noticeRoute, payload(d, 'claim'))
    if (!lease.claimed || !lease.claimId || lease.windowId !== windowId || (previous && previous.claimId !== lease.claimId)) return false
    d.lease = lease
    if (!current(d) || paused || !canNotify() || Date.now() >= lease.expiresAt) { release(d); return false }
    return true
  }
  async function present(d: Delivery) {
    const n = d.event
    const tag = noticeTag(n)
    try {
      if (!await claim(d)) return drop(d)
      const detail = await lookup(n)
      if (!current(d) || !detail.notices?.some(e => noticeTag(e) === tag && e.kind === n.kind)
        || !detail.work.some(item => matchesEvent(item, n)) || !await claim(d)) return drop(d)
      const note = d.note = new Notification('Kin · 蜂群', { tag, body: n.preview || noticeText[n.kind] })
      note.onerror = () => drop(d)
      note.onclose = () => { if (current(d)) { active.delete(tag); release(d) } }
      note.onshow = () => {
        if (d.shown) return
        if (!current(d) || !canNotify() || !d.lease || Date.now() >= d.lease.expiresAt) return drop(d)
        d.shown = true
        void api<{ ok: boolean }>(noticeRoute, payload(d, 'ack'))
          .then(receipt => { if (receipt.ok !== true) throw Error('未收到通知确认回执') })
          .catch(error => {
            report(error)
            d.shown = false
            drop(d)
          })
      }
      note.onclick = () => {
        if (!current(d)) return
        window.focus()
        // Ack removes the candidate. The current ask, wait or terminal generation is still queryable.
        void lookup(n).then(detail => {
          const item = detail.work.find(i => matchesEvent(i, n))
          if (!paused && item) open(item, n)
        }).catch(report).finally(() => drop(d))
      }
    } catch (error) { report(error as Error); drop(d) }
  }
  function clear() {
    revision++
    for (const d of active.values()) drop(d)
  }
  async function refresh(data: WorkSummary) {
    const seq = ++revision
    if (paused || !canNotify()) return clear()
    const notices = data.notices ?? []
    for (const [tag, d] of active) {
      const item = data.work?.find(i => i.id === d.event.id)
      if (d.shown) {
        if (item && !matchesEvent(item, d.event)) drop(d)
      } else if (!notices.some(n => noticeTag(n) === tag)) drop(d)
      else if (d.note) void claim(d).then(ok => { if (!ok && !d.shown) drop(d) })
        .catch(error => { if (!d.shown) { report(error); drop(d) } })
    }
    if (!notices.length && !active.size) return
    try {
      const config = await api<{ swarmSentinel: boolean }>('api/kin/orchestrator/config')
      if (seq !== revision) return
      if (!config.swarmSentinel || !canNotify()) return clear()
      windowId ??= crypto.randomUUID()
      for (const event of notices) {
        const tag = noticeTag(event)
        if (active.has(tag)) continue
        const d = { event }
        active.set(tag, d)
        void present(d)
      }
    } catch (error) { report(error as Error) }
  }
  return { refresh, clear, pause() { paused = true; clear() }, resume() { paused = false } }
}

function useDesktopSentinel(work: ReturnType<typeof useApi<WorkSummary>>, open: (item: WorkItem, notice: WorkNotice) => void) {
  const navigate = useRef(open)
  navigate.current = open
  const receiver = useRef<ReturnType<typeof desktopSentinel> | null>(null)
  useEffect(() => {
    const sentinel = receiver.current = desktopSentinel((item, notice) => navigate.current(item, notice))
    const resume = () => { sentinel.resume(); void work.reload() }
    const mute = () => { if (!canNotify()) sentinel.clear() }
    window.addEventListener('storage', mute)
    window.addEventListener('pagehide', sentinel.pause)
    window.addEventListener('beforeunload', sentinel.pause)
    window.addEventListener('pageshow', resume)
    return () => {
      window.removeEventListener('storage', mute)
      window.removeEventListener('pagehide', sentinel.pause)
      window.removeEventListener('beforeunload', sentinel.pause)
      window.removeEventListener('pageshow', resume)
      sentinel.pause()
    }
  }, [work.reload])
  useEffect(() => { if (work.data) void receiver.current?.refresh(work.data) }, [work.data])
}

type Shell = 'classic' | 'living-glass'

// Install before the dock and dialogue take their first layout measurements.
function LivingGlassStyles({ css }: { css: string }) {
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.head?.append || typeof document.createElement !== 'function') return
    const style = document.createElement('style')
    style.dataset.kinLg = ''
    style.textContent = css
    document.head.append(style)
    return () => style.remove?.()
  }, [css])
  return null
}

export function createPage(ctx: Context, options?: { lgCss?: string; views?: LivingGlassViews }) {
  const Chat = createChat(ctx)
  const catalog = (ctx.sessions as unknown as ISessions | undefined)?.list

  return function Page() {
    useEffect(() => installKinFavicon(), [])
    useEffect(() => {
      for (const entry of listKinOperations()) {
        void resumeKinOperation(entry).catch(error => console.warn('没能接着读取任务进度', error))
      }
    }, [])
    const [appearance, setAppearance] = useState(readCachedAppearance)
    const [preview, setPreview] = useState<AppearanceData | null>()
    const theme = preview ?? appearance
    const manifest = useManifest()
    const fontPack = normalizeFontPack(theme.livingGlass?.fontPack, manifest?.fonts)
    useFontPack(fontPack, manifest)
    const [shellOverride, setShellOverride] = useState<Shell>()
    const [switchError, setSwitchError] = useState('')
    const [lgLandingTask, setLgLandingTask] = useState<{ id: string }>()
    const param = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('shell')
    const queryShell = param === 'classic' || param === 'living-glass' ? param : undefined
    const activeShell = queryShell ?? shellOverride ?? appearance.uiShell ?? 'living-glass'
    const home = useApi<Home>('api/kin/home', activeShell === 'living-glass' ? 15_000 : 30_000)
    // Classic's observers follow its root when the page returns from Living Glass.
    const root = useMemo<{ current: HTMLDivElement | null }>(() => ({ current: null }), [activeShell])
    const narrow = useNarrow(root, 860)
    const resolvedMode = resolveColorMode(theme.colorMode, useHostDarkMode())
    const wpUrl = wallpaperUrlOf(theme)
    const [section, setSection] = useState<Section>(appearance.defaultSection ?? 'now')
    const [drawer, setDrawer] = useState(false)
    const [returnTo, setReturnTo] = useState<Section>()
    const [unread, setUnread] = useState(0)
    const studio = useStudioSession()
    const [, setWorkId] = studio.selected
    const [, setDetail] = studio.detail
    const work = useWorkSummary()
    const navigated = useRef(false)
    const saved = useRef(false)
    const panel = useRef<HTMLElement>(null)
    const trigger = useRef<HTMLElement | null>(null)
    const chatMode: ChatMode = section === 'chat' ? 'full' : drawer ? 'drawer' : 'hidden'
    const shown = returnTo ?? section
    const [place, setPlace] = useState<Place>()
    const [settingsTab, setSettingsTab] = useState<{ tab: SettingsTab; id: number }>()
    const [chatId, setChatId] = useState<string>()
    // On reload the HTTP response can precede the DSH catalog. Both shells retain only known sessions.
    const listedChat = () => !catalog || !chatId || !!catalog.getSnapshot().byId[chatId as SessionId]
    const available = useSyncExternalStore(catalog?.subscribe ?? (() => () => {}), listedChat, listedChat)
    const sessionId = available ? chatId : undefined
    const [chatError, setChatError] = useState<string>()
    const [chatAttempt, setChatAttempt] = useState(0)
    // A line for her composer to start with (the calendar's 和她说说); a new id each time, so the same line can come again.
    const [seed, setSeed] = useState<{ text: string; id: number }>()
    const [speaking, setSpeaking] = useState(false)
    const switchId = useRef(0)

    function applyAppearance(next: AppearanceData) {
      saved.current = true
      setPreview(undefined)
      setAppearance(next)
      writeCachedAppearance(next)
    }
    async function refreshAppearance() {
      applyAppearance(await api<AppearanceData>('api/kin/appearance'))
    }
    async function switchShell(next: Shell) {
      const id = ++switchId.current
      setShellOverride(next)
      setSwitchError('')
      setDrawer(false)
      setSpeaking(false)
      setSeed(undefined)
      setPreview(undefined)
      setLgLandingTask(undefined)
      if (typeof location !== 'undefined' && typeof history !== 'undefined' && history.replaceState) {
        const params = new URLSearchParams(location.search)
        if (params.has('shell')) {
          params.delete('shell')
          try {
            history.replaceState(history.state, '', location.pathname + (params.size ? '?' + params : '') + location.hash)
          } catch (error) { console.warn('无法更新界面地址', error) }
        }
      }
      try {
        const data = await api<AppearanceData>('api/kin/appearance', { uiShell: next })
        if (id !== switchId.current) return
        applyAppearance(data)
        setShellOverride(undefined)
      } catch (error) {
        if (id === switchId.current) setSwitchError('界面已切换，但偏好保存失败，' + (error as Error).message)
      }
    }
    useSheen(root)
    const active = useWindowActive()
    const hidden = useDocumentHidden()

    useEffect(() => {
      let cancelled = false
      void api<AppearanceData>('api/kin/appearance').then(data => {
        if (cancelled || saved.current) return
        setAppearance(data)
        writeCachedAppearance(data)
        if (!navigated.current) setSection(data.defaultSection ?? 'now')
      }).catch(reason => { if (!cancelled) console.warn('外观读取失败，沿用本地设置', reason) })
      return () => { cancelled = true }
    }, [])

    useLayoutEffect(() => {
      const chat = panel.current
      if (!chat) return
      chat.inert = chatMode === 'hidden'
      if (drawer) {
        const focusChat = () => chat.querySelector('textarea')?.focus()
        const keepFocus = (event: FocusEvent) => {
          if (!chat.contains(event.target as Node)) focusChat()
        }
        focusChat()
        document.addEventListener('focusin', keepFocus)
        return () => document.removeEventListener('focusin', keepFocus)
      } else if (trigger.current) {
        if (chatMode === 'hidden') trigger.current.focus()
        else chat.querySelector('textarea')?.focus()
        trigger.current = null
      }
    }, [drawer, chatMode, activeShell])

    // Decouple desktop chat startup from slow home state reads.
    useEffect(() => {
      if (chatId) return
      setChatError(undefined)
      let cancelled = false
      void api<{ sessionId: string }>('api/kin/chat')
        .then((chat) => { if (!cancelled && chat?.sessionId) { setChatError(undefined); setChatId((prev) => prev ?? chat.sessionId) } })
        .catch((reason: Error) => { if (!cancelled) setChatError(reason.message) })
      return () => { cancelled = true }
    }, [chatId, chatAttempt])

    // Her desktop conversation exists from the first visit on.
    useEffect(() => {
      if (!home.data || chatId) return
      if (home.data.chat) {
        setChatError(undefined)
        setChatId(home.data.chat.sessionId)
        return
      }
      let cancelled = false
      void api<{ sessionId: string }>('api/kin/chat', {})
        .then((chat) => { if (!cancelled && chat?.sessionId) { setChatError(undefined); setChatId(chat.sessionId) } })
        .catch((reason: Error) => { if (!cancelled) setChatError(reason.message) })
      return () => { cancelled = true }
    }, [home.data, chatId])

    const warmth = warmthOf(home.data?.state?.dimensions)
    const feeling = home.data?.overview?.affect_layers?.feeling ?? home.data?.state?.affect_layers?.feeling?.text
    const status = !home.data && home.error ? '她的心智还没醒来：' + home.error
      : chatError && !chatId ? '聊天没打开：' + chatError
      : feeling ? `此刻：${feeling}${home.error ? ' · 刷新中断' : ''}` : '正在醒来…'
    const open = (next: Section) => {
      navigated.current = true
      setReturnTo(undefined)
      setDrawer(false)
      setSection(next)
      if (next !== returnTo) setPlace(undefined)
      if (next !== 'settings') setPreview(undefined)
    }
    const [landing, setLanding] = useState<{ tag: string; index: number; count: number }>()
    useDesktopSentinel(work, (item, notice) => {
      // Seed Studio with the verified generation, including tasks outside the current filter.
      invalidateApi('api/kin/work?')
      if (activeShell === 'living-glass') {
        setLgLandingTask({ id: item.id })
        return
      }
      const ids = (item.asks ?? []).map(a => a.kind === 'question' ? a.askId : a.id)
        .filter(id => !studio.answers[0].get(JSON.stringify([item.id, item.generation, id]))?.receipt)
      setLanding({ tag: noticeTag(notice), index: ids.indexOf(notice.eventId), count: ids.length })
      if (notice.kind === 'completion') studio.positions.current.delete(item.id)
      studio.created[1](item)
      setWorkId(item.id)
      setDetail(true)
      open('swarm')
    })
    useLayoutEffect(() => {
      if (!landing || landing.index < 0 || landing.count < 2) return
      // Studio owns the selected tab locally. Only switch its pending-item tabs, never answer a question.
      const tabs = root.current?.querySelectorAll<HTMLButtonElement>('.ks-ask-tabs > button[aria-pressed]')
      if (tabs?.length === landing.count) tabs[landing.index]?.click()
    }, [landing])
    const openSettingsTab = (tab: SettingsTab) => {
      setSettingsTab(prev => ({ tab, id: (prev?.id ?? 0) + 1 }))
      open('settings')
    }
    const visit = (next: Place) => { open('world'); setPlace(next) }
    const showDrawer = (from?: HTMLElement | null) => {
      navigated.current = true
      trigger.current = from ?? document.activeElement as HTMLElement
      setDrawer(true)
    }
    const talk = (text: string) => {
      setSeed(last => ({ text, id: (last?.id ?? 0) + 1 }))
      showDrawer()
    }
    const handleModal = (event: KeyboardEvent<HTMLElement>) => {
      if (!drawer || event.defaultPrevented || event.nativeEvent.isComposing) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        setDrawer(false)
      } else if (event.key === 'Tab') {
        const nodes = [...event.currentTarget.querySelectorAll<HTMLElement>(
          'button:enabled, a[href], textarea:enabled, input:enabled, [tabindex="0"]'
        )].filter(node => node.getClientRects().length)
        const edge = event.shiftKey ? nodes[0] : nodes.at(-1)
        if (document.activeElement === edge) {
          event.preventDefault()
          const destination = event.shiftKey ? nodes.at(-1) : nodes[0]
          destination?.focus()
        }
      }
    }
    if (activeShell === 'living-glass') return <>
      <LivingGlassStyles css={options?.lgCss ?? LIVING_GLASS_CSS} />
      <LivingGlassShell manifest={manifest} ctx={ctx} appearance={theme}
        onRefreshAppearance={refreshAppearance} onSwitchShell={switchShell} chatId={sessionId} chatError={chatError}
        retryChat={() => setChatAttempt(n => n + 1)}
        views={options?.views} externalTask={lgLandingTask} status={status} home={home} work={work} switchError={switchError} />
    </>
    const summary = work.data?.summary ? { items: work.data.work, summary: work.data.summary } : undefined
    return (
      <div className="kin" data-font-pack={fontPack} ref={root} data-section={section} data-inactive={active ? undefined : ''} data-hidden={hidden ? '' : undefined}
        data-narrow={narrow ? '' : undefined} data-mode={resolvedMode} data-preset={theme.preset} data-surface={theme.surface}
        data-wallpaper={wpUrl ? '' : undefined} style={themeStyleFor(theme, resolvedMode)}>
        <Sky warmth={warmth} wallpaperUrl={wpUrl} wallpaperDisplay={theme.wallpaperDisplay}
          silk={theme.surface === 'glass' && active && !hidden && section !== 'settings' && section !== 'swarm'}
          themeKey={`${theme.preset}:${resolvedMode}:${theme.customColors?.accent ?? ''}:${theme.customColors?.sky ?? ''}`} />
        <div className="kin-stage">
          <div className="kin-background" ref={node => { if (node) node.inert = drawer }}>
            <button type="button" className="kin-btn kin-shell-switch" aria-label="切换到 Living Glass 液态玻璃界面"
              style={{ position: 'absolute', top: 12, right: 14, zIndex: 5, fontSize: 12 }}
              onClick={() => void switchShell('living-glass')}>Living Glass</button>
            {switchError && <span role="alert" className="kin-error" style={{ position: 'absolute', top: 50, right: 14, zIndex: 5 }}>{switchError}</span>}
            {shown !== 'chat' && (
              <main className="kin-right" id={`kin-panel-${shown}`} role="tabpanel" aria-labelledby={`kin-dock-${shown}`}
                hidden={section === 'chat'}>
                {shown === 'settings' ? <Settings tabRequest={settingsTab} appearance={appearance} onAppearancePreview={setPreview}
                  onAppearanceChange={applyAppearance} />
                  : shown === 'swarm' ? <SwarmStudio key={landing?.tag} session={studio} warmth={warmth}
                    onOpenSettings={() => openSettingsTab('models')} onRefresh={work.reload} />
                  : shown === 'world' ? <World home={home.data} place={place} go={next => glide(() => setPlace(next), !!next && !place)}
                    openSettings={() => openSettingsTab('her')} talk={talk} />
                  : <Now home={home.data} error={home.error} retry={home.reload} go={visit} talk={talk} openHealth={() => openSettingsTab('health')}
                    workSummary={summary}
                    onOpenSwarm={id => { setWorkId(id); setDetail(true); open('swarm') }} />}
              </main>
            )}
            <div className="kin-nav-cluster">
              <Dock sections={SECTIONS} current={section} onPick={open} counts={summary?.summary} unread={unread} />
              {section !== 'chat' && <button type="button" className="kin-orb-trigger" title={status}
                aria-label={unread ? `和 Kin 聊天，${unread} 条未读` : '和 Kin 聊天'} aria-haspopup="dialog"
                onClick={event => showDrawer(event.currentTarget)}>
                <Orb size={40} warmth={warmth} speaking={speaking} busy={!!summary?.summary?.running} />
                {unread > 0 && <i className="kin-unread" />}
              </button>}
            </div>
          </div>
          {drawer && <div className="kin-chat-scrim" onClick={() => setDrawer(false)} />}
          <section className="kin-chat-col kin-glass" id="kin-panel-chat" ref={panel} data-mode={chatMode}
            role={drawer ? 'dialog' : 'tabpanel'} aria-modal={drawer || undefined} aria-label="和 KIN 聊天"
            aria-hidden={chatMode === 'hidden'} onKeyDown={handleModal}>
            <Chat sessionId={sessionId} warmth={warmth} seed={seed} onSpeakingChange={setSpeaking} status={status} speaking={speaking}
              mode={chatMode} visible={chatMode !== 'hidden'} onUnreadChange={setUnread}
              onExpandFull={() => { setReturnTo(section); setSection('chat'); setDrawer(false) }}
              onCloseDrawer={() => setDrawer(false)}
              backToLabel={returnTo === 'swarm' ? '返回原任务' : returnTo ? '返回' + SECTIONS.find(s => s.id === returnTo)?.label : undefined}
              onBackFromFull={() => { if (returnTo) open(returnTo) }} />
          </section>
        </div>
      </div>
    )
  }
}

/** The floating pill: a lens of thicker glass slides to the place you pick. */
function Dock({ sections, current, onPick, counts, unread }: {
  sections: typeof SECTIONS; current: Section; onPick: (section: Section) => void; counts?: WorkSummaryCounts; unread: number
}) {
  const [instant, setInstant] = useState(false)
  const badge = counts?.waiting || counts?.running
  const index = Math.max(0, sections.findIndex((item) => item.id === current))
  const refs = useRef<Record<string, HTMLButtonElement | null>>({})
  const onKeyDown = (pos: number, event: KeyboardEvent) => {
    const move = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : event.key === 'Home' ? -pos : event.key === 'End' ? sections.length - 1 - pos : 0
    if (!move) return
    event.preventDefault()
    const next = sections[(pos + move + sections.length) % sections.length]!
    setInstant(true)
    onPick(next.id)
    refs.current[next.id]?.focus()
  }
  return (
    <nav className="kin-dock kin-glass" role="tablist" data-sheen="" data-instant={instant ? '' : undefined} aria-label="KIN" style={{ '--kin-n': sections.length, '--kin-i': index } as CSSProperties}>
      <span className="kin-dock-lens" aria-hidden="true" />
      {sections.map(({ id, label, icon: Icon }, pos) => (
        <button key={id} ref={(el) => { refs.current[id] = el }} id={`kin-dock-${id}`} type="button" role="tab"
          aria-selected={id === current} aria-controls={`kin-panel-${id}`} tabIndex={id === current ? 0 : -1}
          className="kin-dock-item" onClick={event => { setInstant(event.detail === 0); onPick(id) }} onKeyDown={(e) => onKeyDown(pos, e)}>
          <Icon size={20} />
          <span>{label}</span>
          {id === 'swarm' && badge ? <span className="kin-work-badge" data-waiting={counts?.waiting || undefined}
            aria-label={`${badge} 件${counts?.waiting ? '待确认' : '进行中'}`}>{badge}</span> : null}
          {id === 'chat' && unread > 0 && <i className="kin-unread" aria-label={`${unread} 条未读`} />}
        </button>
      ))}
    </nav>
  )
}
