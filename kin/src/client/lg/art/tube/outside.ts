/* The place outside goes along with the hour one holds, a little later and softer than the eye, and comes home afterwards. */
import { isReducedMotion } from '../../ui/motion.js'
import { Spring } from '../canvas/spring.js'
import { clamp } from '../canvas/tone.js'
import { DAY } from './measures.js'
import type { TubeSettings } from './types.js'

const SHAPE = { stiffness: 105, damping: 20.5 }

export class Outside {
  /** It shows another hour than now. */
  private away = false
  private wanted = false
  private readonly minute = new Spring({ value: 0, ...SHAPE, rest: 0.9 })

  constructor(private readonly settings: () => TubeSettings) {
    this.minute.subscribe((minutes) => {
      if (!this.away) return
      if (this.minute.idle && !this.wanted) this.arrive()
      else this.settings().onHour?.(clamp(minutes, 0, DAY - 2) / 60)
    })
  }

  go(minutes: number): void {
    const { onHour, now } = this.settings()
    if (!onHour) return
    if (!this.away) {
      this.minute.jump(now * 60)
      this.away = true
    }
    this.wanted = true
    this.minute.go(minutes, isReducedMotion())
  }

  home(): void {
    this.wanted = false
    if (!this.away) return
    const now = this.settings().now * 60
    if (Math.abs(this.minute.value - now) < 1) this.arrive()
    else this.minute.go(now, isReducedMotion())
  }

  /** At once, for a tube that is taken out of the page. */
  stop(): void {
    this.minute.stop()
    if (this.away) this.arrive()
  }

  private arrive(): void {
    this.minute.stop()
    this.away = false
    this.settings().onHour?.(null)
  }
}
