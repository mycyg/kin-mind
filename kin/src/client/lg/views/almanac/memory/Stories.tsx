/* What took more than one talk. Each opens as a thread; it can be renamed, rewritten, and two that are one can be joined. */
import { useCallback, useRef, useState } from 'react'
import { useStore } from '../../../store.js'
import { useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { leave } from '../../../ui/motion.js'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { asWritten, sayDay, sayError } from '../../../words.js'
import type { Tone } from '../../../words.js'
import { getMemoryEvent, getMemoryEvents, reviseMemoryEvent } from '../../lg-fetch.js'
import type { MainMemoryEvent, MainMemoryEventDetail } from '../../lg-fetch.js'
import { useMore } from './useMore.js'
import { Ask } from './Ask.js'
import { glow, useCascade } from './moves.js'
import { Rewrite } from './Rewrite.js'
import { roomStore, sorry, stories } from './room.js'
import { aboutThis, plain, spanOf } from './say.js'
import { StoryRow } from './StoryRow.js'
import { Thread } from './Thread.js'
import type { Knot } from './Thread.js'
import { arrowsAmong } from './useArrows.js'
import { useLive } from './useLive.js'
import { useSecrets } from './useSecrets.js'

/** The list may already tell how a story stands; it need not. */
type Story = MainMemoryEvent & Partial<MainMemoryEventDetail>
const arrows = arrowsAmong('.mem-story-name')

function standing(story: Story): { word: string; tone: Tone } | undefined {
  if (story.pending?.length || story.unresolved?.length) return { word: '进行中', tone: 'live' }
  return story.conclusions?.length ? { word: '已结束', tone: 'ok' } : undefined
}

export function Stories({ onTalk, search }: { readonly search?: import('./SearchBar.js').Search; readonly onTalk: (text: string) => void }) {
  const asked = useStore(roomStore, (room) => room.asked)
  const single = useLive(search ? '' : `stories:${asked}`, useCallback(() => getMemoryEvents(asked || undefined, 20, 0), [asked]), 60_000)
  const threads = search?.data?.threads
  const live = search ? { data: threads?.status === 'fulfilled' ? threads.value : undefined,
    error: threads?.status === 'rejected' ? threads.reason : search.error, reload: search.reload } : single
  const { over } = stories.use()
  const last = useRef<readonly Story[]>()
  const more = useMore(live.data, offset => getMemoryEvents(asked || undefined, 20, offset), event => event.id)
  if (search || more.page) last.current = more.page?.events
  const all = over(last.current ?? []).filter((story) => asWritten(story.title)) as Story[]
  const [open, setOpen] = useState('')
  const list = useRef<HTMLUListElement>(null)
  const menus = useRef(new Map<string, () => MenuList>())
  useCascade(list, '.mem-story', 'stories', 'below')
  useHeld(list, '.mem-story', (row) => menus.current.get(row.dataset.key ?? '')?.() ?? [], (row) => row.querySelector('.mem-name')?.textContent ?? undefined, { width: 224 })
  return (
    <section className="plane mem-box" aria-labelledby="mem-stories-name">
      <h2 className="h2" id="mem-stories-name">来龙去脉</h2>
      {!last.current && (live.error !== undefined ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={4} />)}
      {last.current && !all.length ? <Empty className="mem-none" text={asked ? '没有跟这个有关的。' : '一次就说完的事不会出现在这里。'} /> : null}
      <ul ref={list} onKeyDown={arrows}>
        {all.map((story) => (
          <StoryItem key={story.id} story={story} others={all.filter((other) => other.id !== story.id)} open={open === story.id} onToggle={() => setOpen(open === story.id ? '' : story.id)} onTalk={onTalk}
            menuRef={(menu) => { menus.current.set(story.id, menu) }} />
        ))}
      </ul>
      {more.page?.has_more && <button type="button" className="link" disabled={more.busy} onClick={more.load}>加载更早</button>}
    </section>
  )
}

function StoryItem({ story, others, open, onToggle, onTalk, menuRef }: {
  readonly story: Story; readonly others: readonly Story[]; readonly open: boolean; readonly onToggle: () => void
  readonly onTalk: (text: string) => void; readonly menuRef: (menu: () => MenuList) => void
}) {
  const live = useLive(open ? `story:${story.id}` : '', useCallback(() => getMemoryEvent(story.id), [story.id]))
  const detail = live.data && live.data.event.id === story.id ? stories.over([live.data.event])[0] as MainMemoryEventDetail | undefined : undefined
  const [reason, setReason] = useState('')
  const [naming, setNaming] = useState(false)
  const [writing, setWriting] = useState(false)
  const [into, setInto] = useState<Story>()
  const [busy, setBusy] = useState(false)
  const row = useRef<HTMLLIElement>(null)
  const revision = Math.max(story.revision, detail?.revision ?? 0)

  const revise = async (fields: { title: string } | { text: string }): Promise<void> => {
    stories.set(story.id, revision, fields)
    glow(row.current)
    try {
      await reviseMemoryEvent({ reason: reason.trim() || undefined, action: 'correct', id: story.id, expectedRevision: revision, ...fields })
      if (open) await live.reload()
    } catch (error) {
      stories.set(story.id, revision, { title: story.title, text: story.text })
      sorry(error)
    }
  }
  const join = async (): Promise<void> => {
    if (!into) return
    setBusy(true)
    try {
      await reviseMemoryEvent({ reason: reason.trim() || undefined, action: 'merge', id: story.id, expectedRevision: revision, targetId: into.id, targetRevision: into.revision })
      const target = row.current?.parentElement?.querySelector<HTMLElement>(`[data-key="${CSS.escape(into.id)}"]`)
      const above = Boolean(target && row.current && target.offsetTop < row.current.offsetTop)
      if (row.current) await leave(row.current, { to: above ? 'above' : 'below', distance: 40, scale: 0.96 })
      stories.drop(story.id)
      glow(target)
    } catch (error) {
      sorry(error)
      setBusy(false)
      setInto(undefined)
    }
  }
  const name = asWritten(story.title)
  const menu = (): MenuList => [
    { icon: 'pencil', label: '重命名', run: () => setNaming(true) },
    { icon: 'diary', label: '编辑', run: () => { if (!open) onToggle(); setWriting(true) } },
    others.length > 0 && { icon: 'link', label: '合并至其他事件', items: others.map((other) => ({ label: asWritten(other.title), run: () => setInto(other) })) },
    { icon: 'presence', label: '和她聊聊', run: () => onTalk(aboutThis(name)) },
  ]
  menuRef(menu)
  return (
    <StoryRow rowRef={row} id={story.id} name={name} under={spanOf(story.occurred_at, story.updated_at)} state={standing(detail ?? story)} open={open} onToggle={onToggle} menu={menu}
      naming={naming} onName={(next) => { setNaming(false); if (next) void revise({ title: next }) }}
      question={into ? <Ask text={`把它并进「${asWritten(into.title)}」，以后只剩一件，分不开了。`} yes="合并" busy={busy} onYes={() => void join()} onNo={() => setInto(undefined)} /> : null}>
      <details><summary>修改或合并的说明</summary><input className="input" aria-label="修改原因" placeholder="可选" value={reason} onChange={event => setReason(event.target.value)} /></details>
      {detail
        ? <StoryInside detail={detail} writing={writing} onText={(next) => { setWriting(false); if (next) void revise({ text: next }) }} />
        : live.error !== undefined ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={3} />}
    </StoryRow>
  )
}

function StoryInside({ detail, writing, onText }: { readonly detail: MainMemoryEventDetail; readonly writing: boolean; readonly onText: (text: string | null) => void }) {
  const { narrative, corrections, conclusions, pending, unresolved, text = '', summaryText, occurred_at } = detail
  const secrets = useSecrets([text, summaryText, ...[...narrative, ...corrections, ...conclusions, ...pending].map((part) => part.text), ...unresolved])
  const say = (words: string): string => plain(words, secrets.show)
  const part = (kind: Knot['kind'], lead: string, words: readonly string[]): Knot[] =>
    words.map((each, index) => ({ key: `${lead}${index}`, kind, lead, text: say(each) }))
  const knots = [
    ...narrative.map((step, index): Knot => ({
      key: `step${index}`, kind: 'step', text: say(step.text),
      lead: step.basis === 'imagined' ? '梦里' : step.basis === 'internal_thought' ? '她想的' : index === 0 ? sayDay(occurred_at) : undefined,
    })),
    ...part('turn', '改过', corrections.map((each) => each.text)),
    ...part('tied', '说定了', conclusions.map((each) => each.text)),
    ...part('open', '还等着', pending.map((each) => each.text)),
    ...part('open', '没想明白', unresolved),
  ].filter((knot) => knot.text)
  return (
    <>
      {writing
        ? <Rewrite className="mem-gist" text={secrets.show(text || summaryText || '')} label="编辑事件" onDone={(next) => onText(next && secrets.hide(next))} />
        : say(text || summaryText || '') ? <p className="mem-gist">{say(text || summaryText || '')}</p> : null}
      {knots.length ? <Thread knots={knots} label="事件进展" /> : null}
    </>
  )
}
