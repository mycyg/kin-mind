/* What she says of herself, once on this page. Turned to an hour with a story, the ring lends the place to that story. */
import type { MouseEvent } from 'react'
import type { Home } from '../../../api.js'
import { Again } from '../../ui/Quiet.js'
import { Clauses } from '../../ui/Phrases.js'
import type { DayMark } from './day.js'

export interface Words {
  /** 安静而清醒 */
  readonly feeling: string
  readonly more: string
}

/** The feeling has to fit on one line, or the bead would have to move for it. */
const SHORT = 12

/** So much of the rest stands under it in two lines. */
const LITTLE = 38

/** 安静而清醒，有点惦记温室的补丁: the feeling, and what there is to say about it. */
function inTwo(sentence: string, undertone: string): Words {
  const text = sentence.trim().replace(/[。.]$/, '')
  const cut = text.length > SHORT ? text.search(/[，；。]/) : -1
  return cut >= 2 && cut <= SHORT ? { feeling: text.slice(0, cut), more: text.slice(cut + 1).trim() } : { feeling: text, more: undertone }
}

/** Her sentence as she wrote it, and what lies under it. */
export function saidBy(home: Home | undefined): { readonly whole: string; readonly undertone: string } {
  const now = home?.overview.affect_layers
  const before = home?.state.affect_layers
  return { whole: (now?.feeling || before?.feeling?.text || '').trim(), undertone: (now?.undertone?.text || before?.undertone?.text || '').trim() }
}

export function wordsOf(home: Home | undefined): Words {
  const { whole, undertone } = saidBy(home)
  return inTwo(whole, undertone)
}

export interface HerWordsProps {
  readonly words: Words
  readonly story: DayMark | null
  /** The ring stands at another hour, and nothing is told about it. */
  readonly elsewhere: boolean
  /** Why she feels like this, or the page with the whole story. */
  readonly onOpen: (from: HTMLElement) => void
  /** Nothing could be read. It is said once on this page, and here. */
  readonly failed: boolean
  /** Nothing at all is known yet: why. */
  readonly nothing?: string | undefined
  readonly onRetry: () => void
}

export function HerWords({ words, story, elsewhere, onOpen, failed, nothing, onRetry }: HerWordsProps) {
  const { feeling, more } = story ? { feeling: story.title, more: story.more } : words
  // the place stays, or the bar below would jump when the words arrive
  if (!feeling) {
    return (
      <div className="say" data-quiet="">
        {failed ? (
          <span data-lg-role="say">
            <Again onClick={onRetry} text={nothing} />
          </span>
        ) : null}
      </div>
    )
  }
  const open = (event: MouseEvent<HTMLElement>): void => onOpen(event.currentTarget)
  // a letter and not a drawing: the glass measures what is written
  const arrow = story?.door ? (
    <i className="go" aria-hidden="true">
      ›
    </i>
  ) : null
  return (
    <button
      type="button"
      className="say"
      onClick={open}
      disabled={story !== null && story.door === null}
      aria-live="polite"
      data-story={story ? '' : undefined}
      data-elsewhere={elsewhere && !story ? '' : undefined}
    >
      <span className="feeling" data-lg-role="say" data-long={feeling.length > SHORT + 3 ? '' : undefined}>
        <span key={feeling}>{story ? feeling : <Clauses text={feeling} />}</span>
        {more ? null : arrow}
      </span>
      {more ? (
        <span className="whisper" data-lg-role="say" data-long={more.length > LITTLE ? '' : undefined}>
          <span key={feeling + more}>{story ? more : <Clauses text={more} />}</span>
          {arrow}
        </span>
      ) : null}
    </button>
  )
}
