/* Settings: her, and the house she lives in. Wide, the index lies on the place and one sheet of glass beside it holds the open section.
   On a phone the index is the first screen and the sheet slides over it. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { draftStore, navStore, useStore } from '../store.js'
import { Fence, NOT_OPEN } from '../ui/Fence.js'
import { GlassButton, GlassIcon, IconButton } from '../ui/Controls.js'
import { Phrases } from '../ui/Phrases.js'
import { useMenu } from '../ui/Menu.js'
import { isReducedMotion } from '../ui/motion.js'
import { useEscape } from '../ui/useEscape.js'
import { beside, howMany } from '../words.js'
import { ChannelsSection } from './settings/ChannelsSection.js'
import { ColourAppearanceSection } from './settings/ColourAppearanceSection.js'
import { BridgesSection } from './settings/BridgesSection.js'
import { IdentitySection } from './settings/IdentitySection.js'
import { MemoryHealthSection } from './settings/MemoryHealthSection.js'
import { ModelsSwarmSection } from './settings/ModelsSwarmSection.js'
import { WeatherPlaceSection } from './settings/WeatherPlaceSection.js'
import { optionId, Results } from './settings/home/Results.js'
import { SectionIndex } from './settings/home/SectionIndex.js'
import { deeperThan, nameOf, orderOf, search, sectionFor } from './settings/home/sections.js'
import type { Find, Section } from './settings/home/sections.js'
import { useTriedLook } from './settings/home/tried-look.js'
import { usePhoneSheet } from './settings/home/usePhoneSheet.js'
import { useSheetTurn } from './settings/home/useSheetTurn.js'
import { useValues } from './settings/home/useValues.js'
import { depths, useScene } from './settings/kit.js'
import type { Depth, SectionProps } from './settings/kit.js'
import type { SettingsViewProps } from './types.js'

const DEPTHS: readonly Depth[] = ['basic', 'advanced', 'expert']
const rank = (depth: Depth): number => DEPTHS.indexOf(depth)
/** How long a row that was looked for stays lit. */
const LIT = 1600
/** Its data may still be on the way. */
const PATIENCE = 5000

function Body({ section, ...props }: SectionProps & { readonly section: Section }) {
  switch (section) {
    case 'persona':
    case 'rhythm':
      return <IdentitySection {...props} part={section} />
    case 'place':
      return <WeatherPlaceSection {...props} />
    case 'colour':
      return <ColourAppearanceSection {...props} />
    case 'channels':
      return <ChannelsSection {...props} part="channels" />
    case 'wechat-archive':
      return <ChannelsSection {...props} part="archive" />
    case 'bridges':
      return <BridgesSection {...props} />
    case 'models':
    case 'swarm':
      return <ModelsSwarmSection {...props} part={section} />
    case 'health':
      return <MemoryHealthSection {...props} />
  }
}

/** At the end of a section: what else there is, and the way back to less. */
function Deeper({ section, depth, base, onDepth }: { readonly section: Section; readonly depth: Depth; readonly base: Depth; readonly onDepth: (depth: Depth) => void }) {
  const next = DEPTHS.slice(rank(depth) + 1).find((level) => deeperThan(section, DEPTHS[rank(level) - 1] ?? 'basic').length > 0)
  const more = next ? deeperThan(section, DEPTHS[rank(next) - 1] ?? 'basic') : []
  const opened = rank(depth) > rank(base)
  if (!next && !opened) return null
  return (
    <div className="deeper">
      {next ? <GlassButton onClick={() => onDepth(next)}>{beside('还有', howMany(more.length, '项'))}</GlassButton> : null}
      {next ? <small><Phrases text={more.slice(0, 3).map((find) => find.label).join('、')} /></small> : null}
      {opened ? (
        <GlassButton tone="bare" onClick={() => onDepth(base)}>
          收起
        </GlassButton>
      ) : null}
    </div>
  )
}

export function SettingsView(props: SettingsViewProps) {
  const { initialSection, paneRef } = props
  const [section, setSection] = useState(() => sectionFor(initialSection))
  const [base, setBase] = useState<Depth>('basic')
  const [deeper, setDeeper] = useState<Partial<Record<Section, Depth>>>({})
  const [query, setQuery] = useState('')
  const [aim, setAim] = useState(0)
  const [jump, setJump] = useState<Pick<Find, 'id' | 'behind'> | null>(null)
  const [cameFrom, setCameFrom] = useState<Section | null>(null)
  const [under, setUnder] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const home = useRef<HTMLElement>(null)
  const pane = useRef<HTMLDivElement>(null)
  const glass = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const list = useId()
  const menu = useMenu()
  const drafts = useStore(draftStore, (state) => Object.keys(state))
  const { current: scene } = useScene(props)
  useTriedLook(props)

  const depthOf = (id: Section): Depth => {
    const own = deeper[id]
    return own && rank(own) > rank(base) ? own : base
  }
  const [inside, setInside] = useState(initialSection !== undefined)
  const sheet = usePhoneSheet({ root, home, pane, onBack: () => { setCameFrom(section); setInside(false) } }, initialSection !== undefined)
  const turns = useCallback(() => !sheet.narrow() && navStore.getSnapshot().view === 'settings', [sheet])
  const turn = useSheetTurn(section, { glass, body, page: 'set-page', moves: turns })
  const values = useValues(props, section)

  const found = useMemo(() => search(query), [query])
  const flat = useMemo(() => found.flatMap(({ section: id, finds }) => finds.map((find) => ({ id, find }))), [found])
  const searching = query.trim() !== ''

  const go = (id: Section, find?: Find): void => {
    if (id === section && !find && !searching && !sheet.narrow()) {
      paneRef.current?.querySelector('#view-settings')?.scrollTo({ top: 0, behavior: isReducedMotion() ? 'auto' : 'smooth' })
      return
    }
    turn(orderOf(id) - orderOf(section))
    setQuery('')
    setSection(id)
    if (find && rank(find.depth) > rank(depthOf(id))) setDeeper((now) => ({ ...now, [id]: find.depth }))
    setJump(find ? { id: find.id, behind: find.behind } : null)
    if (!sheet.narrow() && !find) return
    setInside(true)
    sheet.open()
  }
  const goRef = useRef(go)
  useEffect(() => {
    goRef.current = go
  })
  useEffect(() => {
    if (initialSection !== undefined) {
      goRef.current(sectionFor(initialSection))
      setInside(true)
      sheet.open()
    }
  }, [initialSection, sheet])

  useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0
    const view = root.current?.closest('.view')
    if (view) view.scrollTop = 0
    setUnder(false)
  }, [section])

  /* the row one looked for: brought to the middle, and lit for a moment */
  useEffect(() => {
    const page = body.current
    if (!jump || !page) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let lit: HTMLElement | null = null
    let growing: ResizeObserver | null = null
    const dim = (): void => {
      delete lit?.dataset.flash
      lit = null
    }
    const show = (): boolean => {
      const rowOf = (id: string): HTMLElement | null => page.querySelector<HTMLElement>(`.set-page:not([data-gone]) [data-id="${id}"]:not(.who)`)
      const row = rowOf(jump.id) ?? (jump.behind ? rowOf(jump.behind) : null)
      if (!row) return false
      row.tabIndex = -1
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'center', behavior: isReducedMotion() ? 'auto' : 'smooth' })
      row.dataset.flash = ''
      lit = row
      timer = setTimeout(dim, LIT)
      // what lies deeper is still unfolding above it
      const whole = page.querySelector('.set-page:not([data-gone])')
      if (whole && typeof ResizeObserver === 'function') {
        growing = new ResizeObserver(() => row.scrollIntoView({ block: 'center' }))
        growing.observe(whole)
        setTimeout(() => growing?.disconnect(), 900)
      }
      return true
    }
    const observer = new MutationObserver(() => {
      if (show()) observer.disconnect()
    })
    const begin = setTimeout(() => {
      if (show()) return
      observer.observe(page, { childList: true, subtree: true })
      timer = setTimeout(() => observer.disconnect(), PATIENCE)
    }, 120)
    return () => {
      clearTimeout(begin)
      clearTimeout(timer)
      observer.disconnect()
      growing?.disconnect()
      dim()
    }
  }, [jump])

  useEffect(() => {
    if (!cameFrom) return undefined
    const timer = setTimeout(() => setCameFrom(null), 900)
    root.current?.querySelector<HTMLElement>(`[data-sec="${cameFrom}"]`)?.focus({ preventScroll: true })
    return () => clearTimeout(timer)
  }, [cameFrom])

  useEscape('search', searching, () => setQuery(''))
  useEscape('results', inside && sheet.narrow(), () => (sheet.back() ? undefined : false))
  // the dock leads to where the settings begin
  useEffect(() => {
    const kin = paneRef.current
    const press = (event: MouseEvent): void => {
      if (navStore.getSnapshot().view !== 'settings' || !(event.target instanceof Element) || !event.target.closest('.dock-item[data-go="settings"]')) return
      if (sheet.back()) event.stopPropagation()
    }
    kin?.addEventListener('click', press, true)
    return () => kin?.removeEventListener('click', press, true)
  }, [paneRef, sheet])

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step !== 0) {
      event.preventDefault()
      if (searching) setAim((now) => Math.min(flat.length - 1, Math.max(0, now + step)))
      else if (step > 0) root.current?.querySelector<HTMLElement>('.set-index [aria-current="true"]')?.focus()
      return
    }
    const hit = event.key === 'Enter' ? flat[aim] : undefined
    if (hit) go(hit.id, hit.find)
  }

  const chooseDepth = (button: HTMLElement): void => {
    menu.open(button, {
      title: '设置层级',
      value: base,
      align: 'end',
      items: DEPTHS.map((value) => ({ value, label: depths[value] })),
      onPick: (value) => {
        setBase(value as Depth)
        setDeeper({})
      },
    })
  }

  const depth = depthOf(section)
  const name = nameOf(section)
  return (
    <div className="settings page" ref={root}>
      <aside className="set-home" ref={home}>
        <header className="page-head">
          <h1>设置</h1>
          <div className="search">
            <GlassIcon name="search" />
            <input
              type="search"
              className="input"
              role="combobox"
              aria-label="搜索设置"
              aria-expanded={searching}
              aria-controls={searching && flat.length > 0 ? list : undefined}
              aria-activedescendant={searching && flat.length > 0 ? optionId(list, aim) : undefined}
              placeholder="搜索设置"
              autoComplete="off"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setAim(0)
              }}
              onKeyDown={onSearchKey}
            />
            <kbd aria-hidden="true">/</kbd>
          </div>
        </header>
        {searching ? (
          <Results id={list} found={found} query={query} aim={aim} onAim={setAim} onPick={go} onAsk={(word) => { setQuery(word); setAim(0) }} />
        ) : (
          <SectionIndex
            section={section}
            values={values}
            dirty={(id) => drafts.some((key) => key.startsWith(id + '.'))}
            scene={scene.thumb}
            cameFrom={cameFrom}
            onOpen={(id) => go(id)}
            onWalk={(id) => {
              if (!sheet.narrow()) go(id)
            }}
          />
        )}
        <button type="button" className="set-depth" aria-haspopup="menu" onClick={(event) => chooseDepth(event.currentTarget)}>
          <span className="set-name">设置层级</span>
          <small>{depths[base]}</small>
          <GlassIcon name="chev-down" size={15} />
        </button>
      </aside>
      <div className="set-pane" ref={pane} onScroll={(event) => setUnder(event.currentTarget.scrollTop > 40)}>
        <div className="set-sheet plane" ref={glass}>
          <div id="set-body" ref={body}>
            <section className="set-page" key={section} data-of={section} aria-label={name}>
              <div className="set-bar" data-under={under || undefined}>
                <IconButton name="chev-left" label="返回设置" size={20} onClick={() => sheet.back()} />
                <b aria-hidden="true">{name}</b>
              </div>
              <header className="set-head">
                <h2>{name}</h2>
              </header>
              <Fence of={section} says={NOT_OPEN}>
                <Body {...props} section={section} depth={depth} />
              </Fence>
              <Deeper section={section} depth={depth} base={base} onDepth={(level) => setDeeper((now) => ({ ...now, [section]: level }))} />
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}
