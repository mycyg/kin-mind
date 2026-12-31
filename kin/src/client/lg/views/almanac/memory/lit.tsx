import { Phrases } from '../../../ui/Phrases.js'
import { Fragment } from 'react'

const BREAKS = /[\s，。、；：！？,.;:!?"“”'‘’()（）「」《》·…]+/
const HAS_HAN = /[\u3400-\u9fff]/
/** They stand in every second sentence and say nothing about what was looked for. */
const EMPTY_WORDS = new Set(['什么', '怎么', '时候', '我们', '他们', '你们', '一个', '这个', '那个', '没有', '有没', '是不', '不是', '是什', '哪里', '哪个', '一下', '说过', '记得', '还有', '的事'])

/** Where the words that were looked for stand in a text: [from, to] pairs in order, never overlapping. */
export function litRanges(text: string, query: string): [number, number][] {
  const hay = text.toLowerCase()
  const taken: [number, number][] = []
  const free = (from: number, to: number): boolean => taken.every(([a, b]) => to <= a || from >= b)
  const light = (needle: string): boolean => {
    let found = false
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
      if (free(at, at + needle.length)) taken.push([at, at + needle.length])
      found = true
    }
    return found
  }
  for (const term of query.toLowerCase().split(BREAKS)) {
    if (!term || light(term) || !HAS_HAN.test(term)) continue
    // 汉字 are written without gaps: the longest pieces they share are what matched
    for (let length = Math.min(term.length - 1, 8); length > 1; length--) {
      for (let at = 0; at + length <= term.length; at++) {
        const piece = term.slice(at, at + length)
        if (!EMPTY_WORDS.has(piece)) light(piece)
      }
    }
  }
  return taken.sort((a, b) => a[0] - b[0])
}

/** A sentence with a light under the words that were looked for. */
export function Lit({ text, query }: { readonly text: string; readonly query: string }) {
  if (!query) return <Phrases text={text} />
  const ranges = litRanges(text, query)
  let at = 0
  return (
    <>
      {ranges.map(([from, to]) => {
        const before = text.slice(at, from)
        at = to
        return <Fragment key={from}>{before}<mark>{text.slice(from, to)}</mark></Fragment>
      })}
      {text.slice(at)}
    </>
  )
}
