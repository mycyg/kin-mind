/* Who answers, in order. A row is carried to its new place; everything else a model can do is in its menu. */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import { GlassButton, Input, Stepper } from '../../../ui/Controls.js'
import { More as Dots, useHeld, useMenu, type MenuList } from '../../../ui/Menu.js'
import { drag, isDomElement, release, rubber } from '../../../ui/motion.js'
import { beside, human, known, modelWord, paceWord, sayAgo, testSays, WORDS } from '../../../words.js'
import { testModel, type Route, type Settings } from '../../lg-fetch.js'
import { Row } from '../kit.js'
import { useDoing } from './doing.js'
import { Named, Turning } from './parts.js'
import { sendAway, useRows } from './rows.js'

export type Catalog = Settings['models']['catalog']
type Last = Settings['models']['lanes']['chat']['last']

const keyOf = ({ provider, model }: Route): string => `${provider}/${model}`
const isSame = (a: Route | null | undefined, b: Route): boolean => !!a && keyOf(a) === keyOf(b)
export const effortWord = (effort: string | undefined, name?: string): string => !effort ? '' : known(effort, WORDS.effort) ?? human(name)
/** How far a row gives when it is pulled past the end of the list. */
const GIVE = 50

export interface LaneProps {
  readonly id: string
  /** The name of its change on the save bar. */
  readonly draft: string
  readonly label: string
  readonly hint?: string
  readonly routes: readonly Route[]
  readonly catalog: Catalog
  readonly last?: Last
  /** What answers while the list is empty. */
  readonly empty: string
  /** Whether an expert may also set how much it reads and how long one waits. */
  readonly deep: boolean
  readonly change: (next: Route[]) => void
}

export function Lane({ id, draft, label, hint, routes, catalog, last, empty, deep, change }: LaneProps) {
  const root = useRef<HTMLDivElement>(null)
  const menu = useMenu()
  const { run } = useDoing()
  /** The row whose measures are open. */
  const [measured, measure] = useState<string | null>(null)
  const [told, tell] = useState<Readonly<Record<string, string>>>({})
  /** A model that is in no list, while its name is being written. */
  const [unlisted, setUnlisted] = useState<Route | null>(null)
  const carried = useRows(root, '.route')
  const latest = useRef({ routes, change })
  latest.current = { routes, change }

  const nameOf = (route: Route): string => modelWord(route.model, catalog) || '未命名模型'
  const makerOf = (route: Route): string => catalog.find((group) => group.id === route.provider)?.name ?? known(route.provider, WORDS.provider) ?? ''
  const effortsOf = (route: Route) => catalog.find((group) => group.id === route.provider)?.models.find((model) => model.id === route.model)?.reasoning?.efforts ?? []
  const moved = (from: number, to: number): Route[] => { const next = [...latest.current.routes], [one] = next.splice(from, 1); next.splice(to, 0, one!); return next }
  const patch = (index: number, values: Partial<Route>) => change(routes.map((route, i) => i === index ? { ...route, ...values } : route))
  const focusOn = (route: Route) => root.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(keyOf(route))}"]`)?.focus({ preventScroll: true })
  const move = (index: number, by: number) => { const route = routes[index]!; flushSync(() => change(moved(index, index + by))); focusOn(route) }
  const drop = async (route: Route) => {
    await sendAway(root.current, keyOf(route))
    change(latest.current.routes.filter((one) => !isSame(one, route)))
  }
  const attempt = (route: Route) => run(keyOf(route), async () => {
    tell((all) => ({ ...all, [keyOf(route)]: '测试中' }))
    const result = await testModel(route).catch((error: unknown) => { tell(({ [keyOf(route)]: _, ...rest }) => rest); throw error })
    tell((all) => ({ ...all, [keyOf(route)]: result.ok ? `连接成功，${paceWord(result.ms)}` : testSays(result) }))
  })
  const itemsOf = (index: number): MenuList => {
    const route = routes[index]
    if (!route) return []
    const efforts = effortsOf(route)
    return [
      efforts.length > 0 && { label: '推理强度', end: effortWord(route.effort) || '模型默认', items: [
        { label: '模型默认', on: !route.effort, run: () => patch(index, { effort: undefined }) }, '-' as const,
        ...efforts.map((effort) => ({ label: effortWord(effort.id, effort.name) || effort.name, on: effort.id === route.effort, run: () => patch(index, { effort: effort.id }) })),
      ] },
      { label: '测试连接', run: () => void attempt(route) },
      deep && { label: measured === keyOf(route) ? '收起' : '参数设置', run: () => measure(measured === keyOf(route) ? null : keyOf(route)) },
      index > 0 && { label: '上移', run: () => move(index, -1) },
      index < routes.length - 1 && { label: '下移', run: () => move(index, 1) },
      '-', { label: '移除', danger: true, run: () => void drop(route) },
    ]
  }
  useHeld(root, '.route', (row) => itemsOf(routes.findIndex((route) => keyOf(route) === row.dataset.key)), (row) => row.querySelector('b')?.textContent ?? undefined)
  useCarry(root, carried, (from, to) => latest.current.change(moved(from, to)))

  const says = (route: Route, index: number): string => {
    const now = told[keyOf(route)]
    if (now) return now
    const missed = last?.failed.find((fail) => isSame(fail.route, route))
    const how = isSame(last?.answered, route) ? `${sayAgo(last?.at)}已回复` : missed ? human(missed.reason) || '上次调用失败' : index === 0 ? '首选' : '备用'
    return [makerOf(route), how].filter(Boolean).join('，')
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    const by = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    if (!by || event.target !== event.currentTarget) return
    event.preventDefault()
    if (event.altKey) { if (routes[index + by]) move(index, by) } else if (routes[index + by]) focusOn(routes[index + by]!)
  }
  const spare = catalog.map((group) => ({ group, models: group.models.filter((model) => !routes.some((route) => route.provider === group.id && route.model === model.id)) })).filter(({ models }) => models.length > 0)
  const adding: MenuList = [...spare.flatMap(({ group, models }) => [{ group: group.name }, ...models.map((model) => ({
    label: model.name || modelWord(model.id), also: `${group.name} ${model.id}`, run: () => change([...latest.current.routes, { provider: group.id, model: model.id }]),
  }))]), ...deep && catalog.length ? ['-' as const, { label: '自定义模型', items: catalog.map(({ id: provider, name }) => ({ label: name, run: () => setUnlisted({ provider, model: '' }) })) }] : []]
  const addUnlisted = (event: FormEvent) => {
    event.preventDefault()
    const model = unlisted?.model.trim()
    if (!unlisted || !model) return
    if (!routes.some((route) => isSame(route, { ...unlisted, model }))) change([...routes, { ...unlisted, model }])
    setUnlisted(null)
  }
  return <div className="spot" data-id={id}><Row id={draft} label={label} hint={hint} wide>
    <div className="lane-of">
      {routes.length === 0 && <p className="quiet-line">{empty}</p>}
      <div className="lane" ref={root} role="list" aria-label={label}>
        {routes.map((route, index) => <div className="route" key={keyOf(route)} data-key={keyOf(route)} role="listitem" tabIndex={0} aria-label={`${nameOf(route)}，第 ${index + 1} 个。按 Alt 和上下方向键调整顺序`} onKeyDown={(event) => onKeyDown(event, index)}>
          <span className="route-no" aria-hidden="true">{index + 1}</span>
          <div><b>{nameOf(route)}</b><Turning text={says(route, index)} live={keyOf(route) in told}/></div>
          <span className="route-how">{effortWord(route.effort)}</span>
          <Dots label={nameOf(route)} items={() => itemsOf(index)}/>
          {deep && <div className="fold route-deep" data-open={measured === keyOf(route) || undefined}><div>{measured === keyOf(route) && <Measures route={route} change={(values) => patch(index, values)}/>}</div></div>}
        </div>)}
      </div>
      {unlisted ? <form className="lane-own" onSubmit={addUnlisted}>
        <Input label={beside(makerOf(unlisted), '模型名称')} placeholder={beside(makerOf(unlisted), '模型名称')} value={unlisted.model} autoFocus onChange={(model) => setUnlisted({ ...unlisted, model })}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setUnlisted(null) } }}/>
        <GlassButton type="submit" disabled={!unlisted.model.trim()}>添加</GlassButton><GlassButton tone="bare" onClick={() => setUnlisted(null)}>取消</GlassButton>
      </form> : adding.length > 0 && <GlassButton icon="plus" className="lane-add" onClick={(event) => menu.open(event.currentTarget, { title: '添加模型', items: adding, search: adding.length > 12 })}>添加模型</GlassButton>}
    </div>
  </Row></div>
}

const TOKENS = 32_000, PATIENCE = 2
/** For experts: how much it may read at once, and how long one waits for it. */
function Measures({ route, change }: { route: Route; change: (values: Partial<Route>) => void }) {
  return <div className="fields">
    <Named label="单次工具输入上限"><Limit label="单次工具输入上限" unit="词元" value={route.toolInputLimit} start={TOKENS} min={9_000} max={2_000_000} step={1_000} change={(toolInputLimit) => change({ toolInputLimit })}/></Named>
    <Named label="长输入超时"><Limit label="长输入超时" unit="分钟" value={route.longInputWaitMs === undefined ? undefined : route.longInputWaitMs / 60_000} start={PATIENCE} min={1} max={5} step={.5}
      change={(minutes) => change({ longInputWaitMs: minutes === undefined ? undefined : Math.round(minutes * 60_000) })}/></Named>
  </div>
}
function Limit({ label, unit, value, start, change, ...bounds }: { label: string; unit: string; value: number | undefined; start: number; min: number; max: number; step: number; change: (value: number | undefined) => void }) {
  return value === undefined ? <GlassButton onClick={() => change(start)}>模型默认</GlassButton>
    : <div className="limit"><Stepper label={label} unit={unit} value={value} onChange={change} {...bounds}/><GlassButton tone="bare" onClick={() => change(undefined)}>恢复默认</GlassButton></div>
}

/** Takes a row by the hand: the others make room as it goes, and it lands with the speed it was let go with. */
function useCarry(root: { readonly current: HTMLElement | null }, carried: { current: boolean }, land: (from: number, to: number) => void) {
  const latest = useRef(land)
  latest.current = land
  useEffect(() => {
    const lane = root.current
    if (!isDomElement(lane)) return undefined
    let held: { readonly row: HTMLElement; readonly rows: HTMLElement[]; readonly from: number; to: number; readonly height: number; y: number } | null = null
    return drag(lane, {
      axis: 'y',
      onStart: (event) => {
        const target = event.target as Element
        const row = target.closest<HTMLElement>('.route'), rows = [...lane.querySelectorAll<HTMLElement>('.route')]
        // a thumb takes it by the number, so that the page can still be scrolled everywhere else
        if (!row || rows.length < 2 || target.closest('button, input') || (event.pointerType !== 'mouse' && !target.closest('.route-no'))) return false
        const from = rows.indexOf(row)
        held = { row, rows, from, to: from, height: row.offsetHeight, y: 0 }
        row.setAttribute('data-lift', '')
        return true
      },
      onMove: (distance) => {
        if (!held) return
        const { row, rows, from, height } = held, top = -from * height, bottom = (rows.length - 1 - from) * height
        held.y = distance < top ? top - rubber(top - distance, GIVE) : distance > bottom ? bottom + rubber(distance - bottom, GIVE) : distance
        row.style.transform = `translateY(${held.y.toFixed(1)}px)`
        const to = Math.min(rows.length - 1, Math.max(0, Math.round(from + held.y / height)))
        if (to === held.to) return
        held.to = to
        rows.forEach((other, i) => {
          const by = i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0
          if (other !== row) other.style.transform = by ? `translateY(${by * height}px)` : ''
        })
      },
      onEnd: (_, velocity) => {
        if (!held) return
        const { row, rows, from, to, height, y } = held
        held = null
        release({
          from: y, to: (to - from) * height, velocity,
          onUpdate: (at) => { row.style.transform = `translateY(${at.toFixed(1)}px)` },
          onRest: () => {
            for (const other of rows) other.style.transition = 'none'
            carried.current = true
            if (to !== from) flushSync(() => latest.current(from, to))
            for (const other of rows) other.style.transform = ''
            row.removeAttribute('data-lift')
            requestAnimationFrame(() => { for (const other of rows) other.style.transition = '' })
          },
        })
      },
    })
  }, [root, carried])
}
