/* A line that is still open: something new, or something of yours being changed. It is one line; the rest is there on demand. */
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { useMenu, type MenuItem } from '../../../ui/Menu.js'
import { isReducedMotion, release } from '../../../ui/motion.js'
import { Note } from '../../../ui/Quiet.js'
import { useEscape } from '../../../ui/useEscape.js'
import { beside, inARow, sayDay, sayRange, saySpan } from '../../../words.js'
import type { RecipientOption } from '../../lg-fetch.js'
import { shiftDay, type Day } from './dates.js'
import type { Entry, Kind } from './entries.js'
import { HourField } from './HourField.js'
import { Pop } from './Pop.js'
import { SmallMonth } from './SmallMonth.js'

export interface Draft {
  readonly kind: Kind
  /** What is being changed; null for something new. */
  readonly entry: Entry | null
  readonly title: string
  readonly day: Day
  readonly hour: number | null
  readonly last: Day | null
  readonly early: number
  readonly who: readonly string[]
}

export const draftOf = (entry: Entry, kind: Kind, owner: string): Draft => {
  const { item, day, hour, last } = entry
  return { kind, entry, title: item.title, day, hour, last: last > day || kind === 'mark' ? last : null, early: item.remindBeforeMinutes ?? 0, who: [item.recipient ?? owner] }
}
/** Three days are a good length to begin with. */
export const freshDraft = (kind: Kind, day: Day, hour: number | null, owner: string): Draft => ({
  kind, entry: null, title: '', day, early: 0, who: [owner],
  ...(kind === 'mark' ? { hour: null, last: shiftDay(day, 2) } : { hour, last: null }),
})

const PROMPTS: Readonly<Record<Kind, string>> = { reminder: '到时候提醒什么？', daily: '要做什么？', mark: '这几天叫什么？' }

const EARLY = [0, 5, 10, 15, 30, 60, 1440] as const
export const earlyWords = (minutes: number): string => (minutes > 0 ? `提前 ${saySpan(minutes * 60_000)}` : '准点告诉你')

/** The choices for how early she says it. What is set now is always among them. */
export function earlyMenu(now: number, choose: (minutes: number) => void): MenuItem[] {
  const all = [...new Set<number>([...EARLY, now])].sort((a, b) => a - b)
  return all.map((minutes) => ({ label: earlyWords(minutes), on: minutes === now, end: minutes === now ? '现在' : undefined, run: () => choose(minutes) }))
}

export const nameOf = (id: string, recipients: readonly RecipientOption[], owner: string): string =>
  id === owner ? '你' : id === 'own' ? 'Kin' : recipients.find((one) => one.id === id)?.name ?? '对方'

/** Not like that: it gives a little and comes back. */
export function nudge(node: HTMLElement | null): void {
  if (!node) return
  node.focus({ preventScroll: true })
  if (isReducedMotion()) return
  release({ velocity: 300, k: 420, c: 17, onUpdate: (x) => {
    node.style.translate = Math.abs(x) < 0.1 ? '' : `${x.toFixed(1)}px 0`
  } })
}

export function Editor({ draft, typed, late, day: seen, today, owner, recipients, kinRef, onChange, onKeep, onClose }: {
  readonly draft: Draft
  /** Knows the words even when the line goes along to another day. */
  readonly typed: { current: string }
  /** It asks to be reminded at a time that is over. */
  readonly late: boolean
  /** The day one looks at. */
  readonly day: Day
  readonly today: Day
  readonly owner: string
  readonly recipients: readonly RecipientOption[]
  readonly kinRef: { readonly current: HTMLElement | null }
  readonly onChange: (change: Partial<Draft>) => void
  readonly onKeep: (title: string) => void
  readonly onClose: () => void
}) {
  const { kind, entry, day, hour, last, early, who } = draft
  const menu = useMenu()
  const field = useRef<HTMLInputElement | null>(null)
  const dayKey = useRef<HTMLSpanElement | null>(null)
  const [title, setTitle] = useState(draft.title)
  typed.current = title
  const [picking, setPicking] = useState<'day' | 'last' | null>(null)
  useEscape('question', true, onClose)
  useEffect(() => {
    const node = field.current
    node?.focus({ preventScroll: true })
    node?.setSelectionRange(node.value.length, node.value.length)
    node?.closest('.draft, .draft-days')?.scrollIntoView({ block: 'nearest', behavior: isReducedMotion() ? 'auto' : 'smooth' })
  }, [])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (title.trim() === '' || late) nudge(field.current)
    else onKeep(title.trim().replace(/\s+/g, ' '))
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
  }

  // a switch in a menu is pressed again and again while the menu stands
  const chosen = useRef(who)
  chosen.current = who
  const change = (id: string): void => {
    const now = chosen.current
    const next = now.includes(id) ? now.filter((one) => one !== id) : [...now, id]
    if (next.length === 0) return
    chosen.current = next
    onChange({ who: next })
  }
  // for several people one is written for each of them
  const names = recipients.map((one): MenuItem => ({
    label: nameOf(one.id, recipients, owner),
    hint: one.group ? '群聊' : undefined,
    ...(entry ? { on: who.includes(one.id), run: () => onChange({ who: [one.id] }) } : { checked: who.includes(one.id), run: () => change(one.id) }),
  }))
  const said = beside('给', inARow(who.map((id) => nameOf(id, recipients, owner))))
  const spoken = kind === 'mark' || hour !== null
  // only what is out of the ordinary is said: another day than the one that is open, or several of them
  const days = last !== null ? sayRange(day, last, today, { tz: 'UTC' }) : day === seen ? '' : sayDay(day, today, { tz: 'UTC' })
  const askDays = (source: HTMLElement): void => void menu.open(source, { title: '哪一天', items: rest })
  const rest: MenuItem[] = [
    { icon: 'tomorrow', label: '换一天', end: sayDay(day, today, { tz: 'UTC' }), run: () => setPicking('day') },
    ...(kind === 'daily' ? [] : [{ icon: 'ribbon', label: '到哪天', end: last ? sayDay(last, today, { tz: 'UTC' }) : undefined, run: () => setPicking('last') } as const]),
    ...(kind === 'reminder' && last ? [{ icon: 'close', label: '就这一天', run: () => onChange({ last: null }) } as const] : []),
  ]
  return (
    <form className="draft-form" onSubmit={submit} onKeyDown={onKeyDown}>
      <input
        ref={field}
        className="input"
        value={title}
        aria-label={PROMPTS[kind]}
        placeholder={PROMPTS[kind]}
        maxLength={120}
        enterKeyHint="done"
        autoComplete="off"
        onChange={(event) => {
          setTitle(event.target.value)
          onChange({ title: event.target.value })
        }}
      />
      <div className="draft-more">
        {spoken ? (
          <Choice label="提前提醒" onOpen={(source) => menu.open(source, { title: '提前提醒', items: earlyMenu(early, (minutes) => onChange({ early: minutes })) })}>
            {kind === 'mark' && early === 0 ? '不用提醒' : earlyWords(early)}
          </Choice>
        ) : null}
        <Choice label="给谁" onOpen={(source) => menu.open(source, { title: '给谁', items: names })}>
          {said}
        </Choice>
        <span ref={dayKey}>
          {days ? <Choice label="哪一天" onOpen={askDays}>{days}</Choice> : (
            <button type="button" className="icon-btn draft-rest" aria-label="换一天" aria-haspopup="menu" onClick={(event) => askDays(event.currentTarget)}>
              <GlassIcon name="more" size={16} />
            </button>
          )}
        </span>
        <span className="draft-acts">
          <GlassButton tone="bare" onClick={onClose}>
            取消
          </GlassButton>
          <GlassButton type="submit">保存</GlassButton>
        </span>
      </div>
      {late ? <Note tone="warn">这个时间已经过了，换一个晚一点的。</Note> : null}
      <Pop kinRef={kinRef} open={picking !== null} anchorRef={dayKey} onClose={() => setPicking(null)} label={picking === 'last' ? '到哪天' : '哪一天'} width={292}>
        <SmallMonth
          value={(picking === 'last' ? last : day) ?? day}
          today={today}
          min={picking === 'last' ? day : undefined}
          label={picking === 'last' ? '到哪天' : '哪一天'}
          onPick={(picked) => {
            setPicking(null)
            onChange(picking === 'last' ? { last: picked } : { day: picked, last: last !== null && last < picked ? picked : last })
          }}
        />
      </Pop>
    </form>
  )
}

function Choice({ label, children, onOpen }: { readonly label: string; readonly children: string; readonly onOpen: (source: HTMLElement) => void }) {
  return (
    <button type="button" className="draft-choice" aria-haspopup="menu" aria-label={`${label}，${children}`} onClick={(event) => onOpen(event.currentTarget)}>
      {children}
      <GlassIcon name="chev-down" size={13} />
    </button>
  )
}

/** The hour of an open line, in the column of the hours. */
export function DraftHour({ draft, onChange }: { readonly draft: Draft; readonly onChange: (change: Partial<Draft>) => void }) {
  return <HourField hour={draft.hour} free={draft.kind === 'daily'} label="几点" onChange={(hour) => onChange({ hour })} />
}
