import { useMemo } from 'react'
import type { AmbientSnapshot } from '../../../api.js'
import { dayWords } from '../../art/index.js'
import type { SceneId } from '../../engine/types.js'
import { GlassButton } from '../../ui/Controls.js'
import { Note, Waiting } from '../../ui/Quiet.js'
import type { NoteTone } from '../../ui/Quiet.js'
import { placeName, sayMoon, sayNextRain, saySky, sayTime } from '../../words.js'
import { Title } from './Title.js'
import type { PlaceClock } from './clock.js'
import type { HeldKey, SkyNews } from './sky.js'
import { SkyBand } from './SkyBand.js'

export interface SkyDetailsProps {
  readonly ambient: AmbientSnapshot | null
  readonly scene: SceneId | undefined
  readonly clock: PlaceClock
  readonly news: readonly SkyNews[]
  readonly held: readonly { readonly key: HeldKey; readonly says: string }[]
  readonly onRelease: (keys: readonly HeldKey[]) => void
}

const toneOf = (tone: SkyNews['tone']): NoteTone => (tone === 'bad' || tone === 'warn' || tone === 'info' ? tone : 'info')

export function SkyDetails({ ambient, scene, clock, news, held, onRelease }: SkyDetailsProps) {
  const [first, ...others] = news
  const zone = { tz: clock.tz }
  const { date, lat, lon, tz, known } = clock
  // the same reckoning as in the calendar
  const day = useMemo(() => (scene && known ? dayWords({ scene, date, lat, lon, tz }, true) : null), [scene, date.join('-'), lat, lon, tz, known])
  const sets = day ? day.sets : sayTime(ambient?.astronomy?.twilight.sunset)
  const rises = day ? day.rises : sayTime(ambient?.astronomy?.twilight.sunrise)
  const sun = sets && clock.hour < Number.parseInt(sets, 10) ? `太阳 ${sets} 落下` : rises ? `太阳 ${rises} 升起` : ''
  const moon = day ? day.moon : sayMoon(ambient?.astronomy)
  return (
    <>
      <p className="micro">{placeName(ambient?.location) || '天色'}</p>
      <Title text={first?.text ?? ([saySky(ambient?.now), sayNextRain(ambient?.hourly24, clock.now, zone)].filter(Boolean).join('，') || '今天的天')} />
      {first ? <p className="pres-sub">{[first.until, saySky(ambient?.now) && `现在${saySky(ambient?.now)}`].filter(Boolean).join('，')}</p> : null}
      {others.map((one) => (
        <Note key={one.id} tone={toneOf(one.tone)}>
          {one.text}
        </Note>
      ))}
      <section>
        <h3 className="pres-h">往后一天</h3>
        {ambient ? <SkyBand hours={ambient.hourly24} scene={scene} clock={clock} /> : <Waiting lines={1} height={104} />}
        {sun || moon ? <p className="pres-sub">{[sun, moon].filter(Boolean).join('。')}。</p> : null}
      </section>
      {held.length > 0 ? (
        <section>
          <h3 className="pres-h">模拟设置</h3>
          <ul className="pres-rows">
            {held.map(({ key, says }) => (
              <li className="pres-row pres-held" key={key}>
                <span className="pres-words">{says}</span>
                <GlassButton onClick={() => onRelease([key])}>恢复实时</GlassButton>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}
