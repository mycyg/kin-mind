/* The pane: the place behind everything, four pages over it, the conversation, the dock, and what may lie on top of them. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { useApi } from '../api.js'
import type { AppearanceData, HealthStatusData, WorkSummaryCounts } from '../api.js'
import { wallpaperUrlOf } from '../theme.js'
import { formOf } from './engine/world.js'
import { ambientStore, askFor, navigate, navStore, pushToast, setFinderOpen, setOutlook, setSheetDetent, useStore } from './store.js'
import type { ViewName } from './store.js'
import { createFlight } from './shell/flight.js'
import type { Flight } from './shell/flight.js'
import { normalizeFontPack } from '../../font-packs.js'
import type { SceneManifest } from './weather-bridge.js'
import { useFontPack } from './shell/fonts.js'
import { useKeys } from './shell/keys.js'
import { sayLook, useLook } from './shell/look.js'
import { tasksOf } from './shell/places.js'
import { QuietSign, reachSays, useReach } from './shell/QuietSign.js'
import type { Condition } from './shell/QuietSign.js'
import { turnPage } from './shell/turn-page.js'
import { dockMenu, finderItems } from './shell/ways.js'
import type { Ways } from './shell/ways.js'
import { useFirstLight, useLastLook, useManifest, useWorld } from './shell/world.js'
import { Fence, NOT_OPEN } from './ui/Fence.js'
import { CommandFinder } from './ui/CommandFinder.js'
import { Dock, PAGES } from './ui/Dock.js'
import { DraftTray } from './ui/DraftTray.js'
import { MenuProvider } from './ui/Menu.js'
import { isDomElement, isReducedMotion } from './ui/motion.js'
import { worldOf } from './ui/pane.js'
import { ToastHost } from './ui/Toasts.js'
import { OnShow } from './ui/useEscape.js'
import { AlmanacView } from './views/Almanac.js'
import { Dialogue } from './views/Dialogue.js'
import { freezeHealth } from './views/lg-fetch.js'
import { Presence } from './views/Presence.js'
import type { PresenceProps } from './views/Presence.js'
import { SettingsView } from './views/Settings.js'
import { StudioView } from './views/Studio.js'
import type { AlmanacViewProps, LgSharedProps, SettingsViewProps, StudioViewProps } from './views/types.js'
import { sceneThumbUrl, useAmbient } from './weather-bridge.js'

export interface LivingGlassViews {
  Almanac?: ComponentType<AlmanacViewProps>
  Studio?: ComponentType<StudioViewProps>
  Settings?: ComponentType<SettingsViewProps>
}

interface ShellProps extends Pick<LgSharedProps, 'onRefreshAppearance' | 'onSwitchShell'>, Pick<PresenceProps, 'home' | 'work'> {
  readonly manifest?: SceneManifest | null
  ctx: Context
  appearance: AppearanceData
  chatId?: string
  chatError?: string
  retryChat?: () => void
  status?: string
  switchError?: string
  workSummary?: WorkSummaryCounts
  externalTask?: { id: string }
  views?: LivingGlassViews
}

type Landing = NonNullable<Parameters<LgSharedProps['onNavigate']>[1]>

/** How long her page takes to stand there again before one can look past it. */
const ARRIVED = 760

function View({ id, active, children }: { readonly id: ViewName; readonly active: boolean; readonly children: ReactNode }) {
  const [visited, setVisited] = useState(active)
  if (active && !visited) setVisited(true)
  const ref = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (ref.current) ref.current.inert = !active
  }, [active])
  return (
    <section className="view" ref={ref} id={'view-' + id} aria-label={PAGES.find((page) => page.id === id)?.label} data-active={active ? '' : undefined}>
      {visited ? <OnShow.Provider value={active}><Fence says={NOT_OPEN}>{children}</Fence></OnShow.Provider> : null}
    </section>
  )
}

/** Where on a page one is sent. A page obeys when this changes, so to be sent to the same place once more it is told "nowhere" in between. */
function useLanding(): readonly [Landing, (next: Landing) => void] {
  const [landing, setLanding] = useState<Landing>({})
  const [again, setAgain] = useState<Landing | null>(null)
  useLayoutEffect(() => {
    if (again === null) return
    setLanding((now) => ({ ...now, ...again }))
    setAgain(null)
  }, [again])
  const send = useCallback((next: Landing) => {
    const nowhere = Object.fromEntries(Object.keys(next).map((key) => [key, undefined]))
    setLanding((now) => ({ ...now, ...nowhere }))
    setAgain(next)
  }, [])
  return [landing, send]
}

/** The page that is left and the page that comes move at the same time, and she travels between the window and the dock. */
function usePageTurns(kin: { readonly current: HTMLElement | null }, view: ViewName): void {
  const flight = useRef<Flight | null>(null)
  const before = useRef(view)
  useLayoutEffect(() => {
    if (!isDomElement(kin.current)) return undefined
    const made = createFlight(kin.current)
    flight.current = made
    return () => made.destroy()
  }, [kin])
  useLayoutEffect(() => {
    const [pane, from] = [kin.current, before.current]
    before.current = view
    if (!isDomElement(pane) || from === view) return
    worldOf(pane)?.hurry(700)
    turnPage(pane, from, view, () => (from === 'presence' ? flight.current?.to('dock') === true : view === 'presence' ? flight.current?.to('home') === true : true))
  }, [kin, view])
}

export function LivingGlassShell(props: ShellProps) {
  const { appearance, onRefreshAppearance, onSwitchShell, externalTask } = props
  const Almanac = props.views?.Almanac ?? AlmanacView
  const Studio = props.views?.Studio ?? StudioView
  const Settings = props.views?.Settings ?? SettingsView

  const kinRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const firstRef = useRef<HTMLDivElement | null>(null)
  const stage = useMemo(() => ({ kin: kinRef, canvas: canvasRef, first: firstRef }), [])
  // everything measures itself before the world is there, so the form of the pane has to stand first
  const mountCanvas = useCallback((canvas: HTMLCanvasElement | null) => {
    canvasRef.current = canvas
    const pane = canvas?.parentElement
    if (isDomElement(pane)) pane.dataset.form = formOf(pane.clientWidth, pane.clientHeight).form
  }, [])

  const { view, posture, sheetDetent, outlook } = useStore(navStore, (state) => state)
  const [landing, send] = useLanding()
  const [mist, setMist] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [voiceRequest, setVoiceRequest] = useState(0)
  const [seed, setSeed] = useState<{ id: number; text: string }>()

  /* the place */

  const { ambient, refresh } = useAmbient()
  const supplied = 'manifest' in props
  const fallback = useManifest(!supplied)
  const manifest = supplied ? props.manifest : fallback
  const { look, setScene, setWeather, setHour } = useLook(appearance, ambient)
  const { twilight } = ambient?.astronomy ?? {}
  const surface = appearance?.surface === 'solid' || appearance?.surface === 'frosted' ? appearance.surface : 'clear'
  const fontPack = normalizeFontPack(appearance?.livingGlass?.fontPack, manifest?.fonts)
  const paper = wallpaperUrlOf(appearance)
  const paperLook = appearance?.wallpaperDisplay
  useFontPack(fontPack, manifest)
  useFirstLight(stage, look)
  useLastLook(look, { rise: hoursOf(twilight?.sunrise), set: hoursOf(twilight?.sunset) }, ambient !== null)
  useWorld(stage, manifest, appearance, look, { surface, speaking, mist })
  useEffect(() => {
    ambientStore.setState({ scene: look.scene, weather: look.weather, motion: look.motion, surface, keptLabel: look.kept })
  }, [look.scene, look.weather, look.motion, look.kept, surface])
  useEffect(() => () => {
    navStore.reset()
    ambientStore.reset()
  }, [])
  useLayoutEffect(() => {
    const style = kinRef.current?.style
    if (!style) return
    style.setProperty('--lg-fallback-image', picture(sceneThumbUrl(look.scene, manifest?.assetHash)))
    const own = paper && paperLook ? { '--wp': picture(paper), '--wp-blur': `${paperLook.blur}px`, '--wp-scrim': String(paperLook.scrim / 100), '--wp-pos': paperLook.position } : { '--wp': '', '--wp-blur': '', '--wp-scrim': '', '--wp-pos': '' }
    for (const [name, value] of Object.entries(own)) style.setProperty(name, value)
  }, [look.scene, manifest, paper, paperLook])
  useEffect(() => worldOf(kinRef.current)?.hurry(520), [outlook])

  /* going somewhere */

  usePageTurns(kinRef, view)
  const go: LgSharedProps['onNavigate'] = (next, opts) => {
    if (opts) send(opts)
    const now = navStore.getSnapshot()
    const page = kinRef.current?.querySelector<HTMLElement>('#view-' + now.view)
    if (next === now.view && !opts && now.sheetDetent === 'peek') page?.scrollTo({ top: 0, behavior: isReducedMotion() ? 'auto' : 'smooth' })
    // what had the keyboard goes out of reach with its page; the dock has it next
    if (next !== now.view && page?.contains(document.activeElement)) kinRef.current?.querySelector<HTMLElement>(`.dock-item[data-go="${next}"]`)?.focus({ preventScroll: true })
    navigate(next)
  }
  useKeys(kinRef, go)
  useEffect(() => {
    if (externalTask) go('studio', { taskId: externalTask.id })
  }, [externalTask])
  useEffect(() => {
    if (props.switchError) pushToast({ message: props.switchError, tone: 'warn' })
  }, [props.switchError])

  const changeMist = (on: boolean): void => {
    setSeed(undefined)
    setMist(on)
  }
  const onOpenDialogue: PresenceProps['onOpenDialogue'] = (opts) => {
    navStore.setState({ sheetDetent: opts?.detent ?? 'half', outlook: false, unfoldId: null })
    if (opts?.shutter !== undefined || opts?.voice || opts?.seedText) changeMist(opts.shutter === true)
    if (opts?.seedText) setSeed((last) => ({ id: (last?.id ?? 0) + 1, text: opts.seedText ?? '' }))
    if (opts?.voice) setVoiceRequest((count) => count + 1)
  }

  /* how she is */

  const health = useApi<HealthStatusData>('api/kin/health', 10_000)
  const reach = useReach(health)
  const frozen = health.data?.frozen ?? null
  const wake = async (): Promise<void> => {
    try {
      await freezeHealth(false)
      await health.reload()
    } catch {
      pushToast({ message: '恢复运行失败，请重试', tone: 'warn' })
    }
  }
  const condition = useMemo((): Condition | null => {
    const hasLast = health.data !== undefined
    // with nothing from last time the front page says it itself, where her words would stand
    if (reach !== 'ok') return !hasLast && view === 'presence' && reach !== 'searching' ? null : { text: reachSays(reach, hasLast), tone: 'warn' }
    return frozen ? { text: '后台已暂停', tone: 'rest', action: { label: '恢复运行', run: () => void wake() } } : null
  }, [reach, frozen !== null, health.data !== undefined, view])

  const summary = props.work?.data?.summary ?? props.workSummary
  const waiting = summary?.waiting ?? 0
  const tasks = tasksOf(props.work?.data)
  const ways: Ways = {
    page: go,
    room: (almanacTab) => go('almanac', { almanacTab }),
    task: (taskId) => go('studio', { taskId }),
    setting: (section) => go('settings', { section }),
    write: () => {
      onOpenDialogue()
      requestAnimationFrame(() => kinRef.current?.querySelector<HTMLElement>('.composer textarea')?.focus({ preventScroll: true }))
    },
    speak: () => {
      go('presence')
      onOpenDialogue({ voice: true })
    },
    whisper: () => onOpenDialogue({ shutter: true }),
    lookOutside: () => {
      const there = navStore.getSnapshot().view === 'presence'
      navigate('presence')
      setTimeout(() => setOutlook(true), there ? 160 : ARRIVED)
    },
    newTask: () => {
      go('studio')
      askFor('new-task')
    },
    newLetter: () => {
      go('almanac', { almanacTab: 'pages' })
      askFor('new-letter')
    },
    find: () => setFinderOpen(true),
    refreshSky: () => void refresh(true),
    wake: frozen ? () => void wake() : undefined,
    classic: () => void onSwitchShell('classic'),
  }
  const shared: LgSharedProps = {
    paneRef: kinRef,
    appearance,
    ambient,
    onRefreshAppearance,
    onRefreshAmbient: refresh,
    onNavigate: go,
    onOpenDialogue,
    onSceneOverride: setScene,
    onWeatherOverride: setWeather,
    onHourOverride: setHour,
    onSwitchShell,
  }

  return (
    <div
      className="kin"
      ref={kinRef}
      data-shell="living-glass"
      lang="zh"
      data-view={view}
      data-posture={posture}
      data-surface={surface}
      data-motion={look.motion}
      data-font-pack={fontPack}
      data-outlook={outlook ? '' : undefined}
      data-frozen={frozen ? '' : undefined}
      data-voice={speaking ? '' : undefined}
      onPointerMove={lightUnderPointer}
    >
      <canvas id="world" ref={mountCanvas} aria-hidden="true" />
      <div className="lg-fallback-bg" aria-hidden="true" />
      <div id="first" data-lg-role="first" ref={firstRef} aria-hidden="true" />
      {paper ? (
        <div className="wallpaper" aria-hidden="true">
          <i />
        </div>
      ) : null}
      <MenuProvider kinRef={kinRef}>
        <div className="stage">
          <View id="presence" active={view === 'presence'}>
            <Presence {...shared} home={props.home} work={props.work} health={health} onOpenDialogue={onOpenDialogue} hourOverride={look.hour} />
          </View>
          <View id="almanac" active={view === 'almanac'}>
            <Almanac {...shared} initialTab={landing.almanacTab} />
          </View>
          <View id="studio" active={view === 'studio'}>
            <Studio {...shared} work={props.work} initialTaskId={landing.taskId} />
          </View>
          <View id="settings" active={view === 'settings'}>
            <Settings {...shared} initialSection={landing.section} />
          </View>
        </div>
        <Outlook on={outlook} />
        <div className="scrim" aria-hidden="true" data-on={sheetDetent === 'peek' ? undefined : ''} onClick={() => setSheetDetent('peek')} />
        <Fence>
          <Dialogue
            work={props.work?.data}
            ctx={props.ctx}
            paneRef={kinRef}
            sessionId={props.chatId}
            chatError={props.chatError} retryChat={props.retryChat}
            detent={sheetDetent}
            posture={posture}
            onDetentChange={setSheetDetent}
            shutterOpen={mist}
            onShutterChange={changeMist}
            seed={seed}
            voiceRequest={voiceRequest}
            onSpeakingChange={setSpeaking}
          />
        </Fence>
        <Dock view={view} waiting={waiting} onNavigate={go} menuOf={(page) => dockMenu(page, ways, tasks)} />
        <QuietSign condition={condition} />
        <DraftTray kinRef={kinRef} describe={sayLook} />
        <Fence says={null}>
          <CommandFinder kinRef={kinRef} items={finderItems(ways, tasks, waiting)} />
        </Fence>
        <ToastHost />
      </MenuProvider>
    </div>
  )
}

/** Looking past the glass: only she and the place are left, until the next touch or key. */
function Outlook({ on }: { readonly on: boolean }) {
  useEffect(() => {
    if (!on) return undefined
    const back = (event: KeyboardEvent): void => {
      if (['Shift', 'Meta', 'Control', 'Alt'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      setOutlook(false)
    }
    document.addEventListener('keydown', back, true)
    return () => document.removeEventListener('keydown', back, true)
  }, [on])
  return on ? <button type="button" className="outlook-cover" aria-label="回来" onPointerDown={() => setOutlook(false)} onClick={() => setOutlook(false)} /> : null
}

/** For a custom property: a relative address in there would be read from where the stylesheet lies. */
const picture = (address: string): string => `url("${new URL(address, document.baseURI).href}")`

/** '06:52' as hours. */
function hoursOf(time: string | null | undefined): number | undefined {
  const [hour, minute] = (time ?? '').split(':').map(Number)
  return hour === undefined || minute === undefined || Number.isNaN(hour + minute) ? undefined : hour + minute / 60
}

/** The one bright key of a page is lit where the pointer is. */
function lightUnderPointer(event: { readonly target: EventTarget; readonly clientX: number; readonly clientY: number; readonly pointerType: string }): void {
  if (event.pointerType !== 'mouse' || !(event.target instanceof Element)) return
  const key = event.target.closest<HTMLElement>('.btn[data-solid]')
  if (key === null) return
  const box = key.getBoundingClientRect()
  key.style.setProperty('--at-x', `${(event.clientX - box.left).toFixed(0)}px`)
  key.style.setProperty('--at-y', `${(event.clientY - box.top).toFixed(0)}px`)
}
