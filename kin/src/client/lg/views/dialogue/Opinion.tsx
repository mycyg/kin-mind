/* What somebody else says to a sentence of hers: a slip laid under it that grows from "may they read it" to an answer. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { api } from '../../../api.js'
import type { WorkOutput } from '../../../api.js'
import type { OpinionSelection } from '../../../../steward/swarm-contracts.js'
import { Face } from '../../art/index.js'
import { GlassButton, IconButton } from '../../ui/Controls.js'
import { useMenu } from '../../ui/Menu.js'
import type { MenuEntry } from '../../ui/Menu.js'
import { E, enter, isDomElement, isReducedMotion } from '../../ui/motion.js'
import { Again } from '../../ui/Quiet.js'
import { beside, helperName, known, sayError, WORDS } from '../../words.js'
import { Prose } from './Prose.js'

const ROUTE = 'api/kin/chat/second-opinion'
const LOOK_AGAIN = 3000

interface Review {
  readonly requestId: string
  readonly specialistId: string
  readonly state: 'running' | 'completed' | 'failed' | 'cancelled'
  readonly runId?: string
  readonly summary?: string
  readonly truncated?: boolean
  readonly reason?: string
  readonly delivered?: boolean
  readonly approval?: { readonly approvalId: string }
}
/** A host that answers at once sends the words and no request to ask after. */
type Answer = Partial<Review> & { readonly text?: string }

/** Somebody has just been asked from the menu of the message. */
export interface Asked { readonly helper: string; readonly consumed: () => void }

export interface OpinionsProps {
  readonly selection: OpinionSelection
  readonly asked?: Asked | undefined
  readonly helpers: (pick: (id: string) => void) => readonly MenuEntry[]
  /** The message it is about. */
  readonly turnOf: () => HTMLElement | null
}

export function Opinions({ selection, asked, helpers, turnOf }: OpinionsProps) {
  const { sessionId } = selection
  const [reviews, setReviews] = useState<readonly Review[]>([])
  const [away, setAway] = useState<readonly string[]>([])
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const put = useCallback((review: Review): void => {
    if (alive.current) setReviews((all) => (all.some((one) => one.requestId === review.requestId) ? all.map((one) => (one.requestId === review.requestId ? review : one)) : [...all, review]))
  }, [])

  // what was asked before the page was opened again; only for what one has come to see, a long talk would ask a hundred times
  const [met, setMet] = useState(false)
  useEffect(() => {
    const turn = turnOf()
    if (met || !turn || typeof IntersectionObserver !== 'function') return undefined
    const observer = new IntersectionObserver((now) => { if (now.some((entry) => entry.isIntersecting)) setMet(true) })
    observer.observe(turn)
    return () => observer.disconnect()
  }, [met])
  useEffect(() => {
    if (!met) return undefined
    let here = true
    api<{ requests?: Review[] }>(ROUTE, { action: 'list', sessionId, selection }).then(({ requests }) => {
      if (here && Array.isArray(requests)) setReviews((all) => [...requests.filter((one) => !all.some((other) => other.requestId === one.requestId)), ...all])
    }, () => undefined)
    return () => { here = false }
  }, [met, sessionId, selection.messageId])

  const ask = useCallback(async (specialistId: string): Promise<void> => {
    const requestId = crypto.randomUUID()
    put({ requestId, specialistId, state: 'running' })
    try {
      const receipt = await api<Answer>(ROUTE, { action: 'start', selection, specialistId, requestId })
      if (receipt.requestId === undefined && receipt.text) return put({ requestId, specialistId, state: 'completed', summary: receipt.text })
      // the receipt says neither what is needed nor what came of it
      put(await api<Review>(ROUTE, { action: 'status', sessionId, requestId }))
    } catch (error) {
      put({ requestId, specialistId, state: 'failed', reason: sayError(error, 'act') })
    }
  }, [put, selection, sessionId])
  useEffect(() => {
    if (!asked) return
    // Consume the menu choice once. Reopening the sheet only lists existing reviews.
    asked.consumed()
    void ask(asked.helper)
  }, [asked, ask])

  return <>{reviews.filter(({ requestId, state }) => state !== 'cancelled' && !away.includes(requestId)).map((review) => (
    <Slip key={review.requestId} review={review} sessionId={sessionId} put={put} ask={ask} helpers={helpers} onAway={() => setAway((all) => [...all, review.requestId])} />
  ))}</>
}

interface SlipProps {
  readonly review: Review
  readonly sessionId: string
  readonly put: (review: Review) => void
  readonly ask: (helper: string) => Promise<void>
  readonly helpers: (pick: (id: string) => void) => readonly MenuEntry[]
  readonly onAway: () => void
}

function Slip({ review, sessionId, put, ask, helpers, onAway }: SlipProps) {
  const { requestId, specialistId, state, approval, delivered } = review
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState('')
  const [wrong, setWrong] = useState('')
  const [more, setMore] = useState<Pick<WorkOutput, 'text' | 'nextOffset'> | null>(null)
  const node = useRef<HTMLElement | null>(null)
  const menu = useMenu()
  const name = helperName(specialistId)
  const scope = { sessionId, requestId }
  useEffect(() => {
    const frame = requestAnimationFrame(() => setOpen(true))
    const timer = setTimeout(() => node.current?.scrollIntoView({ block: 'nearest', behavior: isReducedMotion() ? 'auto' : 'smooth' }), 300)
    return () => { cancelAnimationFrame(frame); clearTimeout(timer) }
  }, [])
  const waits = state === 'running' && !busy
  useEffect(() => {
    if (!waits) return undefined
    let active = true, reading = false
    const timer = setInterval(async () => {
      if (document.hidden || reading) return
      reading = true
      try {
        const next = await api<Review>(ROUTE, { ...scope, action: 'status' })
        if (active && next.requestId === requestId) { setWrong(''); put(next) }
      } catch (error) {
        if (!active) return
        if ((error as { status?: number }).status === 410) put({ ...review, state: 'cancelled' })
        else setWrong(sayError(error, 'read'))
      } finally { reading = false }
    }, LOOK_AGAIN)
    return () => { active = false; clearInterval(timer) }
  }, [waits, requestId, sessionId])

  const away = (): void => {
    setOpen(false)
    setTimeout(onAway, isReducedMotion() ? 0 : 430)
  }
  const act = async (what: string, run: () => Promise<void>): Promise<void> => {
    setBusy(what)
    setWrong('')
    try { await run() } catch (error) { setWrong(sayError(error, 'act')) } finally { setBusy('') }
  }
  const allow = (yes: boolean) => act(yes ? 'allow' : 'deny', async () => {
    const next = await api<Review>(ROUTE, { ...scope, action: 'approve', approvalId: approval?.approvalId, allow: yes })
    if (yes) put(next)
    else away()
  })
  const tell = () => act('tell', async () => {
    await api(ROUTE, { ...scope, action: 'tell' })
    put({ ...review, delivered: true })
  })
  const readOn = () => act('more', async () => {
    const before = more?.text ?? review.summary ?? ''
    const page = await api<WorkOutput>(ROUTE, { ...scope, action: 'output', offset: more?.nextOffset ?? Array.from(before).length })
    setMore({ text: before + page.text, nextOffset: page.nextOffset })
  })
  const stop = () => act('stop', async () => {
    const next = await api<Review>(ROUTE, { ...scope, action: 'cancel' })
    if (next.state === 'cancelled') away()
    else put(next)
  })
  const others = (
    <GlassButton tone="bare" onClick={(event) => menu.open(event.currentTarget, { title: '再问问别人', items: helpers((id) => void ask(id)) })}>再问问别人</GlassButton>
  )

  const asks = state === 'running' && approval
  return (
    <section ref={node} className="second fold" data-open={open ? '' : undefined} aria-label={beside(name, '怎么说')}>
      <div>
        <Stage of={asks ? 'ask' : state}>
          <header className="second-head">
            <Face id={specialistId} name={name} busy={state === 'running' && !asks} size={26} />
            <b>{name}</b>
            <span role="status">{asks ? '等待审批' : state === 'running' ? WORDS.opinion.running : ''}</span>
            {state === 'running' ? null : <IconButton name="close" label="收起" size={16} className="second-close" onClick={away} />}
          </header>
          {asks ? <p className="second-body">{beside(name, '只会看到这句话，和这句话用到的东西。')}</p> : null}
          {state === 'completed' ? <div className="second-body"><Prose text={more?.text ?? review.summary ?? ''} /></div> : null}
          {state === 'failed' ? <p className="second-body">{known(review.reason ?? '', WORDS.opinion) ?? (sayError(review.reason, 'act') || WORDS.opinion.failed)}</p> : null}
          {wrong ? <p className="second-wrong" role="alert">{wrong}</p> : null}
          <div className="second-acts">
            {asks ? <><GlassButton tone="solid" busy={busy === 'allow'} onClick={() => void allow(true)}>允许</GlassButton><GlassButton tone="bare" disabled={busy !== ''} onClick={() => void allow(false)}>拒绝</GlassButton></> : null}
            {state === 'running' && !asks ? <GlassButton tone="bare" disabled={busy !== ''} onClick={() => void stop()}>不看了</GlassButton> : null}
            {state === 'completed' ? (
              <>
                {delivered ? <span className="second-told" role="status">Kin 知道了</span> : <GlassButton tone="solid" busy={busy === 'tell'} onClick={() => void tell()}>告诉 Kin</GlassButton>}
                {review.truncated && (!more || more.nextOffset !== undefined) ? <GlassButton tone="bare" busy={busy === 'more'} onClick={() => void readOn()}>接着往下看</GlassButton> : null}
                {others}
              </>
            ) : null}
            {state === 'failed' ? <><Again text="再试一次" onClick={() => { away(); void ask(specialistId) }} />{others}</> : null}
          </div>
        </Stage>
      </div>
    </section>
  )
}

/** One slip, several moments: it grows or shrinks to what it says now. */
function Stage({ of, children }: { readonly of: string; readonly children: ReactNode }) {
  const node = useRef<HTMLDivElement | null>(null)
  const height = useRef(0)
  useLayoutEffect(() => {
    const now = node.current
    if (!isDomElement(now)) return
    const [from, to] = [height.current, now.offsetHeight]
    if (from > 0 && from !== to && !isReducedMotion()) {
      now.animate([{ height: `${from}px` }, { height: `${to}px` }], { ...E.settle })
      Array.from(now.children).slice(1).forEach((child, index) => { if (isDomElement(child)) enter(child, { distance: 8, scale: 1, delay: index * 40 }) })
    }
  }, [of])
  useLayoutEffect(() => { height.current = node.current?.offsetHeight ?? 0 })
  return <div className="second-in" ref={node}>{children}</div>
}
