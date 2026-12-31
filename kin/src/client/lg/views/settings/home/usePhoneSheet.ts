/* On a phone the index is the first screen and the open section slides over it. The sheet follows the finger from anywhere and can be caught half way. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import { drag, isDomElement, release, rubber } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'

const NARROW = 720
/** What is dragged along itself, or written in, is not a handle of the sheet. */
const NOT_A_HANDLE = '.look-band, .year-field, .seg, .route, input, textarea, [data-own-drag]'
/** How far the index stays behind while the sheet comes. */
const DEPTH = 0.22

export interface PhoneSheet {
  readonly narrow: () => boolean
  readonly inside: () => boolean
  readonly open: () => void
  /** False if there was nothing to go back from. */
  readonly back: (velocity?: number) => boolean
}

export interface PhoneSheetParts {
  readonly root: RefObject<HTMLElement | null>
  readonly home: RefObject<HTMLElement | null>
  readonly pane: RefObject<HTMLElement | null>
  /** It is on its way back: the row one came from may light up. */
  readonly onBack: () => void
}

export function usePhoneSheet({ root, home, pane, onBack }: PhoneSheetParts, startsInside: boolean): PhoneSheet {
  const state = useRef({ inside: startsInside, x: 0, width: 0, slide: null as ReleaseHandle | null })
  const told = useRef(onBack)
  useEffect(() => {
    told.current = onBack
  })

  const narrow = useCallback(() => (root.current?.clientWidth ?? NARROW) < NARROW, [root])

  const pose = useCallback((x: number) => {
    const { width } = state.current
    const away = width > 0 ? Math.min(1, Math.max(0, x / width)) : 0
    state.current.x = x
    if (pane.current) pane.current.style.transform = `translateX(${x.toFixed(1)}px)`
    if (home.current) {
      home.current.style.transform = `translateX(${(-(1 - away) * width * DEPTH).toFixed(1)}px)`
      home.current.style.opacity = away.toFixed(3)
    }
  }, [home, pane])

  /** It lies where it belongs, without a movement. */
  const rest = useCallback(() => {
    const now = state.current
    now.slide?.stop()
    now.slide = null
    for (const node of [home.current, pane.current]) {
      if (node) node.style.transform = node.style.opacity = ''
    }
    const alone = narrow()
    root.current?.removeAttribute('data-moving')
    root.current?.toggleAttribute('data-inside', now.inside)
    if (home.current) home.current.inert = alone && now.inside
    if (pane.current) pane.current.inert = alone && !now.inside
    now.x = now.inside ? 0 : now.width
  }, [root, home, pane, narrow])

  const move = useCallback((inside: boolean, velocity = 0) => {
    const now = state.current
    if (!isDomElement(root.current)) return
    now.width = root.current.clientWidth
    if (!narrow()) {
      now.inside = inside
      rest()
      return
    }
    now.slide?.stop()
    if (inside && !now.inside && !root.current.hasAttribute('data-moving')) now.x = now.width
    now.inside = inside
    root.current.setAttribute('data-moving', '')
    if (home.current) home.current.inert = inside
    if (pane.current) pane.current.inert = !inside
    now.slide = release({ from: now.x, to: inside ? 0 : now.width, velocity, k: 230, c: 27.5, onUpdate: pose, onRest: rest })
  }, [root, home, pane, narrow, pose, rest])

  const back = useCallback((velocity?: number) => {
    if (!narrow() || !state.current.inside) return false
    told.current()
    move(false, velocity)
    return true
  }, [narrow, move])

  useLayoutEffect(() => {
    if (!isDomElement(root.current)) return undefined
    state.current.width = root.current.clientWidth
    rest()
    let wide = !narrow()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      state.current.width = root.current?.clientWidth ?? 0
      if (wide === !narrow()) return
      wide = !narrow()
      rest()
    }) : null
    observer?.observe(root.current)
    return () => {
      observer?.disconnect()
      state.current.slide?.stop()
    }
  }, [root, rest, narrow])

  useEffect(() => {
    if (!isDomElement(pane.current)) return undefined
    let from = 0
    return drag(pane.current, {
      axis: 'x',
      onStart: (event, distance) => {
        const now = state.current
        if (!narrow() || (!now.inside && !now.slide) || distance < 0 || (event.target instanceof Element && event.target.closest(NOT_A_HANDLE))) return false
        now.slide?.stop()
        now.slide = null
        from = now.x
        root.current?.setAttribute('data-moving', '')
        return true
      },
      onMove: (distance) => pose(from + distance > 0 ? from + distance : -rubber(-(from + distance), 90)),
      onEnd: (_distance, velocity) => {
        if (state.current.x > state.current.width * 0.38 || velocity > 420) back(velocity)
        else move(true, velocity)
      },
    })
  }, [root, pane, narrow, pose, back, move])

  return useMemo(() => ({ narrow, inside: () => state.current.inside, open: () => move(true), back }), [narrow, move, back])
}
