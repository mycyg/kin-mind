/* What the day holds: a line in time. The hour, a point, the thing, and at most one line that is of use. */
import { useLayoutEffect, useMemo, useRef } from 'react'
import type { ReactNode } from 'react'
import { BeadFace } from '../../../art/index.js'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { More, useHeld, type MenuList } from '../../../ui/Menu.js'
import { isDomElement, stagger } from '../../../ui/motion.js'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { howMany, itemName, itemSays, sayRange } from '../../../words.js'
import type { CycleTracker } from '../../lg-fetch.js'
import { clock, daysBetween, type Day } from './dates.js'
import { Digits } from './Digits.js'
import type { Draft } from './Editor.js'
import { DraftHour } from './Editor.js'
import { kindOf, SHELVES, type Entry } from './entries.js'
import { useGrowing, useList, usePassing } from './passing.js'

/** What stands for a while where something was, so that one can have it back. */
export interface Trace {
  readonly key: string
  readonly day: Day
  readonly hour: number | null
  readonly words: string
  /** Missing where it cannot be had back. */
  readonly undo?: (() => void) | undefined
}

export interface AgendaDo {
  readonly point: (key: string | null) => void
  readonly toggle: (entry: Entry) => void
  readonly open: (entry: Entry, source: HTMLElement) => void
  readonly menuOf: (entry: Entry) => MenuList
  readonly draft: (change: Partial<Draft>) => void
}

export interface AgendaProps {
  readonly day: Day
  readonly today: Day
  readonly way: number
  readonly hour: number
  readonly tz: string
  readonly entries: readonly Entry[]
  readonly cycles: readonly CycleTracker[]
  /** For whom a thing is, if not for you. */
  readonly whoseOf: (entry: Entry) => string
  readonly traces: readonly Trace[]
  readonly draft: Draft | null
  /** The open line itself. */
  readonly editor: ReactNode
  /** A drop in the hand, and the hour it is at. */
  readonly moving: { readonly key: string; readonly hour: number } | null
  readonly lit: string | null
  readonly knows: boolean
  readonly failed: boolean
  readonly partial: boolean
  readonly onAgain: () => void
  /** One line of hers at the foot. */
  readonly word: string
  readonly act: AgendaDo
  /** At the end of a line: what can be answered right here. */
  readonly answerOf: (entry: Entry) => { readonly label: string; readonly run: () => void } | null
}

export function Agenda(props: AgendaProps) {
  const { day, way, partial, onAgain, word } = props
  const card = useRef<HTMLElement | null>(null)
  const lines = useRef<HTMLDivElement | null>(null)
  const foot = useRef<HTMLParagraphElement | null>(null)
  useGrowing(card)
  usePassing(lines, day, way, { far: 28, enters: false })
  usePassing(foot, day, way, { far: 14 })
  return (
    <section ref={card} className="day-card plane" aria-label="这一天有什么" onPointerLeave={(event) => event.pointerType === 'mouse' && props.act.point(null)}>
      <div ref={lines} className="day-lines">
        <Lines key={day} {...props} />
      </div>
      {partial ? <Again className="day-partial" text="有几样没读出来，再读一次" onClick={onAgain} /> : null}
      {word ? (
        <p ref={foot} className="her-word">
          <BeadFace size={24} />
          <span>{word}</span>
        </p>
      ) : null}
    </section>
  )
}

interface Row {
  readonly key: string
  /** null: the whole day, before everything else */
  readonly hour: number | null
  readonly node: ReactNode
}

/** One day. Another day is another list: its lines come from the side where it lies. */
function Lines(props: AgendaProps) {
  const { day, today, way, hour, entries, traces, draft, editor, moving, knows, failed, onAgain, act } = props
  const list = useRef<HTMLUListElement | null>(null)
  useList(list)
  useLayoutEffect(() => {
    if (way === 0 || !isDomElement(list.current)) return
    const others = [...(list.current.parentElement?.children ?? [])].filter((node) => node !== list.current && !node.classList.contains('passing'))
    const coming = [...list.current.children, ...others].filter(isDomElement).slice(0, 9)
    stagger(coming, { from: way > 0 ? 'right' : 'left', distance: 26, scale: 1, delay: 60 }, 22)
  }, [])

  const byKey = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries])
  const entryOf = (row: HTMLElement): Entry | undefined => byKey.get(row.dataset.key ?? '')
  useHeld(list, 'li[data-key]', (row) => {
    const entry = entryOf(row)
    return entry ? act.menuOf(entry) : []
  }, (row) => {
    const entry = entryOf(row)
    return entry && itemName(entry.item, props.cycles, undefined, { tz: props.tz })
  })

  const hourOf = (key: string, usual: number | null): number | null => (moving?.key === key ? moving.hour : usual)
  const rows: Row[] = [
    ...entries.filter((entry) => entry.key !== draft?.entry?.key).map((entry): Row => {
      const at = entry.day === day ? hourOf(entry.key, entry.hour) : null
      return { key: entry.key, hour: at, node: <Line key={entry.key} entry={entry} at={at} {...props} /> }
    }),
    ...traces.map((trace): Row => ({ key: trace.key, hour: trace.hour, node: <Echo key={trace.key} trace={trace} /> })),
    ...(day === today ? [{ key: 'now', hour: hour + 0.001, node: <NowLine key="now" hour={hour} /> }] : []),
    ...(draft && draft.kind !== 'mark' ? [{ key: 'draft', hour: draft.hour, node: <OpenLine key="draft" draft={draft} onChange={act.draft}>{editor}</OpenLine> }] : []),
  ].sort((a, b) => (a.hour ?? -1) - (b.hour ?? -1))
  // the line of now has nothing to run through on an empty day
  const empty = rows.every((row) => row.key === 'now')
  return (
    <>
      <ul ref={list} className="line">
        {empty ? null : rows.map((row) => row.node)}
      </ul>
      {empty && knows ? <Empty className="day-nothing" text={day < today ? '这天没留下什么。' : '这一天还空着。'} /> : null}
      {knows || failed ? null : <Waiting lines={4} />}
      {failed ? <Again onClick={onAgain} /> : null}
    </>
  )
}

function Line({ entry, at, day, today, tz, cycles, whoseOf, lit, moving, act, answerOf }: AgendaProps & { readonly entry: Entry; readonly at: number | null }) {
  const { item, key, family, done } = entry
  const name = itemName(item, cycles, undefined, { tz })
  const answer = answerOf(entry)
  const own = kindOf(item) !== null
  const door = SHELVES[item.kind] !== undefined || item.kind === 'work'
  const long = daysBetween(entry.day, entry.last) + 1
  const says = family === 'span' ? `${sayRange(entry.day, entry.last, today, { tz: 'UTC' })}，第 ${daysBetween(entry.day, day) + 1} 天` : itemSays(item, cycles, undefined, { tz })
  const small = [whoseOf(entry), says].filter(Boolean).join('，')
  const note = family === 'span' ? noteOf(item.note) : ''
  return (
    <li
      data-key={key}
      data-k={family}
      data-done={done ? '' : undefined}
      data-over={entry.over ? '' : undefined}
      data-lit={lit === key ? '' : undefined}
      data-held={moving?.key === key ? '' : undefined}
      onPointerEnter={(event) => event.pointerType === 'mouse' && act.point(key)}
      onFocus={(event) => event.target.matches(':focus-visible') && act.point(key)}
    >
      <time>{family === 'span' ? howMany(long, '天') : at === null ? '全天' : <Digits text={clock(at)} />}</time>
      <span className="on-line">
        {item.daily ? (
          <button type="button" className="tick" role="checkbox" aria-checked={done} aria-label={`做完了，${name}`} onClick={() => act.toggle(entry)}>
            <GlassIcon name="check" size={12} />
          </button>
        ) : (
          <i className="mk" data-k={family === 'cycle' ? 'tide' : family} />
        )}
      </span>
      <div className="what">
        {door ? (
          <button type="button" className="door" onClick={(event) => act.open(entry, event.currentTarget)}>
            {name}
          </button>
        ) : own ? (
          <button type="button" className="own" onClick={(event) => act.open(entry, event.currentTarget)}>
            <span className="words">{name}</span>
          </button>
        ) : (
          <span className="words">{name}</span>
        )}
        {small ? <small>{small}</small> : null}
        {note ? <small>{note}</small> : null}
      </div>
      <span className="line-end">
        {answer ? <GlassButton onClick={answer.run}>{answer.label}</GlassButton> : null}
        <More className="dots" label={`「${name}」能做什么`} title={name} items={() => act.menuOf(entry)} width={226} />
      </span>
    </li>
  )
}
/** What the calendar writes there itself only says how long it lasts. */
const noteOf = (note: string | undefined): string => (note && !/^到\s/.test(note) ? note : '')

/** Now, between what was and what comes. */
function NowLine({ hour }: { readonly hour: number }) {
  return (
    <li className="now-row" data-key="now" aria-hidden="true">
      <time>
        <Digits text={clock(hour)} />
      </time>
      <i />
    </li>
  )
}

function Echo({ trace }: { readonly trace: Trace }) {
  return (
    <li className="echo" data-key={trace.key}>
      <span />
      <span className="on-line">
        <i />
      </span>
      <p role="status">
        {trace.words}
        {trace.undo ? (
          <GlassButton tone="bare" onClick={trace.undo}>
            撤销
          </GlassButton>
        ) : null}
      </p>
    </li>
  )
}

function OpenLine({ draft, onChange, children }: { readonly draft: Draft; readonly onChange: AgendaDo['draft']; readonly children: ReactNode }) {
  return (
    <li className="draft" data-key="draft">
      <DraftHour draft={draft} onChange={onChange} />
      <span className="on-line">
        <i className="mk" data-k="yours" />
      </span>
      {children}
    </li>
  )
}
