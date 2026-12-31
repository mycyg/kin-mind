/* The very words a knot rests on, found in an answer as it stands on the page. */

export interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** What a quote and a rendered answer may differ in: spaces, what holds words together, and the signs of markdown. */
const LOOSE = /[\s\u2060*_`~#>|]/
const bare = (text: string) => [...text].filter(sign => !LOOSE.test(sign)).join('')

interface Place { readonly node: Text; readonly offset: number }

function lettersIn(root: HTMLElement) {
  const places: Place[] = []
  let text = ''
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = (node as Text).data
    for (let offset = 0; offset < data.length; offset++) {
      if (LOOSE.test(data[offset]!)) continue
      text += data[offset]!
      places.push({ node: node as Text, offset })
    }
  }
  return { text, places }
}

/** A quote that was cut or changed at one end is still found by the other. */
function find(text: string, quote: string): readonly [from: number, to: number] | null {
  const whole = text.indexOf(quote)
  if (whole >= 0) return [whole, whole + quote.length]
  if (quote.length < 12) return null
  const head = text.indexOf(quote.slice(0, 10))
  if (head >= 0) return [head, Math.min(text.length, head + quote.length)]
  const tail = text.indexOf(quote.slice(-10))
  return tail >= 0 ? [Math.max(0, tail + 10 - quote.length), tail + 10] : null
}

/** The quotes as they stand inside `root`: the words themselves, and their places line by line, measured from the corner of what it holds. */
export function wordsOf(root: HTMLElement, quotes: readonly string[]): { readonly boxes: Box[]; readonly ranges: Range[] } {
  const { text, places } = lettersIn(root)
  const frame = root.getBoundingClientRect()
  const boxes: Box[] = [], ranges: Range[] = []
  for (const quote of quotes) {
    const found = find(text, bare(quote))
    const first = found && places[found[0]], last = found && places[found[1] - 1]
    if (!first || !last) continue
    const range = root.ownerDocument.createRange()
    range.setStart(first.node, first.offset)
    range.setEnd(last.node, last.offset + 1)
    ranges.push(range)
    for (const { left, top, width, height } of range.getClientRects()) {
      if (width < 1) continue
      const box = { x: left - frame.left + root.scrollLeft, y: top - frame.top + root.scrollTop, width, height }
      const before = boxes.at(-1)
      // two pieces of one line, with a code word or a name between them
      if (before && Math.abs(before.y - box.y) < height / 2 && box.x - before.x - before.width < 6) {
        const x = Math.min(before.x, box.x)
        boxes[boxes.length - 1] = { ...before, x, width: Math.max(before.x + before.width, box.x + width) - x }
      } else boxes.push(box)
    }
  }
  return { boxes, ranges }
}

const LIT = 'lg-lit'
/** Lets words keep their full colour while the rest steps back, without touching the page. Returns the way back. */
export function brighten(ranges: readonly Range[]): () => void {
  if (typeof Highlight !== 'function' || !('highlights' in CSS)) return () => {}
  const lit = CSS.highlights.get(LIT) ?? new Highlight()
  CSS.highlights.set(LIT, lit)
  for (const range of ranges) lit.add(range)
  return () => { for (const range of ranges) lit.delete(range) }
}
