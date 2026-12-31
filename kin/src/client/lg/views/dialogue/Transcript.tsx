/* The list. It hangs from its newest line, so nothing jumps while the glass moves or she writes. Whoever reads further up is left in peace. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MutableRefObject, ReactNode } from 'react'
import { GlassIcon } from '../../ui/Controls.js'
import { isDomElement, isReducedMotion } from '../../ui/motion.js'
import { Again, Waiting } from '../../ui/Quiet.js'
import { shift, snug } from './lift.js'

/** Where a turn stands in the window of the list, whatever movement is still running on it. */
const placeOf = (node: HTMLElement, list: HTMLElement): number => node.offsetTop - list.scrollTop

/** This close to the end one still counts as being there. */
const NEAR = 40
/** From here on a way back to the newest is worth a key. */
const FAR = 180
/** No more than these can be in sight above something new. */
const IN_SIGHT = 16

export interface Older { readonly more: boolean; readonly loading: boolean; readonly failed: boolean; readonly load: () => void }

export interface TranscriptProps {
  readonly listRef: MutableRefObject<HTMLDivElement | null>
  readonly keys: readonly string[]
  readonly visible: boolean
  readonly answering: boolean
  /** How many of hers have not been seen. */
  readonly unseen: number
  readonly onSeen: () => void
  readonly atEnd: MutableRefObject<boolean>
  readonly older: Older
  readonly children: ReactNode
}

export function Transcript({ listRef, keys, visible, answering, unseen, onSeen, atEnd, older, children }: TranscriptProps) {
  const talk = useRef<HTMLDivElement | null>(null)
  const top = useRef<HTMLDivElement | null>(null)
  const [far, setFar] = useState(false)
  /** The turn one is reading, and where it stood; it stays there whatever happens around it. */
  const reading = useRef<{ readonly node: HTMLElement; readonly top: number } | null>(null)
  /** Where the list was put to make up for something; that is not the reader's doing. */
  const put = useRef<number | null>(null)

  const look = useCallback((): void => {
    const list = listRef.current
    if (!isDomElement(list) || !isDomElement(talk.current)) return
    const own = put.current !== null && Math.abs(list.scrollTop - put.current) < 1
    put.current = null
    if (own) return
    atEnd.current = list.scrollTop > -NEAR
    setFar(-list.scrollTop > FAR)
    if (atEnd.current) {
      reading.current = null
      onSeen()
      return
    }
    const node = Array.from(talk.current.children).filter(isDomElement).find((child) => placeOf(child, list) + child.offsetHeight > 34)
    reading.current = node ? { node, top: placeOf(node, list) } : null
  }, [listRef, atEnd, onSeen])

  const toEnd = useCallback((smooth: boolean): void => {
    listRef.current?.scrollTo({ top: 0, behavior: smooth && !isReducedMotion() ? 'smooth' : 'auto' })
  }, [listRef])

  /* what grows below or above the reader is made up for, before it is painted */
  useEffect(() => {
    const [list, room] = [listRef.current, talk.current]
    if (!isDomElement(list) || !isDomElement(room) || typeof ResizeObserver !== 'function') return undefined
    let width = 0
    const observer = new ResizeObserver(() => {
      const now = Math.round(room.clientWidth)
      if (now !== width) {
        width = now
        room.querySelectorAll<HTMLElement>('.said').forEach(snug)
      }
      const held = reading.current
      if (!held?.node.isConnected) return
      const by = placeOf(held.node, list) - held.top
      if (Math.abs(by) < 0.5) return
      list.scrollTop += by
      put.current = list.scrollTop
    })
    observer.observe(room)
    return () => observer.disconnect()
  }, [listRef])

  /* first the list makes room, then the new thing lands; and what has gone lets the rest close up */
  const known = useRef<{ readonly keys: ReadonlySet<string>; readonly height: number }>({ keys: new Set(keys), height: 0 })
  useLayoutEffect(() => {
    const room = talk.current
    if (!isDomElement(room)) return
    const before = known.current
    const height = room.offsetHeight
    known.current = { keys: new Set(keys), height }
    if (!visible || before.height === 0 || !atEnd.current) return
    const rows = Array.from(room.children).filter(isDomElement).reverse()
    const last = rows.findIndex((row) => before.keys.has(row.dataset.key ?? ''))
    const isNew = (row: HTMLElement): boolean => row.dataset.key !== undefined && !before.keys.has(row.dataset.key)
    const added = last > 0 && rows.slice(0, last).some(isNew)
    const lost = [...before.keys].some((key) => !known.current.keys.has(key)) && height < before.height
    if (added || lost) shift(rows.slice(Math.max(0, last), last + IN_SIGHT), height - before.height)
  }, [keys, visible])
  // heights change between two of these as well, while she writes
  useLayoutEffect(() => { known.current = { ...known.current, height: talk.current?.offsetHeight ?? 0 } })

  useLayoutEffect(() => {
    if (!visible) return
    toEnd(false)
    look()
  }, [visible])

  /* what was said before comes by itself as one reads back */
  const { more, loading, failed, load } = older
  useEffect(() => {
    const node = top.current
    if (!visible || !more || loading || failed || !isDomElement(node) || typeof IntersectionObserver !== 'function') return undefined
    const observer = new IntersectionObserver((seen) => { if (seen.some((entry) => entry.isIntersecting)) load() }, { root: listRef.current, rootMargin: '240px 0px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible, more, loading, failed, load, listRef])

  return (
    <div className="talk-room">
      <div className="transcript" ref={listRef} role="log" aria-label="说过的话" tabIndex={visible ? 0 : -1} onScroll={look}>
        <div className="talk" ref={talk}>
          {more ? <div className="talk-top" ref={top}>{failed ? <Again onClick={load} /> : loading ? <Waiting lines={2} /> : null}</div> : null}
          {children}
        </div>
      </div>
      <button type="button" className="to-newest" data-on={far ? '' : undefined} data-live={answering ? '' : undefined} tabIndex={far ? 0 : -1}
        aria-label={answering ? '她在写，回到最新' : unseen > 0 ? `有 ${unseen} 句没看过，回到最新` : '回到最新'} onClick={() => toEnd(true)}>
        <GlassIcon name="chev-down" size={17} />
        {unseen > 0 ? <span>{unseen}</span> : null}
      </button>
    </div>
  )
}
