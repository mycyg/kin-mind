/* What a painter has to know about the pane it stands in: its live colours as numbers, and whether anything should move.
   The world writes its colours into the style attribute of the pane. They are read when that attribute changes, from the
   attribute itself, so following them costs no style calculation. */
import { rgb255 } from '../../engine/colour.js'
import type { MotionMode, UiKey } from '../../engine/types.js'
import type { Rgb } from './tone.js'

const TONES = ['void', 'plane', 'depth', 'lum', 'spec', 'ink', 'accent'] as const satisfies readonly UiKey[]

export type ToneName = (typeof TONES)[number]
export type Palette = Readonly<Record<ToneName, Rgb>>
/** colour: the palette is a new one. state: everything else. */
export type PaneChange = 'colour' | 'state'

const HEX = /^#[\da-f]{6}$/i
const UNLIT: Rgb = [128, 118, 150]
const WATCHED = ['style', 'data-view', 'data-motion', 'data-turning', 'data-frozen', 'data-sheet-open', 'data-outlook']

export class LivePane {
  palette!: Palette
  motion: MotionMode = 'living'
  /** The place outside is being exchanged for another one. */
  turning = false
  /** Everything she does on her own has been stopped. */
  frozen = false
  /** The cards and the words around the bead have stepped aside. */
  covered = false

  private written = ''
  private observer: MutationObserver | null = null
  private readonly listeners = new Set<(change: PaneChange) => void>()

  constructor(readonly root: HTMLElement) {
    this.readColours()
    this.readState()
  }

  /** Called after every change. Returns the way to stop. */
  subscribe(listener: (change: PaneChange) => void): () => void {
    this.listeners.add(listener)
    if (this.observer === null && typeof MutationObserver === 'function') {
      this.observer = new MutationObserver(this.onMutation)
      this.observer.observe(this.root, { attributes: true, attributeFilter: WATCHED })
      this.readColours()
      this.readState()
    }
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size > 0) return
      this.observer?.disconnect()
      this.observer = null
    }
  }

  private readonly onMutation = (records: MutationRecord[]): void => {
    if (this.readColours()) this.tell('colour')
    if (records.some((record) => record.attributeName !== 'style')) {
      this.readState()
      this.tell('state')
    }
  }

  private tell(change: PaneChange): void {
    for (const listener of [...this.listeners]) listener(change)
  }

  private readColours(): boolean {
    const { style } = this.root
    const inline = TONES.map((name) => style.getPropertyValue('--' + name).trim())
    const written = inline.join()
    if (written === this.written) return false
    this.written = written
    // before the world has written anything the stylesheet's own colours stand in
    const sheet = inline.every(Boolean) ? null : getComputedStyle(this.root)
    this.palette = Object.fromEntries(
      TONES.map((name, index) => {
        const text = inline[index] || sheet?.getPropertyValue('--' + name).trim() || ''
        return [name, HEX.test(text) ? rgb255(text) : UNLIT]
      }),
    ) as Record<ToneName, Rgb>
    return true
  }

  private readState(): void {
    const { motion, turning, frozen, sheetOpen, outlook } = this.root.dataset
    this.motion = motion === 'calm' || motion === 'still' ? motion : 'living'
    this.turning = turning !== undefined
    this.frozen = frozen !== undefined
    this.covered = sheetOpen !== undefined || outlook !== undefined
  }
}

const panes = new WeakMap<Element, LivePane>()

/** The pane an element stands in. Everything in one pane shares one reader. */
export function livePaneOf(node: Element): LivePane {
  const root = node.closest<HTMLElement>('[data-shell="living-glass"]') ?? node.ownerDocument.documentElement
  let pane = panes.get(root)
  if (pane === undefined) {
    pane = new LivePane(root)
    panes.set(root, pane)
  }
  return pane
}
