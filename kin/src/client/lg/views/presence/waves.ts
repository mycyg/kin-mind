/* Your three waves, as numbers one can draw and words one can read. */
import type { OwnerAxis, OwnerAxisBand, OwnerStateData } from '../../../api.js'
import { ownerAxes, pct } from '../../words.js'

export interface WaveOfYou {
  readonly key: OwnerAxis
  readonly word: string
  /** 0..100 for the light in the tube, null when nothing has been read. */
  readonly level: number | null
  /** Where you usually are. */
  readonly usual: number | null
  /** What stands at its end: the number, or the word you chose yourself. */
  readonly reads: string
  readonly why: string
  readonly yours: boolean
  readonly band: OwnerAxisBand | null
}

const NAMES: Readonly<Record<OwnerAxis, string>> = { energy: '精力', company: '陪伴', load: '负荷' }
const AXES = Object.keys(NAMES) as OwnerAxis[]
/** You said it in a word, so the light only stands low, in the middle or high. */
const SAID: Readonly<Record<OwnerAxisBand, number>> = { low: 22, steady: 52, high: 82 }

export function wavesOf(owner: OwnerStateData | undefined): WaveOfYou[] {
  const away = !owner || owner.doNotReadToday || owner.status === 'opted-out'
  /** Too little has been read yet: then only what you said yourself stands. */
  const isEarly = owner?.status === 'insufficient'
  const said = new Map(ownerAxes(owner).map((axis) => [axis.key, axis]))
  const all = AXES.map((key) => owner?.axes?.[key]?.value)
  return AXES.map((key) => {
    const axis = said.get(key)
    const raw = owner?.axes?.[key]
    const band = raw?.band ?? null
    if (away || !axis || !raw || (!axis.yours && (isEarly || axis.value === null))) return { key, word: NAMES[key], level: null, usual: null, reads: '', why: '', yours: false, band: null }
    const { value, yours, why, word } = axis
    const usual = raw.value === null || raw.baselineDelta === null || !owner.baselineReady ? null : pct(raw.value - raw.baselineDelta, all)
    return { key, word, usual, why, yours, band, level: yours && band ? SAID[band] : value, reads: yours ? axis.band : String(value) }
  })
}
