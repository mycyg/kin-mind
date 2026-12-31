/* The field listens, draws what it hears, and then writes it down for one to check. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { sayError } from '../../words.js'
import { openEar, sayDeaf } from './ear.js'
import type { Ear } from './ear.js'

/** Nobody dictates longer; somebody forgot it. */
const LONGEST = 120_000
export type Hearing = 'opening' | 'listening' | 'writing' | null

export interface Dictation {
  readonly phase: Hearing
  readonly level: () => number
  readonly start: () => void
  /** Writes it down. */
  readonly finish: () => void
  /** Leaves it. */
  readonly drop: () => void
}

export function useDictation(on: boolean, heard: (words: string) => void, wrong: (words: string) => void): Dictation {
  const [phase, setPhase] = useState<Hearing>(null)
  const ear = useRef<Ear | null>(null)
  const task = useRef<AbortController | null>(null)
  const latest = useRef({ heard, wrong })
  latest.current = { heard, wrong }

  const drop = useCallback((): void => {
    task.current?.abort()
    task.current = null
    ear.current?.close()
    ear.current = null
    setPhase(null)
  }, [])
  useEffect(() => drop, [on, drop])

  const start = useCallback((): void => {
    if (task.current) return
    const mine = task.current = new AbortController()
    setPhase('opening')
    openEar().then((made) => {
      if (mine.signal.aborted) return made.close()
      ear.current = made
      made.listen()
      setPhase('listening')
    }, (error: unknown) => {
      if (mine.signal.aborted) return
      drop()
      latest.current.wrong(sayDeaf(error))
    })
  }, [drop])

  const finish = useCallback((): void => {
    const [now, mine] = [ear.current, task.current]
    if (!now || !mine) return drop()
    setPhase('writing')
    now.take(mine.signal).then((words) => {
      if (mine.signal.aborted) return
      if (words) latest.current.heard(words)
      else latest.current.wrong('没听清，再说一次')
    }, (error: unknown) => {
      if (!mine.signal.aborted) latest.current.wrong(sayError(error, 'act'))
    }).finally(() => { if (task.current === mine) drop() })
  }, [drop])

  useEffect(() => {
    if (phase !== 'listening') return undefined
    const timer = setTimeout(finish, LONGEST)
    return () => clearTimeout(timer)
  }, [phase, finish])
  const level = useCallback(() => ear.current?.level() ?? 0, [])
  return { phase, level, start, finish, drop }
}
