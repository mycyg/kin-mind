/* One sentence about somebody. It is put right where it stands; a change she would like hangs right under it. */
import { useEffect, useRef, useState } from 'react'
import { GlassButton } from '../../../ui/Controls.js'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { isDomElement, leave } from '../../../ui/motion.js'
import { Phrases } from '../../../ui/Phrases.js'
import { asWritten, sayDay, suggestionSays, WORDS } from '../../../words.js'
import { impressionReason } from '../../lg-fetch.js'
import type { ImpressionBucket, ImpressionItem } from '../../lg-fetch.js'
import { glow, keepFocusNear, leaveRight } from '../memory/moves.js'
import { Rewrite } from '../memory/Rewrite.js'
import type { Secrets } from '../memory/useSecrets.js'
import { BUCKETS } from './facts.js'
import type { Facts, Words } from './facts.js'

const FIELDS: Readonly<Record<ImpressionBucket, string>> = { fact: '一件真的事', preference: '喜欢什么', dated_cue: '什么日子', recent: '最近怎么样' }

interface FactProps {
  readonly item: ImpressionItem
  readonly facts: Facts
  readonly secrets: Secrets
  readonly onTalk: () => void
  readonly menuRef: (id: string, menu: (() => MenuList) | null) => void
}

export function Fact({ item, facts, secrets, onTalk, menuRef }: FactProps) {
  const [writing, setWriting] = useState<'text' | 'all'>()
  const row = useRef<HTMLLIElement>(null)
  const wish = useRef<HTMLDivElement>(null)
  const text = asWritten(secrets.show(item.text))
  const day = item.bucket === 'dated_cue' ? sayDay(item.asOf) : ''
  const said = suggestionSays(item.pendingSuggestion)
  const other = item.pendingSuggestion?.suggestedBucket
  const moves = said && other && other !== item.bucket ? `，放到「${WORDS.bucket[other]}」里` : ''

  const keep = (words: Words | null): void => {
    setWriting(undefined)
    keepFocusNear(row.current)
    if (!words) return
    void facts.keep({ ...words, text: secrets.hide(words.text) }, item)
    requestAnimationFrame(() => glow(row.current))
  }
  const answer = async (yes: boolean): Promise<void> => {
    const node = wish.current
    // a yes goes up into the sentence, a no goes away
    if (yes && isDomElement(node)) await leave(node, { to: 'above', distance: 16, scale: 1 })
    else await leaveRight(node)
    await (yes ? facts.agree(item) : facts.refuse(item))
    if (isDomElement(node)) node.getAnimations().forEach(animation => animation.cancel())
    if (yes) requestAnimationFrame(() => glow(row.current))
  }
  const menu = (): MenuList => [
    { icon: 'pencil', label: '编辑', run: () => setWriting(item.bucket === 'dated_cue' || item.bucket === 'recent' ? 'all' : 'text') },
    { icon: 'branch', label: '修改分类', items: BUCKETS.filter((bucket) => bucket !== item.bucket).map((bucket) => ({ label: WORDS.bucket[bucket], run: () => void facts.keep({ text: item.text, bucket, asOf: item.asOf ?? undefined, recallHint: item.recallHint ?? undefined }, item) })) },
    { icon: 'bell', label: '提醒与触发条件', run: () => setWriting('all') },
    { icon: 'presence', label: '和她聊聊', run: onTalk },
    '-',
    { icon: 'close', label: '删除', danger: true, run: () => void leaveRight(row.current).then(() => facts.take(item)) },
  ]
  const key = `${item.bucket}:${item.id}` // in another group it is a new line
  menuRef(key, writing ? null : menu)
  if (writing === 'all') {
    return (
      <li ref={row} className="person-fact" data-key={key} data-writing="">
        <FactEditor start={{ text, bucket: item.bucket, asOf: item.asOf ?? undefined, expiresAt: item.expiresAt ?? undefined, recallHint: item.recallHint ?? undefined }} onDone={keep} />
      </li>
    )
  }
  return (
    <li ref={row} className="person-fact" data-key={key} data-writing={writing ? '' : undefined}>
      {writing
        ? <Rewrite className="person-fact-text" text={text} label="编辑内容" maxLength={300} onDone={(next) => keep(next === null ? null : { text: next, bucket: item.bucket, asOf: item.asOf ?? undefined, recallHint: item.recallHint ?? undefined })} />
        : <p className="person-fact-text"><Phrases text={text} /></p>}
      {day ? <small>{day}</small> : null}
      {writing ? null : <More label="这句话" title={text} items={menu} width={196} className="mem-dots" />}
      {said ? (
        <div ref={wish} className="person-wish" role="group" aria-label="修改建议">
          <p>{said}{moves}</p>
          {item.pendingSuggestion?.reason && <small>{impressionReason(secrets.show(item.pendingSuggestion.reason))}</small>}
          <div>
            <GlassButton disabled={facts.busy} onClick={() => void answer(true)}>采纳</GlassButton>
            <GlassButton disabled={facts.busy} tone="bare" onClick={() => void answer(false)}>忽略</GlassButton>
          </div>
        </div>
      ) : null}
    </li>
  )
}

/** The sentence, and what belongs to it: its day, until when it holds, what should bring it to her mind. */
export function FactEditor({ start, onWrite, onDone }: { readonly start: Words; readonly onWrite?: (words: Words) => void; readonly onDone: (words: Words | null) => void }) {
  const [text, setText] = useState(start.text)
  const [asOf, setAsOf] = useState(start.asOf ?? '')
  const [expiresAt, setExpires] = useState(start.expiresAt ?? '')
  const [recallHint, setHint] = useState(start.recallHint ?? '')
  const { bucket } = start
  useEffect(() => { if (text !== start.text) onWrite?.({ text, bucket, asOf, expiresAt, recallHint }) }, [text, asOf, expiresAt, recallHint])
  const day = useRef<HTMLInputElement>(null)
  const ready = text.trim() !== '' && (bucket !== 'dated_cue' || asOf !== '')
  const done = (): void => {
    if (!ready) { if (text.trim()) day.current?.focus(); return } // the day is still missing
    onDone({ text: text.replace(/\s+/g, ' ').trim(), bucket, asOf: bucket === 'dated_cue' ? asOf : start.asOf, expiresAt, recallHint })
  }
  return (
    <form className="person-editor" data-escape="own" onSubmit={(event) => { event.preventDefault(); done() }} onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      onDone(null)
    }}>
      <textarea
        autoFocus
        onFocus={(event) => event.currentTarget.setSelectionRange(text.length, text.length)}
        className="rewriting person-fact-text"
        rows={1}
        maxLength={300}
        aria-label={FIELDS[bucket]}
        placeholder={FIELDS[bucket]}
        enterKeyHint="done"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
          event.preventDefault()
          done()
        }}
      />
      <div>
        {bucket === 'dated_cue' ? <label>哪一天<input ref={day} className="input" type="date" required data-empty={asOf ? undefined : ''} value={asOf} onChange={(event) => setAsOf(event.target.value)} /></label> : null}
        {bucket === 'recent' ? <label>记到哪天<input className="input" type="date" data-empty={expiresAt ? undefined : ''} value={expiresAt} onChange={(event) => setExpires(event.target.value)} /></label> : null}
        <label>说到什么时想起<input className="input" maxLength={80} value={recallHint} onChange={(event) => setHint(event.target.value)} /></label>
      </div>
      <div>
        <GlassButton type="submit" disabled={!ready}>保存</GlassButton>
        <GlassButton tone="bare" onClick={() => onDone(null)}>取消</GlassButton>
      </div>
    </form>
  )
}

export const bucketName = (bucket: ImpressionBucket): string => WORDS.bucket[bucket]
