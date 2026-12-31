/* The hour one looks at: a hair of light with the sun on it, and above it the time and what there is to say. */
import { isReducedMotion, release } from '../../ui/motion.js'
import type { ReleaseHandle } from '../../ui/motion.js'
import { clockOf, roll } from '../canvas/digits.js'
import { clamp } from '../canvas/tone.js'
import type { Daylight } from './daylight.js'
import type { Measures } from './measures.js'
import type { TubeParts } from './types.js'

const SLIDE = { k: 430, c: 37 }
/** Below the ground the sun on the hair is out of sight. */
const OUT_OF_SIGHT = -14

export interface Look {
  readonly words: string
  /** The drop it looks at. */
  readonly id?: string | undefined
  /** Slides there instead of being there. */
  readonly glide?: boolean | undefined
  /** Stands here although the hour would be elsewhere: at the edge, or with a drop on rubber. */
  readonly x?: number | undefined
}

export class Eye {
  /** The drop it looks at. */
  lit: string | null = null
  private x = 0
  /** How far it still has to slide. */
  private behind = 0
  private slide: ReleaseHandle | null = null
  private open = false
  private words = ''
  private wide = 0

  constructor(
    private readonly parts: TubeParts,
    private readonly size: Measures,
    private readonly daylight: Daylight,
    private readonly onLit: (id: string | null) => void,
  ) {}

  see(minutes: number, { words, id, glide = false, x = this.size.xOf(minutes) }: Look): void {
    const { root, track, say, time } = this.parts
    if (glide && this.open && !isReducedMotion()) this.slideTo(x)
    else if (!glide && this.slide === null) this.behind = 0
    this.x = x

    const clock = clockOf(minutes / 60)
    roll(time, clock)
    if (this.words !== words) {
      this.words = words
      this.parts.words.textContent = words
    }
    if (!this.open) {
      this.open = true
      root.setAttribute('data-eye', '')
    }
    this.wide = say.offsetWidth
    this.stand()
    track.setAttribute('aria-valuenow', String(Math.round(minutes)))
    track.setAttribute('aria-valuetext', words ? `${clock}，${words}` : clock)
    this.point(id ?? null)
  }

  /** Goes along with the drop it looks at. */
  follow(x: number): void {
    if (!this.open) return
    this.x = x
    this.behind = 0
    this.stand()
  }

  close(): void {
    this.open = false
    this.parts.root.removeAttribute('data-eye')
    this.point(null)
  }

  stop(): void {
    this.slide?.stop()
  }

  readonly stand = (): void => {
    if (!this.open) return
    const { size } = this
    const { eye, say } = this.parts
    const x = this.x + this.behind
    const sun = this.daylight.sunAt(size.minuteAt(x))
    eye.style.transform = `translateX(${x.toFixed(1)}px)`
    eye.style.setProperty('--sun', `${size.yOf(Math.max(sun, OUT_OF_SIGHT)).toFixed(1)}px`)
    eye.toggleAttribute('data-down', sun < 0)
    say.style.transform = `translateX(${clamp(x - this.wide / 2, 0, Math.max(0, size.width - this.wide)).toFixed(1)}px)`
  }

  private slideTo(x: number): void {
    this.slide?.stop()
    this.behind += this.x - x
    this.slide = release({
      from: this.behind,
      ...SLIDE,
      onUpdate: (behind) => {
        this.behind = behind
        this.stand()
      },
      onRest: () => {
        this.slide = null
      },
    })
  }

  /** The drop it looks at shines, and so may its line in a list. */
  private point(id: string | null): void {
    for (const drop of this.parts.drops.children) drop.toggleAttribute('data-lit', id !== null && drop.getAttribute('data-id') === id)
    if (this.lit === id) return
    this.lit = id
    this.onLit(id)
  }
}
