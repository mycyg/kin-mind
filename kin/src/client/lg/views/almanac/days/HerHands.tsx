/* 她的任务 and 心愿: quieter than the day itself, and only there when there is something. */
import { useMemo, useRef, useState } from 'react'
import { invalidateApi, useApi } from '../../../../api.js'
import { pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { More, useHeld, type MenuList } from '../../../ui/Menu.js'
import { leave } from '../../../ui/motion.js'
import { Fold } from '../../../ui/Quiet.js'
import { human, itemName, itemSays, known, outingSays, planSays, sayError, wishName, wishSays, WORDS } from '../../../words.js'
import { activeWish, archiveDesires, type CalendarItem, type ExploreData, type Home, type OutingData, type Plan, type Wish } from '../../lg-fetch.js'
import type { Day } from './dates.js'
import { dayOf } from './dates.js'
import { useLater } from './later.js'
import { useGrowing, useList } from './passing.js'

const EVERY_MINUTE = 60_000
const OVER = new Set(['done', 'completed', 'abandoned', 'cancelled'])

/** What is on her mind, read once for both. In a room nobody is in, it is not read again. */
export function useHers(here: boolean) {
  const every = here ? EVERY_MINUTE : undefined
  const home = useApi<Home>('api/kin/home', every)
  const explore = useApi<ExploreData>('api/kin/explore', every)
  const outing = useApi<OutingData>('api/kin/outing', every)
  return {
    home: home.data,
    explore: explore.data,
    outing: outing.data,
    again: async (): Promise<void> => {
      for (const key of ['home', 'explore', 'calendar']) invalidateApi('api/kin/' + key)
      await Promise.all([home.reload(), explore.reload()])
    },
  }
}
type Hers = ReturnType<typeof useHers>

/** Something of hers, by its name, to talk about. */
type Talk = (about: string) => void

const unique = <T extends { readonly id: string }>(all: readonly T[]): T[] => [...new Map(all.map((one) => [one.id, one])).values()]

interface Hand {
  readonly key: string
  readonly name: string
  readonly says: string
  readonly steps: readonly { readonly id: string; readonly name: string; readonly done: boolean }[]
  /** The day on which it goes on. */
  readonly next: Day | null
}

const handOf = (plan: Plan, now: number, tz: string): Hand => {
  const steps = plan.steps ?? []
  const next = steps.find((step) => !OVER.has(step.state) && step.not_before)?.not_before
  return {
    key: plan.id,
    name: human(plan.title) || human(plan.goal),
    says: planSays(plan, now, { tz }),
    steps: steps.flatMap((step) => (human(step.goal) ? [{ id: step.id, name: human(step.goal), done: OVER.has(step.state) }] : [])),
    next: next ? dayOf(next, tz) : null,
  }
}

export function HerHands({ hers: { home, explore, outing }, someday, now, tz, onTalk, onDay }: { readonly hers: Hers; readonly someday: readonly CalendarItem[]; readonly now: number; readonly tz: string; readonly onTalk: Talk; readonly onDay: (day: Day) => void }) {
  const out = outingSays(outing)
  const hands = useMemo((): Hand[] => [
    ...unique([...(explore?.plans ?? []), ...(home?.plans ?? [])]).filter((plan) => !OVER.has(plan.status)).map((plan) => handOf(plan, now, tz)),
    ...someday.filter((item) => item.kind === 'promise').map((item): Hand => ({ key: item.id, name: itemName(item), says: itemSays(item) || (known(item.kind, WORDS.calendar) ?? ''), steps: [], next: null })),
  ], [explore, home, someday, now, tz])
  const list = useRef<HTMLUListElement | null>(null)
  const menuOf = ({ name, next }: Hand): MenuList => [
    next !== null && { icon: 'almanac', label: '去那一天', run: () => onDay(next) },
    { icon: 'presence', label: '问问 Kin', run: () => onTalk(name) },
  ]
  const handAt = (row: HTMLElement): Hand | undefined => hands.find(({ key }) => key === row.dataset.key)
  useHeld(list, 'li[data-key]', (row) => {
    const hand = handAt(row)
    return hand ? menuOf(hand) : []
  }, (row) => handAt(row)?.name)
  if (!out && hands.length === 0) return null
  return (
    <section className="plane box her-hands" aria-label="她的任务">
      <h2 className="h2">她的任务</h2>
      {out ? <p className="soft">{out}</p> : null}
      <ul ref={list} className="rows">
        {hands.map((hand) => (
          <li key={hand.key} data-key={hand.key} className={hand.steps.length > 1 ? 'plan-row' : undefined}>
            {hand.steps.length > 1 ? (
              <Fold label={<>{hand.name}<small>{hand.says}</small></>}>
                <ol className="plan-steps">
                  {hand.steps.map((step) => (
                    <li key={step.id} data-done={step.done ? '' : undefined}>
                      {step.name}
                    </li>
                  ))}
                </ol>
              </Fold>
            ) : (
              <div className="grow">
                {hand.name}
                <small>{hand.says}</small>
              </div>
            )}
            <More className="dots" label={`「${hand.name}」能做什么`} title={hand.name} items={() => menuOf(hand)} width={190} />
          </li>
        ))}
      </ul>
    </section>
  )
}

/** `here`: one still stands on this page. */
export function Wishes({ hers: { home, explore, again }, here, onTalk }: { readonly hers: Hers; readonly here: boolean; readonly onTalk: Talk }) {
  const wishes = useMemo(() => unique([...(explore?.wishes ?? []), ...(home?.state.desires ?? [])]).filter(activeWish), [explore, home])
  const [away, setAway] = useState<readonly string[]>([])
  const [echo, setEcho] = useState<Wish | null>(null)
  const root = useRef<HTMLElement | null>(null)
  const list = useRef<HTMLUListElement | null>(null)
  const later = useLater(here)
  useGrowing(root)
  useList(list)

  const send = async (wish: Wish): Promise<void> => {
    setEcho((one) => (one?.id === wish.id ? null : one))
    try {
      const { state } = await archiveDesires({ id: wish.id })
      if (state === 'deferred') pushToast({ message: WORDS.wishMove.deferred, tone: 'info' })
      await again()
    } catch (problem) {
      const words = sayError(problem, 'save')
      if (words) pushToast({ message: words, tone: 'warn' })
    }
    setAway((now) => now.filter((id) => id !== wish.id))
  }
  const letGo = async (wish: Wish): Promise<void> => {
    const row = list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(wish.id)}"]`)
    if (row) await leave(row, { to: 'right', distance: 30 })
    setAway((now) => [...now, wish.id])
    setEcho(wish)
    later.put(wish.id, () => void send(wish))
  }
  const menuOf = (wish: Wish): MenuList => [
    { icon: 'presence', label: '问问 Kin', run: () => onTalk(wishName(wish)) },
    '-',
    { icon: 'leaf', label: '放下这个', danger: true, run: () => void letGo(wish) },
  ]
  const shown = wishes.filter(({ id }) => !away.includes(id))
  const wishOf = (row: HTMLElement): Wish | undefined => shown.find(({ id }) => id === row.dataset.key)
  useHeld(list, 'li[data-key]', (row) => {
    const wish = wishOf(row)
    return wish ? menuOf(wish) : []
  }, (row) => {
    const wish = wishOf(row)
    return wish && wishName(wish)
  })
  if (shown.length === 0 && echo === null) return null
  return (
    <section ref={root} className="plane box wishes" aria-label="心愿">
      <h2 className="h2">心愿</h2>
      <ul ref={list} className="rows">
        {shown.map((wish) => (
          <li key={wish.id} data-key={wish.id}>
            <div className="grow">
              {wishName(wish)}
              <small>{wishSays(wish)}</small>
            </div>
            <More className="dots" label={`「${wishName(wish)}」能做什么`} title={wishName(wish)} items={() => menuOf(wish)} width={190} />
          </li>
        ))}
        {echo ? (
          <li key="echo" data-key="echo" className="box-echo" role="status">
            放下了一个心愿
            <GlassButton tone="bare" onClick={() => {
              if (!later.take(echo.id)) return
              setAway((now) => now.filter((id) => id !== echo.id))
              setEcho(null)
            }}>
              撤销
            </GlassButton>
          </li>
        ) : null}
      </ul>
    </section>
  )
}
