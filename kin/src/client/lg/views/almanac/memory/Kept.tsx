/* What she keeps: the topics and what came last as long as nothing is looked for, and then what comes to her mind about it. */
import { useCallback, useEffect, useRef } from 'react'
import { useStore } from '../../../store.js'
import { useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { msOf, sayError } from '../../../words.js'
import { recallMemories } from '../../lg-fetch.js'
import type { MemoryTopic, RecalledMemory } from '../../lg-fetch.js'
import { MemoryRow } from './MemoryRow.js'
import { useCascade } from './moves.js'
import { events, memories, roomStore } from './room.js'
import type { Search } from './SearchBar.js'
import { Topics } from './Topics.js'
import { arrowsAmong } from './useArrows.js'
import { useLive } from './useLive.js'
import type { Live } from './useLive.js'
import { useSecrets } from './useSecrets.js'

const arrows = arrowsAmong('.mem-dots')

/** So many of the last ones stand below the topics. */
const LATELY = 8
/** What she took in last. A backend that needs a question for an answer says nothing here, and the topics stand alone. */
const lately = (): Promise<RecalledMemory[]> => recallMemories('').then(({ memories: all }) => all.filter((memory) => !memory.quiet).sort((a, b) => (msOf(b.at) ?? 0) - (msOf(a.at) ?? 0)).slice(0, LATELY), () => [])

export function Kept({ topics, onTalk, onBusy, search }: {
  readonly search: Search
  readonly topics: Live<{ topics: MemoryTopic[] }>
  readonly onTalk: (text: string) => void
  readonly onBusy: (busy: boolean) => void
}) {
  const asked = useStore(roomStore, (room) => room.asked)
  const live = search.data?.memories
  const fresh = useLive(asked ? '' : 'lately', lately)
  const { over } = memories.use()
  /* what was found before stays until there is something new to show */
  const last = useRef<{ query: string; found: readonly RecalledMemory[] }>()
  if (!asked) last.current = undefined
  else if (live?.status === 'fulfilled') last.current = { query: asked, found: live.value }
  const shown = last.current
  const behind = Boolean(asked) && shown?.query !== asked && !live && !search.error
  useEffect(() => { onBusy(behind); return () => onBusy(false) }, [behind, onBusy])

  const found = over((asked ? shown?.found : fresh.data) ?? [])
  const secrets = useSecrets(found.flatMap((memory) => [memory.text, memory.who]))
  const list = useRef<HTMLUListElement>(null)
  const menus = useRef(new Map<string, () => MenuList>())
  const menuRef = useCallback((id: string, menu: (() => MenuList) | null) => {
    if (menu) menus.current.set(id, menu)
    else menus.current.delete(id)
  }, [])
  useCascade(list, '.mem-row', asked ? shown?.query ?? '' : 'lately')
  useHeld(list, '.mem-row', (row) => menus.current.get(row.dataset.key ?? '')?.() ?? [], () => '这条记忆', { width: 208 })

  const rows = (name: string, query = '') => (
    <ul ref={list} className="mem-list" aria-label={name} data-behind={behind ? '' : undefined} onKeyDown={arrows}>
      {found.map((memory, index) => (
        <MemoryRow key={memory.id ?? memory.text} memory={memory} weight={Math.max(0.14, 1 - index * 0.11)} query={query} secrets={secrets} onTalk={onTalk} menuRef={menuRef} />
      ))}
    </ul>
  )
  if (!asked || (behind && !shown)) return <>
    <Topics live={topics} />
    {!asked && found.length > 0 && <section className="mem-lately"><h2 className="micro">最近记下的</h2>{rows('最近记下的')}</section>}
  </>
  if (live?.status === 'rejected' || search.error) return <Again onClick={() => void search.reload()} text={sayError(search.error ?? (live?.status === 'rejected' ? live.reason : undefined), 'read')} />
  if (!shown) return <Waiting />
  if (!found.length) return (search.data?.archive.status === 'fulfilled' && events.over(search.data.archive.value.events).length)
    || (search.data?.threads.status === 'fulfilled' && search.data.threads.value.events.length)
    ? null : <Empty text={`关于「${shown.query}」，她没记下什么。`} />
  return rows(`关于「${shown.query}」`, shown.query)
}
