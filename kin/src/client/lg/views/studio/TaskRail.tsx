/* The rail: words on the place itself, and one lens under the task one is in. */
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { GlassButton, GlassIcon } from '../../ui/Controls.js'
import { useHeld, useMenu } from '../../ui/Menu.js'
import { isDomElement, leave } from '../../ui/motion.js'
import { Again, Empty, Waiting } from '../../ui/Quiet.js'
import { useFlip } from '../../ui/useFlip.js'
import { useLens } from '../../ui/useLens.js'
import { taskGroup, taskName, WORDS } from '../../words.js'
import type { Profiles } from '../../words.js'
import type { LgWork } from '../lg-fetch.js'
import { TaskRow } from './room/TaskRow.js'
import { Softly, useArrival } from './room/softly.js'
import type { Deeds } from './room/useDeeds.js'
import { useMinute } from './room/useMinute.js'
import { useRowSwipe } from './room/useRowSwipe.js'
import { isNarrow } from './room/useSlide.js'
import type { GroupId, Tasks } from './room/useTasks.js'

export { concealed, draftField, identity, useText, withdrawn } from './room/text.js'

const GROUPS = ['ask', 'doing', 'done'] as const satisfies readonly GroupId[]

export const NOTHING_YET = '工作室还空着，说一声就开工。'

/** A task that was just put away: a thin line where it stood, which can take it back. */
export interface JustAway { item: LgWork; group: GroupId; index: number }

interface TaskRailProps {
  tasks: Tasks
  deeds: Deeds
  profiles: Profiles
  chosen?: string
  editing?: string
  endRename: () => void
  justAway?: JustAway
  takeBack: () => void
  open: (id: string) => void
  launch: () => void
}

export function TaskRail({ tasks, deeds, profiles, chosen, editing, endRename, justAway, takeBack, open, launch }: TaskRailProps) {
  const now = useMinute()
  const { awayOpen, setAwayOpen } = tasks
  const scroller = useRef<HTMLDivElement>(null)
  const end = useRef<HTMLElement>(null)
  const menu = useMenu()
  const filters = { all: '全部', running: '进行中', failed: '执行失败', interrupted: '已中断', stopped: '已停止', done: '已完成' }
  const [filter, setFilter] = useState<keyof typeof filters>('all')
  const visible = tasks.items.filter(item => filter === 'all' || item.state === filter)
  const { groupRef: rows, lensRef } = useLens<HTMLDivElement>('.task[data-current]')
  useFlip(rows, '[data-key]')
  useArrival(rows, ':scope > [data-key]', tasks.ready)
  useHeld(rows, '.task', (row) => {
    const item = tasks.find(row.dataset.id)
    return item && editing !== item.id ? deeds.menu(item) : []
  }, (row) => taskName(tasks.find(row.dataset.id)), { width: 236 })
  useRowSwipe(rows, (id) => {
    const item = tasks.find(id)
    if (!item || item.state === 'running') return null
    return item.archivedAt ? { label: '取消归档', icon: 'undo', run: () => void deeds.put(item, false) } : { label: '归档', icon: 'away', run: () => void deeds.put(item, true) }
  })

  // more of them come by themselves before one gets to the last
  const loadMore = useRef(tasks.loadMore)
  useEffect(() => { loadMore.current = tasks.loadMore })
  useEffect(() => {
    if (!tasks.more || tasks.reading || !end.current || typeof IntersectionObserver !== 'function') return undefined
    const near = new IntersectionObserver((seen) => { if (seen.some((one) => one.isIntersecting)) loadMore.current() }, { root: scroller.current, rootMargin: '0px 0px 420px' })
    near.observe(end.current)
    return () => near.disconnect()
  }, [tasks.more, tasks.reading])

  const walk = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    const doors = [...event.currentTarget.querySelectorAll<HTMLElement>('button.task-open')]
    const at = doors.indexOf(event.target as HTMLElement)
    const next = by === 0 || at < 0 ? undefined : doors[at + by]
    if (by === 0 || at < 0) return
    event.preventDefault()
    if (!next) return
    next.focus({ preventScroll: true })
    next.scrollIntoView({ block: 'nearest' })
    const id = next.closest<HTMLElement>('.task')?.dataset.id
    if (id && !isNarrow(event.currentTarget)) open(id)
  }
  const foldAway = async () => {
    const gone = rows.current ? [...rows.current.querySelectorAll<HTMLElement>('[data-key^="away-"]')].filter(isDomElement) : []
    if (awayOpen) await Promise.all(gone.map((row) => leave(row, { to: 'above', distance: 8 })))
    setAwayOpen(!awayOpen)
  }

  const row = (item: LgWork) => <TaskRow key={(item.archivedAt ? 'away-' : '') + item.id} item={item} now={now} profiles={profiles} chosen={item.id === chosen} editing={item.id === editing}
    open={() => open(item.id)} menu={() => deeds.menu(item)} rename={(name) => void deeds.rename(item, name)} endRename={endRename} />

  return <aside className="rail" aria-label="工作室任务">
    <header className="rail-head">
      <h1><button type="button" aria-label="筛选任务" aria-haspopup="menu" onClick={event => menu.open(event.currentTarget, {
        title: '任务筛选', items: (Object.keys(filters) as (keyof typeof filters)[]).map(value => ({
          label: filters[value], checked: filter === value, run: () => setFilter(value),
        })),
      })}>{filter === 'all' ? '工作室' : filters[filter]}</button></h1>
      <button type="button" id="new-task" className="btn" onClick={launch}><GlassIcon name="plus" size={16} />新任务</button>
    </header>
    <div className="tasks" ref={scroller}>
      <div className="task-rows" ref={rows} onKeyDown={walk}>
        <i ref={lensRef} className="task-lens" data-on="" aria-hidden="true" />
        {!tasks.ready && (tasks.lost ? <Again key="again" className="task-again only-narrow" onClick={() => void tasks.reload()} /> : <Softly key="waiting"><Waiting className="task-wait" lines={3} height={62} /></Softly>)}
        {filter !== 'all' && !visible.length && <GlassButton tone="bare" onClick={() => setFilter('all')}>暂无匹配任务，查看全部</GlassButton>}
        {GROUPS.flatMap((group) => {
          const list = visible.filter((item) => taskGroup(item) === group).map(row)
          if (justAway?.group === group) {
            list.splice(justAway.index, 0, <div className="task-undo" key="just-away" data-key="just-away" role="status">
              <b>{taskName(justAway.item)}</b><span>已归档</span>
              <GlassButton tone="bare" onClick={takeBack}>撤销</GlassButton>
            </div>)
          }
          return list.length ? [<h2 className="task-group" key={'g-' + group} data-key={'g-' + group}>{WORDS.group[group]}</h2>, ...list] : []
        })}
        {tasks.ready && !tasks.items.length && !justAway && <Empty key="empty" className="task-none only-narrow" text={NOTHING_YET} />}
        <i ref={end} aria-hidden="true" />
        {<button type="button" key="away" data-key="away" className="task-away" aria-expanded={awayOpen} onClick={() => void foldAway()}>
          <GlassIcon name="away" size={16} />{WORDS.group.away}{tasks.awayCount > 0 && <span>{tasks.awayCount}</span>}<GlassIcon name="chev-down" size={14} className="task-away-more" />
        </button>}
        {awayOpen && tasks.away.map(row)}
        {awayOpen && tasks.earlierAway && <GlassButton key="earlier" className="task-earlier" tone="bare" onClick={tasks.earlierAway}>加载更多</GlassButton>}
      </div>
    </div>
  </aside>
}
