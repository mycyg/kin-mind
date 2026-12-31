/* A letter one may not open yet, one that has been opened, and one that is being written. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { invalidateApi, readLetter, sealLetter } from '../../lg-fetch.js'
import { GlassButton, IconButton } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { isReducedMotion, release } from '../../../ui/motion.js'
import { Again, Waiting } from '../../../ui/Quiet.js'
import { daysUntil, msOf, sayDate, sayDay, sayError } from '../../../words.js'
import type { Desk } from './acts.js'
import { YEAR, dayAhead, namedDays } from './days.js'
import { sealOf } from './Leaf.js'
import { Phrases } from '../../../ui/Phrases.js'
import type { PageOf } from './shelf.js'
import { Wax } from './Wax.js'
import { Year } from './Year.js'

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function LetterPage({ page, desk }: { readonly page: PageOf<'letter'>; readonly desk: Desk }) {
  const { letter } = page
  const { now, zone, place } = desk
  const opened = letter.state === 'opened'
  const due = (msOf(letter.unlock_at, zone) ?? Infinity) <= now
  const [text, setText] = useState<string>()
  const [breaking, setBreaking] = useState(false)
  const [trouble, setTrouble] = useState('')
  const wax = useRef<HTMLButtonElement | null>(null)

  const read = async (): Promise<void> => {
    setTrouble('')
    try {
      const { text: words } = await readLetter(letter.id)
      if (!opened) {
        setBreaking(true)
        await wait(isReducedMotion() ? 0 : 620)
      }
      setText(words)
      if (!opened) void desk.again(['letters'])
    } catch (error) {
      setTrouble(sayError(error, 'read'))
    }
  }
  useEffect(() => {
    if (opened && text === undefined) void read()
    // once, for a letter that is open already
  }, [])

  if (text !== undefined || opened) {
    return <>
      <h2 className="reader-title"><Phrases text={page.title} /></h2>
      {text !== undefined ? <div className="reader-text letter-words">{text.split(/\n{2,}/).map((part, i) => <p key={i}>{part}</p>)}</div>
        : trouble ? <Again onClick={() => void read()} text={trouble} /> : <Waiting lines={4} />}
    </>
  }
  const press = (): void => {
    if (due) return void read()
    if (!isReducedMotion()) wax.current?.animate([{ scale: 1 }, { scale: '.9 .94', offset: 0.3 }, { scale: 1.03, offset: 0.7 }, { scale: 1 }], { duration: 420, easing: 'ease-out' })
    setTrouble(`要到${sayDate(letter.unlock_at, zone)}才拆得开`)
  }
  return <>
    <div className="envelope" data-breaking={breaking ? '' : undefined}>
      <span className="flap" aria-hidden="true" />
      <button ref={wax} type="button" className="wax" aria-label={due ? '拆封' : '火漆'} onClick={press}>{sealOf(letter.kind)}</button>
    </div>
    <h2 className="reader-title"><Phrases text={page.title} /></h2>
    <p className="reader-line" role="status">{trouble || letter.placeholder || `${page.when}的，谁都不能提前拆。`}</p>
    {due ? <GlassButton tone="solid" onClick={() => void read()}>拆封</GlassButton>
      : <Year now={now} tz={place.tz} lat={place.lat} ahead={daysUntil(letter.unlock_at, now, zone) ?? 1} />}
  </>
}

/** A letter that was begun and not sealed waits here. */
let unsaid = ''
export const hasUnsaid = (): boolean => unsaid.trim() !== ''

interface WriteLetterProps {
  readonly desk: Desk
  /** The wax has taken: the sheet folds into its envelope, and then flies to its place on the shelf. */
  readonly onFolding: (id: string) => void
  readonly onSealed: (id: string) => void
}

export function WriteLetter({ desk, onSealed, onFolding }: WriteLetterProps) {
  const { now, zone, place } = desk
  const menu = useMenu()
  const today = dayAhead(now, 0, place.tz)
  // another minute has the same named days
  const named = useMemo(() => namedDays(now, place.tz), [today, place.tz])
  const [ahead, setAhead] = useState(() => named.find((day) => day.ahead > 20)?.ahead ?? 30)
  const [words, setWords] = useState(unsaid)
  const [hint, setHint] = useState('长按封存')
  const [taken, setTaken] = useState(false)
  const [sealed, setSealed] = useState(false)
  const paper = useRef<HTMLTextAreaElement | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    const pane = desk.pane.current
    paper.current?.setSelectionRange(paper.current.value.length, paper.current.value.length)
    const timer = pane && pane.clientWidth >= 600 ? setTimeout(() => paper.current?.focus({ preventScroll: true }), 320) : undefined
    return () => {
      alive.current = false
      clearTimeout(timer)
    }
  }, [desk.pane])

  const date = dayAhead(now, ahead, place.tz)
  const name = named.find((day) => day.ahead === ahead)?.name
  const far = [name, ahead === 1 ? '明天' : `还有 ${ahead} 天`].filter(Boolean).join('，')

  const seal = async (): Promise<void> => {
    setTaken(true)
    setHint('已封存')
    try {
      const letter = await sealLetter(words.trim(), date)
      unsaid = ''
      invalidateApi('api/kin/calendar')
      await wait(isReducedMotion() ? 0 : 260)
      if (alive.current) {
        setSealed(true)
        onFolding(letter.id)
      }
      await Promise.all([desk.again(['letters']), wait(isReducedMotion() ? 0 : 1040)])
      if (alive.current) onSealed(letter.id)
    } catch (error) {
      setTaken(false)
      setHint(sayError(error, 'send').replace('没发出去', '没封上') || '没封上，再试一次')
    }
  }
  const choose = (event: { readonly currentTarget: HTMLElement }): void => {
    const days = [{ ahead: 7, label: '一周后' }, { ahead: 30, label: '一个月后' }, ...named.map((day) => ({ ahead: day.ahead, label: day.name }))].sort((a, b) => a.ahead - b.ahead)
    menu.open(event.currentTarget, {
      title: '拆封日期', value: String(ahead), width: 232,
      items: days.map((day) => ({ label: day.label, value: String(day.ahead), end: sayDate(dayAhead(now, day.ahead, place.tz), zone), run: () => setAhead(day.ahead) })),
    })
  }
  if (sealed) {
    return <div className="envelope sealing"><span className="flap" aria-hidden="true" /><span className="wax" aria-hidden="true">{sealOf('letter')}</span><strong>{`${sayDate(date, zone)}拆封`}</strong></div>
  }
  return <>
    <div className="reader-paper">
      <textarea ref={paper} aria-label="信的内容" placeholder="写给那一天的她" value={words} disabled={taken} onChange={(event) => { unsaid = event.target.value; setWords(event.target.value) }} />
    </div>
    <div className="seal-row">
      <div className="seal-when">
        <div className="seal-day">
          <IconButton name="chev-left" label="早一天" size={16} disabled={taken || ahead <= 1} onClick={() => setAhead(ahead - 1)} />
          <button type="button" className="seal-date" aria-haspopup="menu" disabled={taken} onClick={choose}>{sayDate(date, zone)}</button>
          <IconButton name="chev-right" label="晚一天" size={16} disabled={taken || ahead >= YEAR} onClick={() => setAhead(ahead + 1)} />
          <small>{far}</small>
        </div>
        <Year now={now} tz={place.tz} lat={place.lat} ahead={ahead} named={named} says={`${sayDay(date, now, zone)}，${far}`} onChange={taken ? undefined : setAhead} />
      </div>
      <div className="seal-wax">
        <Wax
          seal={sealOf('letter')} label="长按封存" taken={taken}
          may={() => {
            if (words.trim()) return true
            setHint('先写点什么')
            paper.current?.focus({ preventScroll: true })
            release({ velocity: 300, k: 420, c: 17, onUpdate: (x) => { if (paper.current) paper.current.style.translate = x ? `${x.toFixed(1)}px 0` : '' } })
            return false
          }}
          onHot={(hot) => setHint(hot ? '别松手' : '长按封存')}
          onTaken={() => void seal()}
        />
        <small className="wax-hint" role="status">{hint}</small>
      </div>
    </div>
  </>
}
