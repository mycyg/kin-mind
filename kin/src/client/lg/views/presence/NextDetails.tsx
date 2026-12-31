/* Everything ahead, from the next hour to what she only wishes for, on one line of time. */
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { Concern, Home, Wish, Work } from '../../../api.js'
import { GlassButton } from '../../ui/Controls.js'
import { useHeld, More } from '../../ui/Menu.js'
import type { MenuList } from '../../ui/Menu.js'
import { leave } from '../../ui/motion.js'
import { Again, Waiting } from '../../ui/Quiet.js'
import { useFlip } from '../../ui/useFlip.js'
import { human, needsYou, planSays, sayDay, sayIn, sayTime, taskName, taskSays, wishName, wishSays } from '../../words.js'
import { Clauses } from '../../ui/Phrases.js'
import { Title } from './Title.js'
import type { PlaceClock } from './clock.js'
import type { Plan } from './day.js'

/** More than this is a calendar, and that has its own page. */
const MANY = 6

export interface NextDetailsProps {
  readonly plans: readonly Plan[] | undefined
  readonly next: Plan | null | undefined
  readonly home: Home | undefined
  readonly wishes: readonly Wish[]
  readonly concerns: readonly Concern[]
  readonly tasks: readonly Work[]
  readonly clock: PlaceClock
  readonly failed: boolean
  readonly onRetry: () => void
  readonly onDone: (plan: Plan) => void
  readonly onLetGo: (wish: Wish) => void
  readonly onTalk: (about: string) => void
  readonly onDays: () => void
  readonly onTask: (id: string) => void
}

export function NextDetails(props: NextDetailsProps) {
  const { plans, next, home, wishes, concerns, tasks, clock, failed, onRetry, onDone, onLetGo, onTalk, onDays, onTask } = props
  const { now, tz } = clock
  const root = useRef<HTMLDivElement>(null)
  const [going, setGoing] = useState<ReadonlySet<string>>(new Set())
  useFlip(root, '[data-key]')

  /** It leaves to the right, and only then the others close up. */
  const send = async (key: string, then: () => void): Promise<void> => {
    if (going.has(key)) return
    setGoing(new Set([...going, key]))
    const row = root.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
    const others = [...(root.current?.querySelectorAll<HTMLElement>('.pres-row button') ?? [])].filter((button) => !row?.contains(button))
    const neighbour = others.find((button) => row && row.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING) ?? others.at(-1)
    if (row) await leave(row, { to: 'right', distance: 30 })
    then()
    // once the row is gone, whoever goes through the list with the keyboard stands on the next one
    setTimeout(() => {
      if (document.activeElement === document.body) neighbour?.focus({ preventScroll: true })
    }, 60)
    setGoing((before) => new Set([...before].filter((other) => other !== key)))
  }

  const planMenu = (plan: Plan): MenuList => [
    plan.item.kind === 'daily' && { label: '做完了', icon: 'check', run: () => void send(plan.key, () => onDone(plan)) },
    { label: '和她聊聊', icon: 'presence', run: () => onTalk(plan.name) },
    '-',
    { label: '翻到那一天', icon: 'almanac', run: onDays },
  ]
  const wishMenu = (wish: Wish): MenuList => [
    { label: '和她聊聊', icon: 'presence', run: () => onTalk(wishName(wish)) },
    '-',
    { label: '先放下', icon: 'away', run: () => void send(wish.id, () => onLetGo(wish)) },
  ]
  const menuOf = (key: string | undefined): MenuList => {
    const plan = plans?.find((one) => one.key === key)
    const wish = wishes.find((one) => one.id === key)
    return plan ? planMenu(plan) : wish ? wishMenu(wish) : []
  }
  useHeld(root, '.pres-row', (row) => menuOf(row.dataset.key))

  const rest = (plans ?? []).filter((plan) => plan !== next)
  const today = rest.filter((plan) => plan.days <= 0)
  const later = rest.filter((plan) => plan.days > 0).slice(0, MANY)
  const row = (plan: Plan): ReactNode => (
    <Row
      key={plan.key}
      id={plan.key}
      time={plan.days <= 0 ? sayTime(plan.item.at, { tz }) : sayDay(plan.item.at, now, { tz })}
      then={plan.days > 0 ? sayTime(plan.item.at, { tz }) : ''}
      name={plan.name}
      says={plan.says}
      menu={() => planMenu(plan)}
      onTick={plan.item.kind === 'daily' ? () => void send(plan.key, () => onDone(plan)) : undefined}
      ticked={going.has(plan.key)}
    />
  )
  const making = (home?.plans ?? []).filter((plan) => plan.status === 'active')
  return (
    <div ref={root}>
      <header>
        {next === null ? null : <p className="micro">{next ? sayIn(next.wholeDay ? next.item.at : next.at, now, { tz }) : '接下来'}</p>}
        {next ? (
          <>
            <Title text={next.name} />
            <p className="pres-sub">{next.says ? `${next.when}，${next.says}` : next.when}</p>
            <div className="pres-acts">
              <GlassButton tone="solid" onClick={() => onTalk(next.name)}>
                和她聊聊这个
              </GlassButton>
              {next.item.kind === 'daily' ? (
                <GlassButton icon="check" onClick={() => onDone(next)}>
                  做完了
                </GlassButton>
              ) : null}
            </div>
          </>
        ) : next === null ? (
          <Title text="接下来没有安排" />
        ) : failed ? (
          <Again onClick={onRetry} />
        ) : (
          <Waiting lines={4} />
        )}
      </header>
      <Part name={next && next.days <= 0 ? '今天还有' : '今天'}>{today.map(row)}</Part>
      <Part name="之后">{later.map(row)}</Part>
      <Part name="心愿">
        {wishes.map((wish) => (
          <Row key={wish.id} id={wish.id} name={wishName(wish)} says={wishSays(wish)} menu={() => wishMenu(wish)} />
        ))}
      </Part>
      <Part name="挂心的事">
        {concerns.map((concern) => (
          <Row key={concern.id} id={concern.id} name={human(concern.content || concern.topic)} menu={() => [{ label: '和她聊聊', icon: 'presence', run: () => onTalk(human(concern.topic || concern.content)) }]} />
        ))}
      </Part>
      <Part name="她的打算">
        {making.map((plan) => (
          <Row key={plan.id} id={plan.id} name={human(plan.title || plan.goal)} says={planSays(plan, now, { tz })} />
        ))}
      </Part>
      <Part name="工作室里">
        {tasks.map((task) => (
          <Row key={task.id} id={task.id} name={taskName(task)} says={taskSays(task)} warm={needsYou(task)} onOpen={() => onTask(task.id)} />
        ))}
      </Part>
      <div className="pres-foot">
        <GlassButton tone="bare" onClick={onDays}>
          打开日历册
        </GlassButton>
      </div>
    </div>
  )
}

function Part({ name, children }: { readonly name: string; readonly children: readonly ReactNode[] }) {
  if (children.length === 0) return null
  return (
    <section>
      <h3 className="pres-h">{name}</h3>
      <ul className="pres-rows">{children}</ul>
    </section>
  )
}

interface RowProps {
  readonly id: string
  /** 18:30, or the day. */
  readonly time?: string | undefined
  readonly then?: string | undefined
  readonly name: string
  readonly says?: string | undefined
  /** It waits for you. */
  readonly warm?: boolean | undefined
  readonly menu?: (() => MenuList) | undefined
  readonly onOpen?: (() => void) | undefined
  readonly onTick?: (() => void) | undefined
  readonly ticked?: boolean | undefined
}

function Row({ id, time, then, name, says, warm = false, menu, onOpen, onTick, ticked = false }: RowProps) {
  if (!name) return null
  const words = (
    <>
      <Clauses text={name} />
      {says ? <small>{says}</small> : null}
    </>
  )
  return (
    <li className="pres-row" data-key={id} data-timed={time === undefined ? undefined : ''} data-ticked={ticked ? '' : undefined}>
      {time === undefined ? null : (
        <span className="pres-time">
          {time}
          {then ? <small>{then}</small> : null}
        </span>
      )}
      {onTick ? <button type="button" className="pres-dot" aria-label={`${name}，做完了`} aria-pressed={ticked} onClick={onTick} /> : <i className="pres-dot" data-warm={warm ? '' : undefined} aria-hidden="true" />}
      {onOpen ? (
        <button type="button" className="pres-words" onClick={onOpen}>
          {words}
        </button>
      ) : (
        <span className="pres-words">{words}</span>
      )}
      {menu ? <More label={name} items={menu} /> : null}
    </li>
  )
}
