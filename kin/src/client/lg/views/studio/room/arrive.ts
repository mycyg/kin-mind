/* How somebody's words come in. Whoever was at work goes on from there: the line that said what they were doing gives way,
   in the same place, to what they have to say. */
import { E, enter, isReducedMotion } from '../../../ui/motion.js'

/** Where somebody was seen at work, from the top of the story, and when. */
export interface Writing { readonly top: number; readonly at: number }
/** So long it is remembered: the words may come a little after the line has gone. */
const REMEMBERED = 3000

export function writingIn(story: HTMLElement, before: ReadonlyMap<string, Writing>): Map<string, Writing> {
  const origin = story.getBoundingClientRect().top, now = performance.now()
  const lines = [...story.querySelectorAll<HTMLElement>('.worker')].map((line): [string, Writing] => [line.dataset.helper ?? '', { top: line.getBoundingClientRect().top - origin, at: now }])
  return new Map([...[...before].filter(([, one]) => now - one.at < REMEMBERED), ...lines])
}

export function arrive(line: HTMLElement, story: HTMLElement, writing: ReadonlyMap<string, Writing>, index: number): void {
  const was = line.classList.contains('worker') ? undefined : writing.get(line.dataset.by ?? ''), face = line.querySelector<HTMLElement>(':scope > .who')
  if (isReducedMotion() || typeof line.animate !== 'function' || !was) {
    enter(line, { distance: 14, delay: 40 + index * 60 })
    if (!isReducedMotion()) face?.animate?.([{ transform: 'scale(.4)' }, { transform: 'none' }], { duration: 520, delay: 40 + index * 60, easing: 'cubic-bezier(.22,1.3,.36,1)', fill: 'backwards' })
    return
  }
  line.style.setProperty('--late', '420ms') // whoever thinks so too comes once the words are there
  const up = was.top - (line.getBoundingClientRect().top - story.getBoundingClientRect().top)
  if (Math.abs(up) > 1) line.animate([{ transform: `translateY(${up}px)` }, { transform: 'none' }], { ...E.sheet })
  line.querySelector<HTMLElement>('.says')?.animate([{ opacity: 0, filter: 'blur(6px)', transform: 'translateY(-4px)' }, { opacity: 1, filter: 'blur(0)', transform: 'none' }], { duration: 520, easing: 'cubic-bezier(.2,.8,.3,1)', fill: 'backwards' })
  line.querySelector<HTMLElement>(':scope > header time')?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: 120, fill: 'backwards' })
  // the light in their glass goes out as they finish
  face?.animate([{ filter: 'brightness(1.7)' }, { filter: 'brightness(1)' }], { duration: 900, easing: 'ease-out' })
}
