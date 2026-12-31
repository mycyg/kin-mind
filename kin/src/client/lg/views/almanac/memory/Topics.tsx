import { useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { E, isDomElement, isReducedMotion } from '../../../ui/motion.js'
import { asWritten, msOf, sayError } from '../../../words.js'
import type { MemoryTopic } from '../../lg-fetch.js'
import { useCascade } from './moves.js'
import { lookFor } from './SearchBar.js'
import type { Live } from './useLive.js'

const COLLAPSED = 10
const A_WEEK = 7 * 86_400_000

/** The word one pressed goes up into the field, and from there she begins to look. */
function carryUp(word: HTMLElement): void {
  const pane = word.closest<HTMLElement>('.kin')
  const field = pane?.querySelector<HTMLElement>('.mem-field .input')
  if (!isDomElement(field) || !pane || isReducedMotion()) return
  const from = word.getBoundingClientRect(), to = field.getBoundingClientRect(), base = pane.getBoundingClientRect()
  const fieldStyle = getComputedStyle(field)
  const inset = parseFloat(fieldStyle.paddingLeft)
  const size = parseFloat(fieldStyle.fontSize) / parseFloat(getComputedStyle(word).fontSize)
  const landingWidth = Math.max(0, to.width - inset - parseFloat(fieldStyle.paddingRight)) / size
  const ghost = document.createElement('span')
  ghost.className = 'mem-carried'
  ghost.textContent = word.textContent
  ghost.setAttribute('aria-hidden', 'true')
  ghost.style.cssText = `left:${from.left - base.left}px;top:${from.top - base.top}px;font-size:${getComputedStyle(word).fontSize}`
  pane.append(ghost)
  field.dataset.landing = ''
  word.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 900 }) // it cannot be in two places at once
  const x = to.left + inset - from.left, y = to.top + to.height / 2 - (from.top + (from.height * size) / 2)
  ghost.animate([
    { transform: 'none', width: from.width + 'px', opacity: 1 },
    { transform: `translate(${x}px,${y}px) scale(${size})`, width: landingWidth + 'px', opacity: 0.9 },
  ], { duration: 340, easing: E.settle.easing }).finished.catch(() => undefined).then(() => {
    ghost.remove()
    delete field.dataset.landing
  })
}

export function Topics({ live }: { readonly live: Live<{ topics: MemoryTopic[] }> }) {
  const list = useRef<HTMLUListElement>(null)
  const [expanded, setExpanded] = useState(false)
  const topics = (live.data?.topics ?? []).filter((topic) => asWritten(topic.title) && topic.title.trim().toLowerCase() !== 'topic')
  useCascade(list, 'li', 'topics')
  if (!live.data) return live.error ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={3} height={30} />
  if (!topics.length) return <Empty text="还没有常说起的事，聊着聊着就有了。" />
  const counts = topics.map(t => t.count ?? 0)
  const most = Math.max(...counts), least = Math.min(...counts)
  const weight = (topic: MemoryTopic): number => (most > least ? ((topic.count ?? 0) - least) / (most - least) : 0.5)
  const near = (topic: MemoryTopic): number => Math.max(0, 1 - Math.max(0, Date.now() - (msOf(topic.updated_at) ?? 0)) / A_WEEK)
  return (
    <section className="mem-topics" aria-labelledby="mem-topics-name">
      <h2 className="micro" id="mem-topics-name">她常想起</h2>
      <ul ref={list}>
        {(expanded ? topics : topics.slice(0, COLLAPSED)).map((topic) => (
          <li key={topic.id} data-key={topic.id}>
            <button type="button" title={topic.title} style={{ '--w': weight(topic).toFixed(2), '--near': near(topic).toFixed(2) } as CSSProperties} onClick={(event) => { const label = event.currentTarget.firstElementChild; if (isDomElement(label)) carryUp(label); lookFor(topic.title) }}>
              <span>{asWritten(topic.title)}</span>
            </button>
          </li>
        ))}
        {topics.length > COLLAPSED && (
          <li data-key="toggle"><button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : '更多话题'}
          </button></li>
        )}
      </ul>
    </section>
  )
}
