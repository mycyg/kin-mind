/* A finger resting on the empty place: the glass steps aside, only she and the place are left, and when it is lifted everything
   comes back. Asked for from a menu it stays away until the next touch; the shell looks after that. */
import { useEffect } from 'react'
import type { RefObject } from 'react'
import { navStore, setOutlook } from '../../store.js'
import { paneOf } from '../../ui/motion.js'

const REST = 340
const STILL = 9
const TAKEN = 'button, a, input, textarea, [role="slider"], .inst, .wave-bar, .where'
/** As long as the way back takes in the stylesheet. */
const BACK = 300

export function useOutlook(kinRef: { readonly current: HTMLElement | null }, cockpitRef: RefObject<HTMLElement | null>, on: boolean): void {
  useEffect(() => {
    const cockpit = cockpitRef.current
    const page = cockpit?.closest<HTMLElement>('.view') ?? cockpit
    const view = page?.ownerDocument.defaultView
    if (!page || !view) return undefined
    let wait: ReturnType<typeof setTimeout> | undefined
    let at: readonly [x: number, y: number] | null = null
    let mine = false
    const stop = (): void => {
      clearTimeout(wait)
      at = null
    }
    const down = (event: PointerEvent): void => {
      const { sheetDetent, outlook } = navStore.getSnapshot()
      if (event.button !== 0 || !event.isPrimary || outlook || sheetDetent !== 'peek' || !(event.target instanceof Element) || event.target.closest(TAKEN)) return
      at = [event.clientX, event.clientY]
      wait = setTimeout(() => {
        mine = true
        view.navigator.vibrate?.(8)
        setOutlook(true)
      }, REST)
    }
    const move = (event: PointerEvent): void => {
      if (at && !mine && Math.hypot(event.clientX - at[0], event.clientY - at[1]) > STILL) stop()
    }
    const up = (): void => {
      stop()
      if (!mine) return
      mine = false
      setOutlook(false)
    }
    const menu = (event: Event): void => {
      if (at || mine) event.preventDefault()
    }
    page.addEventListener('pointerdown', down)
    page.addEventListener('contextmenu', menu)
    view.addEventListener('pointermove', move, { passive: true })
    for (const name of ['pointerup', 'pointercancel', 'blur']) view.addEventListener(name, up)
    return () => {
      up()
      page.removeEventListener('pointerdown', down)
      page.removeEventListener('contextmenu', menu)
      view.removeEventListener('pointermove', move)
      for (const name of ['pointerup', 'pointercancel', 'blur']) view.removeEventListener(name, up)
    }
  }, [cockpitRef])

  // what follows a finger elsewhere has no transition of its own; it is told that it is coming back
  useEffect(() => {
    const kin = paneOf(kinRef, cockpitRef.current)
    if (!on || !kin) return undefined
    return () => {
      kin.setAttribute('data-coming-back', '')
      setTimeout(() => kin.removeAttribute('data-coming-back'), BACK)
    }
  }, [kinRef, cockpitRef, on])
}
