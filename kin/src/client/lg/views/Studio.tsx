/* 工作室: what they are busy with at the left, one task in the middle, what came of it at the right. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { workFolder } from '../../steward/work-helpers.js'
import { useErrand } from '../store.js'
import { Fence } from '../ui/Fence.js'
import { GlassButton } from '../ui/Controls.js'
import { enter, isDomElement, isReducedMotion, leave } from '../ui/motion.js'
import type { Direction } from '../ui/motion.js'
import { Again, Empty, Waiting } from '../ui/Quiet.js'
import { useEscape } from '../ui/useEscape.js'
import { taskGroup, taskName } from '../words.js'
import type { LgWork, WorkLaunchResult } from './lg-fetch.js'
import { flyIn } from './studio/room/fly-in.js'
import { InspectorPanel } from './studio/InspectorPanel.js'
import type { Inspection } from './studio/InspectorPanel.js'
import { LaunchComposer, useLaunchDraft, useOrchestration } from './studio/LaunchComposer.js'
import type { Leaving } from './studio/LaunchComposer.js'
import type { Where } from './studio/room/RoomHead.js'
import { Softly, useArrival } from './studio/room/softly.js'
import { concealed, withdrawn } from './studio/room/text.js'
import { useDeeds } from './studio/room/useDeeds.js'
import { isNarrow, useSlide } from './studio/room/useSlide.js'
import { inOrder, useTasks } from './studio/room/useTasks.js'
import { isAwaited, RoomStream, useRoomDrafts, useRoomTranscript } from './studio/RoomStream.js'
import { NOTHING_YET, TaskRail } from './studio/TaskRail.js'
import type { JustAway } from './studio/TaskRail.js'
import type { StudioViewProps } from './types.js'

/** How long a task that was put away can be taken back where it stood. */
const SECOND_THOUGHT = 6500
/** What lies on the glass of a room. The glass itself stays when one goes to another. */
const LYING = '.room-head, .feed-in, .asks'

/** So long the words of the room take to go when the page of a new task comes. */
const FADES = 130

/** A folder that something new could be done in as well. */
const hasOwnFolder = (item: LgWork) => !concealed(item) && !item.creation && !item.tainted && !item.scratch && !item.folder.includes('@kin-ref:') && workFolder(item) !== '临时工作区'

export function StudioView(props: StudioViewProps) {
  const root = useRef<HTMLDivElement>(null), room = useRef<HTMLElement>(null)
  /** The lens goes at once to what was pressed; the room follows when the old one has left. */
  const [chosen, setChosen] = useState(props.initialTaskId)
  const [shown, setShown] = useState(props.initialTaskId)
  const [launching, setLaunching] = useState(false)
  const [inspection, setInspection] = useState<Omit<Inspection, 'tab'> & { tab: Where }>()
  const [editing, setEditing] = useState<string>()
  const [justAway, setJustAway] = useState<JustAway>()
  const launchDraft = useLaunchDraft(), drafts = useRoomDrafts(), orchestration = useOrchestration()
  const tasks = useTasks(chosen, props.work)
  const order = inOrder(tasks.items)
  const first = tasks.find(tasks.priority)?.id ?? order[0]?.id
  const item = tasks.find(shown ?? first)
  const gone = item?.label === withdrawn
  /** The words of the room are just leaving the glass for those of a new task. */
  const [fading, setFading] = useState(false)
  const history = useRoomTranscript(item && (!launching || fading) && !gone ? tasks.sent(item.id) : undefined)
  const inspecting = !!inspection && !launching && !!item && !concealed(item) && !gone
  /** Bars of light stand on the glass until one knows what was said on it. The glass itself is there from the first moment, and turns with the page. */
  const waits = item ? !item.blind && isAwaited(item, history) && !drafts.echoesOf(item.id).length : !tasks.lost && !tasks.gone && (!tasks.ready || !!chosen)
  useArrival(root, ':scope > .room > :not(.room-wait, .room-leave)', !!item || launching || !waits)

  /* going into a task */

  const came = useRef<Direction | null>(null)
  const [covered, setCovered] = useState(false)
  const slide = useSlide(root, !props.initialTaskId, setCovered)
  /** What lies in front once the other pane has taken its place. */
  const front = useRef<'list' | 'sheet' | null>(null)
  /** What was pressed and waits until the words before it have left. The last press wins: what is still on its way then is not carried out. */
  const coming = useRef<{ id: string } | null>(null)
  /** The words that were about to leave stay after all. */
  const comeBack = () => root.current?.querySelectorAll<HTMLElement>(`${LYING}, .launch > *`).forEach((part) => part.getAnimations?.().forEach((one) => one.cancel()))
  const open = (id: string) => {
    const narrow = isNarrow(root.current), same = id === (shown ?? first) && !launching, halfway = !!coming.current
    const place = (of: string | undefined) => order.findIndex((one) => one.id === of)
    setChosen(id)
    if (!same) setInspection(undefined)
    coming.current = null
    if (narrow || same || isReducedMotion()) {
      if (halfway) comeBack()
      setShown(id)
      setLaunching(false)
      if (narrow) requestAnimationFrame(() => slide.to('sheet'))
      return
    }
    const way: Direction = place(id) >= place(shown ?? first) ? 'below' : 'above'
    const lying = [...root.current?.querySelectorAll<HTMLElement>(launching ? '.launch > *' : LYING) ?? []].filter(isDomElement)
    const mine = coming.current = { id }
    void Promise.all(lying.map((part) => part.animate?.({ opacity: 0, transform: `translateY(${way === 'below' ? -14 : 14}px)` }, { duration: 110, easing: 'cubic-bezier(.4,0,.8,.4)', fill: 'forwards' })?.finished.catch(() => undefined))).then(() => {
      if (coming.current !== mine) return
      coming.current = null
      came.current = way
      setShown(id)
      setLaunching(false)
    })
  }
  useLayoutEffect(() => {
    slide.to(front.current ?? (slide.listed() ? 'list' : 'sheet'), { quick: true })
    front.current = null
  }, [launching, slide])
  /** Everybody who was lit on the page of the new task, on the way to their places in the room. */
  const flight = useRef<Leaving | null>(null)
  useLayoutEffect(() => {
    const way = came.current
    came.current = null
    if (flight.current && !launching) {
      if (room.current) flyIn(room.current, flight.current)
      flight.current = null
      return
    }
    if (!way || launching) return
    const lying = root.current?.querySelectorAll<HTMLElement>(way === 'here' ? `${LYING}, .newest[data-on], .room-composer` : LYING) ?? [] // where another room comes the field stands
    lying.forEach((part, index) => {
      part.getAnimations?.().forEach((one) => one.cancel())
      enter(part, { from: way, distance: 30, scale: 1, delay: index * 34 })
    })
  }, [shown, launching])

  const sentTo = props.initialTaskId
  useEffect(() => {
    if (sentTo) open(sentTo)
  }, [sentTo])
  useEffect(() => { // the first one is chosen for good as soon as it is known, so that nothing changes under one's eyes
    if (chosen || !first) return
    setChosen(first)
    setShown(first)
  }, [chosen, first])

  /* a new task */

  const launch = () => {
    const on = coming.current
    coming.current = null
    setInspection(undefined)
    if (on) setShown(on.id)
    if (launching) { if (on) comeBack(); return }
    front.current = 'list' // that is where one comes back to
    setFading(!on && !isNarrow(root.current) && !isReducedMotion())
    setLaunching(true)
  }
  useEffect(() => {
    if (!fading) return undefined
    const timer = setTimeout(() => setFading(false), FADES)
    return () => clearTimeout(timer)
  }, [fading])
  useErrand('new-task', launch)
  // where nothing has been done yet, the sheet for the first task lies open; on a phone the list says so
  const invited = useRef(false)
  const nothing = tasks.ready && !tasks.lost && !tasks.items.length && !chosen
  useEffect(() => {
    if (!nothing || invited.current || isNarrow(root.current)) return
    invited.current = true
    setLaunching(true)
  }, [nothing])
  const unlaunch = () => {
    if (coming.current) return // a task was pressed meanwhile
    if (!isNarrow(root.current)) came.current = 'here'
    setLaunching(false)
  }
  const launched = (result: WorkLaunchResult, leaving: Leaving) => {
    if (!result.pruned) tasks.add(result.work)
    void tasks.reload()
    // one's own sentence opens the talk
    drafts.echo(result.work.id, { key: 'said-first-' + result.work.id, kind: 'said', text: leaving.task, at: Date.now(), after: 0, state: 'there' })
    flight.current = leaving
    front.current = 'sheet'
    coming.current = null
    setChosen(result.work.id)
    setShown(result.work.id)
    setLaunching(false)
  }

  /* putting away */

  const deeds = useDeeds({
    tasks, startRename: setEditing,
    leaving: async (leaver, away) => {
      const row = root.current?.querySelector<HTMLElement>(`.task[data-id="${CSS.escape(leaver.id)}"]`)
      const group = taskGroup(leaver), index = tasks.items.filter((one) => taskGroup(one) === group).findIndex((one) => one.id === leaver.id)
      if (isDomElement(row)) await leave(row, { to: 'right', distance: 30, scale: 1 })
      setJustAway(away && index >= 0 ? { item: leaver, group, index } : undefined)
      if (!away || leaver.id !== (shown ?? first)) return
      if (isNarrow(root.current)) { slide.to('list'); return }
      const next = order.find((one) => one.id !== leaver.id)
      if (next) open(next.id)
      else { setChosen(undefined); setShown(undefined) }
    },
  })
  useEffect(() => {
    if (!justAway) return undefined
    const timer = setTimeout(() => setJustAway(undefined), SECOND_THOUGHT)
    return () => clearTimeout(timer)
  }, [justAway])

  /* what came out */

  const inspect = (tab?: Where) => { setInspection(!tab && inspecting ? undefined : { tab: tab ?? 'results' }) }
  /** Where it lies over the room, pressing the room beside it puts it away. */
  const pressBeside = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element, panel = root.current?.querySelector<HTMLElement>(':scope > .inspector')
    if (!inspecting || !panel || !target.closest('.room') || getComputedStyle(panel).position !== 'absolute' || String(getSelection()) || target.closest('button, a, textarea, input')) return
    setInspection(undefined)
  }

  // the dock once more: back to the list
  useEffect(() => {
    const dock = props.paneRef.current?.querySelector<HTMLElement>('.dock')
    const again = (event: Event) => {
      const key = (event.target as Element).closest<HTMLElement>('.dock-item')
      if (key?.dataset.go === 'studio' && key.getAttribute('aria-current') === 'page' && isNarrow(root.current) && !slide.listed()) slide.to('list')
    }
    dock?.addEventListener('click', again, true)
    return () => dock?.removeEventListener('click', again, true)
  }, [props.paneRef, slide])

  const recent = useMemo(() => [...new Set(tasks.items.filter(hasOwnFolder).map((one) => one.folder))].slice(0, 3), [tasks.items])
  const refresh = (config = false) => {
    void tasks.reload()
    history.reload()
    if (config) orchestration.reload()
  }
  const back = () => { setInspection(undefined); slide.to('list') }
  useEscape('room', covered && !launching && !inspecting, back)
  const settings = () => props.onNavigate('settings', { section: 'swarm' })
  const openFile = (path: string) => setInspection({ tab: 'results', path })
  const openOutput = (runId: string) => setInspection({ tab: 'output', runId })

  return <div className="studio" ref={root} data-inspect={inspecting ? '' : undefined} data-launch={launching ? '' : undefined} onClick={pressBeside}>
    <TaskRail tasks={tasks} deeds={deeds} profiles={orchestration.profiles} chosen={launching ? undefined : chosen ?? first} editing={editing} endRename={() => setEditing(undefined)}
      justAway={justAway} takeBack={() => { if (justAway) { const { item: back } = justAway; setJustAway(undefined); void deeds.put({ ...back, archivedAt: new Date().toISOString() }, false) } }} open={open} launch={launch} />
    {launching && <LaunchComposer draft={launchDraft} orchestration={orchestration} recent={recent} onLaunch={launched} close={unlaunch} settings={settings} />}
    {(!launching || fading) && <section className="room plane" ref={room} data-fading={launching ? '' : undefined} aria-hidden={launching || undefined} data-state={gone ? undefined : item?.state} aria-label={gone ? undefined : item?.label}>
        {waits && <Softly><Waiting className="room-wait" lines={4} /></Softly>}
        {item ? <Fence key={item.id}><RoomStream room={room} item={item} sent={tasks.sent(item.id) ?? item} history={history} drafts={drafts} deeds={deeds} orchestration={orchestration} refresh={refresh} back={back}
          inspectOpen={inspecting} inspect={inspect} onOpenFile={openFile} onOpenRunOutput={openOutput}
          talk={() => props.onOpenDialogue({ detent: 'half', seedText: `说说「${taskName(item)}」这件事，` })} /></Fence>
          : <>
            <Softly><GlassButton className="only-narrow room-leave" icon="chev-left" tone="bare" onClick={back}>返回列表</GlassButton></Softly>
            {tasks.lost ? <Again className="room-again" onClick={() => refresh(true)} />
              : tasks.gone ? <Empty text="任务不存在。" />
                : !waits && <Empty text={NOTHING_YET} action={{ label: '新任务', icon: 'plus', run: launch }} />}
          </>}
      </section>}
    {inspecting && item && inspection && <Fence key={'out-' + item.id}><InspectorPanel drafts={drafts} item={item} history={history} orchestration={orchestration} refresh={refresh} settings={settings}
      onOpenFile={openFile} view={inspection as Inspection} change={setInspection} /></Fence>}
  </div>
}
