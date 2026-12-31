/* Chinese has no spaces, and a browser breaks it anywhere: 折 at the end of a line, 叠伞 on the next. Here a line ends between two words,
   and in a title after a comma where it can. The words are not wrapped in anything, so one can still select and copy them. */
import { Fragment, useMemo } from 'react'

const dictionary = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null
const HAN = /^[\u3400-\u9fff]+$/
/** Single characters that belong to the word before them: 物业费, 做事时, 写的. All others belong to what follows: 慢节奏, 深绿. */
const AFTER = /^[的了吗呢吧啊着过地得们时费派率度性化式型器机员家者边]$/
const MARK = /^[^\s「『（《“‘(]/
/** Longer than this a piece could leave a hole at the end of the line before. */
const LONGEST = 5

/** 第 14 条, 3 次, 2019 年: a number, and the space before what it counts. */
const NUMBER = /(第 ?\d[\d.,]*(?: (?=[\u3400-\u9fff]))?|(?<![\w.,])\d[\d.,]* (?=[\u3400-\u9fff]))/

/** poller_0.py, 日记.md, maya@example.com, a/b: names that a dictionary would take apart at their dots. */
const NAME = /((?:[\u3400-\u9fff]{1,12}(?=\.[A-Za-z]))?(?=[^\s\u3000-\uffff]*[A-Za-z])[\w~./@:+#%-]*[\w/])/

/** Its words one by one: a mark stays with the word before it, what opens a quotation with the word after it, a number with what it counts, and a single character never stands alone. */
export function phrasesOf(text: string): readonly string[] {
  if (dictionary === null) return [text]
  const pieces: string[] = []
  // a single character waits for the word it belongs to
  let waiting = ''
  const add = (piece: string): void => {
    if (/[「『（《“‘(\u00a0]$/.test(pieces.at(-1) ?? '')) pieces.push(pieces.pop() + piece)
    else pieces.push(piece)
  }
  const settle = (): void => {
    if (waiting.length === 1 && HAN.test(pieces.at(-1) ?? '')) pieces.push(pieces.pop() + waiting)
    else if (waiting) add(waiting)
    waiting = ''
  }
  const take = (word: string, isWord: boolean): void => {
    if (!isWord || !HAN.test(word)) {
      settle()
      if (!isWord && MARK.test(word) && pieces.length > 0) pieces.push(pieces.pop() + word)
      else add(word)
    } else if ((AFTER.test(word) && (waiting || HAN.test(pieces.at(-1) ?? ''))) || (!waiting && pieces.at(-1)?.endsWith('\u00a0'))) {
      settle()
      pieces.push(pieces.pop() + word)
    } else if (word.length === 1) waiting += word
    else if (waiting.length === 1 && 1 + word.length <= LONGEST) {
      add(waiting + word)
      waiting = ''
    } else {
      settle()
      add(word)
    }
  }
  text.split(NUMBER).forEach((part, index) => {
    if (index % 2 === 1) take(part.replaceAll(' ', '\u00a0'), true)
    else part.split(NAME).forEach((piece, at) => {
      if (at % 2 === 1) take(piece, true)
      else for (const { segment, isWordLike } of dictionary.segment(piece)) take(segment, isWordLike === true)
    })
  })
  settle()
  return pieces
}

/** Where a line may end inside of a piece of text: between two of its words. */
/** As wide as so many characters a clause still fits every line there is. */
const CLAUSE = 13
const widthOf = (text: string): number => [...text].reduce((sum, letter) => sum + (letter > '\u2e7f' ? 1 : 0.56), 0)

/** `clauses`: for a title. It breaks at a comma before it breaks inside a short clause. */
export function Phrases({ text, clauses = false }: { readonly text: string; readonly clauses?: boolean }) {
  const pieces = useMemo(() => {
    const parts = clauses ? text.split(/(?<=[，；：])/) : [text]
    return parts.length === 1 ? phrasesOf(text) : parts.flatMap((part) => (widthOf(part) <= CLAUSE ? [part.replaceAll(' ', '\u00a0')] : phrasesOf(part)))
  }, [text, clauses])
  return (
    <span className="phrases">
      {pieces.map((piece, index) => (
        <Fragment key={index}>
          {index > 0 ? <wbr /> : null}
          {piece}
        </Fragment>
      ))}
    </span>
  )
}

const clausesOf = (text: string): readonly string[] => text.match(/[^，；。：]+[，；。：]*/g) ?? []
/** A longer clause does not fit on a line anyway, and one that is kept together would count as a single line. */
const TOGETHER = 16
/** On a phone so many characters of a title fit on a line. */
const LINE = 11
export const isLongTitle = (text: string): boolean => clausesOf(text).some((clause) => clause.length > LINE)

/** For a title or a sentence or two: a clause stays together as long as it fits. */
export function Clauses({ text }: { readonly text: string }) {
  const clauses = clausesOf(text)
  if (clauses.length < 2) return <Phrases text={text} />
  return (
    <>
      {clauses.map((clause, index) => (
        <span className={clause.length > TOGETHER ? undefined : 'clause'} key={index}>
          <Phrases text={clause} />
        </span>
      ))}
    </>
  )
}
