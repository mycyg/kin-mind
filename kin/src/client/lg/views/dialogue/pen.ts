/* Her pen. What she says is set in its lines as it arrives, but not seen yet; the pen passes over it at the pace of somebody writing,
   and the ink comes up behind it. So no letter ever changes its place, and the glass opens one line at a time.
   The unseen part is painted through the browser's highlights: the words themselves stay plain text, set the way they will always be set. */
import { isReducedMotion } from '../../ui/motion.js'

/** So many letters behind what has arrived: the end of a paragraph can then be set right before anybody sees it. */
const BEHIND = 4
/** Over so many letters the ink comes up. */
const SOFT = 9
/** Letters a second when there is no hurry; the more has piled up, the faster. */
const PACE = 24
const CATCH_UP = 1.7
/** How long she rests, in ms. */
const RESTS: readonly (readonly [RegExp, number])[] = [[/[。！？!?…]/, 190], [/[，、；：,;:—]/, 80]]

interface Inks { readonly unseen: Highlight; readonly wet: readonly Highlight[] }
let inks: Inks | null | undefined
/** null where the browser has no highlights: then each line simply stands there once its turn has come. */
function inksOf(): Inks | null {
  if (inks !== undefined) return inks
  if (typeof Highlight === 'undefined' || typeof CSS === 'undefined' || !('highlights' in CSS)) return (inks = null)
  inks = { unseen: new Highlight(), wet: Array.from({ length: 5 }, () => new Highlight()) }
  CSS.highlights.set('kin-unseen', inks.unseen)
  inks.wet.forEach((ink, index) => CSS.highlights.set(`kin-wet-${index + 1}`, ink))
  return inks
}

interface Piece { readonly node: Text; readonly from: number }

export interface Pen {
  /** The words have grown. `whole`: this is all of them. */
  readonly look: (whole: boolean) => void
  /** Puts it down; everything is there. */
  readonly stop: () => void
}

export interface PenOptions {
  /** Its height follows the line she is on. */
  readonly frame: HTMLElement
  readonly words: HTMLElement
  /** The point of light where she writes. */
  readonly light: HTMLElement
  /** She has been writing for a while: begin where she is now. */
  readonly late?: boolean | undefined
  /** She waits so many ms before the first letter: your own words have to land first. */
  readonly patience?: number | undefined
  readonly onDone: () => void
}

export function createPen({ frame, words, light, late = false, patience = 0, onDone }: PenOptions): Pen {
  const doc = words.ownerDocument
  const paint = isReducedMotion() ? null : inksOf()
  const unseen = paint ? doc.createRange() : null
  const wet = paint ? paint.wet.map(() => doc.createRange()) : []
  if (paint && unseen) {
    paint.unseen.add(unseen)
    paint.wet.forEach((ink, index) => { const range = wet[index]; if (range) ink.add(range) })
  }
  let pieces: Piece[] = []
  let text = ''
  let whole = false
  /** Things with a ground of their own, hidden until the pen gets there. */
  let ahead: { readonly node: Element; readonly from: number }[] = []
  let at = 0
  let restUntil = performance.now() + patience
  let last = 0
  let queued = 0
  let height = 0
  let row = -1
  let over = false
  const probe = doc.createRange()

  function map(): void {
    pieces = []
    text = ''
    const walker = doc.createTreeWalker(words, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      pieces.push({ node: node as Text, from: text.length })
      text += (node as Text).data
    }
    ahead = Array.from(words.querySelectorAll('li, pre, code, .prose-file, .prose-table, hr'), (node) => {
      const first = pieces.find((piece) => node.contains(piece.node) || (node.compareDocumentPosition(piece.node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      return { node, from: first?.from ?? text.length }
    }).filter(({ node, from }) => {
      node.toggleAttribute('data-ahead', from >= at)
      return from >= at
    })
  }
  function placeOf(letter: number): readonly [Text, number] | null {
    const index = Math.max(0, Math.min(text.length, letter))
    for (let i = pieces.length - 1; i >= 0; i--) {
      const piece = pieces[i]
      if (piece && piece.from <= index) return [piece.node, Math.min(piece.node.length, index - piece.from)]
    }
    return null
  }
  function span(range: Range, from: number, to: number): void {
    const [start, end] = [placeOf(from), placeOf(Math.max(from, to))]
    if (!start || !end) return
    range.setStart(...start)
    range.setEnd(...end)
  }

  function draw(): void {
    if (unseen) span(unseen, Math.floor(at), text.length)
    const step = SOFT / Math.max(1, wet.length)
    wet.forEach((range, index) => span(range, Math.floor(at - step * (index + 1)), Math.floor(at - step * index)))
    while (ahead[0] && ahead[0].from < at) ahead.shift()?.node.removeAttribute('data-ahead')
    // where she is: just behind the letter that is coming up
    const letter = Math.min(text.length, Math.max(1, Math.round(at) - 2))
    const place = placeOf(letter - 1)
    if (!place || text.length === 0) return
    span(probe, letter - 1, letter)
    const box = [...probe.getClientRects()].at(-1)
    if (!box || box.height === 0) return
    const home = frame.getBoundingClientRect()
    const middle = box.top + box.height / 2 - home.top
    const line = Number.parseFloat(getComputedStyle(words).lineHeight) || box.height
    const now = Math.round(middle)
    light.toggleAttribute('data-hop', row >= 0 && Math.abs(now - row) > 4)
    row = now
    light.style.transform = `translate(${(box.right - home.left).toFixed(1)}px, ${middle.toFixed(1)}px)`
    const wanted = Math.ceil(middle + line / 2)
    if (wanted > height + 1) {
      height = wanted
      frame.style.height = `${height}px`
    }
  }

  function step(now: number): void {
    queued = 0
    const passed = last === 0 ? 1 / 60 : Math.min(0.25, (now - last) / 1000)
    last = now
    const goal = whole ? text.length + SOFT : Math.max(at, text.length - BEHIND)
    if (now >= restUntil && at < goal) {
      const waiting = Math.max(0, text.length - at)
      const before = Math.floor(at)
      at = Math.min(goal, at + (PACE + waiting * CATCH_UP) * passed)
      const passedOver = text.slice(before, Math.floor(at))
      const rest = waiting < 120 ? RESTS.find(([mark]) => mark.test(passedOver))?.[1] ?? 0 : 0
      restUntil = now + rest * (1 - waiting / 120)
    }
    draw()
    if (whole && at >= text.length + SOFT) return finish()
    if (at < goal || !whole) wake()
  }
  function wake(): void {
    if (queued === 0 && !over) queued = requestAnimationFrame(step)
  }
  function letGo(): void {
    over = true
    cancelAnimationFrame(queued)
    if (paint && unseen) {
      paint.unseen.delete(unseen)
      paint.wet.forEach((ink, index) => { const range = wet[index]; if (range) ink.delete(range) })
    }
    for (const { node } of ahead) node.removeAttribute('data-ahead')
  }
  function finish(): void {
    letGo()
    const from = frame.offsetHeight
    frame.style.height = ''
    const to = frame.offsetHeight
    if (Math.abs(to - from) > 1 && !isReducedMotion()) frame.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)' })
    onDone()
  }

  return {
    look: (all) => {
      if (over) return
      whole = all
      map()
      if (late) {
        at = Math.max(0, text.length - BEHIND)
        late = false
      }
      if (paint === null) {
        at = text.length
        if (whole) finish()
        return
      }
      if (height === 0) {
        height = frame.offsetHeight > 0 && text.length === 0 ? frame.offsetHeight : 0
        if (text.length > 0) {
          height = Math.ceil(Number.parseFloat(getComputedStyle(words).lineHeight) || frame.offsetHeight)
          frame.style.height = `${height}px`
        }
      }
      draw()
      wake()
    },
    stop: () => {
      if (over) return
      letGo()
      frame.style.height = ''
    },
  }
}
