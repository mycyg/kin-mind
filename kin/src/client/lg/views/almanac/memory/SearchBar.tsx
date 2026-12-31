/* One field for everything she keeps and everything that was said. What stands at its right belongs to the place one looks in. */
import { useEffect, useRef } from 'react'
import { useStore } from '../../../store.js'
import { GlassIcon, IconButton, Segmented } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { sayAgo, WORDS } from '../../../words.js'
import type { Live } from './useLive.js'
import { getMemoryEvents, getWeChatEvents, recallMemories } from '../../lg-fetch.js'
import type { MemoryTopic, RecalledMemory } from '../../lg-fetch.js'
import { roomStore } from './room.js'
import type { EventFilter, Place } from './room.js'

const PLACES = [
  { value: 'kept', label: '她记住的' }, { value: 'wechat', label: '微信里' }, { value: 'elsewhere', label: '别处说过的' },
] as const satisfies readonly { value: Place; label: string }[]
const FILTERS: readonly EventFilter[] = ['all', 'ongoing', 'pending', 'resolved', 'archived']
/** How long one has to stop before she begins to look. Enter does not wait. */
const PAUSE = 700

/** Looks for something at once, wherever it was asked. */
export function lookFor(words: string): void {
  roomStore.setState({ words, asked: words.trim() })
}

export function SearchBar({ topics, busy }: { readonly topics: readonly MemoryTopic[]; readonly busy: boolean }) {
  const { place, words, asked, filter } = useStore(roomStore, (room) => room)
  const menu = useMenu()
  const field = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  useEffect(() => {
    if (words.trim() === asked) return undefined
    const timer = setTimeout(() => { if (!composing.current) roomStore.setState({ asked: words.trim() }) }, words.trim() ? PAUSE : 0)
    return () => clearTimeout(timer)
  }, [words, asked])

  const openMenu = (key: HTMLElement): void => {
    if (place === 'wechat') {
      menu.open(key, {
        title: '看哪些', align: 'end', width: 190, value: filter,
        items: FILTERS.map((value) => ({ value, label: WORDS.event[value] })),
        onPick: (value) => roomStore.setState({ filter: (value ?? 'all') as EventFilter }),
      })
      return
    }
    menu.open(key, {
      title: '话题', align: 'end', width: 250, value: asked, search: topics.length > 12 ? '找一个话题' : false,
      items: topics.map((topic) => ({ value: topic.title, label: topic.title, end: sayAgo(topic.updated_at), run: () => lookFor(topic.title) })),
    })
  }
  const hasMenu = place === 'wechat' || (place === 'kept' && topics.length > 0)
  return (
    <>
      <form className="search mem-field" role="search" data-busy={busy ? '' : undefined} data-menu={hasMenu ? '' : undefined} onSubmit={(event) => { event.preventDefault(); lookFor(words) }}>
        <GlassIcon name="search" size={17} />
        <input
          ref={field}
          className="input"
          type="search"
          aria-label="想找哪件事"
          placeholder="想找哪件事"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          data-escape={words ? 'own' : undefined}
          value={words}
          onChange={(event) => roomStore.setState({ words: event.target.value })}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={(event) => {
            composing.current = false
            roomStore.setState({ words: event.currentTarget.value })
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown') { // on into what was found
              event.preventDefault()
              event.currentTarget.closest('.mem-page')?.querySelector<HTMLElement>('.mem-sheet :is(.mem-topics button, .mem-row .mem-dots, .mem-story-name)')?.focus()
            } else if (event.key === 'Escape' && words) {
              event.preventDefault()
              event.stopPropagation()
              lookFor('')
            }
          }}
        />
        {words ? <IconButton name="close" size={15} label="清空" className="mem-clear" onClick={() => { lookFor(''); field.current?.focus() }} /> : null}
        {hasMenu ? (
          <button type="button" className="mem-about" aria-haspopup="menu" aria-label={place === 'wechat' ? `看哪些：${WORDS.event[filter]}` : '话题'} onClick={(event) => openMenu(event.currentTarget)}>
            <span>{place === 'wechat' ? WORDS.event[filter] : '话题'}</span>
            <GlassIcon name="chev-down" size={14} />
          </button>
        ) : null}
      </form>
      <Segmented className="mem-places" label="在哪儿找" value={place} options={PLACES} onChange={(next) => roomStore.setState({ place: next, asked: words.trim() })} />
    </>
  )
}

/** Nothing under the whole name of a topic: then she tries what it is made of, 温室 and 传感器 for 温室与传感器. */
async function recall(query: string): Promise<RecalledMemory[]> {
  const whole = (await recallMemories(query)).memories
  const parts = [...new Set(query.split(/[\s、，。；·&/]+|与|和|及|跟/))].filter((part) => part.length > 1 && part !== query).slice(0, 4)
  if (whole.length || !parts.length) return whole
  const found = await Promise.all(parts.map((part) => recallMemories(part)))
  const seen = new Set<string>()
  return found.flatMap((answer) => answer.memories).filter((memory) => {
    const key = memory.id ?? memory.text
    return !seen.has(key) && Boolean(seen.add(key))
  })
}

export async function searchMemory(query: string) {
  const [memories, threads, archive] = await Promise.allSettled([
    recall(query), getMemoryEvents(query), getWeChatEvents({ status: 'all', query }),
  ])
  return { memories, threads, archive }
}
export type Search = Live<Awaited<ReturnType<typeof searchMemory>>>
