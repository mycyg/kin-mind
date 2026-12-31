/* What needs a word from you: the brightest glass of the page, always at hand above the field, one at a time. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { SpecialistQuota } from '../../lg-fetch.js'
import { GlassIcon } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { enter, isDomElement, isReducedMotion, leave, morph } from '../../../ui/motion.js'
import { Phrases } from '../../../ui/Phrases.js'
import { useEscape } from '../../../ui/useEscape.js'
import { tierWord } from '../../../words.js'
import type { AskCard as AskWords, Profiles } from '../../../words.js'
import { choicesIn } from './asks.js'
import type { Ask, Choice } from './asks.js'
import { FaceOf } from './faces.js'
import { useNewLines } from './useNewLines.js'

export type Verdict = 'once' | 'task' | 'no'

/** A card that has just stepped up under the finger does not take the second half of a double click. */
const STEPPED_UP = 420
/** Until the light has run out from the key. */
export const LIGHT = 210

interface AskCardProps {
  ask: Ask
  words: AskWords
  asker: string | undefined
  profiles: Profiles
  quota?: SpecialistQuota
  repeatable: boolean
  /** How many wait behind it. */
  rest: number
  answering: 'yes' | 'no' | undefined
  error?: string
  decide: (verdict: Verdict, key: HTMLElement) => void
  sayNo: (key: HTMLElement) => void
  pick: (choice: Choice, key: HTMLElement) => void
  next: () => void
}

export function AskCard({ ask, words, asker, profiles, quota, repeatable, rest, answering, error, decide, sayNo, pick, next }: AskCardProps) {
  /** Until one has turned it oneself the words say whether what will run stands open. */
  const [turned, setTurned] = useState<boolean>()
  const open = turned ?? words.open
  const menu = useMenu()
  const card = useRef<HTMLElement>(null), allow = useRef<HTMLButtonElement>(null)
  const since = useRef(0)
  useLayoutEffect(() => { since.current = performance.now() }, [])
  useEscape('question', !!turned, () => setTurned(false))
  // where the card has little height what was unfolded comes into sight by itself
  useEffect(() => {
    const node = card.current, key = node?.querySelector<HTMLElement>('.ask-what')
    if (!turned || !node || !key) return undefined
    const timer = setTimeout(() => { if (node.scrollHeight > node.clientHeight + 2) node.scrollTo({ top: key.offsetTop - 6, behavior: isReducedMotion() ? 'auto' : 'smooth' }) }, 240)
    return () => clearTimeout(timer)
  }, [turned])
  useNewLines(card, '.ask-say > div > *', '.ask-say')
  const meant = (act: () => void) => { if (!answering && performance.now() - since.current > STEPPED_UP) act() }

  const choices: Choice[] = ask.kind === 'question' ? [...ask.proposedMode ? [{ label: `切换为${tierWord(ask.proposedMode)}`, mode: ask.proposedMode }] : [], ...choicesIn(ask)] : []
  return <section ref={card} className="ask" data-kind={ask.kind} data-answered={answering} aria-label={words.what} tabIndex={-1}>
    <div className="ask-say">
      <FaceOf id={asker} profiles={profiles} quota={quota} busy={!answering} />
      <div>
        <strong><Phrases text={words.what} clauses /></strong>
        {words.then && <p><Phrases text={words.then} /></p>}
        {error && <p className="ask-lost" role="alert">{error}</p>}
      </div>
      {rest > 0 && <button type="button" className="ask-rest" onClick={next}>还有 {rest} 件</button>}
    </div>
    {ask.kind === 'question' ? choices.length > 0 && <div className="ask-picks">
      {choices.map((choice) => <button type="button" key={choice.label} className="btn" onClick={(event) => { const key = event.currentTarget; meant(() => pick(choice, key)) }}>{choice.label}</button>)}
    </div> : <>
      <div className="ask-acts">
        {words.command && <button type="button" className="ask-what" aria-expanded={open} onClick={() => setTurned(!open)}><GlassIcon name="chev-right" size={14} />执行详情</button>}
        <button type="button" className="btn" onClick={(event) => { const key = event.currentTarget; meant(() => decide('no', key)) }}>拒绝</button>
        <span className="split">
          <button ref={allow} type="button" className="btn" data-solid="" onClick={(event) => { const key = event.currentTarget; meant(() => decide('once', key)) }}>允许</button>
          <button type="button" className="btn" data-solid="" aria-label="更多选项" aria-haspopup="menu" onClick={(event) => {
            const key = event.currentTarget
            menu.open(key, { title: '更多选项', align: 'end', width: 272, items: [
              { label: '本任务内不再询问', hint: repeatable ? undefined : '此操作需要逐次审批', disabled: !repeatable, run: () => { if (allow.current) decide('task', allow.current) } },
              '-',
              { label: '拒绝并说明原因', run: () => sayNo(key) },
            ] })
          }}><GlassIcon name="chev-down" size={16} /></button>
        </span>
      </div>
      <div className="fold" data-open={open ? '' : undefined}><div><pre className="code" data-sideways="" data-short={words.open ? '' : undefined}><code>{words.command.split('\n').map((line, index) => <span key={index}>{line || ' '}</span>)}</code></pre></div></div>
    </>}
  </section>
}

/** The light starts from the key that was pressed. */
export function lightFrom(card: HTMLElement, key: HTMLElement | null): void {
  if (!key) return
  const [a, b] = [card.getBoundingClientRect(), key.getBoundingClientRect()]
  card.style.setProperty('--px', `${b.left - a.left + b.width / 2}px`)
  card.style.setProperty('--py', `${b.top - a.top + b.height / 2}px`)
}

/** The card draws itself together into the line that says what was decided. `change` takes the card away and brings the line; where that line is out of sight there is none, and the card just goes. */
export async function foldInto(card: HTMLElement | null, room: HTMLElement | null, change: () => void, lineOf: () => HTMLElement | null): Promise<void> {
  if (!card || !room || isReducedMotion() || typeof card.animate !== 'function') { flushSync(change); return }
  const [a, b] = [card.getBoundingClientRect(), room.getBoundingClientRect()]
  const ghost = card.cloneNode(true) as HTMLElement
  ghost.inert = true
  ghost.setAttribute('aria-hidden', 'true')
  ghost.setAttribute('data-lifted', '')
  ghost.style.setProperty('--since', `-${LIGHT}ms`)
  Object.assign(ghost.style, { left: `${a.left - b.left}px`, top: `${a.top - b.top}px`, width: `${a.width}px`, height: `${a.height}px` })
  flushSync(change)
  const line = lineOf()
  if (!line) {
    room.append(ghost)
    await leave(ghost, { to: 'below', distance: 16 })
    ghost.remove()
    return
  }
  // the story is still gliding, so the goal is where the line will come to rest
  const story = line.closest('.feed-in'), glide = story ? new DOMMatrixReadOnly(getComputedStyle(story).transform).m42 : 0
  const goal = line.getBoundingClientRect(), rest = document.createElement('i')
  rest.className = 'ask-goal'
  Object.assign(rest.style, { left: `${goal.left - b.left}px`, top: `${goal.top - glide - b.top}px`, width: `${Math.min(goal.width, a.width)}px`, height: `${goal.height}px` }) // glass can be cut smaller, not wider
  room.append(rest, ghost)
  line.style.visibility = 'hidden'
  for (const part of ghost.querySelectorAll(':scope > *, .ask-acts > *')) part.animate({ opacity: 0 }, { duration: 130, fill: 'forwards' }) // on a phone the keys have no box around them
  const shut = morph(rest, ghost, { back: true })
  for (const one of ghost.getAnimations()) one.effect?.updateTiming({ duration: 430, easing: 'cubic-bezier(.5,0,.16,1)' }) // it gathers itself first
  await shut
  ghost.remove()
  rest.remove()
  line.style.visibility = ''
  line.animate([{ background: 'var(--lens)', offset: 0 }], { duration: 700, easing: 'ease-out' })
  ;[...line.children].forEach((part, index) => { if (part instanceof HTMLElement) enter(part, { from: 'here', scale: index ? 1 : 0.4, spring: 'menu', delay: index * 40 }) })
}

/** The place above the field. A card that comes later rises into it. */
export function useStepUp(key: string | undefined) {
  const stand = useRef<HTMLDivElement>(null)
  const before = useRef<string | null | undefined>(null)
  useEffect(() => {
    const was = before.current
    before.current = key
    const card = stand.current?.querySelector<HTMLElement>('.ask')
    if (was === null || key === undefined || was === key || !isDomElement(card)) return
    enter(card, { distance: 26, delay: 60 })
  }, [key])
  return stand
}
