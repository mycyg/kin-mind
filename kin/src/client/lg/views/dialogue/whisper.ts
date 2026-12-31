/* What is said off the record. It lives in here and nowhere else: not in the log, not in a store, not on disk, and it goes when the glass clears. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { stripInternalMarkers } from '../../../../compaction-text.js'
import { whisperDeltas } from '../../../../whisper-text.js'
import { streamEphemeralChat } from '../../../api.js'
import type { EphemeralTurn } from '../../../api.js'
import { sayError } from '../../words.js'
import type { Hers, Mine } from './turns.js'

const MOST = 4000
const REMEMBERS = 20

/** A whisper never looks anything up, even if a reference is only half there. */
const erase = (text: string): string => stripInternalMarkers(text).replace(/@kin-ref:[A-Za-z0-9_-]*/g, '（内容已撤回）')
const withoutHalfReference = (text: string): string => {
  const at = text.lastIndexOf('@')
  return at >= 0 && '@kin-ref:'.startsWith(text.slice(at)) ? text.slice(0, at) : text
}

interface Whispered extends EphemeralTurn { readonly key: string; readonly at: number }
export interface Whispers {
  readonly rows: readonly (Mine | Hers)[]
  readonly answering: boolean
  /** One sentence about what went wrong. */
  readonly wrong: string
  /** She was stopped, or did not get to the end; asked again, she begins anew. */
  readonly again: (() => void) | undefined
  readonly mood: boolean
  readonly setMood: (on: boolean) => void
  readonly send: (text: string) => boolean
  readonly stop: () => void
  /** Everything said here is dropped, and what is still on its way is not waited for. */
  readonly clear: () => void
}

export function useWhispers(open: boolean, onWrong: (words: string) => void): Whispers {
  const [turns, setTurns] = useState<readonly Whispered[]>([])
  const [answering, setAnswering] = useState(false)
  const [wrong, setWrong] = useState('')
  const [mood, setMood] = useState(true)
  const request = useRef<AbortController | null>(null)
  const serial = useRef(0)
  const latest = useRef({ turns, mood })
  latest.current = { turns, mood }

  const hangUp = useCallback((): void => {
    request.current?.abort()
    request.current = null
    setAnswering(false)
  }, [])
  useEffect(() => { if (!open) hangUp() }, [open, hangUp])
  useEffect(() => () => request.current?.abort(), [])
  const clear = useCallback((): void => {
    hangUp()
    setTurns([])
    setWrong('')
    setMood(true)
  }, [hangUp])

  const ask = useCallback((text: string, before: readonly Whispered[]): void => {
    const controller = new AbortController()
    request.current = controller
    setAnswering(true)
    setWrong('')
    const turn = ++serial.current
    const question: Whispered = { role: 'user', text, key: `whisper:${turn}:me`, at: Date.now() }
    const visible = whisperDeltas()
    let reply = ''
    const write = (): void => setTurns([...before, question, { role: 'assistant', text: erase(reply), key: `whisper:${turn}:kin`, at: Date.now() }])
    write()
    const history = before.filter((one) => one.text).slice(-REMEMBERS).map(({ role, text: said }) => ({ role, text: said.slice(0, MOST) }))
    streamEphemeralChat({ text, includeMood: latest.current.mood, history }, {
      onDelta: (delta) => {
        if (controller.signal.aborted) return
        const part = visible(delta)
        if (!part) return
        reply += part
        write()
      },
    }, controller.signal).then(() => {
      if (controller.signal.aborted) return
      const tail = visible('', true)
      if (tail) {
        reply += tail
        write()
      }
      if (!reply.trim()) setWrong('她没说出来，再问一次')
    }, (error: unknown) => {
      if (!controller.signal.aborted) setWrong(sayError(error, 'send') || '她没说出来，再问一次')
    }).finally(() => {
      if (request.current !== controller) return
      request.current = null
      setAnswering(false)
    })
  }, [])

  const send = useCallback((value: string): boolean => {
    const text = erase(value.trim())
    if (!text.trim()) return false
    if (text.length > MOST) {
      onWrong('一次说不了这么长，分开说吧')
      return false
    }
    if (request.current) hangUp() // spoken to in the middle of it she stops and listens
    ask(text, latest.current.turns)
    return true
  }, [ask, hangUp, onWrong])
  const stop = useCallback((): void => {
    hangUp()
    setWrong('停在这儿了')
  }, [hangUp])
  const question = turns.at(-2)
  const again = wrong && question?.role === 'user' ? () => ask(question.text, turns.slice(0, -2)) : undefined

  const rows = turns.map((turn, index): Mine | Hers => {
    const live = answering && index === turns.length - 1
    const said = { key: turn.key, at: turn.at, whisper: true as const }
    return turn.role === 'user' ? { ...said, kind: 'me', text: turn.text, pictures: [], files: [] }
      : { ...said, kind: 'kin', text: live ? withoutHalfReference(turn.text) : turn.text, seq: -1, offset: 0, live }
  }).filter((row) => row.kind === 'me' || row.live || row.text !== '')
  return { rows, answering, wrong, again, mood, setMood, send, stop, clear }
}
