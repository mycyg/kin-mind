/* A picture opens into the place. The one that was pressed grows out of its frame behind the glass and goes on growing slowly, as if one walked into it, until the real place is there and takes over.
   It has soft edges and only moves and fades, and it is never brighter than the place is going to be, so the words above it stay readable. */
import { linear, lum } from '../../../engine/colour.js'
import type { SceneId } from '../../../engine/types.js'
import type { LivingWorld } from '../../../engine/world.js'
import { isDomElement, isReducedMotion } from '../../../ui/motion.js'
import { worldOf } from '../../../ui/pane.js'
import { filmHex } from './paint.js'

const [WIDTH, HEIGHT] = [640, 400]
/** Behind a page the world keeps the place at most this bright. */
const ROOF = 0.11
/** The place may be far away. */
const LONGEST = 6000

let trip = 0
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function arrival(world: LivingWorld, scene: SceneId): Promise<void> {
  const began = performance.now()
  while (performance.now() - began < LONGEST) {
    const { scene: here, loading } = world.state
    if (here === scene && !loading) return
    await wait(60)
  }
}

/** A colour under the darkness that lies behind a page. */
function under(colour: string): string {
  const bright = lum(colour)
  if (bright <= ROOF) return colour
  const share = ROOF / bright
  const [r, g, b] = linear(colour).map((light) => Math.round(255 * (light * share <= 0.0031308 ? 12.92 * light * share : 1.055 * (light * share) ** (1 / 2.4) - 0.055)))
  return `rgb(${r} ${g} ${b})`
}

export async function journey(kin: HTMLElement | null, { thumb, frame, scene, go }: { readonly thumb: string; readonly frame: HTMLElement; readonly scene: SceneId; readonly go: () => void }): Promise<void> {
  const world = worldOf(kin)
  const stage = kin?.querySelector(':scope > .stage')
  if (!kin || !world || !stage || !isDomElement(frame) || world.state.scene === scene) {
    go()
    return
  }
  const mine = ++trip
  const [pane, from] = [kin.getBoundingClientRect(), frame.getBoundingClientRect()]
  const calm = isReducedMotion()
  const image = document.createElement('img')
  image.src = thumb
  image.alt = ''
  const haze = document.createElement('i')
  const box = document.createElement('div')
  box.className = 'journey'
  box.setAttribute('aria-hidden', 'true')
  box.append(image, haze)
  await image.decode().catch(() => undefined)
  if (mine !== trip) return

  const { look, ui } = world.at({ scene })
  const [top, low] = [filmHex(look.uZen, look.expo), filmHex(look.uHor, look.expo)]
  const day = Math.sqrt((lum(top) + lum(low)) / 2)
  image.style.filter = `blur(3.4px) contrast(.62) brightness(${(0.14 + 0.47 * day).toFixed(2)})`
  haze.style.background = `linear-gradient(${under(top)}, ${under(low)} 52%, color-mix(in srgb, ${under(low)} 62%, ${ui.depth}))`
  const cover = Math.max(pane.width / WIDTH, pane.height / HEIGHT)
  const start = `translate(${(from.left - pane.left + (from.width - pane.width) / 2).toFixed(1)}px, ${(from.top - pane.top + (from.height - pane.height) / 2).toFixed(1)}px) scale(${Math.max(from.width / WIDTH, from.height / HEIGHT).toFixed(3)})`
  const end = `scale(${(cover * 1.5).toFixed(3)})`
  const earlier = kin.querySelectorAll('.journey')
  stage.before(box)
  const slow = { easing: 'cubic-bezier(.16,.86,.28,1)', fill: 'both' } as const
  box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: calm ? 260 : 170 })
  haze.animate([{ opacity: 0 }, { opacity: 0.5 }], { duration: calm ? 1 : 760, ...slow })
  if (calm) image.style.transform = end
  else image.animate([{ transform: start }, { transform: end }], { duration: 2000, ...slow })

  go()
  await wait(calm ? 270 : 640) // now it covers everything
  earlier.forEach((one) => one.remove())
  await arrival(world, scene)
  await wait(320)
  if (mine !== trip) return
  await box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: calm ? 260 : 720, easing: 'cubic-bezier(.4,0,.3,1)', fill: 'forwards' }).finished.catch(() => undefined)
  box.remove()
}
