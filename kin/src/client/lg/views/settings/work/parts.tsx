/* The few shapes these sections share: a thing with its state, a line that goes deeper, a question before a loss. */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { GlassButton, GlassIcon, IconButton, Input, type IconName } from '../../../ui/Controls.js'
import { GlassPopover } from '../../../ui/GlassPopover.js'
import { More, useHeld, type MenuList } from '../../../ui/Menu.js'
import { isDomElement, leave, swap } from '../../../ui/motion.js'
import { phrasesOf } from '../../../ui/Phrases.js'
import { Again, Fold, Waiting } from '../../../ui/Quiet.js'
import { useFlip } from '../../../ui/useFlip.js'

export type Tone = 'ok' | 'live' | 'warn' | 'bad' | 'off'

interface Read<T> { readonly data: T | undefined; readonly error: string; readonly reload: () => Promise<void> }

/** What was read before stays; only an empty place says that it is empty. */
export function Reading<T>({ read, lines = 3, children }: { read: Read<T>; lines?: number; children: (data: T) => ReactNode }) {
  if (read.data !== undefined) return <>{children(read.data)}</>
  return read.error ? <Again onClick={() => void read.reload()}/> : <Waiting lines={lines}/>
}

/** What a card is about, still there while it folds back. */
export function useLast<T>(value: T | null): T | null {
  const last = useRef(value)
  if (value !== null) last.current = value
  return last.current
}

/** A line under a name. What was asked for turns into its answer and is read out; time that passes does neither. */
export function Turning({ text: words, live = false }: { text: string; live?: boolean }) {
  const text = phrasesOf(words).join('\u200b')
  const ref = useRef<HTMLElement>(null)
  const first = useRef(text)
  const shown = useRef({ text, live })
  useLayoutEffect(() => {
    const before = shown.current
    if (before.text === text || !isDomElement(ref.current)) return
    shown.current = { text, live }
    if (live || before.live) swap(ref.current, text)
    else ref.current.textContent = text
  }, [text, live])
  return <small className="phrases" ref={ref} aria-live={live ? 'polite' : 'off'}>{first.current}</small>
}

/** A place or a tool: its sign, its name, how it is, and what can be done with it. */
export function Thing({ id, icon, name, note, told, state, tone = 'off', end, menu, children }: {
  id?: string; icon: IconName; name: string; note?: string; state?: string; tone?: Tone; end?: ReactNode; children?: ReactNode
  /** Also there on a right click, and when one holds the row. */
  menu?: () => MenuList
  /** Whether the note is the answer to something one did. */
  told?: boolean
}) {
  const root = useRef<HTMLDivElement>(null)
  useHeld(root, '.bridge', () => menu?.() ?? [], () => name)
  return <div className="ctl thing" data-id={id} data-wide="" ref={root}>
    <div className="bridge">
      <span className="mark"><GlassIcon name={icon} size={20}/></span>
      <div><b>{name}</b>{note !== undefined && <Turning text={note} live={told}/>}</div>
      <div className="bridge-end">
        {state && <span className="state" data-s={tone}>{state}</span>}
        {end}
        {menu && <More label={name} items={menu}/>}
      </div>
    </div>
    {children}
  </div>
}

/** Rows that belong together. The finder lands on it by its id. */
export function Spot({ id, title, end, children }: { id: string; title?: string; end?: ReactNode; children: ReactNode }) {
  return <section className={title ? 'spot set-part' : 'spot'} data-id={id}>
    {title && <header className="spot-head"><h3 className="micro">{title}</h3>{end}</header>}
    {children}
  </section>
}

/** One line that unfolds. Whoever is sent here by the finder finds it open. */
export function Deep({ id, label, end, children }: { id?: string; label: string; end?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <div className="spot deep" data-id={id} onFocus={(event) => { if (event.target === event.currentTarget) setOpen(true) }}>
    <Fold label={label} end={end} open={open} onToggle={setOpen}>{children}</Fold>
  </div>
}

export interface Option<T extends string> { readonly value: T; readonly label: string; readonly hint?: string | undefined }

/** One of several, as a menu with a word of explanation under each. */
export function Choose<T extends string>({ label, value, options, change, disabled }: {
  label: string; value: T; options: readonly Option<T>[]; change: (value: T) => void; disabled?: boolean
}) {
  return <select className="select" aria-label={label} value={value} disabled={disabled} onChange={(event) => change(event.target.value as T)}>
    {options.map((option) => <option key={option.value} value={option.value} data-hint={option.hint}>{option.label}</option>)}
  </select>
}

export const optionsOf = <T extends string>(words: Readonly<Record<T, string>>, hints: Partial<Record<T, string>> = {}): Option<T>[] =>
  (Object.keys(words) as T[]).map((value) => ({ value, label: words[value], hint: hints[value] }))

/** A field with its name above it, for what stands in a fold. */
export function Named({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return <div className={wide ? 'named whole' : 'named'} role="group" aria-label={label}><span>{label}</span>{children}</div>
}

/** Something secret: it can be replaced and is never shown. What is typed goes on the save bar once one is done with it. */
export function Secret({ label, kept, onReplace, hint }: { label: string; kept: boolean; onReplace: (secret: string) => boolean | void; hint?: string }) {
  const [typed, setTyped] = useState('')
  const [wrong, setWrong] = useState(false)
  const give = () => {
    if (!typed.trim()) return
    const refused = onReplace(typed.trim()) === false
    setWrong(refused)
    if (!refused) setTyped('')
  }
  return <Named label={label}>
    <Input type="password" label={label} value={typed} invalid={wrong} placeholder={kept ? '已配置，留空保持不变' : '未填写'} autoComplete="new-password"
      onChange={(value) => { setTyped(value); setWrong(false) }} onBlur={give} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) give() }}/>
    {wrong && hint && <small role="alert">{hint}</small>}
  </Named>
}

export interface Question { readonly anchor: HTMLElement; readonly text: string; readonly act: string; readonly run: () => void }

/** The question before something that cannot be taken back. It stands beside what it is about. */
export function useQuestion(paneRef: { readonly current: HTMLElement | null }): readonly [ask: (question: Question) => void, node: ReactNode] {
  const [question, setQuestion] = useState<Question | null>(null)
  const close = useCallback(() => setQuestion(null), [])
  const pane = paneRef.current
  const node = question && pane ? createPortal(
    <GlassPopover kinRef={paneRef as RefObject<HTMLElement | null>} open anchor={question.anchor} align="end" width={304} label={question.text} className="losing" onClose={close}>
      <p>{question.text}</p>
      <div className="losing-acts">
        <GlassButton tone="bare" onClick={close}>取消</GlassButton>
        <GlassButton danger onClick={() => { close(); question.run() }}>{question.act}</GlassButton>
      </div>
    </GlassPopover>, pane) : null
  return [setQuestion, node]
}

/** Short words one adds and takes away. */
export function Chips({ label, items, max = Infinity, adding, onChange }: {
  label: string; items: readonly string[]; max?: number; adding: string; onChange: (next: string[]) => void
}) {
  const [typed, setTyped] = useState('')
  const list = useRef<HTMLUListElement>(null)
  useFlip(list, 'li')
  const add = () => {
    const word = typed.trim()
    if (word && !items.includes(word)) onChange([...items, word])
    setTyped('')
  }
  const drop = (word: string) => {
    const row = [...list.current?.querySelectorAll<HTMLElement>('li') ?? []].find((node) => node.dataset.key === word)
    void (isDomElement(row) ? leave(row, { to: 'here', scale: .8 }) : Promise.resolve()).then(() => onChange(items.filter((item) => item !== word)))
  }
  return <ul className="word-list" ref={list} aria-label={label}>
    {items.map((word) => <li key={word} data-key={word} className="chip">{word}<IconButton name="close" size={12} label={'移除' + word} onClick={() => drop(word)}/></li>)}
    {items.length < max && <li key="+" data-key="+" className="word-new">
      <Input label={adding} placeholder={adding} value={typed} onChange={setTyped} onBlur={add}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') { event.preventDefault(); add() }
          if (event.key === 'Backspace' && !typed && items.length) drop(items[items.length - 1]!)
        }}/>
    </li>}
  </ul>
}

/** A light that runs along a line while something takes its time. */
export function Running({ text }: { text: string }) {
  return <p className="running" role="status"><i aria-hidden="true"/>{text}</p>
}
