/* She is the middle of the page: a bead of clear glass with the time in it, and the day as a ring around her. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SeasonName } from '../../engine/types.js'
import { clockOf, HourRing } from '../../art/index.js'
import type { RingHand } from '../../art/index.js'
import { sayDate, sayShift } from '../../words.js'
import type { PlaceClock } from './clock.js'
import type { DayMark } from './day.js'
import { swallowClick } from '../../ui/motion.js'

const HOUR = 3_600_000
const LAST_MINUTE = 24 - 1 / 60
/** As long as this the bead is held until she listens. */
const HOLD = 500

export interface BeadProps {
  readonly clock: PlaceClock
  readonly hand: RingHand<DayMark>
  readonly marks: readonly DayMark[]
  /** Undefined until the place is known: the ring then grows in its own season and does not have to change. */
  readonly season: SeasonName | undefined
  /** 东京 · 晴 8° */
  readonly place: string
  readonly onTalk: () => void
  readonly onVoice: () => void
  /** A press on the weather that stands in it. */
  readonly onSky: () => void
  /** What else she can be asked for, where the mouse is. A finger that is held speaks instead. */
  readonly onMenu: (x: number, y: number) => void
}

export function Bead({ clock, hand, marks, season, place, onTalk, onVoice, onSky, onMenu }: BeadProps) {
  const shift = hand.hour === null ? '' : sayShift((hand.hour - clock.hour) * HOUR)
  const says = [clockOf(hand.hour ?? clock.hour), shift, hand.mark?.title].filter(Boolean).join('，')
  return (
    <div className="eclipse" data-lg-role="bead">
      {season === undefined ? null : <HourRing hour={hand.light} marks={marks} season={season} />}
      <div className="orbit" aria-label="当前时段" aria-valuetext={says} {...hand.props} />
      <Face clock={clock} hand={hand} line={shift || place} onTalk={onTalk} onVoice={onVoice} onSky={shift || !place ? undefined : onSky} onMenu={onMenu} />
    </div>
  )
}

function Face({ clock, hand, line, onTalk, onVoice, onSky, onMenu }: Pick<BeadProps, 'clock' | 'hand' | 'onTalk' | 'onVoice' | 'onMenu'> & { readonly line: string; readonly onSky: (() => void) | undefined }) {
  const time = useRef<HTMLSpanElement>(null)
  const { light } = hand
  // the digits run along with the light, also on its way home
  useLayoutEffect(
    () =>
      light.subscribe((hour) => {
        if (time.current) time.current.textContent = clockOf(Math.min(LAST_MINUTE, Math.max(0, hour)))
      }),
    [light],
  )

  const press = useRef<{ timer: ReturnType<typeof setTimeout> | undefined; finger: boolean }>({ timer: undefined, finger: false })
  const [held, setHeld] = useState(false)
  const letGo = (): void => {
    clearTimeout(press.current.timer)
    setHeld(false)
  }
  useEffect(() => () => clearTimeout(press.current.timer), [])
  return (
    <button
      type="button"
      className="eclipse-face"
      aria-label="和她说话，按住用语音"
      data-pressed={held ? '' : undefined}
      onPointerDown={(event) => {
        press.current.finger = event.pointerType === 'touch'
        if (event.button !== 0 || !event.isPrimary) return
        const view = event.currentTarget.ownerDocument.defaultView
        setHeld(true)
        press.current.timer = setTimeout(() => {
          setHeld(false)
          if (view) swallowClick(view)
          navigator.vibrate?.(8)
          onVoice()
        }, HOLD)
      }}
      onPointerUp={letGo}
      onPointerLeave={letGo}
      onPointerCancel={letGo}
      onContextMenu={(event) => {
        event.preventDefault()
        if (!press.current.finger) onMenu(event.clientX, event.clientY)
      }}
      onClick={(event) => (onSky && (event.target as Element).closest('.face-sub') ? onSky() : onTalk())}
    >
      <span className="micro face-label">{sayDate(clock.now, { tz: clock.tz, weekday: true })}</span>
      <span className="numeral face-time" ref={time}>
        {clockOf(clock.hour)}
      </span>
      <span className="face-sub" data-door={onSky ? '' : undefined}>{line}</span>
    </button>
  )
}
