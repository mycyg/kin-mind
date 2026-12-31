/* 日子: this day. Its date and its light, the month around it, what it holds, and under it what comes round by itself. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useApi, useNowTick, type DayTimelineData } from '../../../api.js'
import { pushToast } from '../../store.js'
import { useMenu, type MenuEntry, type MenuItem, type MenuList } from '../../ui/Menu.js'
import { Fence } from '../../ui/Fence.js'
import { isReducedMotion } from '../../ui/motion.js'
import { beside, cycleAct, cycleName, cycleRing, human, isPeriod, sayDate, sayHour } from '../../words.js'
import { asLgAppearance, type CycleTracker } from '../lg-fetch.js'
import type { AlmanacViewProps } from '../types.js'
import { Agenda, type AgendaDo, type Trace } from './days/Agenda.js'
import { CycleCard } from './days/CycleCard.js'
import { overlayOf } from './days/cycles.js'
import { strike } from './days/struck.js'
import { clock, dayAt, hourNow, monthOf, shiftDay, type Day } from './days/dates.js'
import { DayHead, DaySky } from './days/DayHead.js'
import { DayLight, DRAFT } from './days/DayLight.js'
import { draftOf, earlyMenu, earlyWords, Editor, freshDraft, nameOf as personOf, type Draft } from './days/Editor.js'
import { kindOf, removalOf, SHELVES, standsOn, tidesOf, type Entry, type Kind } from './days/entries.js'
import { HerHands, useHers, Wishes } from './days/HerHands.js'
import { Month } from './days/Month.js'
import { NewCycle } from './days/NewCycle.js'
import { useSpot } from './days/place.js'
import { useRoom } from './days/passing.js'
import { usePostponed } from './days/postponed.js'
import { Routines } from './days/Routines.js'
import { OWNER, useCalendar } from './days/useCalendar.js'
import { useDeeds } from './days/useDeeds.js'
import { useRibbons } from './days/useRibbons.js'
import { yearMenu } from './days/year.js'
import type { Shelf } from './PagesTab.js'

export type DaysProps = AlmanacViewProps & {
  /** Missing: today, also after midnight. */
  readonly day?: Day
  readonly pick: (day: Day | undefined) => void
  readonly openShelf: (shelf: Shelf) => void
  /** One stands in this room just now. */
  readonly open: boolean
}

/** One of the families of the month, or the days of one thing. */
type Pointed = Entry['family'] | { readonly on: (day: Day) => boolean } | null

/** A new thing stands at an hour that is still free. */
const FREE_FROM = 9
const LATEST = 22

export function DaysTab({ ambient, appearance, paneRef, day: picked, pick, openShelf, open, onHourOverride, onNavigate, onOpenDialogue }: DaysProps) {
  const now = useNowTick(open, 30_000)
  const spot = useSpot(ambient, appearance, now)
  const { tz } = spot
  const today = dayAt(now, tz)
  const day = picked ?? today
  const hour = hourNow(now, tz)

  const [month, setMonth] = useState(() => monthOf(day))
  const [way, setWay] = useState(0)
  const calendar = useCalendar(month, monthOf(day), tz, open)
  const postponed = usePostponed(calendar, open)
  const { entries, cycles, recipients, change, add } = calendar
  // where the place outside comes back to: now, or the hour somebody wants to keep
  const kept = asLgAppearance(appearance)?.livingGlass?.holdHour ?? null
  const menu = useMenu()

  const root = useRef<HTMLDivElement | null>(null)
  const deeds = useDeeds({ root, calendar, postponed, day, today, hour, tz })
  const { nameOf, edit, nextDayOf } = deeds
  const hers = useHers(open)
  const timeline = useApi<DayTimelineData>('api/kin/day-timeline?date=' + day, open ? 60_000 : undefined).data

  const [draft, setDraft] = useState<Draft | null>(null)
  /** The words in the open line, which the line itself keeps while it is being written. */
  const typed = useRef('')
  /** Something new, or something of yours that has been changed: that is not thrown away. */
  const isWritten = (one: Draft): boolean => !one.entry || typed.current !== one.entry.item.title || one.hour !== one.entry.hour || one.early !== (one.entry.item.remindBeforeMinutes ?? 0)
  const [moving, setMoving] = useState<{ readonly key: string; readonly hour: number } | null>(null)
  const [lit, setLit] = useState<string | null>(null)
  const [pointed, setPointed] = useState<Pointed>(null)
  const [noted, setNoted] = useState<readonly string[]>([])
  /** Answered in the plan of the day: the answer stands where the question was. */
  const [answered, setAnswered] = useState<ReadonlyMap<string, number | null>>(new Map())
  const [beginning, setBegun] = useState<'period' | 'other' | null>(null)
  const makeRoom = useRoom(root, '.days-more > * > *', beginning)
  const setBeginning = (what: typeof beginning): void => {
    makeRoom()
    setBegun(what)
  }
  const onDraft = useCallback((next: Partial<Draft>) => setDraft((one) => one && { ...one, ...next }), [])

  const go = useCallback((next: Day): void => {
    const step = Math.sign(Date.parse(next) - Date.parse(day))
    setMonth(monthOf(next))
    if (step === 0) return
    setWay(step)
    setDraft((one) => (one && (one.kind === 'mark' || isWritten(one)) ? { ...one, title: typed.current, day: one.kind === 'mark' ? one.day : next } : null))
    setMoving(null)
    seen.current = next
    pick(next === today ? undefined : next)
  }, [day, today, pick])
  // sent here from somewhere else, or midnight went by
  const seen = useRef(day)
  useEffect(() => {
    if (seen.current === day) return
    seen.current = day
    setMonth(monthOf(day))
    setDraft((one) => (one && isWritten(one) ? { ...one, title: typed.current, day } : null))
  }, [day])

  const onDay = useMemo(() => {
    const all = entries.filter((entry) => standsOn(entry, day))
    // a round is told once: the reminder with its hour says the same as the line for the whole day
    const told = new Set(all.filter((entry) => entry.hour !== null).map((entry) => entry.item.cycleId))
    return all.filter((entry) => entry.hour !== null || entry.item.cycleId === undefined || !told.has(entry.item.cycleId))
  }, [entries, day])
  const byKey = (key: string): Entry | undefined => entries.find((entry) => entry.key === key)
  const talk = (about: string): void => onOpenDialogue({ seedText: `想和你聊聊「${about}」` })

  /* what can be done with a thing */

  const rewrite = (entry: Entry): void => {
    const kind = kindOf(entry.item)
    if (kind) setDraft(draftOf(entry, kind, OWNER))
  }

  const openEntry = (entry: Entry): void => {
    const shelf = SHELVES[entry.item.kind]
    if (shelf) openShelf(shelf)
    else if (entry.item.kind === 'work') onNavigate('studio', { taskId: /^work:(.+)$/.exec(entry.item.id)?.[1] })
    else rewrite(entry)
  }
  const early = (entry: Entry): MenuItem => ({ icon: 'bell', label: '提前提醒', end: entry.item.remindBeforeMinutes ? earlyWords(entry.item.remindBeforeMinutes).replace('提前 ', '') : undefined, items: earlyMenu(entry.item.remindBeforeMinutes ?? 0, (minutes) => void edit(entry, { early: minutes })) })
  const menuOf = (entry: Entry): MenuList => {
    const { item, family } = entry
    const ask: MenuItem = { icon: 'presence', label: '问问 Kin', run: () => talk(nameOf(entry)) }
    if (family === 'cycle') {
      const answer = answerOf(entry)
      return [answer && { icon: 'check', label: answer.label, run: answer.run }, { icon: 'refresh', label: '看看这一轮', run: () => show('.cycle-box') }, ask]
    }
    if (SHELVES[item.kind]) return [{ icon: 'diary', label: '读一读', run: () => openEntry(entry) }, ask]
    if (item.kind === 'work') return [{ icon: 'studio', label: '去工作室看看', run: () => openEntry(entry) }, ask]
    if (family === 'routine') return [{ icon: 'refresh', label: '查看例行事项', run: () => show('.routines') }, ask]
    const kind = kindOf(item)
    const next = nextDayOf(entry)
    return [
      item.daily ? { icon: 'check', label: entry.done ? '还没做完' : '做完了', run: () => deeds.toggle(entry) } : null,
      (kind === 'daily' || kind === 'reminder') && !entry.done && { icon: 'tomorrow', label: next === today ? '移至今天' : next === shiftDay(today, 1) ? '移至明天' : '顺延一天', run: () => void deeds.putOff(entry) },
      kind !== null && !entry.done && (entry.hour !== null || kind === 'mark') && early(entry),
      kind !== null && { icon: 'pencil', label: '编辑', run: () => rewrite(entry) },
      ask,
      '-',
      removalOf(item) && { icon: 'trash', label: '移除', danger: true, run: () => void deeds.remove(entry) },
    ]
  }

  /* 生理期 */

  const note = (cycle: CycleTracker, from: Day): void => {
    setNoted((all) => [...all.filter((id) => id !== cycle.id), cycle.id])
    postponed.put(`cycle-${cycle.id}`, { kind: 'cycle', action: 'log', id: cycle.id, date: from }, overlayOf(cycle, from, entries), () => setNoted((all) => all.filter((id) => id !== cycle.id)))
  }
  /** While it is here another day is the right one for this time, not one more time. */
  const instead = useRef(new Map<string, Day>())
  const noteDay = (cycle: CycleTracker, from: Day): void => {
    const last = cycle.history.at(-1)
    if (last !== undefined && last !== from && cycleRing(cycle, today, { tz: 'UTC' }).here) {
      instead.current.set(cycle.id, last)
      strike(cycle.id, last)
    }
    strike(cycle.id, from, false)
    note(cycle, from)
  }
  const takeBack = (cycle: CycleTracker): void => {
    if (!postponed.take(`cycle-${cycle.id}`)) return
    setNoted((all) => all.filter((id) => id !== cycle.id))
    const last = instead.current.get(cycle.id)
    if (last !== undefined) strike(cycle.id, last, false)
    instead.current.delete(cycle.id)
  }
  const strikeOut = (cycle: CycleTracker, on: Day): void => {
    const undoUntil = strike(cycle.id, on)
    pushToast({ undoUntil, message: '已删除', action: { label: '撤销', run: () => strike(cycle.id, on, false) } })
  }
  const cycleOf = (entry: Entry): CycleTracker | undefined => cycles.find((cycle) => cycle.id === entry.item.cycleId)
  const answerOf = (entry: Entry): { readonly label: string; readonly run: () => void } | null => {
    const cycle = entry.family === 'cycle' && day === today ? cycleOf(entry) : undefined
    if (!cycle || cycleRing(cycle, today, { tz: 'UTC' }).here) return null
    const run = (): void => {
      setAnswered((all) => new Map(all).set(cycle.id, entry.hour))
      noteDay(cycle, today)
    }
    return { label: isPeriod(cycle) ? '来了' : cycleAct(cycle), run }
  }
  const answers = cycles.filter(({ id }) => noted.includes(id) && answered.has(id)).map((cycle): Trace => ({ key: `answer-${cycle.id}`, day: today, hour: answered.get(cycle.id) ?? null, words: `${cycleName(cycle)}已保存`, undo: () => takeBack(cycle) }))
  const show = (what: string, block: ScrollLogicalPosition = 'center'): void => root.current?.querySelector(what)?.scrollIntoView({ block, behavior: isReducedMotion() ? 'auto' : 'smooth' })

  /* something new */

  const freeHour = (on: Day): number => {
    const busy = entries.filter((entry) => entry.day === on).map((entry) => entry.hour)
    let free = on === today ? Math.ceil(hour + 0.6) : FREE_FROM
    while (free < LATEST && busy.some((one) => one !== null && Math.abs(one - free) < 0.4)) free++
    return Math.min(free, LATEST + 1)
  }
  const begin = (kind: Kind, on: Day, at?: number): void => {
    if (on !== day) go(on)
    // a thing to do has no hour until it is given one
    setDraft(freshDraft(kind, on, at ?? (kind === 'daily' ? null : freeHour(on)), OWNER))
  }
  // nobody can be reminded of what is over
  const isAhead = (on: Day, at: number): boolean => on > today || (on === today && at > hour)
  const beginMenu = (on: Day, at?: number): MenuEntry[] => [
    ...(isAhead(on, at ?? 24) ? [{ icon: 'bell', label: '提醒', run: () => begin('reminder', on, at) } as const] : []),
    { icon: 'check', label: '待办事项', run: () => begin('daily', on, at) },
    { icon: 'ribbon', label: '多日日程', run: () => begin('mark', on, at) },
  ]
  /** Until there is one, 生理期 stands with everything else that can be added. */
  const beginPeriod: MenuItem | false = !cycles.some(isPeriod) && { icon: 'drop', label: '生理期', run: () => {
    setBeginning('period')
    setTimeout(() => show('.cycle-new'), 60)
  } }
  const openAdd = (source: HTMLElement, at?: number): Promise<void> => new Promise((resolve) => {
    const shown = menu.open(source, { title: at === undefined ? '添加' : `添在 ${clock(at)}`, items: [...beginMenu(day, at), ...(at === undefined && beginPeriod ? ['-' as const, beginPeriod] : [])], align: 'end', width: 230, onClose: resolve })
    if (shown === null) resolve()
  })
  /** An open line is closed, and whoever works with keys stands where it was. */
  const close = (): void => {
    const line = draft?.entry ? `.day-card [data-key="${CSS.escape(draft.entry.key)}"] .own` : '.day-add'
    setDraft(null)
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) root.current?.querySelector<HTMLElement>(line)?.focus({ preventScroll: true })
    })
  }
  const keep = async (title: string): Promise<void> => {
    if (!draft) return
    const { kind, entry, day: on, hour: at, last, early: ahead, who } = draft
    close()
    if (entry) {
      const was = draftOf(entry, kind, OWNER)
      const kept = await edit(entry, {
        title, day: on, hour: at, last: kind === 'daily' || last === was.last ? undefined : last,
        early: ahead === was.early ? undefined : ahead, recipient: who[0] === was.who[0] ? undefined : who[0],
      })
      if (!kept) setDraft({ ...draft, title })
      return
    }
    if (on !== day && kind !== 'mark') go(on)
    const kept = await Promise.all(who.map((recipient) => add({ kind, title, day: on, hour: at, last, early: ahead, recipient })))
    const missed = who.filter((_, index) => !kept[index])
    if (missed.length > 0) setDraft({ ...draft, title, who: missed })
  }

  /* what the month shows */

  const { stretches, stretch, press } = useRibbons({ entries, draft, onDraft, edit, onDay: go })
  const tides = useMemo(() => tidesOf(cycles, isPeriod, today), [cycles, today])
  // the days of whatever one points at light up in the month, as long as there are any
  const lights = useMemo((): ((day: Day) => boolean) | null => {
    if (pointed === null || typeof pointed === 'object') return pointed && pointed.on
    if (pointed === 'cycle') return tides.length > 0 ? (one) => tides.some(({ from, last }) => from <= one && one <= last) : null
    return (one) => entries.some((entry) => entry.family === pointed && standsOn(entry, one))
  }, [pointed, entries, tides])
  const lightDays = useCallback((on: ((day: Day) => boolean) | null) => setPointed(on && { on }), [])

  /* her word */

  const word = useMemo(() => {
    if (timeline?.date !== day || day > today) return ''
    const then = timeline.snapshots.filter(({ localHour }) => day < today || localHour <= hour).at(-1)
    return human(then?.undertone)
  }, [timeline, day, today, hour])

  const act: AgendaDo = {
    point: setLit,
    toggle: deeds.toggle,
    open: openEntry,
    menuOf,
    draft: onDraft,
  }
  const editor = draft ? (
    <Editor
      key={draft.entry?.key ?? DRAFT}
      typed={typed}
      draft={draft}
      late={draft.kind === 'reminder' && !isAhead(draft.day, draft.hour ?? 9)}
      day={day}
      today={today}
      owner={OWNER}
      recipients={recipients}
      kinRef={paneRef}
      onChange={onDraft}
      onKeep={(title) => void keep(title)}
      onClose={close}
    />
  ) : null
  const guess = draft && draft.kind !== 'mark' && draft.hour !== null ? { hour: draft.hour, title: draft.title } : null
  const beginRound: MenuList = [
    beginPeriod,
    { icon: 'clock', label: '周期事项', run: () => setBeginning('other') },
  ]

  return (
    <div ref={root} className="almanac-days">
      <section className="this-day" data-nowhere={spot.known ? undefined : ''} aria-label={sayDate(day, { tz: 'UTC', weekday: true })}>
        <DayHead day={day} today={today} way={way} onAdd={(source) => void openAdd(source)} />
        <Fence says={null} of={day}>
        <DayLight
          day={day}
          today={today}
          now={now}
          spot={spot}
          entries={draft?.entry ? onDay.filter((entry) => entry.key !== draft.entry?.key) : onDay}
          cycles={cycles}
          draft={guess}
          timeline={timeline}
          lit={lit}
          onLit={setLit}
          onHour={(at) => onHourOverride?.(at ?? kept)}
          onMoving={(key, at) => (key === DRAFT ? onDraft({ hour: at }) : setMoving({ key, hour: at }))}
          onMove={async (key, at) => {
            if (key === DRAFT) {
              onDraft({ hour: at })
              return
            }
            const entry = byKey(key)
            const kept = entry ? await edit(entry, { hour: at }) : false
            setMoving(null)
            if (!entry || !kept) throw new Error('not kept')
            const back = { hour: entry.hour, until: entry.item.until }
            pushToast({ message: `改到 ${sayHour(at)} 了`, tone: 'ok', action: { label: '撤销', run: () => void edit({ ...entry, hour: at }, back) } })
          }}
          onOpen={(key) => show(`.day-card [data-key="${CSS.escape(key)}"]`, 'nearest')}
          onMenu={(key, source) => {
            const entry = byKey(key)
            if (entry) menu.open(source, { title: nameOf(entry), items: menuOf(entry) })
          }}
          onAdd={(at, source) => openAdd(source, at)}
        />
        </Fence>
        <DaySky day={day} today={today} way={way} spot={spot} onWhere={() => onNavigate('settings', { section: 'place' })} />
      </section>
      <Fence says={null} of={month}>
      <Month
        day={day}
        today={today}
        tz={tz}
        month={month}
        onMonth={setMonth}
        onPick={press}
        entries={entries}
        stretches={stretches}
        tides={tides}
        lights={lights}
        onLights={setPointed}
        onStretch={stretch}
        menuOf={(one) => [...beginMenu(one), '-', { icon: 'presence', label: '问问 Kin 这一天', run: () => talk(sayDate(one, { tz: 'UTC', weekday: true })) }]}
        onYear={(source) => menu.open(source, { title: '去哪个月', value: String(month), items: yearMenu(month, spot, setMonth), width: 312, pairs: true })}
      >
        {draft?.kind === 'mark' ? <div className="draft-days">{editor}</div> : null}
      </Month>
      </Fence>
      <Fence of={day}>
      <Agenda
        day={day}
        today={today}
        way={way}
        hour={hour}
        tz={tz}
        entries={onDay}
        cycles={cycles}
        whoseOf={({ item }) => (kindOf(item) && item.recipient && item.recipient !== OWNER ? beside('给', personOf(item.recipient, recipients, OWNER)) : '')}
        traces={[...deeds.traces, ...answers].filter((one) => one.day === day)}
        draft={draft}
        editor={editor}
        moving={moving}
        lit={lit}
        knows={calendar.knows(day)}
        failed={calendar.failed}
        partial={calendar.partial}
        onAgain={calendar.reload}
        word={word}
        act={act}
        answerOf={answerOf}
      />
      </Fence>
      <div className="days-more">
        <div className="days-column">
          <Fence says={null}>
            <Routines calendar={calendar} postponed={postponed} owner={OWNER} now={now} tz={tz} today={today} begin={beginRound} onLights={lightDays} onTalk={talk} />
          </Fence>
          <Fence says={null}>
            <HerHands hers={hers} someday={calendar.someday} now={now} tz={tz} onTalk={talk} onDay={go} />
          </Fence>
        </div>
        <div className="days-column">
          {beginning ? (
            <NewCycle
              key={beginning}
              period={beginning === 'period'}
              today={today}
              owner={OWNER}
              kinRef={paneRef}
              onClose={() => setBeginning(null)}
              onKeep={(request) => change(request)}
            />
          ) : null}
          {cycles.map((cycle) => (
            <Fence key={cycle.id} says={null} of={cycle}>
            <CycleCard
              cycle={cycle}
              today={today}
              owner={OWNER}
              recipients={recipients}
              kinRef={paneRef}
              noted={noted.includes(cycle.id)}
              onNote={noteDay}
              onStrike={strikeOut}
              onTakeBack={takeBack}
              onChange={(one, fields) => void change({ kind: 'cycle', action: 'update', id: one.id, ...fields })}
              onDelete={(one) => void change({ kind: 'cycle', action: 'delete', id: one.id }, { cycles: { [one.id]: 'gone' } }).then((kept) => kept && pushToast(`${cycleName(one)}已删除`))}
              onLights={(on) => setPointed(on && isPeriod(cycle) ? 'cycle' : null)}
              onAsk={(asked) => setPointed(asked === null ? null : { on: (one) => one === asked })}
            />
            </Fence>
          ))}
          <Fence says={null}>
            <Wishes hers={hers} here={open} onTalk={talk} />
          </Fence>
        </div>
      </div>
    </div>
  )
}
