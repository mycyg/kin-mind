/* Words stand on the light. Behind them it gives way, just so far that they can always be read. */
import type { Brush } from '../canvas/easel.js'
import { clamp, smooth } from '../canvas/tone.js'

/** Where a word stands in the tube, in pixels. */
export interface WordBox {
  readonly left: number
  readonly width: number
  /** The strongest light it can stand on. */
  readonly most: number
}

/** White words of this size can stand on more light than small ones. */
const LARGE = 22
const MOST_LARGE = 0.175
const MOST_SMALL = 0.11
const STOPS = 24

export const wordBoxOf = (word: HTMLElement): WordBox => ({
  left: word.offsetLeft,
  width: word.offsetWidth,
  most: Number.parseFloat(getComputedStyle(word).fontSize) >= LARGE ? MOST_LARGE : MOST_SMALL,
})

/** How far an x is behind a word: 1 behind it, 0 further away than `reach`. */
const behindWord = ({ left, width }: WordBox, reach: number, x: number): number => smooth(clamp(Math.min(x - left + reach, left + width + reach - x) / reach, 0, 1))

export const behindWords = (words: readonly WordBox[], reach: number, x: number): number =>
  words.reduce((most, word) => Math.max(most, behindWord(word, reach, x)), 0)

export interface Light {
  /** How strong it is at an x: its brightness times its alpha. */
  readonly strengthAt: (x: number) => number
  /** Where it ends. A light that grows until its end stays level up to the last word it has passed; without one it only dips behind each. */
  readonly end?: number | undefined
}

/** `reach` says how softly the light comes back beside a word. */
export function giveWay({ ctx, width, height }: Brush, words: readonly WordBox[], reach: number, { strengthAt, end }: Light): void {
  ctx.globalCompositeOperation = 'destination-out'
  ctx.globalAlpha = 1
  for (const word of words) {
    const right = word.left + word.width
    const covered = end === undefined ? 1 : smooth(clamp((end - word.left + reach) / reach, 0, 1))
    if (covered === 0) continue
    const veil = ctx.createLinearGradient(0, 0, width, 0)
    for (let i = 0; i <= STOPS; i++) {
      const x = (i / STOPS) * width
      const near = end !== undefined && x < right ? 1 : behindWord(word, reach, x)
      const taken = clamp(1 - word.most / Math.max(0.001, strengthAt(x)), 0, 1)
      veil.addColorStop(i / STOPS, `rgba(0,0,0,${(taken * near * covered).toFixed(3)})`)
    }
    ctx.fillStyle = veil
    ctx.fillRect(0, 0, width, height)
  }
  ctx.globalCompositeOperation = 'source-over'
}
