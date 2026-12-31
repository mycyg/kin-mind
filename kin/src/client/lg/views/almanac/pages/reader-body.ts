/* How a page opens: the paper itself grows out of its place on the shelf, is leafed through, is pulled down under a finger,
   and folds back into the place of the page that is open then. Only the glass moves here; what is written on it is React's. */
import { drag, enter, isReducedMotion, leave, pull, release, rubber, stagger, still } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'
import { Spring } from '../../../ui/spring.js'

interface Box {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}
type Side = keyof Box
const SIDES: readonly Side[] = ['x', 'y', 'w', 'h']

interface ReaderNodes {
  readonly kin: HTMLElement
  readonly root: HTMLElement
  readonly veil: HTMLElement
  readonly sheet: HTMLElement
  readonly pane: HTMLElement
  readonly body: HTMLElement
  readonly face: HTMLElement
}

export interface Shape {
  readonly width: number
  /** The most it takes of the height. */
  readonly height: number
  /** It has a picture and opens from its middle; a written page keeps its left edge, where reading starts. */
  readonly drawn: boolean
  /** Takes all of the height, whatever stands on it. */
  readonly whole?: boolean | undefined
}

interface ReaderOptions {
  /** Of what lies in the pane now. */
  readonly shape: () => Shape
  /** Where that belongs on the shelf. */
  readonly home: () => HTMLElement | null
  readonly may: (by: 1 | -1) => boolean
  /** Puts the page beside it into the pane, before it returns. */
  readonly turn: (by: 1 | -1) => void
  readonly onClose: () => void
  readonly onGone: () => void
}

export interface ReaderBody {
  readonly open: () => void
  readonly close: () => void
  /** Caught on its way back: it turns round where it is. */
  readonly reopen: () => void
  readonly turn: (by: 1 | -1) => void
  /** What stands on it, or the paper itself, has another size now. */
  readonly refit: () => void
  /** Folds into the size of an envelope. */
  readonly shrink: (width: number, height: number) => void
  readonly destroy: () => void
}

const PHONE = 600
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
/** Where a finger means something of its own. */
const OWN = 'textarea, input, .wax, .year, .made-frame, [role="slider"], .made-table'

export function createReader({ kin, root, veil, sheet, pane, body, face }: ReaderNodes, options: ReaderOptions): ReaderBody {
  let mode: 'shut' | 'open' | 'folding' = 'shut'
  let source: HTMLElement | null = null
  /** The size the page has on the shelf; its copy is drawn at that size and grows with the glass. */
  let small: Box = { x: 0, y: 0, w: 1, h: 1 }
  let goal: Box = small
  let radius: readonly [small: number, large: number] = [22, 28]
  let fixed: readonly [number, number] | null = null
  let soft: ReturnType<typeof setTimeout> | undefined

  const narrow = (): boolean => kin.clientWidth < PHONE
  const boxOf = (node: HTMLElement): Box => {
    const [pane, box] = [kin.getBoundingClientRect(), node.getBoundingClientRect()]
    return { x: box.left - pane.left, y: box.top - pane.top, w: box.width, h: box.height }
  }

  /* what is seen */

  const paint = (): void => {
    const q = clamp(way.value, 0, 1)
    const pulled = drop.value
    const { x, y, w, h } = sides
    const lean = 1 - 0.1 * clamp(Math.abs(pulled) / 420, 0, 1)
    Object.assign(sheet.style, {
      left: `${x.value.toFixed(1)}px`, top: `${y.value.toFixed(1)}px`, width: `${Math.max(8, w.value).toFixed(1)}px`, height: `${Math.max(8, h.value).toFixed(1)}px`,
      borderRadius: `${lerp(radius[0], radius[1], q).toFixed(1)}px`, transform: `translateY(${(pulled * q).toFixed(1)}px) scale(${lerp(1, lean, q).toFixed(4)})`,
    })
    veil.style.opacity = (q * clamp(1 - Math.abs(pulled) / 520, 0, 1)).toFixed(3)
    // a picture grows into the picture of the page; written words keep their size and are gone before the page's own can be read
    const copy = face.firstElementChild
    const { drawn } = options.shape()
    if (copy instanceof HTMLElement) {
      face.style.opacity = clamp(drawn ? 1 - (q - 0.34) / 0.4 : 1 - (q - 0.06) / 0.3, 0, 1).toFixed(3)
      copy.style.transform = `scale(${(drawn ? Math.max(w.value / small.w, h.value / small.h) : w.value / small.w).toFixed(4)})`
    }
    pane.style.opacity = clamp(copy ? (q - (drawn ? 0.2 : 0.24)) / 0.3 : (q - 0.1) / 0.5, 0, 1).toFixed(3)
    if (settled()) pane.style.height = sheet.style.height
  }
  const rest = (): void => {
    if (![way, ...SIDES.map((side) => sides[side])].every((spring) => spring.idle)) return
    if (mode === 'folding') finish()
    else if (mode === 'open') face.replaceChildren()
  }
  const side = (): Spring => new Spring({ k: 235, c: 27, near: 0.3, onUpdate: paint, onRest: rest })
  const sides: Readonly<Record<Side, Spring>> = { x: side(), y: side(), w: side(), h: side() }
  /** 0 on the shelf, 1 open. */
  const way = new Spring({ k: 235, c: 27, near: 0.0009, onUpdate: paint, onRest: rest })
  /** How far it is pulled down. */
  const drop = new Spring({ k: 300, c: 28, near: 0.3, onUpdate: paint })

  /** Open and staying so: its foot then keeps to the lower edge while the glass grows or shrinks. */
  const settled = (): boolean => mode === 'open' && way.idle

  /* its size and place */

  /** As tall as what is written on it, within the window. */
  function measure(width: number): number {
    const { width: w, height: h } = pane.style
    Object.assign(pane.style, { width: `${width}px`, height: '0px' })
    const tall = body.scrollHeight
    Object.assign(pane.style, { width: w, height: h })
    return tall
  }
  function fit(): Box {
    const [W, H] = [kin.clientWidth, kin.clientHeight]
    if (fixed) {
      const [w, h] = [Math.min(fixed[0], W - 40), Math.min(fixed[1], H - 40)]
      return { x: (W - w) / 2, y: (H - h) / 2, w, h }
    }
    const { width, height, whole } = options.shape()
    if (narrow()) {
      const h = whole ? H - 12 : clamp(measure(W), H * 0.58, H - 12)
      return { x: 0, y: H - h, w: W, h }
    }
    const w = Math.min(width, W - 48)
    const h = Math.min(whole ? height : clamp(measure(w), 260, height), H - 56)
    return { x: (W - w) / 2, y: (H - h) / 2, w, h }
  }
  function lay(): void {
    const { drawn } = options.shape()
    Object.assign(pane.style, { width: `${goal.w}px`, height: `${(settled() ? sides.h.value : goal.h).toFixed(1)}px`, left: drawn ? '50%' : '0', marginLeft: drawn ? `${-goal.w / 2}px` : '0' })
  }
  function aim(to: Box, k: number, velocity?: number): void {
    for (const name of SIDES) {
      Object.assign(sides[name], { k, c: 27 })
      sides[name].to(to[name], name === 'y' ? velocity : undefined)
    }
  }

  /** While it is small it has the face it had on the shelf. */
  function wear(leaf: HTMLElement | null): void {
    face.replaceChildren()
    if (!leaf?.matches('.leaf')) return
    const copy = leaf.cloneNode(true) as HTMLElement
    still(copy)
    copy.removeAttribute('data-lent')
    copy.removeAttribute('data-key')
    copy.tabIndex = -1
    copy.style.cssText = `position:absolute;left:0;top:0;margin:0;width:${leaf.offsetWidth}px;height:${leaf.offsetHeight}px;transform-origin:0 0`
    copy.style.setProperty('--w', `${leaf.offsetWidth}px`)
    face.append(copy)
  }
  function lend(leaf: HTMLElement | null): void {
    if (source !== leaf) source?.removeAttribute('data-lent')
    source = leaf
    if (leaf?.matches('.leaf')) leaf.setAttribute('data-lent', '')
  }

  /* opening, leafing, folding back */

  function open(): void {
    const from = options.home()
    lend(from)
    goal = fit()
    lay()
    const there = from?.isConnected && from.offsetWidth > 0
    small = there ? boxOf(from) : { ...goal, y: goal.y + 46 }
    radius = [there ? Number.parseFloat(getComputedStyle(from).borderTopLeftRadius) || 14 : 28, narrow() ? 30 : 28]
    wear(there ? from : null)
    for (const name of SIDES) sides[name].set(small[name])
    drop.set(0)
    way.set(0)
    mode = 'open'
    aim(goal, 235)
    way.to(1)
    // what was on the paper already is there at once, the rest follows
    const rows = [...(body.firstElementChild?.children ?? [])].filter((node): node is HTMLElement => node instanceof HTMLElement)
    if (!isReducedMotion()) stagger(rows.slice(body.querySelector('.reader-cover, .envelope, .reader-strip') ? 1 : 2, 8), { distance: 16, delay: 40, scale: 1 }, 30)
    watcher?.observe(kin)
    if (body.firstElementChild) watcher?.observe(body.firstElementChild)
  }

  /** What stands on it has grown or shrunk, or the window has: the glass follows. */
  function refit(): void {
    if (mode !== 'open') return
    const { scrollTop } = body
    const next = fit()
    body.scrollTop = scrollTop
    if (SIDES.every((name) => Math.abs(next[name] - goal[name]) < 0.5)) return
    goal = next
    lay()
    aim(goal, 210)
  }
  let asked = 0
  const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    cancelAnimationFrame(asked)
    asked = requestAnimationFrame(refit)
  }) : null
  /** The keyboard of a phone lifts the paper, so that what one writes stands above it. */
  const keyboard = typeof MutationObserver === 'function' ? new MutationObserver(refit) : null
  keyboard?.observe(kin, { attributes: true, attributeFilter: ['data-keys'] })

  function nudge(): void {
    release({ velocity: 300, k: 420, c: 17, onUpdate: (x) => { sheet.style.translate = x ? `${x.toFixed(1)}px 0` : '' } })
  }

  /** Leafs to the page beside it. The glass then belongs to that one and folds back into its place. x: how far a finger has pushed the old one already. */
  function turn(by: 1 | -1, x = 0): void {
    if (mode !== 'open' || !options.may(by)) return mode === 'open' ? nudge() : undefined
    soften(true)
    const ghost = body.cloneNode(true) as HTMLElement
    for (const frame of ghost.querySelectorAll('iframe')) frame.remove()
    ghost.className = 'reader-body passing'
    ghost.setAttribute('aria-hidden', 'true')
    ghost.inert = true
    ghost.style.transform = ''
    Object.assign(ghost.style, { left: `${body.offsetLeft + x}px`, right: 'auto', width: `${body.offsetWidth}px` })
    const { scrollTop } = body
    pane.append(ghost)
    ghost.scrollTop = scrollTop
    options.turn(by)
    body.scrollTop = 0
    face.replaceChildren()
    lend(options.home())
    source?.scrollIntoView({ block: 'nearest' })
    if (body.firstElementChild) watcher?.observe(body.firstElementChild)
    goal = fit()
    lay()
    aim(goal, 210)
    void leave(ghost, { to: by > 0 ? 'left' : 'right', distance: 60, scale: 1 }).then(() => ghost.remove())
    enter(body, { from: by > 0 ? 'right' : 'left', distance: 70, scale: 1 })
    soften(false)
  }

  function close(velocity?: number): void {
    if (mode !== 'open') return
    mode = 'folding'
    swipe?.stop()
    const back = options.home()
    lend(back)
    root.setAttribute('data-folding', '')
    if (!back?.isConnected || back.offsetWidth === 0) {
      void leave(sheet, { distance: 30 }).then(() => {
        if (mode === 'folding') finish()
      })
      veil.animate([{ opacity: veil.style.opacity }, { opacity: 0 }], { duration: 170, fill: 'forwards' })
      return
    }
    small = boxOf(back)
    radius = [Number.parseFloat(getComputedStyle(back).borderTopLeftRadius) || 14, radius[1]]
    wear(back)
    drop.to(0)
    aim(small, 215, velocity)
    way.k = 215
    way.to(0)
  }
  function reopen(): void {
    if (mode !== 'folding' || way.idle) return
    mode = 'open'
    root.removeAttribute('data-folding')
    aim(goal, 235)
    way.to(1)
  }
  function finish(): void {
    mode = 'shut'
    watcher?.disconnect()
    source?.removeAttribute('data-lent')
    options.onGone()
  }
  function shrink(width: number, height: number): void {
    fixed = [width, height]
    goal = fit()
    lay()
    radius = [radius[0], 22]
    aim(goal, 210)
  }

  /* under the finger */

  function soften(on: boolean): void {
    clearTimeout(soft)
    if (on) root.setAttribute('data-leafing', '')
    else soft = setTimeout(() => root.removeAttribute('data-leafing'), 260)
  }
  let from = 0
  const down = {
    start: (): void => {
      from = drop.value
      drop.set(from)
    },
    move: (distance: number): void => {
      const to = from + distance
      drop.set(to < 0 ? rubber(to, 60) : to)
    },
    end: (_: number, velocity: number): void => {
      if (drop.value > 130 || velocity > 620) options.onClose()
      else drop.to(0, velocity)
    },
  }
  let swipe: ReleaseHandle | null = null
  let pushed = 0
  let caught = 0
  const push = (x: number): void => {
    pushed = x
    body.style.transform = x ? `translateX(${x.toFixed(1)}px)` : ''
  }
  const stops = [
    drag(sheet, { axis: 'y', handle: '.reader-bar', onStart: () => (mode === 'open' ? down.start() : false), onMove: down.move, onEnd: down.end }),
    pull(body, { may: (distance, event) => mode === 'open' && distance > 0 && body.scrollTop <= 0 && !(event.target instanceof Element && event.target.closest(OWN)), ...down }),
    drag(sheet, {
      axis: 'x',
      onStart: (event) => {
        if (mode !== 'open' || event.pointerType === 'mouse' || (event.target instanceof Element && event.target.closest(OWN))) return false
        if (!options.may(1) && !options.may(-1)) return false
        caught = swipe?.stop().x ?? 0
        swipe = null
        soften(true)
        return true
      },
      onMove: (distance) => {
        const x = caught + distance
        const end = !options.may(x < 0 ? 1 : -1)
        push(end ? rubber(x, 120) : Math.abs(x) < 200 ? x : Math.sign(x) * (200 + rubber(Math.abs(x) - 200, 80)))
      },
      onEnd: (_, velocity) => {
        soften(false)
        const x = pushed
        const by = x + velocity * 0.16 < -90 ? 1 : x + velocity * 0.16 > 90 ? -1 : 0
        if (by !== 0 && options.may(by)) {
          push(0)
          turn(by, x)
        } else swipe = release({ from: x, velocity, onUpdate: push })
      },
    }),
  ]
  /* two fingers on a trackpad push it too; what still rolls on after it has turned means nothing any more */
  let turned = false
  let quiet: ReturnType<typeof setTimeout> | undefined
  const roll = (event: WheelEvent): void => {
    if (mode !== 'open' || event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
    if (event.target instanceof Element && event.target.closest(`${OWN}, .made-source`)) return
    event.preventDefault() // or the browser would go back a page of its own
    clearTimeout(quiet)
    quiet = setTimeout(() => {
      if (!turned && pushed !== 0) swipe = release({ from: pushed, velocity: 0, onUpdate: push })
      turned = false
    }, 130)
    if (turned || (!options.may(1) && !options.may(-1))) return
    swipe?.stop()
    swipe = null
    const x = pushed - event.deltaX
    const by = x < 0 ? 1 : -1
    if (!options.may(by)) return push(clamp(x, -36, 36))
    if (Math.abs(x) < 110) return push(x)
    turned = true
    push(0)
    turn(by, x)
  }
  sheet.addEventListener('wheel', roll, { passive: false })
  const under = (): void => {
    const cover = body.querySelector<HTMLElement>('.reader-cover')
    root.toggleAttribute('data-under', body.scrollTop > 18 && !(cover && body.scrollTop < cover.offsetHeight - 90))
  }
  body.addEventListener('scroll', under, { passive: true })

  return {
    open, close, reopen, turn, refit, shrink,
    destroy: () => {
      watcher?.disconnect()
      keyboard?.disconnect()
      cancelAnimationFrame(asked)
      clearTimeout(soft)
      clearTimeout(quiet)
      swipe?.stop()
      sheet.removeEventListener('wheel', roll)
      body.removeEventListener('scroll', under)
      for (const stop of stops) stop()
      for (const spring of [way, drop, ...SIDES.map((name) => sides[name])]) spring.stop()
      source?.removeAttribute('data-lent')
    },
  }
}
