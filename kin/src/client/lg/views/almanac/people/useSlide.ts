/* On a phone a person slides over the list. The hand can take them back from anywhere on the page, and changes its mind half way.
   How far they are in is written as --in, from 0 to 1; what that looks like, and that it means nothing on a wide pane, is in the stylesheet. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { drag, isDomElement, release, rubber } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'
import { useEscape } from '../../../ui/useEscape.js'
import { onPhone } from '../memory/moves.js'

/** Here a finger that goes sideways means something else. */
const OWN_WAY = 'input, textarea, .seg, .slider, .stepper'

/** `ready`: the list and the room are in the page. */
export function useSlide(root: RefObject<HTMLElement | null>, room: RefObject<HTMLElement | null>, ready: boolean, inside: boolean, onBack: () => void, onArrived: (inside: boolean) => void): void {
  const at = useRef(inside ? 1 : 0)
  const going = useRef<ReleaseHandle | null>(null)
  const back = useRef(onBack)
  back.current = onBack
  const arrived = useRef(onArrived)
  arrived.current = onArrived
  const placed = useRef(false)
  const lay = useCallback((share: number): void => {
    at.current = share
    const page = root.current
    if (!isDomElement(page)) return
    page.closest<HTMLElement>('.page')?.style.setProperty('--in', share.toFixed(4))
    page.toggleAttribute('data-inside', share > 0.001)
    page.toggleAttribute('data-over', share > 0.999)
  }, [root])
  const send = useCallback((to: 0 | 1, velocity = 0): void => {
    going.current?.stop()
    const width = room.current?.offsetWidth || 1
    going.current = release({ from: at.current * width, to: to * width, velocity: -velocity, k: 230, c: 28, onUpdate: (x) => lay(x / width), onRest: () => { lay(to); arrived.current(to === 1) } })
  }, [room, lay])

  useLayoutEffect(() => {
    const page = root.current
    if (!ready || !isDomElement(page)) return
    const quiet = !placed.current || !onPhone(page)
    placed.current = true
    if (inside && at.current < 0.001) {
      // it lies exactly over what is being looked at, wherever the list has been scrolled to
      page.style.setProperty('--top', `${page.closest('.view')?.scrollTop ?? 0}px`)
      room.current?.scrollTo(0, 0)
    }
    if (quiet) lay(inside ? 1 : 0)
    else {
      if (inside) lay(Math.max(at.current, 0.002))
      send(inside ? 1 : 0)
    }
  }, [ready, inside, root, room, lay, send])

  useEffect(() => {
    const node = room.current
    if (!isDomElement(node)) return undefined
    let from = 0
    const stop = drag(node, {
      onStart: (event, distance) => {
        if (!onPhone(node) || distance < 0 && at.current > 0.999 || event.target instanceof Element && event.target.closest(OWN_WAY)) return false
        const held = going.current?.stop()
        from = (held && at.current < 0.999 ? 1 - at.current : 0) * node.offsetWidth - Math.sign(distance) * 6
        return true
      },
      onMove: (distance) => {
        const x = from + distance
        lay(1 - (x < 0 ? rubber(x, 60) : x) / node.offsetWidth)
      },
      onEnd: (_, velocity) => {
        const x = (1 - at.current) * node.offsetWidth
        if (x + velocity * 0.2 > node.offsetWidth * 0.38) back.current()
        else send(1, velocity)
      },
    })
    return () => { stop(); going.current?.stop() }
  }, [ready, room, lay, send])
  useEscape('results', inside && onPhone(root.current), onBack)
}
