/* 记忆: one field, three places to look in, and beside them the long stories and what the night does with it all. */
import { useCallback, useRef, useState } from 'react'
import { useStore } from '../../store.js'
import type { Direction } from '../../ui/motion.js'
import { Again, Note } from '../../ui/Quiet.js'
import { getEmbedStatus, getMemoryTopics } from '../lg-fetch.js'
import type { AlmanacViewProps } from '../types.js'
import { useClearing } from './memory/clearing.js'
import { Elsewhere } from './memory/Elsewhere.js'
import { Kept } from './memory/Kept.js'
import { useGrow } from './memory/moves.js'
import { Night } from './memory/Night.js'
import { events, roomStore } from './memory/room.js'
import type { Place } from './memory/room.js'
import { plain } from './memory/say.js'
import { useSecrets } from './memory/useSecrets.js'
import { SearchBar, searchMemory } from './memory/SearchBar.js'
import { Stories } from './memory/Stories.js'
import { WeChat } from './memory/WeChat.js'
import { useLive } from './memory/useLive.js'

const DEPTH: Readonly<Record<Place, number>> = { kept: 0, wechat: 1, elsewhere: 2 }

export function MemoriesTab({ onOpenDialogue, onNavigate }: AlmanacViewProps) {
  const { place, asked, filter } = useStore(roomStore, (room) => room)
  const search = useLive(place === 'kept' && asked ? 'search:' + asked : '', () => searchMemory(asked), 60_000)
  const archive = search.data?.archive
  const matches = events.use().over(archive?.status === 'fulfilled' ? archive.value.events : [])
  const secrets = useSecrets(matches.map(event => event.title || event.summary))
  const topics = useLive(place === 'kept' ? 'topics' : '', getMemoryTopics, 60_000)
  const [busy, setBusy] = useState(false)
  const clearing = useClearing()
  const finding = useLive(asked && place === 'kept' ? 'finding' : '', getEmbedStatus, 120_000)
  const sheet = useRef<HTMLElement>(null)
  useGrow(sheet, [place, asked, filter, busy].join())
  /* what was said lies below what she keeps, so it comes from below */
  const before = useRef(place)
  const from = useRef<Direction>('above')
  if (before.current !== place) {
    from.current = DEPTH[place] > DEPTH[before.current] ? 'below' : 'above'
    before.current = place
  }
  const talk = useCallback((seedText: string) => onOpenDialogue({ detent: 'half', seedText }), [onOpenDialogue])
  const settings = useCallback(() => onNavigate('settings', { section: 'wechat-archive' }), [onNavigate])
  return (
    <div className="mem-page" data-place={place} data-asked={asked ? '' : undefined}>
      <SearchBar topics={topics.data?.topics.filter(t => t.title.trim().toLowerCase() !== 'topic') ?? []} busy={busy} />
      <section ref={sheet} className="plane mem-sheet" aria-label={place === 'kept' ? '她记住的' : place === 'wechat' ? '微信归档' : '别处说过的'}>
        {place === 'kept' ? <Kept search={search} topics={topics} onTalk={talk} onBusy={setBusy} /> : null}
        {matches.length > 0 && <section className="mem-lately">
          <h2 className="micro">微信里</h2>
          {matches.map(event => <p key={event.event_id}>{plain(event.title || event.summary, secrets.show)}</p>)}
          <button className="link" type="button" onClick={() => roomStore.setState({ place: 'wechat', filter: 'all' })}>去微信里看</button>
        </section>}
        {archive?.status === 'rejected' && <Again text="微信归档暂时没读到" onClick={() => void search.reload()} />}
        {place === 'wechat' ? <WeChat key="wechat" from={from.current} onTalk={talk} onBusy={setBusy} onSettings={settings} /> : null}
        {place === 'elsewhere' ? <Elsewhere key="elsewhere" from={from.current} onTalk={talk} onBusy={setBusy} /> : null}
        {finding.data?.degraded ? <Note className="mem-note">语义搜索暂不可用，仅支持关键词搜索。</Note> : null}
        {clearing.state === 'going' ? <Note className="mem-note">正在清理相关记忆</Note> : null}
        {clearing.state === 'over' ? <Note tone="ok" className="mem-note">清理完成</Note> : null}
        {clearing.state === 'stuck' ? <Again text="清理未完成，重试" onClick={clearing.again} className="mem-note" /> : null}
      </section>
      {place === 'kept' && <aside className="mem-side" aria-label="来龙去脉和记忆整理">
        <Stories search={place === 'kept' && asked ? search : undefined} onTalk={talk} />
        <Night onChanged={() => void topics.reload()} />
      </aside>}
    </div>
  )
}
