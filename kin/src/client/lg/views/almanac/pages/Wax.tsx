/* Sealing wax: held until it is warm it takes, let go before it cools again. */
import { useEffect, useRef } from 'react'
import { isReducedMotion } from '../../../ui/motion.js'
import { Spring } from '../../../ui/spring.js'

const WARM = 0.93
/** Without movement the time alone has to say that it was meant. */
const HELD = 650

interface WaxProps {
  readonly seal: string
  readonly label: string
  /** Returns false if it may not be sealed yet; then it stays cold. */
  readonly may: () => boolean
  readonly onHot: (hot: boolean) => void
  readonly onTaken: () => void
  readonly taken: boolean
}

export function Wax({ seal, label, may, onHot, onTaken, taken }: WaxProps) {
  const node = useRef<HTMLButtonElement | null>(null)
  const hot = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const latest = useRef({ may, onHot, onTaken })
  useEffect(() => {
    latest.current = { may, onHot, onTaken }
  })
  const heat = useRef<Spring | null>(null)
  useEffect(() => {
    const spring: Spring = new Spring({
      k: 46, c: 13.5, near: 0.004,
      onUpdate: () => {
        node.current?.style.setProperty('--heat', Math.max(0, Math.min(1, spring.value)).toFixed(3))
        if (hot.current && spring.value > WARM && !isReducedMotion()) take()
      },
    })
    heat.current = spring
    return () => {
      spring.stop()
      clearTimeout(timer.current)
    }
  }, [])
  useEffect(() => {
    if (!taken) heat.current?.to(0)
  }, [taken])

  function take(): void {
    hot.current = false
    clearTimeout(timer.current)
    navigator.vibrate?.(12)
    if (!isReducedMotion()) node.current?.animate([{ scale: 1 }, { scale: 0.84, offset: 0.45 }, { scale: 1 }], { duration: 260, easing: 'cubic-bezier(.3,0,.3,1)' })
    latest.current.onTaken()
  }
  const warm = (): void => {
    if (taken || hot.current || !latest.current.may()) return
    hot.current = true
    latest.current.onHot(true)
    heat.current?.to(1)
    if (isReducedMotion()) timer.current = setTimeout(take, HELD)
  }
  const cool = (): void => {
    if (!hot.current) return
    hot.current = false
    clearTimeout(timer.current)
    latest.current.onHot(false)
    heat.current?.to(0)
  }
  return (
    <button
      ref={node}
      type="button"
      className="wax"
      aria-label={label}
      data-taken={taken ? '' : undefined}
      onPointerDown={(event) => { if (event.button === 0) warm() }}
      onPointerUp={cool}
      onPointerLeave={cool}
      onPointerCancel={cool}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        if (!event.repeat) warm()
      }}
      onKeyUp={(event) => { if (event.key === 'Enter' || event.key === ' ') cool() }}
      onBlur={cool}
    >
      <span>{seal}</span>
    </button>
  )
}
