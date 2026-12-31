/* The field: what one writes, what goes along with it, and one round button that is always the next thing to do. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { fileWord } from '../../words.js'
import { Painted, mix, rgba } from '../../art/index.js'
import type { Paint } from '../../art/index.js'
import { GlassIcon, IconButton } from '../../ui/Controls.js'
import { useMenu } from '../../ui/Menu.js'
import type { MenuList } from '../../ui/Menu.js'
import { enter, isDomElement, isReducedMotion, leave } from '../../ui/motion.js'
import { useEscape } from '../../ui/useEscape.js'
import type { SheetDetent } from '../../store.js'
import type { Along } from './bring.js'
import { fileIcon } from './Prose.js'
import { useDictation } from './dictation.js'
import { launchFrom } from './lift.js'
import type { Launch } from './lift.js'
import { PICTURES } from './sending.js'
import type { Draft } from './sending.js'
import type { Viewing } from './Viewer.js'

/** Six lines; more scroll inside. */
const TALLEST = 132
/** Held longer than this, the microphone listens until it is let go. */
const HELD = 480

export interface ComposerProps {
  readonly detent: SheetDetent
  /** Off the record. */
  readonly whisper: boolean
  readonly answering: boolean
  readonly canHear: boolean
  readonly drafts: readonly Draft[]
  readonly uploading: boolean
  readonly along: Along | null
  readonly note: string
  readonly picturesOnly: boolean
  /** What can be brought along besides photos and files. */
  readonly more: () => MenuList
  readonly onNote: (words: string) => void
  readonly onAttach: (files: readonly File[]) => void
  readonly onDiscard: (draft: Draft) => void
  readonly onLeaveOut: () => void
  readonly onView: (picture: Viewing) => void
  /** False: it was not taken, and the words stay in the field. */
  readonly onSend: (words: string, from: Launch | null) => boolean
  readonly onRaise: (write: boolean) => void
  readonly onStop: () => void
  readonly onSpeak: () => void
  /** Words that come back into the field, from a message that was turned down. */
  readonly given?: { readonly turn: number; readonly words: string } | undefined
}

export function Composer(props: ComposerProps) {
  const { detent, whisper, answering, canHear, drafts, uploading, along, note, given, onNote, onAttach, onLeaveOut, onRaise, onSend } = props
  const form = useRef<HTMLFormElement | null>(null)
  const field = useRef<HTMLTextAreaElement | null>(null)
  const picker = useRef<HTMLInputElement | null>(null)
  const [open, setOpen] = useState('')
  const [secret, setSecret] = useState('')
  /** Pressed while something is still being put in: it goes as soon as that is there. */
  const [soon, setSoon] = useState(false)
  const menu = useMenu()
  const words = whisper ? secret : open
  const setWords = whisper ? setSecret : setOpen
  const carries = !whisper && (along !== null || drafts.length > 0)
  const empty = !words.trim() && !carries
  const does = empty ? (answering ? 'stop' : whisper ? 'send' : 'speak') : 'send'
  /** Talking aloud is kept, so it is not offered off the record: there is nothing to press until there are words. */
  const idle = whisper && empty && !answering

  /** While it listens the round button means: write it down, and off it goes. */
  const straight = useRef(false)
  const heard = useCallback((said: string): void => {
    if (straight.current) setSoon(true)
    setOpen((now) => (now && !/\s$/.test(now) && /[\w]$/.test(now) ? now + ' ' : now) + said)
    field.current?.focus({ preventScroll: true })
  }, [])
  const ear = useDictation(canHear && !whisper, heard, onNote)
  const hears = ear.phase !== null
  useEscape('voice', hears, ear.drop)
  useEffect(() => { if (detent === 'peek' && hears) ear.drop() }, [detent])
  useLayoutEffect(() => { if (!whisper) setSecret('') }, [whisper])
  useEffect(() => {
    if (!given) return
    setOpen((now) => (now.trim() ? `${given.words}\n${now}` : given.words))
    field.current?.focus({ preventScroll: true })
  }, [given])

  /* it grows with its words */
  const tall = useRef(0)
  useLayoutEffect(() => {
    const area = field.current
    if (!isDomElement(area)) return
    area.style.height = 'auto'
    const height = Math.min(TALLEST, area.scrollHeight)
    area.style.height = `${height}px`
    area.style.overflowY = area.scrollHeight > TALLEST + 1 ? 'auto' : 'hidden'
    if (tall.current && height !== tall.current && height < TALLEST && !isReducedMotion()) area.animate([{ transform: `translateY(${height - tall.current}px)` }, { transform: 'none' }], { duration: 190, easing: 'cubic-bezier(.22,1,.36,1)' })
    tall.current = height
  }, [words, whisper, detent === 'peek'])

  const submit = (): void => {
    if (empty || hears) return
    if (uploading && !whisper) return setSoon(true)
    setSoon(false)
    const area = field.current
    if (!onSend(words.trim(), area && launchFrom(area))) return
    setWords('')
    area?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 140, fill: 'backwards' })
    if (detent === 'peek') onRaise(false)
  }
  useEffect(() => {
    if (soon && !uploading && !hears) submit()
  }, [soon, uploading, hears])

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (hears) {
      straight.current = true
      return ear.finish()
    }
    if (does === 'stop') props.onStop()
    else if (does === 'speak') props.onSpeak()
    else submit()
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    } else if (event.key === 'Backspace' && !event.currentTarget.value && along) {
      event.preventDefault()
      onLeaveOut()
    }
  }

  const choose = (accept: string): void => {
    if (!picker.current) return
    picker.current.accept = accept
    picker.current.click()
  }
  const bring = (button: HTMLElement): void => {
    menu.open(button, {
      title: '添加附件', width: 262,
      items: [
        { label: '照片', icon: 'photo', run: () => choose(PICTURES.join(',')) },
        !props.picturesOnly && { label: '文件', icon: 'file', run: () => choose('') },
        ...props.more(),
      ],
    })
  }

  const pressed = useRef(0)
  const label = hears ? '说完就发' : { send: '发送', stop: '停止回复', speak: '说出来' }[does]
  return (
    <form className="composer" ref={form} data-hears={hears ? '' : undefined} data-carries={carries ? '' : undefined} onSubmit={onSubmit}
      onMouseDown={(event) => {
        // the keyboard stays up while one sends, dictates or takes something along
        if (event.target instanceof Element && event.target.closest('button') && document.activeElement === field.current) event.preventDefault()
      }}>
      {note ? <p className="field-note" role="alert">{note}</p> : null}
      {!whisper && along ? <AlongPane key={along.line} along={along} onLeaveOut={onLeaveOut} /> : null}
      {!whisper && drafts.length > 0 ? <ul className="carries" aria-label="附件">{drafts.map((draft) => <DraftPane key={draft.id} draft={draft} onView={props.onView} onDiscard={props.onDiscard} />)}</ul> : null}
      {whisper ? <span className="field-start" /> : (
        <button type="button" className="icon-btn field-plus" aria-label={hears ? '不要了' : '添加附件'} aria-haspopup={hears ? undefined : 'menu'} onClick={(event) => (hears ? ear.drop() : bring(event.currentTarget))}>
          <GlassIcon name="plus" size={20} />
        </button>
      )}
      <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={(event) => { onAttach(Array.from(event.target.files ?? [])); event.target.value = '' }} />
      <div className="field-pen">
        <textarea
          ref={field} rows={1} value={words} autoComplete="off" enterKeyHint="send" readOnly={hears} spellCheck={false}
          aria-label={whisper ? '给 Kin 的悄悄话' : '写给 Kin'} placeholder={whisper ? '说句悄悄话' : carries ? '想说点什么' : '和 Kin 说点什么'}
          onChange={(event) => { setWords(event.target.value); if (note) onNote('') }}
          onKeyDown={onKey}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length === 0 || whisper) return
            if (!event.clipboardData.types.includes('text/plain')) event.preventDefault()
            onAttach(files)
          }}
        />
        {hears ? <Heard level={ear.level} writing={ear.phase === 'writing'} /> : null}
      </div>
      {canHear && !whisper ? (
        <button
          type="button" className="icon-btn field-mic" aria-label={hears ? '写下来' : '听写'} aria-pressed={hears} data-busy={ear.phase === 'writing' ? '' : undefined}
          onPointerDown={(event) => {
            if (event.button !== 0 || hears) return
            pressed.current = performance.now()
            straight.current = false
            ear.start()
          }}
          onClick={(event) => {
            // a tap keeps listening, a longer press listens until it is let go
            const short = pressed.current > 0 && performance.now() - pressed.current < HELD
            const began = pressed.current > 0
            pressed.current = 0
            if (began && short) return
            if (hears) ear.finish()
            else if (event.detail === 0) {
              straight.current = false
              ear.start()
            }
          }}
        >
          <GlassIcon name={hears ? 'check' : 'mic'} size={20} />
        </button>
      ) : null}
      <IconButton name="chev-up" label="打开对话" size={20} className="field-raise" onClick={() => onRaise(true)} />
      <button type="submit" className="icon-btn send" data-does={hears ? 'send' : does} data-busy={soon ? '' : undefined} disabled={idle} aria-label={label} title={idle ? undefined : label}>
        <span data-of="speak"><GlassIcon name="speak" size={20} /></span>
        <span data-of="send"><GlassIcon name="up" size={20} /></span>
        <span data-of="stop"><GlassIcon name="halt" size={20} /></span>
      </button>
    </form>
  )
}

function AlongPane({ along, onLeaveOut }: { readonly along: Along; readonly onLeaveOut: () => void }) {
  const node = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => { if (isDomElement(node.current)) enter(node.current, { scale: 0.95, distance: 10, spring: 'lens' }) }, [])
  const out = (): void => {
    if (isDomElement(node.current)) void leave(node.current, { distance: 6 }).then(onLeaveOut)
    else onLeaveOut()
  }
  return (
    <div className="along" ref={node}>
      <span className="along-mark"><GlassIcon name={along.icon} size={17} /></span>
      <span className="along-text"><small>{along.kind}</small><b>{along.label}</b></span>
      <IconButton name="close" label="移除附件" size={16} onClick={out} />
    </div>
  )
}

function DraftPane({ draft, onView, onDiscard }: { readonly draft: Draft } & Pick<ComposerProps, 'onView' | 'onDiscard'>) {
  const node = useRef<HTMLLIElement | null>(null)
  useLayoutEffect(() => { if (isDomElement(node.current)) enter(node.current, { scale: 0.9, distance: 10, spring: 'lens' }) }, [])
  const out = (): void => {
    if (isDomElement(node.current)) void leave(node.current, { distance: 6, scale: 0.9 }).then(() => onDiscard(draft))
    else onDiscard(draft)
  }
  const waiting = draft.kind === 'file' && !draft.staged
  return (
    <li ref={node} data-kind={draft.kind} data-waiting={waiting ? '' : undefined}>
      {draft.kind === 'image' ? (
        <button type="button" className="carry-picture" aria-label="看大图" onClick={(event) => onView({ src: draft.url, alt: '附件图片', from: event.currentTarget })}><img src={draft.url} alt="" draggable={false} /></button>
      ) : (
        <span className="file-pane" role={waiting ? 'status' : undefined} aria-label={waiting ? `${fileWord(draft.file.name)}正在放上来` : undefined}>
          <GlassIcon name={fileIcon(draft.file.name)} size={18} /><span><b>{fileWord(draft.file.name)}</b><small>{draft.file.name}</small></span>
        </span>
      )}
      <IconButton name="close" label="移除附件" size={13} className="carry-off" onClick={out} />
    </li>
  )
}

/** What the microphone hears, running towards the pen. */
function Heard({ level, writing }: { readonly level: () => number; readonly writing: boolean }) {
  const [paint] = useState(() => heardPaint(level))
  return <span className="heard" data-writing={writing ? '' : undefined} role="status" aria-label={writing ? '正在写下来' : '在听'}><Painted paint={paint} fps={60} /></span>
}
const EACH = 58
function heardPaint(level: () => number): Paint {
  const levels: number[] = []
  let last = 0
  return ({ ctx, width, height, palette }) => {
    const now = performance.now()
    if (now - last > EACH) {
      last = now
      levels.push(Math.max(0.07, level()))
      if (levels.length > 160) levels.shift()
    }
    const tone = mix(palette.lum, palette.spec, 0.5)
    ctx.lineCap = 'round'
    ctx.lineWidth = 2
    levels.forEach((value, index) => {
      const x = width - 4 - (levels.length - 1 - index + (now - last) / EACH) * 5.5
      if (x < 3) return
      const half = value * height * 0.42
      ctx.strokeStyle = rgba(tone, Math.min(1, x / (width * 0.4)) * 0.9)
      ctx.beginPath()
      ctx.moveTo(x, height / 2 - half)
      ctx.lineTo(x, height / 2 + half)
      ctx.stroke()
    })
  }
}
