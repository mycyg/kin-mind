/* The page that is open. It lies over the whole pane; what it is made of comes in as children, how it moves is in reader-body.ts. */
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { GlassIcon, IconButton } from '../../../ui/Controls.js'
import type { IconName } from '../../../ui/Controls.js'
import { hasOpenMenu } from '../../../ui/Menu.js'
import { isDomElement, paneOf } from '../../../ui/motion.js'
import { useEscape } from '../../../ui/useEscape.js'
import { createReader } from './reader-body.js'
import type { ReaderBody, Shape } from './reader-body.js'

export interface ReaderHandle {
  readonly close: () => void
  readonly shrink: (width: number, height: number) => void
  readonly root: () => HTMLElement | null
}

interface ReaderProps {
  readonly paneRef: RefObject<HTMLElement | null>
  /** Another one: other words lie in the same glass. */
  readonly pageKey: string
  readonly paper: string
  readonly label: string
  readonly icon: IconName
  /** The small line at its head. */
  readonly noted: string
  readonly shape: Shape
  /** Where it belongs on the shelf. */
  readonly home: () => HTMLElement | null
  readonly beside?: { readonly before: boolean; readonly after: boolean; readonly turn: (by: 1 | -1) => void } | undefined
  readonly foot?: ReactNode
  readonly onGone: () => void
  readonly children: ReactNode
}

export const Reader = forwardRef<ReaderHandle, ReaderProps>(function Reader(props, ref) {
  const markRef = useRef<HTMLSpanElement | null>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => setHost(paneOf(props.paneRef, markRef.current)), [props.paneRef])
  return (
    <>
      <span ref={markRef} hidden />
      {host && createPortal(<Glass {...props} host={host} handle={ref} />, host)}
    </>
  )
})

const TYPING = 'input, textarea, select, [contenteditable], [role="slider"], [role="radio"]'

function Glass({ host, handle, pageKey, paper, label, icon, noted, shape, home, beside, foot, onGone, children }: ReaderProps & { readonly host: HTMLElement; readonly handle: React.ForwardedRef<ReaderHandle> }) {
  const root = useRef<HTMLDivElement | null>(null)
  const veil = useRef<HTMLDivElement | null>(null)
  const sheet = useRef<HTMLElement | null>(null)
  const pane = useRef<HTMLDivElement | null>(null)
  const body = useRef<HTMLDivElement | null>(null)
  const face = useRef<HTMLDivElement | null>(null)
  const glass = useRef<ReaderBody | null>(null)
  const [folding, setFolding] = useState(false)
  /** Once somebody has leafed, each page that comes says its name. */
  const [leafed, setLeafed] = useState(false)
  const latest = useRef({ shape, home, beside, onGone })
  useLayoutEffect(() => {
    latest.current = { shape, home, beside, onGone }
  })

  const close = (): void => {
    setFolding(true)
    glass.current?.close()
  }
  const reopen = (): void => {
    setFolding(false)
    glass.current?.reopen()
  }

  useLayoutEffect(() => {
    const nodes = { root: root.current, veil: veil.current, sheet: sheet.current, pane: pane.current, body: body.current, face: face.current }
    if (!nodes.root || !nodes.veil || !nodes.sheet || !nodes.pane || !nodes.body || !nodes.face) return undefined
    const may = (by: 1 | -1): boolean => (by > 0 ? latest.current.beside?.after : latest.current.beside?.before) === true
    const made = createReader({ kin: host, ...nodes } as Parameters<typeof createReader>[0], {
      shape: () => latest.current.shape,
      home: () => latest.current.home(),
      may,
      turn: (by) => flushSync(() => {
        setLeafed(true)
        latest.current.beside?.turn(by)
      }),
      onClose: close,
      onGone: () => latest.current.onGone(),
    })
    glass.current = made
    made.open()
    return () => {
      glass.current = null
      made.destroy()
    }
  }, [host])
  useLayoutEffect(() => glass.current?.refit(), [shape.width, shape.height, shape.drawn])
  useImperativeHandle(handle, () => ({
    close,
    shrink: (width, height) => glass.current?.shrink(width, height),
    root: () => root.current,
  }), [])

  /* gone: the page on the shelf has the focus, unless something else has claimed it */
  useLayoutEffect(() => {
    const own = root.current
    const before = host.ownerDocument.activeElement
    return () => {
      const now = host.ownerDocument.activeElement
      if (now !== null && now !== host.ownerDocument.body && !own?.contains(now)) return
      const back = latest.current.home() ?? before
      if (isDomElement(back) && back.isConnected) back.focus({ preventScroll: true })
    }
  }, [host])

  /* what lies behind it is out of reach, and in reach again the moment it begins to fold back */
  useLayoutEffect(() => {
    if (folding) return undefined
    const behind = ([...host.children] as HTMLElement[]).filter((node) => node !== root.current && !node.inert && !node.matches('.toasts, .menu, .menu-scrim'))
    for (const node of behind) node.inert = true
    // the words have the focus, so that the keys that scroll a page scroll this one
    body.current?.focus({ preventScroll: true })
    return () => {
      for (const node of behind) node.inert = false
    }
  }, [folding, host])

  useEscape('card', !folding, close)
  useEffect(() => {
    if (folding) return undefined
    const onKey = (event: KeyboardEvent): void => {
      const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      if (by === 0 || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || hasOpenMenu(host)) return
      if (!latest.current.beside || (event.target instanceof Element && event.target.closest(TYPING))) return
      event.preventDefault()
      glass.current?.turn(by)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [folding, host])

  return (
    <div ref={root} className="reader">
      <div ref={veil} className="reader-veil" aria-hidden="true" onClick={close} />
      <article
        ref={sheet}
        className="reader-sheet"
        data-paper={paper}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onPointerDownCapture={(event) => {
          if (!folding || event.button !== 0) return
          event.preventDefault()
          reopen()
        }}
      >
        <div ref={pane} className="reader-pane">
          <header className="reader-bar">
            <i className="reader-grip" aria-hidden="true" />
            <span className="reader-kind"><GlassIcon name={icon} size={17} /><span>{noted}</span></span>
            <span className="reader-told" role="status">{leafed ? label : ''}</span>
            {beside && (beside.before || beside.after) && <>
              <IconButton name="chev-left" label="前一页" disabled={!beside.before} onClick={() => glass.current?.turn(-1)} />
              <IconButton name="chev-right" label="后一页" disabled={!beside.after} onClick={() => glass.current?.turn(1)} />
            </>}
            <IconButton name="close" label="关闭" onClick={close} />
          </header>
          <div ref={body} className="reader-body" tabIndex={-1}>
            <div key={pageKey} className="reader-inside">{children}</div>
          </div>
          {foot && <footer className="reader-foot">{foot}</footer>}
        </div>
        <div ref={face} className="reader-face" aria-hidden="true" />
      </article>
    </div>
  )
}
