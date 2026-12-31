/* Six windows onto six places. Pressing one walks into it; left to itself, the window follows the year. */
import { useRef } from 'react'
import type { PointerEvent } from 'react'
import { zonedParts } from '../../../engine/daylight.js'
import type { SceneId } from '../../../engine/types.js'
import { draftStore, useStore } from '../../../store.js'
import { useHeld } from '../../../ui/Menu.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { useLens } from '../../../ui/useLens.js'
import { WORDS } from '../../../words.js'
import { defaultSceneForDate } from '../../../weather-bridge.js'
import { asLgAppearance, LG_SCENES } from '../../lg-fetch.js'
import { draftValue, Toggle, useScene } from '../kit.js'
import type { SectionProps } from '../kit.js'
import { journey } from './journey.js'
import { hold } from './outside.js'
import { picture } from './pictures.js'
import { walkRadios } from './radios.js'
import { useHanging } from './useHanging.js'

const KEY = 'place.scene'
const SEASON_WORDS: Readonly<Record<string, string>> = { 春: '春天', 夏: '夏天', 秋: '秋天', 冬: '冬天' }

export function Places({ props, tz }: { readonly props: SectionProps; readonly tz: string }) {
  const data = asLgAppearance(props.appearance), prefs = data?.livingGlass
  const own = useHanging(data, props.onRefreshAppearance)
  const kept: SceneId | null = prefs?.followDate ? null : prefs?.scene ?? null
  const fixed = useStore(draftStore, (drafts) => draftValue(drafts, KEY, kept))
  const { current } = useScene(props)
  const { groupRef, lensRef } = useLens('[aria-checked="true"] > .site-pic')
  const pane = useRef(props.paneRef.current)
  pane.current = props.paneRef.current

  const { year, month, day } = zonedParts(Date.now(), tz)
  const ofTheDate = defaultSceneForDate(new Date(year, month - 1, day))
  const pick = (value: SceneId | null): void => {
    const go = (): void =>
      hold<SceneId>({
        key: KEY, label: '场景', kept,
        say: (scene) => (scene ? WORDS.scene[scene] : '跟随季节自动切换'),
        patch: (scene) => ({ livingGlass: scene ? { scene, followDate: false } : { followDate: true } }),
        // the shell only knows places that are held: following the year is shown as the place of today
        show: (scene) => props.onSceneOverride?.(scene === undefined ? null : scene ?? ofTheDate),
        refresh: props.onRefreshAppearance,
        clear: own.picture ? () => own.takeDown('壁纸已移除') : undefined,
      }, value)
    const next = value ?? ofTheDate
    const frame = groupRef.current?.querySelector<HTMLElement>(`[data-scene="${next}"] > .site-pic`)
    const thumb = LG_SCENES.find((one) => one.id === next)?.thumb
    if (frame && thumb) void journey(pane.current, { thumb, frame, scene: next, go })
    else go()
  }
  useHeld(groupRef, '.site', (site) => {
    const scene = LG_SCENES.find((one) => one.id === site.dataset.scene)
    return scene ? [{ label: '固定场景', run: () => pick(scene.id) }] : []
  }, (site) => LG_SCENES.find((one) => one.id === site.dataset.scene)?.title)

  /** A frame is a window: what lies behind it shifts a little with where one stands. */
  const lean = (event: PointerEvent<HTMLElement>): void => {
    if (event.pointerType !== 'mouse' || isReducedMotion() || !(event.target instanceof Element)) return
    const frame = event.target.closest<HTMLElement>('.site-pic')
    const view = frame?.querySelector<HTMLElement>(':scope > i')
    if (!frame || !view) return
    const box = frame.getBoundingClientRect()
    view.style.setProperty('--dx', `${((0.5 - (event.clientX - box.left) / box.width) * 10).toFixed(1)}px`)
    view.style.setProperty('--dy', `${((0.5 - (event.clientY - box.top) / box.height) * 7).toFixed(1)}px`)
  }
  return (
    <div className="where-of" data-id={KEY}>
      {own.picture ? <p className="quiet-line">选择场景将移除自定义壁纸。</p> : null}
      <Toggle label="跟随季节自动切换" value={fixed === null} dirty={(fixed === null) !== (kept === null)} change={(follow) => pick(follow ? null : current.id)} />
      <div className="sites" data-follow={fixed === null || undefined} role="radiogroup" aria-label="场景选择" ref={groupRef} onKeyDown={walkRadios} onPointerMove={lean}>
        <i className="sites-lens" ref={lensRef} aria-hidden="true" />
        {LG_SCENES.map((scene) => (
          <button key={scene.id} type="button" className="site" role="radio" data-scene={scene.id} aria-checked={scene.id === current.id} tabIndex={scene.id === current.id ? 0 : -1} onClick={() => pick(scene.id)}>
            <span className="site-pic">
              <i style={{ backgroundImage: picture(scene.thumb) }} />
            </span>
            <span className="site-name">
              {scene.title}
              <small>{SEASON_WORDS[scene.season]}</small>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
