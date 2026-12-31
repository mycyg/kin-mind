/* What she comes back to, as words of different weight. */
import { useRef } from 'react'
import type { CSSProperties } from 'react'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { E, isDomElement, isReducedMotion } from '../../../ui/motion.js'
import { asWritten, msOf, sayError } from '../../../words.js'
import type { MemoryTopic } from '../../lg-fetch.js'
import { useCascade } from './moves.js'
import { lookFor } from './SearchBar.js'
import type { Live } from './useLive.js'

const MOST = 18
const A_WEEK = 7 * 86_400_000

/** The word one pressed goes up into the field, and from there she begins to look. */
function carryUp(word: HTMLElement): void {
  const pane = word.closest<HTMLElement>('.kin')
  const field = pane?.querySelector<HTMLElement>('.mem-field .input')
  if (!isDomElement(field) || !pane || isReducedMotion()) return
  const from = word.getBoundingClientRect(), to = field.getBoundingClientRect(), base = pane.getBoundingClientRect()
  const inset = parseFloat(getComputedStyle(field).paddingLeft)
  const size = parseFloat(getComputedStyle(field).fontSize) / parseFloat(getComputedStyle(word).fontSize)
  const ghost = document.createElement('span')
  ghost.className = 'mem-carried'
  ghost.textContent = word.textContent
  ghost.setAttribute('aria-hidden', 'true')
  ghost.style.cssText = `left:${from.left - base.left}px;top:${from.top - base.top}px;font-size:${getComputedStyle(word).fontSize}`
  pane.append(ghost)
  field.dataset.landing = ''
  word.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 900 }) // it cannot be in two places at once
  const x = to.left + inset - from.left, y = to.top + to.height / 2 - (from.top + (from.height * size) / 2)
  ghost.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${x}px,${y}px) scale(${size})`, opacity: 0.9 }], { duration: 340, easing: E.settle.easing }).finished.catch(() => undefined).then(() => {
    ghost.remove()
    delete field.dataset.landing
  })
}

export function Topics({ live }: { readonly live: Live<{ topics: MemoryTopic[] }> }) {
  const list = useRef<HTMLUListElement>(null)
  const topics = [...live.data?.topics ?? []].filter((topic) => asWritten(topic.title) && topic.title.trim().toLowerCase() !== 'topic').sort((a, b) => (b.count ?? 0) - (a.count ?? 0)).slice(0, MOST)
  useCascade(list, 'li', 'topics')
  if (!live.data) return live.error ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={3} height={30} />
  if (!topics.length) return <Empty text="还没有常说起的事，聊着聊着就有了。" />
  const most = topics[0]?.count ?? 0, least = topics.at(-1)?.count ?? 0
  const weight = (topic: MemoryTopic): number => (most > least ? ((topic.count ?? 0) - least) / (most - least) : 0.5)
  const near = (topic: MemoryTopic): number => Math.max(0, 1 - Math.max(0, Date.now() - (msOf(topic.updated_at) ?? 0)) / A_WEEK)
  return (
    <section className="mem-topics" aria-labelledby="mem-topics-name">
      <h2 className="micro" id="mem-topics-name">她常想起</h2>
      <ul ref={list}>
        {topics.map((topic) => (
          <li key={topic.id} data-key={topic.id}>
            <button type="button" style={{ '--w': weight(topic).toFixed(2), '--near': near(topic).toFixed(2) } as CSSProperties} onClick={(event) => { carryUp(event.currentTarget); lookFor(topic.title) }}>
              {asWritten(topic.title)}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
