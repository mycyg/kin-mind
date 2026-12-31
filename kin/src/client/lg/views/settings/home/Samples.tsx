import { availableFontPacks, fontFacesForPack } from '../../../../../font-packs.js'
import type { CSSProperties } from 'react'
import { useFontFaces } from '../../../shell/fonts.js'
import type { SceneManifest } from '../../../weather-bridge.js'
import type { SurfaceMode } from '../../../store.js'
import { useLens } from '../../../ui/useLens.js'
import { WORDS } from '../../../words.js'
import { picture } from './pictures.js'
import { walkRadios } from './radios.js'
import type { FontPack } from './tried-look.js'

interface SamplesProps<T extends string> {
  readonly value: T
  readonly onChange: (value: T) => void
}

const SURFACES: readonly SurfaceMode[] = ['clear', 'frosted', 'solid']

/** They lie on a picture of the place that is outside now. */
export function GlassSamples({ value, onChange, view }: SamplesProps<SurfaceMode> & { readonly view: string }) {
  const { groupRef, lensRef } = useLens('[aria-checked="true"] > .pane-view')
  return (
    <div className="panes" role="radiogroup" aria-label="玻璃材质" ref={groupRef} onKeyDown={walkRadios} style={{ '--view': picture(view) } as CSSProperties}>
      <i className="panes-lens" ref={lensRef} aria-hidden="true" />
      {SURFACES.map((surface) => (
        <button key={surface} type="button" className="pane-of" role="radio" data-v={surface} aria-checked={surface === value} tabIndex={surface === value ? 0 : -1} onClick={() => onChange(surface)}>
          <span className="pane-view">
            <i className="pane-glass" />
          </span>
          <span className="pane-name">{WORDS.surface[surface]}</span>
        </button>
      ))}
    </div>
  )
}

/** Each in its own face: a title, and a line she might say. */
export function LetterSamples({ value, onChange, manifest }: SamplesProps<FontPack> & { manifest: SceneManifest | null | undefined }) {
  const { groupRef, lensRef } = useLens('[aria-checked="true"] > .letters-view')
  const packs = availableFontPacks(manifest?.fonts)
  useFontFaces(packs.flatMap(fontFacesForPack), manifest)
  const focus = packs.includes(value) ? value : packs[0]
  return (
    <div className="panes letters" data-count={packs.length} role="radiogroup" aria-label="字体" ref={groupRef} onKeyDown={walkRadios}>
      <i className="panes-lens" ref={lensRef} aria-hidden="true" />
      {packs.map((pack) => (
        <button key={pack} type="button" className="pane-of" role="radio" data-v={pack} aria-checked={pack === value} tabIndex={pack === focus ? 0 : -1} onClick={() => onChange(pack)}>
          <span className="letters-view" aria-hidden="true">
            <b>今天的光</b>
            <span>慢慢移过来了</span>
          </span>
          <span className="pane-name">{WORDS.font[pack]}</span>
        </button>
      ))}
    </div>
  )
}
