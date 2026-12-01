/**
 * KIN's page in DSH: glass over her sky. Her chat stays on the left; on the right, what she is like
 * right now, her little world, or her settings, picked from a floating dock. On a narrow pane the
 * chat is one more place in the dock.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { api, useApi, type Home } from './api.js'
import { createChat } from './Chat.js'
import { glide, useDocumentHidden, useNarrow, useSheen, useWindowActive } from './glass.js'
import { Bento, Bubble, Pulse, Sliders } from './icons.js'
import { Now } from './Now.js'
import { Orb, warmthOf } from './Orb.js'
import { Settings, type SettingsTab } from './Settings.js'
import { Sky } from './Sky.js'
import { World, type Place } from './World.js'

type Section = 'chat' | 'now' | 'world' | 'settings'

const SECTIONS: { id: Section; label: string; icon: typeof Bubble }[] = [
  { id: 'chat', label: '聊天', icon: Bubble },
  { id: 'now', label: '此刻', icon: Pulse },
  { id: 'world', label: '小世界', icon: Bento },
  { id: 'settings', label: '设置', icon: Sliders },
]

export function createPage(ctx: Context) {
  const Chat = createChat(ctx)

  return function Page() {
    const home = useApi<Home>('api/kin/home', 30_000)
    const root = useRef<HTMLDivElement>(null)
    const narrow = useNarrow(root, 860)
    const [section, setSection] = useState<Section>('chat')
    const [place, setPlace] = useState<Place>()
    const [settingsTab, setSettingsTab] = useState<{ tab: SettingsTab; id: number }>()
    const [chatId, setChatId] = useState<string>()
    const [chatError, setChatError] = useState<string>()
    // A line for her composer to start with (the calendar's 和她说说); a new id each time, so the same line can come again.
    const [seed, setSeed] = useState<{ text: string; id: number }>()
    const [speaking, setSpeaking] = useState(false)
    useSheen(root)
    const active = useWindowActive()
    const hidden = useDocumentHidden()

    // Decouple desktop chat startup from slow home state reads.
    useEffect(() => {
      if (chatId) return
      let cancelled = false
      void api<{ sessionId: string }>('api/kin/chat')
        .then((chat) => { if (!cancelled && chat?.sessionId) { setChatError(undefined); setChatId((prev) => prev ?? chat.sessionId) } })
        .catch(() => {})
      return () => { cancelled = true }
    }, [])

    // Her desktop conversation exists from the first visit on.
    useEffect(() => {
      if (!home.data || chatId) return
      if (home.data.chat) {
        setChatError(undefined)
        setChatId(home.data.chat.sessionId)
        return
      }
      let cancelled = false
      void api<{ sessionId: string }>('api/kin/chat', {})
        .then((chat) => { if (!cancelled && chat?.sessionId) { setChatError(undefined); setChatId(chat.sessionId) } })
        .catch((reason: Error) => { if (!cancelled) setChatError(reason.message) })
      return () => { cancelled = true }
    }, [home.data, chatId])

    const warmth = warmthOf(home.data?.state.dimensions)
    const feeling = home.data?.overview.affect_layers?.feeling ?? home.data?.state.affect_layers?.feeling?.text
    const status = !home.data && home.error ? '她的心智还没醒来：' + home.error
      : chatError && !chatId ? '聊天没打开：' + chatError
      : feeling ? `此刻：${feeling}${home.error ? ' · 刷新中断' : ''}` : '正在醒来…'
    // Side by side, the chat is always there and the dock picks what sits beside it.
    const shown: Section = !narrow && section === 'chat' ? 'now' : section
    const open = (next: Section) => glide(() => { setSection(next); setPlace(undefined) })
    const openSettingsTab = (tab: SettingsTab = 'her') => glide(() => {
      setSettingsTab((prev) => ({ tab, id: (prev?.id ?? 0) + 1 }))
      setSection('settings')
      setPlace(undefined)
    })
    // 此刻 leads into a place of her little world.
    const visit = (next: Place) => glide(() => { setSection('world'); setPlace(next) })
    // Into her chat with a line begun; on a narrow pane the chat is a place of its own, so it comes to the front.
    const talk = (text: string) => {
      setSeed((last) => ({ text, id: (last?.id ?? 0) + 1 }))
      if (narrow) glide(() => setSection('chat'))
    }
    const dock = <Dock sections={narrow ? SECTIONS : SECTIONS.slice(1)} current={shown} onPick={open} />

    return (
      <div className="kin" ref={root} data-section={shown} data-inactive={active ? undefined : ''} data-hidden={hidden ? '' : undefined} data-narrow={narrow ? '' : undefined}>
        <Sky warmth={warmth} />
        <div className="kin-stage">
          <section className="kin-chat-col kin-glass" id="kin-panel-chat" aria-label="和 KIN 聊天">
            <header className="kin-chat-head">
              <Orb size={38} warmth={warmth} speaking={speaking} />
              <div className="kin-who">
                <strong>KIN</strong>
                <span>{status}</span>
              </div>
            </header>
            <Chat sessionId={chatId} warmth={warmth} seed={seed} onSpeakingChange={setSpeaking} />
          </section>
          <main className="kin-right" id={`kin-panel-${shown}`} role="tabpanel" aria-labelledby={`kin-dock-${shown}`}>
            {shown === 'settings' ? <Settings tabRequest={settingsTab} />
              : shown === 'world' ? <World home={home.data} place={place} go={(next) => glide(() => setPlace(next))} openSettings={() => openSettingsTab('her')} talk={talk} />
              : <Now home={home.data} error={home.error} retry={home.reload} go={visit} talk={talk} openHealth={() => openSettingsTab('health')} />}
            {narrow ? null : dock}
          </main>
        </div>
        {narrow ? dock : null}
      </div>
    )
  }
}

/** The floating pill: a lens of thicker glass slides to the place you pick. */
function Dock({ sections, current, onPick }: { sections: typeof SECTIONS; current: Section; onPick: (section: Section) => void }) {
  const index = Math.max(0, sections.findIndex((item) => item.id === current))
  const refs = useRef<Record<string, HTMLButtonElement | null>>({})
  const onKeyDown = (pos: number, event: KeyboardEvent) => {
    const move = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : event.key === 'Home' ? -pos : event.key === 'End' ? sections.length - 1 - pos : 0
    if (!move) return
    event.preventDefault()
    const next = sections[(pos + move + sections.length) % sections.length]!
    onPick(next.id)
    refs.current[next.id]?.focus()
  }
  return (
    <nav className="kin-dock kin-glass" role="tablist" aria-label="KIN" style={{ '--kin-n': sections.length, '--kin-i': index } as CSSProperties}>
      <span className="kin-dock-lens" aria-hidden="true" />
      {sections.map(({ id, label, icon: Icon }, pos) => (
        <button key={id} ref={(el) => { refs.current[id] = el }} id={`kin-dock-${id}`} type="button" role="tab"
          aria-selected={id === current} aria-controls={`kin-panel-${id}`} tabIndex={id === current ? 0 : -1}
          className="kin-dock-item" onClick={() => onPick(id)} onKeyDown={(e) => onKeyDown(pos, e)}>
          <Icon size={20} />
          <span>{label}</span>
        </button>
      ))}
    </nav>
  )
}
