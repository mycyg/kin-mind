/* What every section of the settings is made of: a row with a name and a control, reads that never flash, and changes that wait on the save bar. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ambientStore, draftStore, navStore, pushToast, stageDraft, useStore } from '../../store.js'
import { GlassButton, Switch } from '../../ui/Controls.js'
import { enter, isDomElement } from '../../ui/motion.js'
import { Again, Waiting } from '../../ui/Quiet.js'
import { Phrases } from '../../ui/Phrases.js'
import { sayError } from '../../words.js'
import { asLgAppearance, LG_SCENES, saveAppearance, type AppearancePatch } from '../lg-fetch.js'
import type { SettingsViewProps } from '../types.js'

export const depths = { basic: '常用', advanced: '进阶', expert: '专家' }
export type Depth = keyof typeof depths
export type SectionProps = SettingsViewProps & { depth: Depth }

/** What went wrong, in one sentence for people. */
export function message(error: unknown) {
  return sayError(error, 'act')
}

/** The last answer to each question, so that a section one comes back to is simply there. */
const lastAnswers = new WeakMap<() => Promise<unknown>, unknown>()

// A read can be superseded by a more recent save, including during a status poll.
export function useRead<T>(load: () => Promise<T>, interval = 0) {
  const [data, setData] = useState<T | undefined>(() => lastAnswers.get(load) as T | undefined)
  const [error, setError] = useState('')
  const ticket = useRef(0)
  const pending = useRef(false)
  const accept = useCallback((value: T) => {
    ticket.current++
    pending.current = false
    lastAnswers.set(load, value)
    setData(value)
    setError('')
  }, [load])
  const reload = useCallback(async () => {
    const id = ++ticket.current
    pending.current = true
    try {
      const next = await load()
      if (id === ticket.current) accept(next)
    } catch (e) {
      if (id === ticket.current) { setError(sayError(e, 'read')); pending.current = false }
    }
  }, [load, accept])
  useEffect(() => {
    setData(lastAnswers.get(load) as T | undefined)
    setError('')
    void reload()
    return () => { ticket.current++ }
  }, [load, reload])
  useEffect(() => {
    if (!interval) return
    const timer = setInterval(() => {
      if (!document.hidden && navStore.getSnapshot().view === 'settings' && !pending.current) void reload()
    }, interval)
    return () => clearInterval(timer)
  }, [interval, reload])
  // what was read before stays; only an empty place says that it is empty
  const notice = data !== undefined ? null : error ? <Again text={error} onClick={() => void reload()}/> : <Waiting/>
  return { data, accept, reload, notice, error }
}

export function Action({ children, run, confirm, disabled, primary, danger }: {
  children: ReactNode; run: () => Promise<unknown>; confirm?: string; disabled?: boolean; primary?: boolean; danger?: boolean
}) {
  const [asking, ask] = useState(false)
  const [busy, setBusy] = useState(false)
  const question = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (asking && isDomElement(question.current)) enter(question.current, { from: 'right', distance: 10, spring: 'menu' })
  }, [asking])
  const perform = async () => {
    if (confirm && !asking) return ask(true)
    ask(false)
    setBusy(true)
    try {
      const result = await run()
      if (typeof result === 'string' && result) pushToast({ message: result, tone: 'ok' })
    } catch (e) { pushToast({ message: message(e), tone: 'bad' }) }
    finally { setBusy(false) }
  }
  if (asking) return <span className="set-ask" ref={question} role="group" aria-label={confirm}>
    <span>{confirm}</span>
    <GlassButton danger onClick={() => void perform()}>{children}</GlassButton>
    <GlassButton tone="bare" onClick={() => ask(false)}>取消</GlassButton>
  </span>
  return <GlassButton disabled={disabled} busy={busy} danger={danger} tone={primary ? 'solid' : 'glass'} onClick={() => void perform()}>{children}</GlassButton>
}

export function Row({ id, label, hint, wide, dirty, children }: {
  id?: string; label: ReactNode; hint?: ReactNode; wide?: boolean
  /** Whether a change to it waits on the save bar, where that cannot be told from its id. */
  dirty?: boolean
  children?: ReactNode
}) {
  const waits = useStore(draftStore, d => !!id && Object.keys(d).some(k => k === id || k.startsWith(id + '.')))
  return <div className="ctl" data-id={id} data-dirty={(dirty ?? waits) || undefined} data-wide={wide || undefined}>
    {label != null && label !== '' && <div className="ctl-text"><span>{label}</span>{hint && <small>{typeof hint === 'string' ? <Phrases text={hint} /> : hint}</small>}</div>}
    {children != null && <div className="ctl-in">{children}</div>}
  </div>
}
export function Toggle({ id, label, hint, value, change, disabled, dirty }: {
  id?: string; label: string; hint?: ReactNode; value: boolean; change: (v: boolean) => void; disabled?: boolean; dirty?: boolean
}) {
  return <Row id={id} label={label} hint={hint} dirty={dirty}><Switch label={label} checked={value} onChange={change} disabled={disabled}/></Row>
}
export function Select<T extends string>({ label, value, choices, change, disabled }: {
  label: string; value: T; choices: Partial<Record<T, string>>; change: (v: T) => void; disabled?: boolean
}) {
  return <select className="select" aria-label={label} value={value} disabled={disabled} onChange={e => change(e.target.value as T)}>
    {Object.entries(choices as Record<string, string>).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
  </select>
}
export function Field({ label, value, change, secret, placeholder, type }: {
  label: string; value?: string; change: (value: string) => void; secret?: boolean; placeholder?: string; type?: string
}) {
  return <label className="set-field"><span>{label}</span>
    <input className="input" type={secret ? 'password' : type ?? 'text'} autoComplete="off" spellCheck={false}
      value={value ?? ''} placeholder={placeholder} onChange={e => change(e.target.value)}/>
  </label>
}

/** What lies deeper. Once opened it stays made, so that it can close as softly as it opened. */
export function More({ depth, expert, children }: { depth: Depth; expert?: boolean; children: ReactNode }) {
  const show = expert ? depth === 'expert' : depth !== 'basic'
  const [made, setMade] = useState(show)
  if (show && !made) setMade(true)
  const fold = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (isDomElement(fold.current)) fold.current.inert = !show
  }, [show])
  return <div className="fold set-deep" ref={fold} data-tier={expert ? 'expert' : 'advanced'} data-open={show || undefined}><div>{made && children}</div></div>
}

/* What has just been kept, until the answer that contains it is back. Without it everything would flash back to the old value in between. */
const settling = new Map<string, unknown>()

/** The value one sees: the one that is being tried, the one that is just being written down, or the one that is kept. */
export function draftValue<T>(drafts: ReturnType<typeof draftStore.getSnapshot>, key: string, fallback: T): T {
  if (Object.hasOwn(drafts, key)) return drafts[key]!.after as T
  return settling.has(key) ? settling.get(key) as T : fallback
}

/** Writes a value down and shows it as kept until `write` is through, the reading again included. */
export async function settle(key: string, value: unknown, write: () => Promise<unknown>): Promise<void> {
  settling.set(key, value)
  try { await write() }
  finally { if (settling.get(key) === value) settling.delete(key) }
}

/** A change to something with several parts. Once all of them are as they were, it is no change any more. */
export function stageWhole<T extends object>({ key, label, before, after, say, commit }: {
  key: string; label: string; before: T; after: T; say?: (value: T) => string | undefined; commit: (value: T) => Promise<unknown>
}) {
  const first = (draftStore.getSnapshot()[key]?.before ?? before) as T
  const next = JSON.stringify(after) === JSON.stringify(first) ? first : after
  stageDraft({
    key, label, before: first, after: next,
    say: say && (value => say(value as T)),
    onCommit: () => settle(key, next, () => commit(next)),
  })
}

// The tray commits its entries together. Merge their deltas for one write and one refresh.
let pendingAppearance: { patch: AppearancePatch; done: Promise<void> } | undefined
export function commitAppearance(delta: AppearancePatch, refresh: SettingsViewProps['onRefreshAppearance']) {
  if (!pendingAppearance) {
    const patch: AppearancePatch = {}
    const done = Promise.resolve().then(async () => {
      pendingAppearance = undefined
      await saveAppearance(patch)
      await refresh()
    })
    pendingAppearance = { patch, done }
  }
  const { livingGlass, ...other } = delta
  const { patch, done } = pendingAppearance
  Object.assign(patch, other)
  if (livingGlass) patch.livingGlass = { ...patch.livingGlass, ...livingGlass }
  return done
}

export function tryAppearance<T>(props: SettingsViewProps, key: string, label: string, before: T, after: T,
  patch: (value: T) => AppearancePatch, preview?: (value: T) => void, say?: (value: T) => string | undefined) {
  preview?.(after)
  stageDraft({
    key, label, before, after,
    say: say && (value => say(value as T)),
    onUndo: () => preview?.(before),
    onCommit: () => settle(key, after, () => commitAppearance(patch(after), props.onRefreshAppearance)),
  })
}

export function useScene(props: SettingsViewProps) {
  const active = useStore(ambientStore, state => state.scene)
  const drafts = useStore(draftStore, d => d)
  const prefs = asLgAppearance(props.appearance)?.livingGlass
  const stored = prefs?.followDate ? null : prefs?.scene ?? null
  const fixed = draftValue(drafts, 'place.scene', stored)
  const current = LG_SCENES.find(s => s.id === (fixed ?? active)) ?? LG_SCENES.find(s => s.id === prefs?.scene) ?? LG_SCENES[0]
  return { fixed, current }
}
