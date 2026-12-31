/* The tasks: what the backend last said, with what one has just done to them already in place. */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { asLgWork, invalidateApi, tellOthers, useApi, workUrl } from '../../lg-fetch.js'
import type { LgWork, LgWorkSummary } from '../../lg-fetch.js'
import { OnShow } from '../../../ui/useEscape.js'
import { needsYou, taskGroup } from '../../../words.js'
import { asShown, useSpoken } from './text.js'

const PAGE = 30
const pace = (data?: LgWorkSummary) => data?.summary?.running || data?.summary?.waiting ? 10_000 : 30_000
export const roomChanges = new EventTarget()
let connected = false
export const eventsOpen = () => connected
export function useWorkSummary() {
  const [live, setLive] = useState(false)
  const work = useApi<LgWorkSummary>(workUrl({ scope: 'all', state: 'all', limit: PAGE }), live ? undefined : pace)
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    let stream: EventSource | undefined
    let frame: number | undefined
    let reading = false, pending = false
    const refreshList = () => {
      if (reading) { pending = true; return }
      if (frame !== undefined) return
      frame = requestAnimationFrame(async () => {
        frame = undefined
        reading = true
        invalidateApi('api/kin/work?')
        const summary = work.reload()
        tellOthers('api/kin/work?')
        await summary
        reading = false
        if (pending) { pending = false; refreshList() }
      })
    }
    const status = (on: boolean) => { connected = on; setLive(on) }
    const refresh = (event?: MessageEvent) => {
      if (document.hidden) return
      let detail
      if (event) {
        try { detail = JSON.parse(event.data) } catch { return }
        // The host replays one initial event per task. onopen already covers that snapshot.
        if (detail?.changed?.includes('initial')) return
      }
      refreshList()
      roomChanges.dispatchEvent(new CustomEvent('change', { detail }))
    }
    const close = () => {
      pending = false
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      stream?.close()
      stream = undefined
      status(false)
    }
    const open = () => {
      if (document.hidden) return close()
      if (stream) return
      try { stream = new EventSource('api/kin/work/events') } catch { return }
      stream.onopen = () => { status(true); refresh() }
      stream.onmessage = refresh
      stream.addEventListener('work', refresh)
      stream.addEventListener('change', refresh)
      stream.onerror = () => status(false)
    }
    open()
    document.addEventListener('visibilitychange', open)
    return () => { document.removeEventListener('visibilitychange', open); close() }
  }, [work.reload])
  return work
}
/** A wish the backend has not granted by then is given up. */
const PATIENCE = 20_000

type Wish = Partial<Pick<LgWork, 'label' | 'state' | 'ended' | 'archivedAt'>>
interface Pending { wish: Wish; since: number }

const granted = (item: LgWork, wish: Wish) => 'state' in wish ? item.state !== 'running'
  : 'archivedAt' in wish ? !!item.archivedAt === !!wish.archivedAt : item.label === wish.label

const ORDER = ['ask', 'doing', 'done', 'away'] as const
export type GroupId = (typeof ORDER)[number]
export const inOrder = (items: readonly LgWork[]) => ORDER.flatMap((group) => items.filter((item) => taskGroup(item) === group))

export function useTasks(chosen: string | undefined, shared?: ReturnType<typeof useApi<LgWorkSummary>>) {
  const [limit, setLimit] = useState(PAGE)
  const [awayLimit, setAwayLimit] = useState(PAGE)
  const [pending, setPending] = useState<ReadonlyMap<string, Pending>>(new Map())
  const [created, setCreated] = useState<LgWork>()
  // on another page the dock knows enough
  const isHere = useContext(OnShow), often = isHere ? pace : undefined
  const [awayOpen, setAwayOpen] = useState(false)
  const extra = useApi<LgWorkSummary>(shared && limit === PAGE ? undefined : workUrl({ scope: 'all', state: 'all', limit }), often)
  const list = shared && limit === PAGE ? shared : extra
  const put = useApi<LgWorkSummary>(isHere && awayOpen ? workUrl({ scope: 'all', state: 'archived', limit: awayLimit }) : undefined)
  const last = useRef<LgWorkSummary | undefined>(undefined)
  const lastAway = useRef<LgWorkSummary | undefined>(undefined)
  useLayoutEffect(() => {
    if (list.data) last.current = list.data
    if (put.data) lastAway.current = put.data
  }, [list.data, put.data])
  const page = list.data ?? last.current
  const awayPage = put.data ?? lastAway.current

  const known = useMemo(() => {
    const all = new Map<string, LgWork>()
    for (const item of awayPage?.work ?? []) all.set(item.id, asLgWork(item))
    for (const item of page?.work ?? []) all.set(item.id, asLgWork(item))
    if (created && !all.has(created.id)) all.set(created.id, created)
    return all
  }, [page, awayPage, created])

  const exact = useApi<LgWorkSummary>(chosen && page && !known.has(chosen) ? workUrl({ id: chosen, includeArchived: true }) : undefined, often)
  const alone = exact.data?.work.find((item) => item.id === chosen)

  // an answer that was still under way must not bring an older round back
  const newest = useRef(new Map<string, LgWork>())
  const raw = useMemo(() => {
    const items = [...known.values(), ...(alone && !known.has(alone.id) ? [asLgWork(alone)] : [])]
    return items.map((item) => {
      const before = newest.current.get(item.id)
      const kept = before && (before.generation ?? 1) > (item.generation ?? 1) ? before : item
      const wish = pending.get(item.id)?.wish
      return asShown(wish && !granted(kept, wish) ? { ...kept, ...wish, ...(wish.label === undefined ? null : { labelRef: undefined }) } : kept)
    })
  }, [known, alone, pending])
  useEffect(() => {
    for (const item of known.values()) if ((newest.current.get(item.id)?.generation ?? 0) <= (item.generation ?? 1)) newest.current.set(item.id, item)
  }, [known])
  const items = useSpoken(raw)

  useEffect(() => {
    if (created && page?.work.some((item) => item.id === created.id)) setCreated(undefined)
  }, [created, page])
  useEffect(() => {
    if (!pending.size) return undefined
    const drop = () => setPending((all) => {
      const left = [...all].filter(([id, { wish, since }]) => {
        const item = known.get(id)
        return item && !granted(item, wish) && Date.now() - since < PATIENCE
      })
      return left.length === all.size ? all : new Map(left)
    })
    drop()
    const timer = setInterval(drop, PATIENCE / 4)
    return () => clearInterval(timer)
  }, [pending.size, known])

  const reloadList = list.reload, reloadAway = put.reload, reloadExact = exact.reload
  const reload = useCallback(async () => {
    invalidateApi('api/kin/work')
    const mine = Promise.all([reloadList(), reloadAway(), reloadExact()])
    tellOthers('api/kin/work')
    await mine
  }, [reloadList, reloadAway, reloadExact])

  /** Shows at once what one wants, does it, and takes it back if that failed. */
  const wish = useCallback(async (id: string, change: Wish, act: () => Promise<unknown>) => {
    setPending((all) => new Map(all).set(id, { wish: change, since: Date.now() }))
    try {
      await act()
    } catch (error) {
      setPending((all) => { const next = new Map(all); next.delete(id); return next })
      throw error
    } finally {
      await reload()
    }
  }, [reload])

  const here = useMemo(() => items.filter((item) => !item.archivedAt), [items])
  const away = useMemo(() => items.filter((item) => item.archivedAt), [items])
  const unseen = Math.max(0, (awayPage?.total ?? 0) - (awayPage?.work.length ?? 0))
  return {
    awayOpen, setAwayOpen, items: here, away, awayCount: away.length + unseen, find: (id: string | undefined) => items.find((item) => item.id === id), sent: (id: string | undefined) => raw.find((item) => item.id === id),
    ready: !!page, priority: page?.summary?.priorityWorkId ?? undefined,
    lost: !!list.error && !page, gone: !!chosen && !!exact.data && !alone,
    earlierAway: unseen > 0 ? () => setAwayLimit((count) => count + PAGE) : undefined,
    more: !!page?.hasMore, reading: !list.data, loadMore: () => setLimit((count) => count + PAGE),
    wish, reload, add: setCreated,
  }
}
export type Tasks = ReturnType<typeof useTasks>
