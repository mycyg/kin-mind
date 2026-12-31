/* 此刻: how things are right now. The bead with the time, what she says of herself, what is being done, and four instruments around them. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { activeWish, archiveDesire, openConcern, useApi } from '../../api.js'
import type { CalendarPreviewData, DayTimelineData, HealthStatusData, Home, RhythmStatusData, Wish, WorkSummary } from '../../api.js'
import { useRingHand } from '../art/index.js'
import { seasonOf } from '../engine/world.js'
import type { SceneId } from '../engine/types.js'
import { ambientStore, navStore, pushToast, setOutlook, useStore } from '../store.js'
import { Fence } from '../ui/Fence.js'
import { useHeld, useMenu } from '../ui/Menu.js'
import type { MenuList } from '../ui/Menu.js'
import { Unfold } from '../ui/Unfold.js'
import { known, nowSays, sayAgo, sayError, sayNothingYet, sayPlace, taskName, taskSays, WORDS } from '../words.js'
import { updateCalendar } from './lg-fetch.js'
import { Bead } from './presence/Bead.js'
import { momentOf, usePlaceClock } from './presence/clock.js'
import { marksOf, nextOf, plansOf } from './presence/day.js'
import type { Door, Plan } from './presence/day.js'
import { HerWords, wordsOf } from './presence/HerWords.js'
import { CARD_NAMES, ROW } from './presence/Instrument.js'
import type { CardId } from './presence/Instrument.js'
import { MindCard } from './presence/MindCard.js'
import type { Thought } from './presence/MindCard.js'
import { MindDetails } from './presence/MindDetails.js'
import { MoodCard } from './presence/MoodCard.js'
import { MoodDetails } from './presence/MoodDetails.js'
import { NextCard } from './presence/NextCard.js'
import { NextDetails } from './presence/NextDetails.js'
import { firstClauses } from './presence/sentences.js'
import { changesFor, heldLines, heldOf, heldSays, newsOf, saveGlass } from './presence/sky.js'
import type { HeldKey } from './presence/sky.js'
import { SkyDetails } from './presence/SkyDetails.js'
import { SkySign } from './presence/SkySign.js'
import { useSteady } from './presence/steady.js'
import { useCardRow } from './presence/useCardRow.js'
import { useLater } from './presence/useLater.js'
import { useOpenedCards } from './presence/useOpenedCards.js'
import type { OpenedCard } from './presence/useOpenedCards.js'
import { useOutlook } from './presence/useOutlook.js'
import { useOwner } from './presence/useOwner.js'
import { openTasks, useOpened, WorkBar } from './presence/WorkBar.js'
import { YouCard } from './presence/YouCard.js'
import { YouDetails } from './presence/YouDetails.js'
import type { LgSharedProps } from './types.js'

type DialogueOptions = NonNullable<Parameters<LgSharedProps['onOpenDialogue']>[0]>
export interface PresenceProps extends LgSharedProps {
  home?: ReturnType<typeof useApi<Home>>
  work?: ReturnType<typeof useApi<WorkSummary>>
  health?: ReturnType<typeof useApi<HealthStatusData>>
  onOpenDialogue: (opts?: DialogueOptions & { voice?: boolean }) => void
  hourOverride?: number | null
}

const DAY = 24 * 3_600_000
/** How far ahead the card and its list look. */
const AHEAD = 8

export function Presence(props: PresenceProps) {
  const { paneRef, ambient, appearance, onHourOverride } = props
  const clock = usePlaceClock(ambient, appearance)
  const zone = { tz: clock.tz }

  /* what is known */

  const ownHome = useApi<Home>(props.home ? undefined : 'api/kin/home', 15_000)
  const ownHealth = useApi<HealthStatusData>(props.health ? undefined : 'api/kin/health', 10_000)
  const homeRead = props.home ?? ownHome
  const home = homeRead.data?.state && homeRead.data.overview ? homeRead.data : undefined
  const healthRead = (props.health ?? ownHealth).data
  const health = healthRead?.now?.rounds ? healthRead : undefined
  const isHere = useStore(navStore, ({ view }) => view === 'presence')
  const timelineRead = useApi<DayTimelineData>(`api/kin/day-timeline?date=${clock.day}`, isHere ? 60_000 : undefined)
  const timeline = timelineRead.data?.moments && timelineRead.data.snapshots ? timelineRead.data : undefined
  const calendarRead = useApi<CalendarPreviewData>(useCalendarRoute(clock), isHere ? 60_000 : undefined)
  const owner = useOwner(clock.day, isHere)

  /* today: ring, card and list */

  // what was done a moment ago counts at once, whatever an answer that is still on its way says
  const [done, setDone] = useState<ReadonlySet<string>>(new Set())
  const allPlans = useMemo(() => (calendarRead.data?.items ? plansOf(calendarRead.data, clock) : undefined), [calendarRead.data, clock])
  const plans = useSteady(useMemo(() => allPlans?.filter((plan) => !done.has(plan.key)), [allPlans, done]))
  const next = plans && (nextOf(plans, clock.now) ?? null)
  const marks = useSteady(useMemo(() => marksOf(timeline, plans ?? [], clock), [timeline, plans, clock]))

  /* the work */

  const tasks = useOpenWork(props.work)
  const [shown, setShown] = useState<string | null>(null)
  const task = tasks.find((one) => one.id === shown) ?? tasks[0]

  /* going somewhere */

  const cockpit = useRef<HTMLDivElement>(null)
  const outlook = useStore(navStore, (state) => state.outlook)
  const { cards, isOpen, open, close, reopen, gone } = useOpenedCards(paneRef, cockpit)
  const go: LgSharedProps['onNavigate'] = (view, opts) => {
    close()
    props.onNavigate(view, opts)
  }
  const enter = ({ view, almanacTab, taskId }: Door): void => go(view, almanacTab ? { almanacTab } : taskId ? { taskId } : undefined)
  const talk = (seedText?: string): void => {
    close()
    props.onOpenDialogue(seedText ? { detent: 'half', seedText } : { detent: 'half' })
  }
  const speak = (): void => props.onOpenDialogue({ voice: true })
  useCardRow(paneRef, cockpit, ROW)
  useOutlook(paneRef, cockpit, outlook)

  /* the hand on the ring */

  // an hour that was held in the settings comes back when the hand lets go of the ring
  const heldHour = useRef<number | null>(null)
  const turned = useRef(false)
  useEffect(() => {
    if (!turned.current) heldHour.current = props.hourOverride ?? null
  })
  const hand = useRingHand({
    now: clock.hour,
    marks,
    onTurn: (hour) => {
      if (hour === null && !turned.current) return
      turned.current = hour !== null
      onHourOverride?.(hour ?? heldHour.current)
    },
    onOpen: (mark) => mark.door && enter(mark.door),
  })

  /* the sky */

  const sceneName = useStore(ambientStore, (state) => state.scene)
  const scene = known(sceneName, WORDS.scene) === undefined ? undefined : (sceneName as SceneId)
  const glass = appearance?.livingGlass
  const news = useMemo(() => newsOf(ambient, clock), [ambient, clock])
  const held = heldOf(glass, turned.current ? heldHour.current : (props.hourOverride ?? null))
  const letGo = async (keys: readonly HeldKey[]): Promise<void> => {
    const { loose, before } = changesFor(glass, keys)
    const save = async (patch: typeof loose): Promise<void> => {
      await saveGlass(patch)
      if ('holdHour' in patch) {
        heldHour.current = patch.holdHour ?? null
        onHourOverride?.(heldHour.current)
      }
      if ('followDate' in patch) props.onSceneOverride?.(null)
      if ('weatherOverride' in patch) props.onWeatherOverride?.(null)
      await props.onRefreshAppearance()
      if ('weatherOverride' in patch) await props.onRefreshAmbient(true)
    }
    const tell = (error: unknown): void => void pushToast({ message: sayError(error, 'save'), tone: 'warn' })
    try {
      await save(loose)
      pushToast({ message: '已恢复实时', action: { label: '撤销', run: () => void save(before).catch(tell) } })
      close()
    } catch (error) {
      tell(error)
    }
  }

  /* what can be done here */

  const later = useLater()
  const [released, setReleased] = useState<ReadonlySet<string>>(new Set())
  const wishes = (home?.state.desires ?? []).filter((wish) => activeWish(wish) && !released.has(wish.id))
  const concerns = (home?.state.concerns ?? []).filter((concern) => openConcern(concern) && concern.status !== 'easing')
  const letWishGo = (wish: Wish): void => {
    const back = (): void => setReleased((all) => new Set([...all].filter((id) => id !== wish.id)))
    setReleased((all) => new Set([...all, wish.id]))
    const send = async (): Promise<void> => {
      try {
        const { movedCount } = await archiveDesire({ id: wish.id })
        if (movedCount > 0) return void homeRead.reload()
        back()
        pushToast(WORDS.wishMove.deferred)
      } catch (error) {
        back()
        pushToast({ message: sayError(error, 'save'), tone: 'warn' })
      }
    }
    later('放下了', () => void send(), back)
  }
  const finish = async (plan: Plan): Promise<void> => {
    const { daily } = plan.item
    if (!daily) return
    const mark = (is: boolean): void => setDone((all) => new Set(is ? [...all, plan.key] : [...all].filter((key) => key !== plan.key)))
    const write = async (is: boolean): Promise<void> => {
      mark(is)
      try {
        await updateCalendar({ toggleDaily: daily, done: is })
        await calendarRead.reload()
      } catch (error) {
        mark(!is)
        pushToast({ message: sayError(error, 'save'), tone: 'warn' })
      }
    }
    pushToast({ message: '做完了', icon: 'check', action: { label: '撤销', run: () => void write(false) } })
    await write(true)
  }
  const opt = async (enabled: boolean): Promise<void> => {
    try {
      await owner.act({ action: 'opt-out-today', enabled })
      pushToast({ message: enabled ? '今天不猜你了' : '接着猜你', action: { label: '撤销', run: () => void opt(!enabled) } })
    } catch (error) {
      pushToast({ message: sayError(error, 'save'), tone: 'warn' })
    }
  }

  const thoughtText = home?.state.appraisal_summary?.reason?.trim() ?? ''
  const thought: Thought | undefined = home && { text: thoughtText, ago: sayAgo(home.state.appraisal_summary?.at, clock.now, zone), busy: nowSays(home, health) }
  const talkOfThought = (): void => talk(thoughtText ? `你在想「${firstClauses(thoughtText, 40).replace(/^刚(才|刚)/, '').replace(/。$/, '')}」，说给我听听。` : undefined)
  const talkAbout = (what: string): void => talk(`想和你聊聊「${what}」。`)
  const words = wordsOf(home)
  const cardOf = (id: CardId): HTMLElement | null => cockpit.current?.querySelector<HTMLElement>(`[data-card="${id}"]`) ?? null

  const menuOf = (thing: HTMLElement): MenuList => {
    if (thing.matches('.wave-bar')) {
      if (!task) return []
      return [
        { label: '去看看', icon: 'studio', run: () => go('studio', { taskId: task.id }) },
        tasks.length > 1 && { group: '放在这里' },
        ...(tasks.length > 1 ? tasks.map((one) => ({ label: taskName(one), hint: taskSays(one), checked: one.id === task.id, run: () => setShown(one.id) })) : []),
      ]
    }
    const read = (id: CardId, label: string): MenuList[number] => ({ label, icon: 'panel', run: () => open(id, cardOf(id)) })
    switch (thing.dataset.card ?? 'mood') {
      case 'next':
        return [
          read('next', '看看后面的'),
          next && { label: '和她聊聊', icon: 'presence', run: () => talkAbout(next.name) },
          !!next?.item.daily && { label: '做完了', icon: 'check', run: () => void finish(next) },
          '-',
          { label: '看看天色', icon: 'cloud', run: () => open('sky', cardOf('next')) },
          { label: '打开日历册', icon: 'almanac', run: () => go('almanac', { almanacTab: 'days' }) },
        ]
      case 'mind':
        return [read('mind', '读完整的'), { label: '和她聊聊', icon: 'presence', run: talkOfThought }]
      case 'you': {
        const away = owner.owner?.doNotReadToday || owner.owner?.status === 'opted-out'
        return [
          read('you', '看看为什么'),
          !away && owner.owner && { label: '不太对', icon: 'pencil', run: () => open('you', cardOf('you'), 'correct') },
          '-',
          owner.owner && { label: away ? '接着猜我' : '今天别猜我', icon: 'shutter', run: () => void opt(!away) },
        ]
      }
      default:
        return [read('mood', '看看为什么'), { label: '问问她', icon: 'presence', run: () => talk('你今天心情怎么样，说给我听听。') }]
    }
  }
  const nameOf = (thing: HTMLElement): string | undefined => (thing.matches('.wave-bar') ? task && taskName(task) : CARD_NAMES[(thing.dataset.card as CardId | undefined) ?? 'mood'])
  useHeld(cockpit, '.inst, .wave-bar, .say:not([data-story])', menuOf, nameOf)
  const menu = useMenu()
  const beadMenu = (x: number, y: number): void =>
    void menu.open(
      { x, y },
      {
        title: 'Kin',
        items: [
          { label: '写给她', icon: 'presence', run: () => talk() },
          { label: '说出来', icon: 'speak', run: speak },
          '-',
          { label: '看看天色', icon: 'cloud', run: () => open('sky', null) },
          { label: '看看外面', icon: 'outside', run: () => setTimeout(() => setOutlook(true), 160) },
        ],
      },
    )

  const retryHome = (): void => void homeRead.reload()
  const homeFailed = !home && !!homeRead.error
  // never read before, and nothing to be had now: then the place outside is enough
  const bare = homeFailed && !allPlans && !timeline && !owner.owner && tasks.length === 0
  const retryAll = (): void => {
    retryHome()
    void calendarRead.reload()
    void timelineRead.reload()
    owner.retry()
  }
  const contentOf = ({ id, way }: OpenedCard): ReactNode => {
    switch (id) {
      case 'mood':
        return <MoodDetails home={home} timeline={timeline} clock={clock} failed={homeFailed} onRetry={retryHome} fromHerWords={way === 'words'} />
      case 'you':
        return <YouDetails owner={owner.owner} onAction={owner.act} correcting={way === 'correct'} />
      case 'mind':
        return (
          <MindMore thought={thought} home={home} health={health} failed={homeFailed} clock={clock} onRetry={retryHome} onTalk={talkOfThought} onHealth={() => go('settings', { section: 'health' })} onRhythm={() => go('settings', { section: 'rhythm' })} />
        )
      case 'next':
        return (
          <NextDetails
            plans={plans}
            next={next}
            home={home}
            wishes={wishes}
            concerns={concerns}
            tasks={tasks}
            clock={clock}
            failed={!!calendarRead.error}
            onRetry={() => void calendarRead.reload()}
            onDone={(plan) => void finish(plan)}
            onLetGo={letWishGo}
            onTalk={talkAbout}
            onDays={() => go('almanac', { almanacTab: 'days' })}
            onTask={(taskId) => go('studio', { taskId })}
          />
        )
      case 'sky':
        return <SkyDetails ambient={ambient} scene={scene} clock={clock} news={news} held={heldLines(held)} onRelease={(keys) => void letGo(keys)} />
    }
  }
  return (
    <>
      <div className="cockpit" ref={cockpit} data-bare={bare ? '' : undefined} onKeyDown={openMenuByKey}>
        <Fence says={null}>
          <SkySign news={news[0]} held={heldSays(held)} onOpen={(from) => open('sky', from)} onRelease={() => void letGo(heldLines(held).map(({ key }) => key))} />
        </Fence>
        <div className="wing wing-l">
          <Fence says={null}>
            <MoodCard home={home} failed={homeFailed} onOpen={open} />
          </Fence>
          <Fence says={null}>
            <YouCard owner={owner.owner} failed={owner.failed} onRetry={homeFailed ? undefined : owner.retry} onOpen={open} />
          </Fence>
        </div>
        <div className="core">
          <div className="air">
            <Fence says={null}>
              <Bead clock={clock} hand={hand} marks={marks} season={scene && seasonOf(scene)} place={sayPlace(ambient)} onTalk={() => talk()} onVoice={speak} onSky={() => open('sky', null)} onMenu={beadMenu} />
            </Fence>
          </div>
          <div className="under">
            <div className="under-idle">
              <Fence says={null}>
                <HerWords words={words} story={hand.mark} elsewhere={hand.hour !== null} onOpen={(from) => (hand.mark?.door ? hand.open() : open('mood', from, 'words'))} failed={homeFailed} nothing={bare ? sayNothingYet({ status: homeRead.errorStatus }, navigator.onLine !== false) : undefined} onRetry={retryAll} />
              </Fence>
              <Fence says={null}>
                <WorkBar task={task} clock={clock} onOpen={(taskId) => go('studio', { taskId })} />
              </Fence>
            </div>
          </div>
        </div>
        <div className="wing wing-r">
          <Fence says={null}>
            <NextCard next={next} now={clock.now} failed={!!calendarRead.error} onRetry={homeFailed ? undefined : () => void calendarRead.reload()} onOpen={open} />
          </Fence>
          <Fence says={null}>
            <MindCard thought={thought} failed={homeFailed} onTalk={talkOfThought} onOpen={open} />
          </Fence>
        </div>
        <div className="where">
          <div className="where-dots" role="slider" tabIndex={0} aria-label="四张卡片" aria-valuemin={1} aria-valuemax={ROW.length} aria-valuenow={1} aria-valuetext={CARD_NAMES[ROW[0]]}>
            {ROW.map((id) => (
              <i key={id} data-says={CARD_NAMES[id]} />
            ))}
          </div>
        </div>
      </div>
      {cards.map((card) => (
        <Unfold key={card.key} kinRef={paneRef} open={isOpen(card)} sourceEl={card.from} label={card.id === 'sky' ? '天色' : CARD_NAMES[card.id]} onClose={close} onReopen={() => reopen(card)} onClosed={() => gone(card)}>
          <Fence>
            {contentOf(card)}
          </Fence>
        </Unfold>
      ))}
    </>
  )
}

/** The rhythm is only asked for by the one card that speaks of it. */
function MindMore(props: Omit<Parameters<typeof MindDetails>[0], 'rhythm'>) {
  const rhythm = useApi<RhythmStatusData>('api/kin/rhythm', 60_000)
  return <MindDetails {...props} rhythm={rhythm.data} />
}

function useCalendarRoute({ date, tz, day }: ReturnType<typeof usePlaceClock>): string {
  return useMemo(() => {
    const from = momentOf({ date, tz }, 0)
    return `api/kin/calendar?from=${new Date(from).toISOString()}&to=${new Date(from + AHEAD * DAY).toISOString()}&ahead`
  }, [day, tz])
}

/** The summary covers every task even when only the first page of them has come; the one that waits first is then fetched by its name. */
function useOpenWork(given: PresenceProps['work']): ReturnType<typeof useOpened> {
  const own = useApi<WorkSummary>(given ? undefined : 'api/kin/work?scope=all&state=all&limit=12', (data) => (data?.summary?.running || data?.summary?.waiting ? 2_000 : 10_000))
  const all = (given ?? own).data
  const summary = all?.work ? all : undefined
  const first = summary?.summary?.waiting ? summary.summary.priorityWorkId : null
  const missing = first && !summary?.work.some((task) => task.id === first)
  const one = useApi<WorkSummary>(missing ? `api/kin/work?id=${encodeURIComponent(first)}` : undefined, 4_000)
  const open = useMemo(() => openTasks(summary && { ...summary, work: [...(one.data?.work ?? []), ...summary.work] }), [summary, one.data])
  return useOpened(useSteady(open))
}

/** Down opens the menu of the card one stands on, as up does on the dock. */
function openMenuByKey(event: ReactKeyboardEvent<HTMLElement>): void {
  const thing = event.target instanceof Element ? event.target.closest<HTMLElement>('.inst, .wave-bar, .say') : null
  if (event.key !== 'ArrowDown' || thing === null || event.defaultPrevented) return
  event.preventDefault()
  thing.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
}
