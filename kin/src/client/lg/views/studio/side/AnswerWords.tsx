/* The words of one answer in their pane. While a knot is touched, the words it rests on are lit and brought into sight. */
import { useLayoutEffect, useRef, useState } from 'react'
import { RichText } from '../../../../RichText.js'
import type { RichTextOptions } from '../../../../RichText.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { brighten, wordsOf } from './evidence.js'
import type { Box } from './evidence.js'

interface Props extends RichTextOptions {
  readonly text: string
  /** What is lit now. null: nothing is touched. Empty: this helper said nothing about it. */
  readonly quotes: readonly string[] | null
  readonly inert: boolean
}

const DARK: { readonly boxes: readonly Box[]; readonly on: boolean } = { boxes: [], on: false }

export function AnswerWords({ text, quotes, inert, ...rich }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const [light, setLight] = useState(DARK)
  const key = quotes === null ? null : JSON.stringify(quotes)

  useLayoutEffect(() => {
    if (root.current) root.current.inert = inert
  }, [inert])

  // A short pane is a window onto a long answer: it tells whether there is more above or below.
  useLayoutEffect(() => {
    const node = root.current
    if (!node || typeof ResizeObserver !== 'function') return
    const look = () => {
      const words = node.querySelector<HTMLElement>('.kin-rt') // by themselves: what dissolves over them for a moment may be longer
      const end = words ? words.offsetTop + words.offsetHeight + Number.parseFloat(getComputedStyle(node).paddingBottom) : 0
      node.toggleAttribute('data-before', node.scrollTop > 2)
      node.toggleAttribute('data-more', end - node.scrollTop - node.clientHeight > 4)
    }
    const sizes = new ResizeObserver(look)
    sizes.observe(node)
    node.addEventListener('scroll', look, { passive: true })
    look()
    return () => { sizes.disconnect(); node.removeEventListener('scroll', look) }
  }, [text])

  useLayoutEffect(() => {
    const node = root.current
    if (!node) return
    const glide = (top: number) => node.scrollTo?.({ top, behavior: isReducedMotion() ? 'auto' : 'smooth' })
    if (key === null) { setLight(was => ({ ...was, on: false })); if (node.scrollTop > 0) glide(0); return }
    let darken = () => {}
    const measure = () => {
      const { boxes, ranges } = wordsOf(node, JSON.parse(key) as string[])
      darken()
      darken = brighten(ranges)
      setLight({ boxes, on: boxes.length > 0 })
      return boxes
    }
    const boxes = measure(), first = boxes[0], last = boxes.at(-1)
    if (first && last) {
      const high = last.y + last.height - first.y, room = node.clientHeight
      const inSight = first.y >= node.scrollTop + 6 && last.y + last.height <= node.scrollTop + room - 10
      if (!inSight) glide(Math.max(0, first.y - Math.max(8, (room - high) / 2)))
    }
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(() => void measure()) : null
    sizes?.observe(node)
    return () => { sizes?.disconnect(); darken() }
  }, [key, text])

  return <div className="answer-words" ref={root} data-dim={key === null ? undefined : light.on ? 'around' : 'all'}>
    {light.boxes.map((box, i) => <i key={i} className="ev-light" data-lit={light.on ? '' : undefined} aria-hidden="true"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }} />)}
    <RichText text={text} {...rich} />
  </div>
}
