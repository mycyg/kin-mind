/* The field at the foot of a room: whom it is for at the left, one round key at the right, and nothing else. */
import { KinWordmark } from '../../../art/index.js'
import { useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import { seatOf } from '../../../../steward/work-helpers.js'
import type { LgWork } from '../../lg-fetch.js'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import type { MenuAnchor, MenuList } from '../../../ui/Menu.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { isThumb } from '../../../ui/pane.js'
import { takeUp } from '../../../ui/take-up.js'
import { beside, helperName, known, WORDS } from '../../../words.js'
import type { Orchestration } from '../LaunchComposer.js'
import { allowedProfiles } from './Crew.js'
import type { Draft } from './drafts.js'
import { EVERYONE } from './drafts.js'
import { faceNode, FaceOf, isKin } from './faces.js'
import { draftField } from './text.js'

export interface Address {
  target?: string
  /** It asks before it does anything, and this counts as the yes. */
  agreed?: boolean
  /** These words answer what was asked. */
  answers?: boolean
}

interface ComposerProps {
  item: LgWork
  orchestration: Orchestration
  draft: Draft
  edit: (change: Partial<Draft>) => void
  /** Who has asked something, and whether there are keys for it as well. The next words are for them, unless one turns to somebody else. */
  asked?: { id: string; by: string | undefined; keys: boolean }
  send: (text: string, to: Address) => void
  field: RefObject<HTMLTextAreaElement>
}

const GROWS = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content')
/** An @ that begins a name, and not the middle of an address. */
const CALLS = /(?:^|[^\w.@＠-])[@＠]$/

export function Composer({ item, orchestration, draft, edit, asked, send, field }: ComposerProps) {
  const { profiles } = orchestration
  const menu = useMenu()
  const composing = useRef(false), ruler = useRef<CanvasRenderingContext2D | null>(null), note = useRef<HTMLDivElement>(null)
  const helpers = draft.text.includes('@kin-ref:') ? [] : allowedProfiles(item, orchestration)
  const [alone] = !item.swarm && item.allowedSpecialists?.length === 1 ? item.allowedSpecialists : []
  const held = draft.text ? draft.held : undefined
  const wanted = held?.to ?? draft.target ?? asked?.by
  const target = isKin(wanted) || (wanted === EVERYONE && helpers.length < 2) ? undefined : wanted
  const asks = (id: string | undefined) => !!asked && (isKin(asked.by) ? isKin(id) : asked.by === id)
  const answers = asks(target) && (!draft.text || held?.ask === asked?.id)
  const helper = helpers.find((one) => one.id === target)
  const missing = !answers && !!target && target !== EVERYONE && !helper
  const name = target === EVERYONE ? '大家' : helperName(target ?? alone ?? 'kin', profiles)
  const asksFirst = !answers && !!helper && (seatOf(item, helper.id)?.mode ?? helper.approvalMode) === 'human-approve'
  const text = draft.text.trim()
  const ready = !!text && !missing && !asksFirst

  useLayoutEffect(() => {
    const node = field.current
    if (GROWS || !node?.style) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(120, node.scrollHeight)}px`
  }, [draft.text, field])

  const go = () => {
    if (!text) { field.current?.focus(); return }
    if (ready) { send(text, { target, answers }); return }
    // it cannot go like this; the line that says why catches the eye instead
    if (!isReducedMotion()) note.current?.animate?.([{ filter: 'brightness(1)' }, { filter: 'brightness(1.6)' }, { filter: 'brightness(1)' }], { duration: 460 })
  }
  const choose = (id: string, words = draft.text) => {
    edit({ target: id, text: words, why: false, held: words ? { to: id, ask: asks(id) ? asked?.id : undefined } : undefined })
    if (!isThumb()) takeUp(field.current)
  }
  const people = (words?: string): MenuList => [
    { value: 'kin', label: 'Kin', lead: faceNode({ profiles }), run: () => choose('kin', words) },
    ...helpers.map(({ id, approvalMode }) => ({
      value: id, label: helperName(id, profiles), hint: known(seatOf(item, id)?.mode ?? approvalMode, WORDS.tierShort), lead: faceNode({ id, profiles, quota: orchestration.quotas.get(id) }), run: () => choose(id, words),
    })),
    helpers.length > 1 && '-',
    helpers.length > 1 && { value: EVERYONE, label: '大家', lead: faceNode({ id: EVERYONE, profiles }), run: () => choose(EVERYONE, words) },
  ]
  const askWhom = (anchor: MenuAnchor, words?: string) => menu.open(anchor, { title: '选择接收人', width: 264, value: target ?? 'kin', items: people(words) })

  /** Whom they are for is settled with the first letter: a question that comes in later does not take them for its answer. */
  const write = (value: string) => edit({ text: value, held: value ? held ?? { to: target ?? 'kin', ask: answers ? asked?.id : undefined } : undefined })

  /** A name is called with @ where it would be written. */
  const called = (value: string, caret: number) => {
    const node = field.current
    if (composing.current || !helpers.length || !node || value.length <= draft.text.length || !CALLS.test(value.slice(0, caret))) return
    ruler.current ??= document.createElement('canvas').getContext('2d')
    const box = node.getBoundingClientRect(), line = value.slice(0, caret).split('\n').at(-1) ?? ''
    if (ruler.current) ruler.current.font = getComputedStyle(node).font
    const x = box.left + 8 + Math.min(box.width - 40, (ruler.current?.measureText(line).width ?? 0) % box.width)
    askWhom({ x, y: box.top + 2 }, value.slice(0, caret - 1) + value.slice(caret))
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      go()
    } else if (event.key === 'Backspace' && !draft.text && target) {
      event.preventDefault()
      choose('kin')
    }
  }

  const hint = draft.why ? '请输入拒绝原因'
    : answers ? (asked?.keys ? '自定义回复' : beside('回答', name))
      : target ? beside('对', name, '说')
        : item.state === 'running' ? '说说你的想法' : '补充任务要求'
  return <div className="room-composer">
    {missing ? <div className="room-note" ref={note} role="status"><span>{beside(name, '已退出任务，请更换接收人')}</span></div>
      : asksFirst && text ? <div className="room-note" ref={note} role="status">
        <span>{beside(name, '需要逐项审批，发送即允许本次操作')}</span>
        <GlassButton onClick={() => send(text, { target, agreed: true })}>允许并发送</GlassButton>
      </div> : null}
    <div className="room-line">
      {helpers.length > 0 ? <button type="button" className="room-to" aria-label={beside('更换接收人，当前为', name)} aria-haspopup="menu" onClick={(event) => askWhom(event.currentTarget)}>
        <FaceOf id={target} profiles={profiles} quota={target ? orchestration.quotas.get(target) : undefined} /><span>{isKin(target) ? <KinWordmark /> : name}</span><GlassIcon name="chev-down" size={13} />
      </button> : <span className="room-to" data-still=""><FaceOf id={alone} profiles={profiles} quota={alone ? orchestration.quotas.get(alone) : undefined} /><span>{isKin(target ?? alone) ? <KinWordmark /> : name}</span></span>}
      <textarea ref={field} rows={1} aria-label={hint} placeholder={hint} enterKeyHint="send"
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} onKeyDown={onKeyDown}
        {...draftField(draft.text, (value, caret) => { write(value); called(value, caret) })} />
      <button type="button" className="send icon-btn" aria-label="发送" data-empty={text ? undefined : ''} aria-disabled={ready ? undefined : true} onClick={go}><GlassIcon name="up" /></button>
    </div>
  </div>
}
