import { useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { isDomElement } from '../../ui/motion.js'
import { FILL, useEasel } from '../canvas/Painted.js'
import { Wave } from './wave.js'
import type { WaveKind, WaveState } from './wave.js'
import { wordBoxOf } from './words.js'

/** Tells the wave where the words are that share its tube, now and whenever one of them changes its size. */
function useWords(canvas: RefObject<HTMLCanvasElement | null>, wave: Wave): void {
  const reading = useRef<{ words: HTMLElement[]; observer: ResizeObserver } | null>(null)
  useLayoutEffect(() => {
    const node = canvas.current
    const tube = node?.parentElement
    if (!isDomElement(node) || !isDomElement(tube) || typeof ResizeObserver !== 'function') return
    const words = [...tube.children].filter((child): child is HTMLElement => child !== node && isDomElement(child))
    const known = reading.current?.words
    if (known?.length === words.length && known.every((word, index) => word === words[index])) return
    reading.current?.observer.disconnect()
    wave.findWords = () => words.map(wordBoxOf)
    const observer = new ResizeObserver(wave.lookForWords)
    for (const word of words) observer.observe(word)
    reading.current = { words, observer }
  })
  useLayoutEffect(
    () => () => {
      reading.current?.observer.disconnect()
      reading.current = null
    },
    [],
  )
}

export interface WaveFillProps {
  /** 0..100 where it has really been measured, null where it has not. */
  readonly value: number | null
  /** busy: it moves. waiting: it stands still. quiet: at rest and paler; without a value, an empty tube. */
  readonly state?: WaveState | undefined
  readonly kind?: WaveKind | undefined
  /** 0, 1, 2 for bars that stand together, so that they do not swing alike. */
  readonly phase?: number | undefined
}

/** The light inside a `.wave-bar` or a `.meter`. It stands behind the words that are its siblings, and gives way to them. */
export function WaveFill({ value, state = 'busy', kind = 'bar', phase = 0 }: WaveFillProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [wave] = useState(() => new Wave(kind, phase))
  const easel = useEasel(canvas, { paint: wave.paint, fps: wave.fps })
  useLayoutEffect(() => wave.attach(easel.current), [wave, easel])
  useLayoutEffect(() => wave.show(value, state), [wave, value, state])

  useWords(canvas, wave)
  return <canvas ref={canvas} data-scene={kind === 'bar' ? 'wave' : undefined} style={FILL} aria-hidden="true" />
}
