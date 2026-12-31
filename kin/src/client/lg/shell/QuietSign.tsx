/* One quiet sign for everything that is not as usual: no network, she cannot be reached, she rests. The most serious one speaks. */
import { useEffect, useRef, useState } from 'react'
import { enter, isDomElement, leave } from '../ui/motion.js'
import { sayNothingYet, WORDS } from '../words.js'

export interface Condition {
  readonly text: string
  readonly tone: 'warn' | 'rest'
  readonly action?: { readonly label: string; readonly run: () => void } | undefined
}

export type Reach = 'ok' | 'offline' | 'searching' | 'asleep'

const REACH_WORDS: Readonly<Record<Exclude<Reach, 'ok'>, string>> = {
  offline: WORDS.connection.offline,
  searching: WORDS.connection.looking,
  asleep: WORDS.connection.asleep,
}
/** The same when there is nothing from last time to look at. */
const NOTHING_YET: typeof REACH_WORDS = { offline: sayNothingYet(null, false), searching: WORDS.connection.looking, asleep: sayNothingYet({ status: 503 }) }
export const reachSays = (reach: Exclude<Reach, 'ok'>, hasLast: boolean): string => (hasLast ? REACH_WORDS : NOTHING_YET)[reach]

/** Something in between answers for a computer that does not. */
const GATEWAY = [502, 503, 504]
/** A single lost answer is nothing. */
const PATIENCE = 9000

function useOnline(): boolean {
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false)
  useEffect(() => {
    const look = (): void => setOnline(navigator.onLine !== false)
    window.addEventListener('online', look)
    window.addEventListener('offline', look)
    return () => {
      window.removeEventListener('online', look)
      window.removeEventListener('offline', look)
    }
  }, [])
  return online
}

/** Whether the network is there and whether she answers, read from a question that is asked again and again. */
export function useReach({ error, errorStatus }: { readonly error?: string | undefined; readonly errorStatus?: number | undefined }): Reach {
  const online = useOnline()
  const lost = error !== undefined && (errorStatus === undefined || GATEWAY.includes(errorStatus))
  const [long, setLong] = useState(false)
  useEffect(() => {
    if (!lost) {
      setLong(false)
      return undefined
    }
    const timer = setTimeout(() => setLong(true), PATIENCE)
    return () => clearTimeout(timer)
  }, [lost])
  if (!online) return 'offline'
  if (!lost || !long) return 'ok'
  return errorStatus === undefined ? 'searching' : 'asleep'
}

export function QuietSign({ condition }: { readonly condition: Condition | null }) {
  const nodeRef = useRef<HTMLDivElement | null>(null)
  // its words stay until it has gone
  const [shown, setShown] = useState(condition)
  if (condition !== null && condition !== shown) setShown(condition)
  const here = condition !== null
  useEffect(() => {
    const node = nodeRef.current
    if (!isDomElement(node)) return
    if (here) enter(node, { from: 'below', distance: 10, scale: 0.94, spring: 'lens' })
    else void leave(node, { to: 'below', distance: 8 }).then(() => setShown((now) => (now === shown ? null : now)))
  }, [here])
  if (shown === null) return null
  return (
    <div ref={nodeRef} className="quiet-sign glass" role="status" data-tone={shown.tone}>
      <span>{shown.text}</span>
      {shown.action ? (
        <button type="button" onClick={shown.action.run}>
          {shown.action.label}
        </button>
      ) : null}
    </div>
  )
}
