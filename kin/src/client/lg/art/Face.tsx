/* Who is who. A helper is a small ball of dark glass with its sign in it and a fine line of its colour around it; while it is at
   work, or chosen, the light inside is on. Kin wears her own silhouette. */
import { KinBirdMark, KIN_MONO_PATH, KIN_MONO_TRANSFORM } from './KinWordmark.js'
import type { CSSProperties } from 'react'
import { brandPath, detectBrand } from '../../steward/brand-icons.js'
import type { Brand } from '../../steward/brand-icons.js'
import { clamp } from './canvas/tone.js'

const LETTERS: Readonly<Record<string, string>> = { opus: 'O', astra: 'S', neon: 'N', you: '你' }
const OWN = new Set(['claude', 'codex', 'agy', 'gemini', 'deepseek'])
const OF_BRAND: Readonly<Record<Exclude<Brand, 'generic'>, string>> = { claude: 'claude', openai: 'codex', gemini: 'gemini', antigravity: 'agy', deepseek: 'deepseek' }

const keyOf = (id: string): string => {
  if (OWN.has(id)) return id
  const brand = detectBrand(id)
  return brand === 'generic' ? `other-${[...id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 3 + 1}` : OF_BRAND[brand]
}
/** Somebody's colours, for everything that belongs to them: --c is their fine line, --l the light inside their glass. */
export function coloursOf(id: string): CSSProperties {
  const key = id === 'kin' ? null : keyOf(id)
  return { '--c': key ? `var(--who-${key})` : 'var(--lum)', '--l': key ? `var(--lit-${key})` : 'var(--lum)' } as CSSProperties
}

const letterOf = (id: string, name: string | undefined): string => LETTERS[id] ?? (name ?? id).trim().slice(0, 1).toUpperCase()

/** The sign alone, in the colour of the words around it. */
export function Mark({ id, name }: { readonly id: string; readonly name?: string | undefined }) {
  if (id === 'kin') return <KinBirdMark className="mark kin-bird-mark" />
  const path = brandPath(id)
  return path ? <svg className="mark" viewBox="0 0 24 24" fillRule="evenodd" aria-hidden="true"><path d={path} /></svg> : <span className="mark">{letterOf(id, name)}</span>
}

interface FaceSize {
  /** At work: the light inside is on, and it breathes. */
  readonly busy?: boolean | undefined
  /** In pixels. Left out, the place it stands in decides. */
  readonly size?: number | undefined
}

export interface FaceProps extends FaceSize {
  /** claude, codex, agy, gemini, deepseek; anybody without a sign shows the first letter of `name`. */
  readonly id: string
  readonly name?: string | undefined
  /** What is left of the allowance, 0..100: so far the fine line goes around. Left out, it goes all the way. */
  readonly left?: number | null | undefined
  /** Switched off: hardly more than the glass. */
  readonly off?: boolean | undefined
}

const sizeOf = (size: number | undefined): CSSProperties | null => (size === undefined ? null : ({ '--who': `${size}px` } as CSSProperties))

/** The name beside it is what is read aloud. */
export function Face({ id, name, left, busy = false, size, off = false }: FaceProps) {
  const quota = left == null ? null : ({ '--quota': clamp(left, 0, 100) / 100 } as CSSProperties)
  return (
    <span className="who" data-id={id} data-off={off ? '' : undefined} data-live={busy ? '' : undefined}
      style={{ ...coloursOf(id), ...sizeOf(size), ...quota }} aria-hidden="true">
      <span className="who-ball"><Mark id={id} name={name} /></span>
    </span>
  )
}

export function BeadFace({ busy = false, size }: FaceSize) {
  return <span className="who" data-id="kin" data-live={busy ? '' : undefined} style={sizeOf(size) ?? undefined} aria-hidden="true">
    <span className="who-ball"><KinBirdMark className="mark kin-bird-mark" /></span>
  </span>
}

const SVG = 'http://www.w3.org/2000/svg'
/** The same face for a menu, which React does not draw. */
export function faceNode({ id, name, left, busy = false, size, off = false }: FaceProps): HTMLElement {
  const face = document.createElement('span')
  face.className = 'who'
  face.dataset.id = id
  face.setAttribute('aria-hidden', 'true')
  face.toggleAttribute('data-live', busy)
  if (size !== undefined) face.style.setProperty('--who', `${size}px`)
  const kin = id === 'kin'
  face.toggleAttribute('data-off', off)
  for (const [name, colour] of Object.entries(coloursOf(id))) face.style.setProperty(name, String(colour))
  if (left != null) face.style.setProperty('--quota', String(clamp(left, 0, 100) / 100))
  const ball = document.createElement('span'), path = kin ? KIN_MONO_PATH : brandPath(id)
  ball.className = 'who-ball'
  if (path) {
    const sign = document.createElementNS(SVG, 'svg'), line = document.createElementNS(SVG, 'path')
    sign.setAttribute('class', kin ? 'mark kin-bird-mark' : 'mark')
    sign.setAttribute('viewBox', kin ? '0 0 512 512' : '0 0 24 24')
    sign.setAttribute('fill-rule', 'evenodd')
    line.setAttribute('d', path)
    if (kin) {
      line.setAttribute('fill', 'currentColor')
      line.setAttribute('fill-rule', 'evenodd')
      line.setAttribute('transform', KIN_MONO_TRANSFORM)
    }
    sign.append(line)
    ball.append(sign)
  } else {
    const letter = document.createElement('span')
    letter.className = 'mark'
    letter.textContent = letterOf(id, name)
    ball.append(letter)
  }
  face.append(ball)
  return face
}
