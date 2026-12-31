/* Where a phrase came from. The phrases light up in her words; touching one opens a small note: one sentence, a day, and what one can do about it. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, excludeChatProvenance, fetchChatProvenance } from '../../../api.js'
import type { ProvenanceItem } from '../../../api.js'
import { pushToast } from '../../store.js'
import { Area, GlassButton, IconButton } from '../../ui/Controls.js'
import { GlassPopover } from '../../ui/GlassPopover.js'
import { takeUp } from '../../ui/take-up.js'
import { human, known, sayDay, sayError, WORDS } from '../../words.js'
import { doWithWayBack, holdBack } from './marks.js'
import { tidyLit } from './reading.js'
import type { Lit } from './reading.js'
import type { Hers } from './turns.js'

export interface Recall {
  readonly key: string
  readonly messageId: string
  readonly state: 'asking' | 'there' | 'failed'
  readonly items: readonly ProvenanceItem[]
  readonly lit: readonly Lit[]
}
export interface Note { readonly items: readonly ProvenanceItem[]; readonly anchor: HTMLElement }

/** Only these can be corrected or kept quiet; other sources can only be left out. */
const isRecord = (id: string): boolean => /^(?:mem|graph)_/.test(id)

export function useRecall(sessionId: string | undefined) {
  const [recall, setRecall] = useState<Recall | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const asked = useRef(0)
  const clear = useCallback((): void => {
    asked.current++
    setRecall(null)
    setNote(null)
  }, [])
  useEffect(() => clear, [sessionId, clear])

  /** Asks once more by meaning if the letters alone do not show which words it was. */
  const ask = useCallback(async (row: Hers): Promise<void> => {
    if (!sessionId || !row.messageId) return
    const { key, messageId } = row
    const mine = ++asked.current
    setNote(null)
    setRecall({ key, messageId, state: 'asking', items: [], lit: [] })
    try {
      let found = await fetchChatProvenance(sessionId, messageId)
      if (found.items.length > 0 && found.spans.length === 0) found = await fetchChatProvenance(sessionId, messageId, 'semantic')
      if (mine !== asked.current) return
      const lit = found.spans
        .flatMap(({ start, end, memoryId }) => {
          const tidy = tidyLit(row.text, start - row.offset, end - row.offset)
          return tidy ? [{ from: tidy[0], to: tidy[1], memoryId }] : []
        })
        .sort((a, b) => a.from - b.from)
      setRecall({ key, messageId, state: 'there', items: found.items, lit })
    } catch {
      if (mine === asked.current) setRecall({ key, messageId, state: 'failed', items: [], lit: [] })
    }
  }, [sessionId])

  const open = useCallback((items: readonly ProvenanceItem[], anchor: HTMLElement): void => setNote({ items, anchor }), [])
  const close = useCallback((): void => setNote(null), [])
  /** Its light goes out; the way back lights it again. */
  const putOut = useCallback((id: string): (() => void) => {
    let before: Recall | null = null
    setNote(null)
    setRecall((now) => {
      before = now
      return now && { ...now, items: now.items.filter((item) => item.id !== id), lit: now.lit.filter((mark) => mark.memoryId !== id) }
    })
    return () => setRecall((now) => (now?.key === before?.key ? before : now))
  }, [])
  return { recall, note, ask, clear, open, close, putOut }
}

/** 11月14日，你亲口说的 */
function fromWhere({ who, at, basis }: ProvenanceItem): string {
  const by = human(who).replace(/^你私下/, '你').replace(/跟她说$/, '跟她说的')
  return [sayDay(at), by || known(basis ?? '', WORDS.basis)].filter(Boolean).join('，')
}

export function MemoryNote({ paneRef, note, sessionId, onClose, putOut }: {
  readonly paneRef: { readonly current: HTMLElement | null }
  readonly note: Note
  readonly sessionId: string
  readonly onClose: () => void
  readonly putOut: (id: string) => () => void
}) {
  const [index, setIndex] = useState(0)
  const [correcting, setCorrecting] = useState(false)
  const item = note.items[index % Math.max(1, note.items.length)]
  if (!item) return null
  const { id, kind, text, actions, quiet, excludedInSession } = item
  const act = (action: 'quiet' | 'unquiet') => () => api('api/kin/memories/action', { action, id, kind })
  const leaveOut = (on: boolean): void => {
    const back = on ? putOut(id) : () => undefined
    onClose()
    void doWithWayBack({
      message: on ? '这次先不提了' : '这次又可以提了', icon: 'mist', undo: back,
      run: () => excludeChatProvenance(sessionId, id, on), back: () => excludeChatProvenance(sessionId, id, !on),
    })
  }
  const hush = (on: boolean): void => {
    const back = on ? putOut(id) : () => undefined
    onClose()
    void doWithWayBack({ message: WORDS.memoryDone[on ? 'quiet' : 'unquiet'], icon: 'mist', undo: back, run: act(on ? 'quiet' : 'unquiet'), back: act(on ? 'unquiet' : 'quiet') })
  }
  const forget = (): void => holdBack({ message: WORDS.memoryDone.delete, icon: 'trash', route: 'api/kin/memories/action', body: { action: 'delete', id, kind }, undo: putOut(id) })
  return (
    <GlassPopover kinRef={paneRef} open anchor={note.anchor} label={correcting ? '编辑记忆' : '这是从哪儿来的'} onClose={onClose}>
      {correcting ? <Correction before={text} onLeave={() => setCorrecting(false)} save={async (now) => {
        await api('api/kin/correct', { id, text: now, memory: text })
        onClose()
        pushToast({ message: WORDS.memoryDone.correct, icon: 'check' })
      }} /> : (
        <>
          <p>{text}</p>
          <small>{fromWhere(item)}</small>
          <div className="pop-acts">
            {isRecord(id) && actions.canCorrect ? <GlassButton onClick={() => setCorrecting(true)}>记错了</GlassButton> : null}
            {actions.canExcludeInSession ? <GlassButton tone="bare" onClick={() => leaveOut(!excludedInSession)}>{excludedInSession ? '这次可以提' : '这次先不提'}</GlassButton> : null}
            {isRecord(id) && actions.canQuiet ? <GlassButton tone="bare" onClick={() => hush(!quiet)}>{quiet ? '可以再提' : '别再提'}</GlassButton> : null}
            {actions.canDelete ? <GlassButton tone="bare" danger onClick={forget}>忘掉</GlassButton> : null}
          </div>
          {note.items.length > 1 ? <IconButton name="chev-right" label="下一件" size={17} className="pop-next" onClick={() => setIndex(index + 1)} /> : null}
        </>
      )}
    </GlassPopover>
  )
}

/** The sentence as she keeps it, to be put right. */
export function Correction({ before = '', save, onLeave }: { readonly before?: string; readonly save: (now: string) => Promise<void>; readonly onLeave: () => void }) {
  const [now, setNow] = useState(before)
  const [busy, setBusy] = useState(false)
  const [wrong, setWrong] = useState('')
  const form = useRef<HTMLFormElement | null>(null)
  useEffect(() => takeUp(form.current?.querySelector('textarea')), []) // the note was open already when it turned into this
  const submit = (event?: FormEvent): void => {
    event?.preventDefault()
    const text = now.trim()
    if (!text || busy) return
    if (text === before) return onLeave()
    setBusy(true)
    setWrong('')
    save(text).catch((error: unknown) => {
      setBusy(false)
      setWrong(sayError(error, 'save'))
    })
  }
  return (
    <form ref={form} onSubmit={submit}>
      <Area label="应该是这样" placeholder="应该是这样" rows={2} maxLength={2000} value={now} onChange={setNow} disabled={busy} data-autofocus="" data-escape="own"
        onFocus={(event) => event.currentTarget.setSelectionRange(before.length, before.length)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.stopPropagation(); onLeave() }
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) submit(event)
        }} />
      {wrong ? <small role="alert">{wrong}</small> : null}
      <div className="pop-acts">
        <GlassButton tone="solid" type="submit" busy={busy} disabled={!now.trim()}>修正</GlassButton>
        <GlassButton tone="bare" onClick={onLeave}>取消</GlassButton>
      </div>
    </form>
  )
}
