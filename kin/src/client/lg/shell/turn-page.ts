/* A page comes and goes in its own pieces. They move on translate, scale and opacity only, so what a page does with transform stays as it is,
   and a turn half-way starts from where each piece is at that moment. */
import { E, isReducedMotion } from '../ui/motion.js'
import type { ViewName } from '../store.js'

const ORDER: readonly ViewName[] = ['presence', 'almanac', 'studio', 'settings']
const HOME = 'view-presence'
/** From the middle outwards. */
const INSTRUMENTS = ['.under', '.inst-weather', '.inst-next', '.inst-self', '.inst-thought', '.where', '.kept-sign']
const SHEET = '.plane, .glass, [data-piece]'
const HERE: Keyframe = { translate: '0px 0px', scale: '1', opacity: 1 }

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))
const drifting = new Map<Element, Animation>()

interface Drift extends KeyframeAnimationOptions {
  /** How far along it is fully there, or fully gone. */
  readonly seen: number
}

function drift(node: HTMLElement, from: Keyframe, to: Keyframe, { seen, ...timing }: Drift): Animation {
  const was = drifting.get(node)
  const now = was && getComputedStyle(node)
  const start: Keyframe = now ? { translate: now.translate, scale: now.scale, opacity: now.opacity } : from
  was?.cancel()
  const animation = node.animate([start, { opacity: to.opacity, offset: seen }, to], { fill: 'both', ...timing, ...(was ? { delay: 0 } : {}) })
  drifting.set(node, animation)
  return animation
}

function free(node: Element): void {
  const animation = drifting.get(node)
  drifting.delete(node)
  animation?.cancel()
}

function clear(view: Element): void {
  for (const node of [...drifting.keys()]) if (view.contains(node)) free(node)
}

/** What a page is made of: its sheets, and the words between them, in the order in which they come. */
function piecesOf(kin: HTMLElement, view: HTMLElement, direction: number, beadTravels: boolean): HTMLElement[] {
  if (view.id === HOME) return [...(beadTravels ? [] : ['.eclipse']), ...INSTRUMENTS].flatMap((selector) => view.querySelector<HTMLElement>(selector) ?? [])
  const pane = kin.getBoundingClientRect()
  const out: { readonly node: HTMLElement; readonly box: DOMRect }[] = []
  const walk = (node: HTMLElement, depth: number): void => {
    const children = [...node.children].filter((child): child is HTMLElement => child instanceof HTMLElement)
    if (getComputedStyle(node).display === 'contents') return children.forEach((child) => walk(child, depth))
    const box = node.getBoundingClientRect()
    if (box.width < 2 || box.height < 2 || box.bottom < pane.top || box.top > pane.bottom) return
    if (node.matches(SHEET) || depth > 5 || (depth > 1 && !node.querySelector(SHEET)) || children.length === 0) out.push({ node, box })
    else children.forEach((child) => walk(child, depth + 1))
  }
  for (const child of view.children) if (child instanceof HTMLElement) walk(child, 0)
  const inColumn = (a: DOMRect, b: DOMRect): boolean => Math.abs(a.top - b.top) > 90 && Math.abs(a.left - b.left) < 60
  return out.sort(({ box: a }, { box: b }) => (inColumn(a, b) ? a.top - b.top : (a.left - b.left) * (direction || 1) + (a.top - b.top) * 0.4)).map(({ node }) => node)
}

/** Where a piece is while its page is away. The pages lie to the right of the window, one after another; her page is the window itself, and one has stepped back from it. */
function afar(kin: HTMLElement, node: HTMLElement, view: HTMLElement, direction: number, index: number): Keyframe {
  const pane = kin.getBoundingClientRect()
  if (view.id === HOME) {
    const box = node.getBoundingClientRect()
    const [dx, dy] = [pane.left + pane.width / 2 - (box.left + box.width / 2), pane.top + pane.height * 0.42 - (box.top + box.height / 2)]
    return { translate: `${(dx * 0.07).toFixed(1)}px ${(dy * 0.07).toFixed(1)}px`, scale: '.93', opacity: 0 }
  }
  return { translate: `${(direction * (clamp(pane.width * 0.05, 26, 60) + Math.min(index, 6) * 9)).toFixed(0)}px 0px`, scale: '1', opacity: 0 }
}

const viewOf = (kin: HTMLElement, name: ViewName): HTMLElement | null => kin.querySelector<HTMLElement>('#view-' + name)

/** The new page is already the active one; both are set in motion before the first picture of it is drawn.
    `travel` sends her on her way as soon as both pages are marked, and says whether she went by herself. */
export function turnPage(kin: HTMLElement, from: ViewName, to: ViewName, travel: () => boolean): void {
  const [old, next] = [viewOf(kin, from), viewOf(kin, to)]
  if (!old || !next) return
  for (const view of kin.querySelectorAll<HTMLElement>('.view')) {
    if (view === old || view === next) continue
    clear(view)
    view.removeAttribute('data-leaving')
  }
  next.removeAttribute('data-leaving')
  old.removeAttribute('data-arriving')
  old.setAttribute('data-leaving', '')
  next.setAttribute('data-arriving', '')
  const beadTravels = travel()
  if (isReducedMotion() || kin.dataset.motion === 'still' || typeof old.animate !== 'function') {
    old.removeAttribute('data-leaving')
    next.removeAttribute('data-arriving')
    clear(old)
    clear(next)
    return
  }
  const direction = Math.sign(ORDER.indexOf(to) - ORDER.indexOf(from))
  const home = from === 'presence' || to === 'presence'
  const stillAway = (view: HTMLElement): boolean => !view.hasAttribute('data-active')

  const out = piecesOf(kin, old, -direction, beadTravels).map((node, index) =>
    drift(node, { ...HERE, opacity: getComputedStyle(node).opacity }, afar(kin, node, old, -direction, 0), {
      duration: from === 'presence' ? 190 : 165,
      seen: 0.72,
      delay: Math.min(index, 5) * 5,
      easing: from === 'presence' ? 'cubic-bezier(.3,0,.7,1)' : E.leave.easing,
    }),
  )
  const gone = (): void => {
    if (!stillAway(old)) return
    old.removeAttribute('data-leaving')
    clear(old)
  }
  Promise.all(out.map((animation) => animation.finished)).then(gone, () => undefined)

  const come = piecesOf(kin, next, direction, beadTravels).map((node, index) => {
    const animation = drift(node, afar(kin, node, next, direction, index), HERE, { ...E.sheet, seen: 0.42, delay: (home ? 95 : 70) + Math.min(index, 8) * 30 })
    return animation.finished.then(
      () => {
        if (drifting.get(node) === animation) free(node)
      },
      () => undefined,
    )
  })
  void Promise.all(come).then(() => {
    if (!stillAway(next)) next.removeAttribute('data-arriving')
  })
}
