/* The pictures on the pages, drawn with light only and in the colours of the place: the night of a dream, a place she wandered to, a thing she made. */
import { useId, useMemo } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { MoonSign } from '../../../art/index.js'
import type { FileKind } from '../../../words.js'
import { eveningOf, nightOf } from './place.js'
import type { Night, Place } from './place.js'

/** The same numbers for the same page, today and tomorrow. */
function seedOf(id: string): number {
  let seed = 7
  for (const letter of id) seed = (seed * 31 + letter.charCodeAt(0)) % 2147483647
  return seed || 7
}
function dice(id: string): () => number {
  let seed = seedOf(id)
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647
}
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
const nightStyle = ({ top, low }: Night): CSSProperties => ({ '--night-top': top, '--night-low': low }) as CSSProperties

interface Frame {
  readonly w: number
  readonly h: number
  /** Where the ground is. */
  readonly foot: number
  readonly mx: number
  readonly my: number
  readonly r: number
}
const SMALL: Frame = { w: 388, h: 342, foot: 236, mx: 326, my: 60, r: 23 }
const WIDE: Frame = { w: 732, h: 270, foot: 208, mx: 608, my: 92, r: 29 }

/** Each step is a key of its own, and none is quite in tune; the last one leads to the moon. */
function Stairs({ w, foot, mx, my, r }: Frame) {
  const off = [0, 2, -3, 1, -2, 3, 0, -3, 2, 1, -2, 0]
  const steps = Math.min(12, Math.round(w / 43))
  const at = Array.from({ length: steps }, (_, i) => ({ x: lerp(28, mx - 18, i / (steps - 1)), y: lerp(foot, my + r + 9, i / (steps - 1)) + (i < steps - 1 ? (off[i] ?? 0) : 0) }))
  return (
    <>
      <path d={at.map(({ x, y }) => `M${x.toFixed(1)} ${y.toFixed(1)}h36`).join('')} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity=".85" />
      <g fill="currentColor" opacity=".8">
        {at.slice(0, -1).filter((_, i) => i % 2 === (steps - 1) % 2).map(({ x, y }) => (
          <g key={x}>
            <circle cx={x + 13} cy={y - 7} r="4" />
            <path d={`M${x + 17} ${y - 7}v-19`} stroke="currentColor" strokeWidth="1.4" />
          </g>
        ))}
      </g>
    </>
  )
}

const SPINES: readonly (readonly [wide: number, high: number, lean: number])[] = [[22, 118, 0], [30, 142, 0], [18, 104, 0], [26, 130, -7], [34, 150, 0], [20, 112, 0], [26, 138, 9], [30, 124, 0], [20, 146, 0], [28, 116, 0], [24, 136, -6], [32, 148, 0], [18, 108, 0], [26, 132, 8], [22, 120, 0], [30, 140, 0]]
/** Spines on a shelf, with their eyes closed. */
function Books({ w, foot }: Frame) {
  const scale = (foot - 34) / 172
  const spines: ReactNode[] = []
  let x = 36
  for (const [i, [wide, high, lean]] of SPINES.entries()) {
    if (x + wide > w - 34) break
    const tall = high * scale
    if (lean < 0) x += 13
    spines.push(
      <g key={i} transform={`rotate(${lean} ${x + wide / 2} ${foot})`}>
        <rect x={x} y={foot - tall} width={wide} height={tall} rx="3.5" />
        <path d={`M${x + wide / 2 - 6} ${(foot - tall * 0.62).toFixed(1)}q2.5 3 5 0m2 0q2.5 3 5 0`} />
        {i % 3 === 0 && <path d={`M${x + 5} ${foot - 13}h${wide - 10}`} />}
      </g>,
    )
    x += wide + 5 + (lean > 0 ? 17 : 0)
  }
  return (
    <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity=".85">
      <path d={`M22 ${foot}h${w - 44}`} />
      {spines}
    </g>
  )
}

/** A constellation of its own: nobody else has dreamt this one. */
function Constellation({ id, w, foot, mx, my }: Frame & { readonly id: string }) {
  const roll = dice(id)
  const count = 7 + Math.floor(roll() * 3)
  const stars: { readonly x: number; readonly y: number; readonly r: number }[] = []
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1)
    // a wandering line from the lower left towards the moon, which it never reaches
    stars.push({ x: lerp(38, mx - 74, t) + (roll() - 0.5) * 46, y: lerp(foot - 26, my + 30, t) + (roll() - 0.5) * 92, r: 1.7 + roll() * 1.9 })
  }
  const branch = stars[Math.floor(count / 2)]
  const tip = branch && { x: branch.x + 46 + roll() * 40, y: Math.min(foot, branch.y + 52 + roll() * 26), r: 2.2 }
  return (
    <>
      <path d={'M' + stars.map(({ x, y }) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L') + (branch && tip ? `M${branch.x.toFixed(1)} ${branch.y.toFixed(1)}L${tip.x.toFixed(1)} ${tip.y.toFixed(1)}` : '')} fill="none" stroke="currentColor" strokeWidth="1" opacity=".42" />
      {[...stars, ...(tip ? [tip] : [])].map(({ x, y, r }) => (
        <g key={`${x}-${y}`} fill="currentColor">
          <circle cx={x} cy={y} r={r * 3.4} opacity=".12" />
          <circle cx={x} cy={y} r={r} opacity=".95" />
        </g>
      ))}
    </>
  )
}

/** The dream on the sky of its own night: small for the shelf, wide for the reader. */
export function DreamSky({ id, at, text, place, wide = false }: { readonly id: string; readonly at: number; readonly text: string; readonly place: Place; readonly wide?: boolean }) {
  const night = useMemo(() => nightOf(at, place), [at, place])
  const frame = wide ? WIDE : SMALL
  const stars = useMemo(() => {
    const roll = dice(id)
    const all = Array.from({ length: wide ? 58 : 44 }, () => ({ x: roll() * (frame.w + 130) - 130, y: roll() * frame.h * 0.62, r: 0.5 + roll() * 0.9, opacity: 0.25 + roll() * 0.7 }))
    // none beside the keys of the open page, where a star would be read as a dot
    return wide ? all.filter(({ x, y }) => y > frame.h * 0.24 || x < frame.w * 0.45) : all
  }, [id, wide, frame])
  const lit = Math.min(night.phase, 1 - night.phase) > 0.04
  return (
    <span className="dream-sky" style={nightStyle(night)} aria-hidden="true">
      <span className="dream-art">
        <svg viewBox={`0 0 ${frame.w} ${frame.h}`}>
          <g fill="currentColor">{stars.map(({ x, y, r, opacity }, i) => <circle key={i} cx={x} cy={y} r={r} opacity={opacity} />)}</g>
          {/楼梯|台阶|阶梯|琴|音阶|钢琴/.test(text) ? <Stairs {...frame} /> : /图书馆|书架|书店|一本书|书房/.test(text) ? <Books {...frame} /> : <Constellation id={id} {...frame} />}
        </svg>
      </span>
      <span className="dream-moon" style={{ right: frame.w - frame.mx, top: `${((frame.my / frame.h) * 100).toFixed(1)}%` }}>
        <MoonSign phase={lit ? night.phase : 0.5} size={frame.r * 2} />
      </span>
    </span>
  )
}

/* Four places to have wandered to. Which one it is hangs on the page, so that it is the same each time. */

function Lighthouse({ beam }: { readonly beam: string }) {
  return (
    <>
      <g className="scene-turns" style={{ transformOrigin: '92px 91px' }}>
        <path d="M92 91 470 -6v176z" fill={`url(#${beam})`} />
      </g>
      <g fill="var(--sea-land)">
        <path d="M80 210 85 104h14l5 106zM83 104h18v-6H83zM86 98h12V84H86zM84 84h16l-8-9z" />
        <path d="M-150 214c60-12 110-6 150-8 60-10 104 2 160-6s110-10 160 0 80 6 150 10v140h-620z" />
      </g>
      <circle cx="92" cy="91" r="4.5" fill="var(--spec)" />
    </>
  )
}
function Ridge() {
  return (
    <>
      <circle cx="238" cy="74" r="21" fill="var(--spec)" opacity=".9" />
      <circle cx="238" cy="74" r="46" fill="var(--spec)" opacity=".12" />
      <path d="M-150 190 -60 120 10 168 96 88 176 170 236 128 330 196 470 140v220h-620z" fill="var(--sea-land)" opacity=".5" />
      <path d="M-150 232c70-44 118-52 168-26 54 28 96-40 154-36 66 4 92 48 158 34 50-10 90-28 140-20v160h-620z" fill="var(--sea-land)" />
      <path d="M66 214c26-10 36 12 62 6s24-26 52-28 34 14 58 10" fill="none" stroke="var(--lum)" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="1 7" opacity=".9" />
      <rect x="236" y="190" width="7" height="8" rx="1.5" fill="var(--spec)" />
    </>
  )
}
function Harbour() {
  return (
    <>
      <path d="M-150 178h620v170h-620z" fill="var(--sea-land)" opacity=".62" />
      <circle cx="96" cy="92" r="24" fill="var(--spec)" opacity=".92" />
      <circle cx="96" cy="92" r="52" fill="var(--spec)" opacity=".12" />
      <g stroke="var(--spec)" strokeWidth="2" strokeLinecap="round" opacity=".7"><path d="M80 190h34M70 200h22M100 200h24M84 210h30M92 220h16" /></g>
      <g className="scene-rocks" style={{ transformOrigin: '214px 190px' }}>
        <path d="M184 178h62l-10 17h-42zM213 176V122l30 48zM209 172v-42l-20 42z" fill="var(--sea-land)" />
        <circle cx="213" cy="119" r="2.6" fill="var(--spec)" />
      </g>
    </>
  )
}
function Road() {
  const lamps = [[36, 214, 74], [104, 196, 52], [152, 184, 37], [186, 176, 26], [210, 170, 18]] as const
  return (
    <>
      <path d="M-150 172c90-18 150-10 220-14s150 8 230-2 110-2 170 2v180h-620z" fill="var(--sea-land)" />
      <path d="M-40 344 226 166h6L150 344z" fill="var(--lum)" opacity=".14" />
      {lamps.map(([x, foot, high]) => (
        <g key={x}>
          <path d={`M${x} ${foot}v${-high}q0 -6 ${high * 0.12} -6`} fill="none" stroke="var(--sea-land)" strokeWidth={Math.max(1.4, high / 22)} />
          <circle cx={x + high * 0.13} cy={foot - high - 5} r={high * 0.24} fill="var(--spec)" opacity=".16" />
          <circle cx={x + high * 0.13} cy={foot - high - 5} r={Math.max(1.5, high / 20)} fill="var(--spec)" />
        </g>
      ))}
    </>
  )
}

/** A place at nine in the evening of that day. */
export function WanderScene({ id, at, place, wide = false }: { readonly id: string; readonly at: number; readonly place: Place; readonly wide?: boolean }) {
  const own = useId().replace(/:/g, '')
  const evening = useMemo(() => nightOf(eveningOf(at, place.tz), place), [at, place])
  const kind = seedOf(id) % 4
  return (
    <span className="scene" style={nightStyle(evening)} aria-hidden="true">
      <svg viewBox={wide ? '-150 14 620 230' : '0 0 320 340'} preserveAspectRatio="xMidYMid slice">
        <defs>
          <linearGradient id={`${own}sky`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--sea-top)" />
            <stop offset=".62" stopColor="var(--sea-low)" />
          </linearGradient>
          <linearGradient id={`${own}beam`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="var(--spec)" stopOpacity=".9" />
            <stop offset="1" stopColor="var(--lum)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <rect x="-150" width="620" height="340" fill={`url(#${own}sky)`} />
        {kind === 0 ? <Lighthouse beam={`${own}beam`} /> : kind === 1 ? <Ridge /> : kind === 2 ? <Harbour /> : <Road />}
      </svg>
    </span>
  )
}

/** A thing she made, before one has opened it: a page with a picture, a written sheet, a table, something with a sound. */
export function MadeThing({ kind, id }: { readonly kind: FileKind; readonly id: string }) {
  const roll = dice(id)
  const line = (y: number, from = 26, most = 92): ReactNode => <path key={y} d={`M${from} ${y}h${(most * (0.62 + roll() * 0.38)).toFixed(1)}`} />
  const sheet = <path className="made-sheet" d="M14 6h92l28 28v148a8 8 0 0 1-8 8H14a8 8 0 0 1-8-8V14a8 8 0 0 1 8-8z" />
  const inside: ReactNode =
    kind === 'page' || kind === 'slides' ? (
      <>
        <path className="made-light" d="M22 46h96a4 4 0 0 1 4 4v42a4 4 0 0 1-4 4H22a4 4 0 0 1-4-4V50a4 4 0 0 1 4-4z" />
        <path className="made-hill" d="M18 90l26-24 18 14 24-26 36 36v2a4 4 0 0 1-4 4H22a4 4 0 0 1-4-4z" />
        <g className="made-lines">{[112, 126, 140, 154].map((y) => line(y, 20, 98))}</g>
      </>
    ) : kind === 'sheet' || kind === 'data' ? (
      <g className="made-lines">
        <path d="M20 46h100M20 68h100M20 90h100M20 112h100M20 134h100M20 156h100M52 46v110M86 46v110" />
      </g>
    ) : kind === 'audio' || kind === 'video' ? (
      <g className="made-lines">{Array.from({ length: 15 }, (_, i) => { const high = 10 + roll() * 62; return <path key={i} d={`M${26 + i * 6.4} ${104 - high / 2}v${high.toFixed(1)}`} /> })}</g>
    ) : (
      <g className="made-lines">{[46, 62, 78, 94, 118, 134, 150].map((y) => line(y, 20, 98))}</g>
    )
  return (
    <svg className="made-thing" viewBox="0 0 140 196" aria-hidden="true">
      {sheet}
      <path className="made-fold" d="M106 6v22a6 6 0 0 0 6 6h22z" />
      {inside}
    </svg>
  )
}
