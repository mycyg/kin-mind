/* What the backend said last. It is kept between visits, asked for again now and then, and told on only when it is really
   something new, so that a page nobody touches stands still. */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { navStore } from '../../../store.js'

interface Shelf {
  data: unknown
  error: unknown
  /** The answer as text, to see whether another one says anything new. */
  said: string
  /** Every question has a number; an answer to an older one is not listened to. */
  turn: number
  /** Changes on their way. Until they have arrived the backend still tells of the past. */
  writing: number
  view: { readonly data: unknown; readonly error: unknown }
  readonly listeners: Set<() => void>
}

const shelves = new Map<string, Shelf>()

function shelfOf(key: string): Shelf {
  let shelf = shelves.get(key)
  if (!shelf) {
    shelf = { data: undefined, error: undefined, said: '', turn: 0, writing: 0, view: { data: undefined, error: undefined }, listeners: new Set() }
    shelves.set(key, shelf)
  }
  return shelf
}

function tell(shelf: Shelf): void {
  shelf.view = { data: shelf.data, error: shelf.error }
  for (const listener of [...shelf.listeners]) listener()
}

async function ask<T>(shelf: Shelf, read: () => Promise<T>): Promise<void> {
  if (shelf.writing > 0) return
  const turn = ++shelf.turn
  try {
    const data = await read()
    if (turn !== shelf.turn) return
    const said = JSON.stringify(data)
    if (said === shelf.said && shelf.error === undefined) return
    Object.assign(shelf, { data, said, error: undefined })
  } catch (error) {
    if (turn !== shelf.turn) return
    shelf.error = error
  }
  tell(shelf)
}

export interface Live<T> {
  readonly data: T | undefined
  /** Why the last attempt failed. What was known before stays. */
  readonly error: unknown
  readonly reload: () => Promise<void>
  /** Shows a change at once, lets `send` carry it out, and looks again afterwards; if that fails, everything is as it was. */
  readonly write: <R>(change: (data: T) => T, send: () => Promise<R>) => Promise<R>
}

/** `key` names the answer: two parts that read the same thing share it. An empty key asks for nothing. */
export function useLive<T>(key: string, read: () => Promise<T>, every?: number): Live<T> {
  const shelf = useMemo(() => shelfOf(key), [key])
  const latest = useRef(read)
  latest.current = read
  const view = useSyncExternalStore(
    useCallback((listener: () => void) => {
      shelf.listeners.add(listener)
      return () => { shelf.listeners.delete(listener) }
    }, [shelf]),
    () => shelf.view,
  )
  const reload = useCallback(() => ask(shelf, latest.current), [shelf])
  const write = useCallback(async <R>(change: (data: T) => T, send: () => Promise<R>): Promise<R> => {
    shelf.writing++
    shelf.turn++
    if (shelf.data !== undefined) {
      shelf.data = change(shelf.data as T)
      shelf.said = ''
      tell(shelf)
    }
    try {
      return await send()
    } finally {
      shelf.writing--
      void ask(shelf, latest.current)
    }
  }, [shelf])

  useEffect(() => {
    if (!key) return undefined
    void reload()
    if (!every) return undefined
    const look = (): void => {
      if (!document.hidden && navStore.getSnapshot().view === 'almanac') void reload()
    }
    const timer = setInterval(look, every)
    window.addEventListener('focus', look)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', look)
    }
  }, [key, every, reload])
  return { data: view.data as T | undefined, error: view.error, reload, write }
}
