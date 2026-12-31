/* Light in a tube of glass.

   Measured, it stops where the value is, in a crest. Unmeasured, it is one long soft light that flows by and has no edge
   anywhere, so nobody reads a number into it. Waiting, it stands still. */
import { addMover, dropMover } from '../canvas/easel.js'
import type { Brush, EaselHandle, Mover } from '../canvas/easel.js'
import { Spring } from '../canvas/spring.js'
import { clamp } from '../canvas/tone.js'
import { BAR, METER, crestStrength, paintBody, paintLines } from './crest.js'
import type { CrestShape, Water } from './crest.js'
import { Flow, flowStrengthAt } from './flow.js'
import { behindWords, giveWay } from './words.js'
import type { WordBox } from './words.js'

export type WaveState = 'busy' | 'waiting' | 'quiet'
export type WaveKind = 'bar' | 'meter'

const LEVEL = { stiffness: 64, damping: 14 }
const FADE = { stiffness: 40, damping: 13 }
/** Seconds until moving water has come to rest, and until resting water moves again. */
const SETTLES = 0.9
/** The last share of the way, in which the crest slips out of the tube, and how far. */
const NEAR_THE_END = 0.05
const OUT = 28
/** How softly the light comes back beside a word, in pixels. */
const REACH = 34
const REACH_FLOW = 72
/** How much paler a line of light is where it passes behind words. */
const BEHIND = 0.5

/** How fast it moves and how bright it is. */
const MOOD: Readonly<Record<WaveState, { readonly pace: number; readonly light: number }>> = {
  busy: { pace: 1, light: 1 },
  waiting: { pace: 0, light: 1 },
  quiet: { pace: 0, light: 0.55 },
}

export class Wave implements Mover {
  /** Asks the page where its words stand. */
  findWords: (() => readonly WordBox[]) | null = null

  private readonly water: Water
  /** Where the crest stands, 0..1. */
  private readonly level = new Spring({ value: 0, ...LEVEL, rest: 0.0006 })
  /** 1 while there is a value to show. */
  private readonly measured = new Spring({ value: 0, ...FADE, rest: 0.004 })
  private readonly light = new Spring({ value: 0, ...FADE, rest: 0.004 })
  private readonly flow = new Flow()
  private easel: EaselHandle | null = null
  private begun = false
  private pace = 1
  private wantedPace = 1
  /** Its own time, which stands still while the water does. */
  private clock: number
  private before = 0
  private words: readonly WordBox[] = []
  private widthOfWords = 0

  constructor(
    kind: WaveKind,
    private readonly phase: number,
  ) {
    this.water = kind === 'bar' ? BAR : METER
    this.clock = phase * 7
  }

  attach(easel: EaselHandle | null): () => void {
    this.easel = easel
    const springs = [this.level, this.measured, this.light]
    const stops = springs.map((spring) => spring.subscribe(() => easel?.repaint()))
    return () => {
      for (const stop of stops) stop()
      for (const spring of springs) spring.stop()
      dropMover(this)
    }
  }

  readonly fps = (): number => (this.pace > 0 ? this.water.fps : 0)

  show(value: number | null, state: WaveState): void {
    const quiet = !this.begun || (this.easel?.quiet ?? true)
    this.begun = true
    if (value !== null) {
      const level = clamp(value / 100, 0, 1)
      // it rises from the ground when there was nothing before, instead of sliding over from an old value
      if (this.measured.value < 0.02) this.level.jump(quiet ? level : 0)
      this.level.go(level, quiet)
    }
    this.measured.go(value === null ? 0 : 1, quiet)
    // nothing to show and nothing going on: an empty tube
    this.light.go(value === null && state === 'quiet' ? 0 : MOOD[state].light, quiet)
    this.wantedPace = MOOD[state].pace
    if (quiet) this.pace = this.wantedPace
    else if (this.pace !== this.wantedPace) addMover(this)
    this.easel?.repaint()
  }

  step(seconds: number): boolean {
    const by = seconds / SETTLES
    this.pace = this.pace < this.wantedPace ? Math.min(this.wantedPace, this.pace + by) : Math.max(this.wantedPace, this.pace - by)
    return this.pace === this.wantedPace
  }

  /** The words are others, or as long as others. */
  readonly lookForWords = (): void => {
    this.widthOfWords = 0
    this.easel?.repaint()
  }

  readonly paint = (brush: Brush): void => {
    if (this.widthOfWords !== brush.width) {
      this.widthOfWords = brush.width
      this.words = this.findWords?.() ?? []
    }
    this.clock += Math.max(0, brush.seconds - this.before) * this.pace
    this.before = brush.seconds
    const light = clamp(this.light.value, 0, 1)
    const measured = clamp(this.measured.value, 0, 1)
    if (light === 0) return
    if (measured < 1) this.paintFlow(brush, light * (1 - measured))
    if (measured > 0) this.paintCrest(brush, light * measured)
  }

  private paintFlow(brush: Brush, light: number): void {
    const { words, clock } = this
    const { width, palette } = brush
    this.flow.paint(brush, clock, light)
    giveWay(brush, words, REACH_FLOW, { strengthAt: (x) => flowStrengthAt(palette, x / width, clock) * light })
    this.flow.paintLines(brush, clock, (u) => light * (1 - BEHIND * behindWords(words, REACH, u * width)))
  }

  private paintCrest(brush: Brush, light: number): void {
    const { water } = this
    const reach = REACH * water.scale
    const edge = this.edgeIn(brush.width)
    const shape: CrestShape = {
      edge,
      seconds: this.clock,
      turn: this.phase * 2.1,
      // pushed along, it swings a little more
      swing: 1 + Math.min(0.5, Math.abs(this.level.velocity) * 0.6),
    }
    const strength = crestStrength(water, brush.palette, edge)
    paintBody(brush, water, shape, light)
    giveWay(brush, this.words, reach, { strengthAt: (x) => strength(x) * light, end: edge })
    paintLines(brush, water, shape, light * (1 - BEHIND * behindWords(this.words, reach, edge)))
  }

  /** Where the crest stands. At nothing and at everything it has left the tube. */
  private edgeIn(width: number): number {
    const { value } = this.level
    const past = Math.max(0, value - 1 + NEAR_THE_END) - Math.max(0, NEAR_THE_END - value)
    return width * value + (past / NEAR_THE_END) * OUT * this.water.scale
  }
}
