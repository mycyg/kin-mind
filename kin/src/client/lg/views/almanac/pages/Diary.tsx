/* A page of her diary. What you write under it stands there in your hand. */
import { useLayoutEffect, useRef, useState } from 'react'
import { RichText } from '../../../../RichText.js'
import { replyDiary } from '../../lg-fetch.js'
import { GlassButton, Input } from '../../../ui/Controls.js'
import { enter, isDomElement } from '../../../ui/motion.js'
import { sayDay, sayError } from '../../../words.js'
import type { Desk } from './acts.js'
import { Phrases } from '../../../ui/Phrases.js'
import type { PageOf } from './shelf.js'

/** What was begun under a page and not sent waits there. */
const begun = new Map<string, string>()

export function DiaryPage({ page, desk, open }: { readonly page: PageOf<'diary'>; readonly desk: Desk; /** Whether she reads what is written under it. */ readonly open: boolean }) {
  const { entry } = page
  const [text, write] = useState(() => begun.get(entry.source_id) ?? '')
  const setText = (next: string): void => {
    write(next)
    if (next) begun.set(entry.source_id, next)
    else begun.delete(entry.source_id)
  }
  const [sending, setSending] = useState('')
  const [trouble, setTrouble] = useState('')
  const notes = useRef<HTMLDivElement | null>(null)
  const known = useRef(entry.replies.length)
  const mine = sending && !entry.replies.some((reply) => reply.text === sending) ? sending : ''
  const count = entry.replies.length + (mine ? 1 : 0)
  useLayoutEffect(() => {
    const last = notes.current?.lastElementChild
    if (count > known.current && isDomElement(last)) {
      enter(last, { distance: 26 })
      last.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
    known.current = count
  }, [count])

  const send = async (): Promise<void> => {
    const words = text.trim()
    if (!words || sending) return
    setText('')
    setTrouble('')
    setSending(words)
    try {
      const { state } = await replyDiary(entry.source_id, words)
      if (state === 'disabled') throw new Error('回信先关着，去设置里打开')
      await desk.again(['diary'])
    } catch (error) {
      setText(words)
      setTrouble(sayError(error, 'send'))
      setSending('')
      return
    }
    setTimeout(() => setSending(''), 4000)
  }
  return <>
    <h2 className="reader-title"><Phrases text={page.title} /></h2>
    <div className="reader-text"><RichText text={entry.text} /></div>
    <div ref={notes}>
      {entry.replies.map((reply) => <p key={reply.source_id} className="hand">{reply.text}<small>{sayDay(reply.at, desk.now, desk.zone)}</small></p>)}
      {mine && <p className="hand">{mine}<small>刚刚</small></p>}
    </div>
    {open ? (
      <form className="reader-reply" onSubmit={(event) => { event.preventDefault(); void send() }}>
        <Input label="在下面写一句" placeholder="在下面写一句，她会看到" value={text} onChange={(next) => { setText(next); setTrouble('') }} enterKeyHint="send" data-escape={text ? 'own' : undefined} onKeyDown={(event) => { if (event.key === 'Escape' && text) event.currentTarget.blur() }} />
        <GlassButton type="submit" disabled={!text.trim() || sending !== ''}>留下</GlassButton>
        {trouble && <p className="reader-trouble" role="alert">{trouble}</p>}
      </form>
    ) : <GlassButton tone="bare" className="reader-open" onClick={desk.settings}>想在下面写一句，去设置里打开</GlassButton>}
  </>
}
