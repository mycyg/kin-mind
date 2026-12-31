/* The first moment. Nobody should look at a dark screen while a place is being fetched. Eighteen tiny pictures (48 x 30 points, 4 KB together), one per place by day, at dusk and at night,
   stand in for it, softly out of focus. When the place is ready it comes into focus, and then the page brings in its words and cards.
   The pictures are taken from the app itself; take them again when a place has changed.

   Everything is written to the one element it is given. The picture stays in --first after waking, so a page without WebGL can keep it as its backdrop. */
import type { SceneId, SeasonName } from './types.js'

const DATA = 'data:image/webp;base64,'

/** Per place: by day, at dusk, at night. */
export const FIRST_FRAMES: Readonly<Record<SceneId, readonly [day: string, dusk: string, night: string]>> = {
  'spring-1': [
    'UklGRtYAAABXRUJQVlA4IMoAAABQBgCdASowAB4APulmrU8pJaSiJWzJIB0JQBYeN1Cu1kOkKeheG9x71xhOnfGa2xFyuEjr6RSAJzYJgAD90mP4kvQfPWmzKgQmWyv6xcX9pCYywbhYlGgFXXC9Vw67+S9bUXva0rCZE1+uVZjfHLEILUAvs0SBfkcdaFkMOvnXRJVXVW+7UY1qfgY9uk1hirE0r6CGJJKFaKAx1DBbZt1GD0HMOA4IVVLa2gAwLHQy+UAmEWiPB7/EmgFFbvrd4v6yw95wuoPtnQAA',
    'UklGRhABAABXRUJQVlA4IAQBAABwBwCdASowAB4APulmqU4pJaOiMBqoASAdCUAQTJ8X0oECNST/V9S9hRKVpQS5GdQsmmReOcnfH1ZKOp0fks4HCDf04AD+WUWLQoLant32HzVXoLwUg4OAvWHWwrWahgcACgwGEsn9HP6jNrRLYJafQQ6MW+1SlulKue13TakX2iuIO+S51ETp/ZCVS52tmLKHkh0Bk2YbEkET4sxVnIK7ARl47AGzCRsLP1NOMcNj3rul8iDsyYiaW60tcVXHdeV+xeL7ukASOsbMMUkB1K0C50L7/ZQN43DN1dx3BhKkQJ4B/D2nEqgZgN7DDHz3fGBV0vx30hQBMMEGRWUqilVXAAAAAA==',
    'UklGRoQAAABXRUJQVlA4IHgAAADwAwCdASowAB4APulmp06zJaMiKqwCYB0JZwAAVKEmDYri5zVYdWYAAP7u4b/O9DynQuXvVBg9Ut1ogledu45pbdPn5fx3HSh0onGJY3FIEv5yhnQ2w+a5qyjzBFpCioXel/C2HVOEz9sSKSXbwvwrHvE7DLgAAAA=',
  ],
  'spring-2': [
    'UklGRhIBAABXRUJQVlA4IAYBAADQBgCdASowAB4APulwrFEpJqQiqrgIASAdCWMAtSG/glYetHPkqPljPYz3gbZ74vjse+dhoTz1a75xaPAGOAAA/o07T/oRaRZizHZXblPl4ErV67ThtTdMHEZctXApaeFtzENyGQEdKwthDzdOUmSNP+eirfq0L+xdMcoPvSSVBifwMJ/xDXlaIvLxXBDysfaEArEZtjD0kp68IlifY2+pN5ENNitO41NuY1rIHh4bZjHlo8c/j+qxPLlDgn2Li1yGuytjA9qtmo+J6tw/9GckjPFxzM24x5FcorPERwQUZU0UjPgV9TSVqPmvtC0WyKOdbtztuxu73NuYicxvrDzQOBy0NAAA',
    'UklGRgIBAABXRUJQVlA4IPYAAABwBgCdASowAB4APulop0+pJiMiKqoBIB0JYwC7AGr/fARQQL58QyLBxKUtvvrX4lJQnyS8JTeDT7fv4AAA/lmEUqCg+sLvSlzNBAcxjpzbOJAQmZdDKvjjqvNN80ddriQDnsihmVyv7mdYzqC3xgkc5mmtALJ5jYnSvEPMcyElRFDMkbVyLTcBe0EYcAVDwKPC/Mo+uXwYblFJiLy+AVCRPhdsbM76lw+7hHVEHQ5zTkZz0Kc//xan3bYggttnOtu+MfZxeFsS/PYSA93zZEwKHggpgszLO8EaSjkAJCrSVbAorK9QcVs0bYpf6K7YeJz/oIdMYAA=',
    'UklGRp4AAABXRUJQVlA4IJIAAAAQBgCdASowAB4APulqq1ApJiOiqrgKASAdCWcAvVg6fWlsAq1ijbjJqmAiFHNQ+LSdBJ55LNHI8AAA/vd0PYYyWjpHN3FQsYNCe6r+/VXUjOBzR2GNp4CQhX9EXzMgfnW8QZHuRcsSoCsZ0GhwIryzjTg30jp0VeJdcw+s/ji9OSHypiNdGuAmprtso9PjDAAAAA==',
  ],
  'summer-1': [
    'UklGRkoBAABXRUJQVlA4ID4BAACQBwCdASowAB4APuFcpU0opSOiNVgIARAcCWIAvz7wNawb/K4scngdhKqcfux9/Rj9xzFqZqqmjlPAP9ZKh1rZ9zMbrVAA/hYbQlh1qib3MqW1/9KCyOZYr5y+mSmzX/e+b9o9+AYJ49qP/VZ4eDjb1xBZLNIoeZbwBmq3rDfHVpWeWMv+7VDwwXqHhwybT20bqzoHq11jlGBk7wKPGNFHKBgvBjtzQY6G0MTHUsU224XhdRcSBL8lJomX3g0QkZkFBGzENCt0/x6LWGMbcCfw9l+7YkfdIh37T45tLJr9EGuyeM7rHvDwAToarkKyMBhrybjUTW9Dj4Er80nsuF2VNT+3//ZwA2PhaVY4qq4ahrPxb3iq+SooyyIUpIYUBcDY3mnCM2QxJQ8WXKdlk9+Fl2hivqamr4JoH0AAAAA=',
    'UklGRjQBAABXRUJQVlA4ICgBAAAQBwCdASowAB4APtlYqE0oJSQiNVgMAQAbCWQAnTMA/TWVtwHINzEElB2ZpHqsaH1CO7/N7ckXghx/kJCEI60mNAD+b4smzEBIe0rQhoXvVUCzNz+euuvXrZZykoWtgOxCXS3UbOpcQbHJoK4GDR9+8XfcVje9b+16pcmpesTDU3Z7gF7GrE1UbGiFxSutXDMV7JWLxAQEwDnekM2tkJeY8ZZRgLauqw19kmXz+F7Ph9YdBcH2jMQvcKrXFKGDPDy+hL8Rn4HWBpyR6x5qH/iBQcNwTQRsAuQltEhQyD/fNpHGplP1xb6t7QGBDMysGc5fkGpfGqFq2cziSLzIANFo7+xzl6waDDzfmPgJ/TLGxHrudE2uYkQPo3n7CKYbyJDPbIWHQQAAAA==',
    'UklGRn4AAABXRUJQVlA4IHIAAADQAwCdASowAB4APuVeqk0sJSQiMBqqqYAciWdo/Fp/DSuP+Y9JXgAA/u9efJCs0VCGQ+j29gX7Agfb3P1w0cZ7lc9vYUsgO/l32DqKnM5E3t0lPP1AU2lVxYLMt3Ngzj1sKDED7LjhxjG4KEoZiGugAAA=',
  ],
  'summer-2': [
    'UklGRiwBAABXRUJQVlA4ICABAACwCACdASowAB4APtVgnk0oJiKiNVv8AQAaiUAVyfrXoI1O8hMj7icbVeqRwEAfTqIkJN7OigoEEOSEIn4njonNaj7CCACkZOn9BUE0WAAA+0m8L/npBIa1JefAsLNrYdkWko4w6StrpBB/bq2iyQB7CxZb8+/To1Tzo35IGYGAw5+2VybJUe6l1WLGiL8gXSm0JSH9m3lztGQc8uxQmR4d422NesCh9K+HBRmI0Z5Ubg1SAKj9igwxGJQ42w44bsFH3N68JlURtSYdEFFERGt2MlEcSCbBXvuvrMdfJZVxxcjN2AXAF2nWqcvfPtPpMClOaJ4ZMxN+f3Zli5oDW4HJz4+WJbFMkDohMdKNVYmzT4rem5+LQ7CO3DVAQ8wcAAA=',
    'UklGRiYBAABXRUJQVlA4IBoBAAAQCACdASowAB4APuFepU0opSOiMBqtURAcCUAVhnLYQQk8C4IvD2bDe/39Yzc9dV/tjOxKir6r5uO5U77/RF9uX71fYfzYPBRAAP6fTjXxNzuiPqbqljkbbHW6Criss/dcXa+txuJRY8HnpxbNTP+ZUZGe/i9gT4MJcc6heKQ+VPztWXxa3kYuPXPK6tfoFdTIZBOC3FBi6PWtSwlLb1lxNen/1Z/tSIhzmxBOuXwjQvHkLXDbc+3/R70JxRRwYq86K/Icx0E+IzczHig4+A1+lZ2NUdZl0rMyNhtbk3RtwAH2SomnhXspTPL84Vj64XURuWUMlOiqHXE/k5I3fo897zBjF//ENlU4aRxEz6ZaSucDhsGUNwYwAAA=',
    'UklGRsAAAABXRUJQVlA4ILQAAACwBQCdASowAB4APt1co00opSMiNVv4ARAbiWcAzUgeDaallAwnrIGjMD4UkGEt8R03jJdHRYAA/uwGV4KyvX6AJ/regIvfNkDvKYjntTy6Sz/6iAD3J6yd0o3Nc3eP2FaX0Dx23WpD8D81bdqgQt+qUbuks9ZMD2vQfP22D0NSTcy8CV+j+sdobfPN/vCZqaz2h1X/17jgBiPi6k+h8kb9JrMxhcIjy7Qh7FYirmCP95GgAAA=',
  ],
  'autumn-1': [
    'UklGRvwAAABXRUJQVlA4IPAAAABwBgCdASowAB4APulkrk6pJaSiKqoBIB0JZACuS9ToyxIa55HL3K5XAcov+vcGN+YWhH/T8idxD3yHSeAA4XrjgVPldGHEFWhDyB6f7ILUTP+rros+VA4wv9sDjW7+9LgB3sM7IBmh2dpIN8l+BejUJFCSlZ9Lu+NA4Qt2ZtvY9PufBT7OHY0Kn9/Ps4bKEPbl69BnlAOEH0qFoZ+ZvFK0+A4Bha91peH6sUXleS5uo9Ap9zUe2ZAOzCy3jQ2d+TRKk25s+6sWrliq2GFK+Drk/gqREyWCB/ybic0OeS0c3DR+yy3xyOtxvgAIPiXgAAA=',
    'UklGRvoAAABXRUJQVlA4IO4AAADQBQCdASowAB4APulsq1ApJiOiqrgKASAdCWQ8shjHvDWRAvA8Sq8bOJUWkZI2MNLELYSAsIlAAP7kZpiDqaEMeulRwdSjpxDIdt6P/qVfD9n6mj5Adz/dy6ibYyOvvUiGycNbeOHGlsUOdt0IyWET5XELVjiJqi97h8nFW8coJUqM442KPbxF57fidOz47DyniJB7LMN5eltGuARtfk7O0QCxg/vTBJPPHjmpfiOSD0ciN6+QswtGxzaQe/koxjukssTBwg4sWfTuEGvq//j5YX8pmjgztZEJUEBD8DULtpeD86LciiTXDERoAAAA',
    'UklGRoYAAABXRUJQVlA4IHoAAADwBACdASowAB4APulorVGpJaQiqrgIASAdCWldgFeZBFzYG0HGe3r1Qjm3FYfrSAAA/ujxv6KBdqOZ0d/mJ3y9/uo96eFfHrb17vZxghzL2IYOweBRt4s/3ntgpCLAMEvmDk31Jqd/Gzn10+GH0gtZIgHRXJw0pmzkAA==',
  ],
  'winter-1': [
    'UklGRvAAAABXRUJQVlA4IOQAAADQBgCdASowAB4APulepE2pJSMiMBqqqSAdCUAXZnaQMAJKdjBursx7aWEuLRcjH5LrtSqeOIKUHiufpjZ8+AAAoiNxBXUvsJp3KIS/gMm+A6jUkrujF7z7VR1Emw+PoocEGUh2I88lvyabZwAIsHaQ16wC2q8KKFpDKE5HeA21ZhVg9tI770uDDmnzFHxLP6NRtHtuuLpSZrSYYd4LXTccizlT6j5+AO7Wqx/6IPXCqF9lDns3Mypf2SaWDdREUNmVR8DQ+EeqKC4tddPVPsyiNRp5pBewB0qOoVj5z34CsmAAAAA=',
    'UklGRvAAAABXRUJQVlA4IOQAAADQBgCdASowAB4APulgqk8pJSOiMBVaqSAdCUAUvLA67APEetCrutVL0msszlx2kTTCsFseR/Jh7CFQvjr9s6AA/r2MuP3nZewAU9N7VIL8MDfRE2TK4r7s0Ie3DxQLk4do7OPWILeaJlKYbotasJMJxSYnOl59GWMN3SdMzqsZEI+5br8ttYJg/pahnF0IZnnjgQKKU5f6L/N3OTRsr1KR/XggRl8qBHZqD/UJOaxAKUVGoak0KdvA85ixsy/wKjr0u0cBJfmqQdp2Mi31vPXz4Me3lIib7daIfaYko5kHtUAAAAA=',
    'UklGRhQBAABXRUJQVlA4IAgBAAAQBwCdASowAB4APulqrVApJiQiqrgKASAdCWMAvsW2AsfWqbADMyYIjjeUZ+nIcjdJCd9TWrce3mbo5d6HuNf8AAD+70nfe0VyM21BQZh4ZscwHvt/ZxsMu0Z0D0tlAnreIw0aygrZ93w2pf6frg95cN4oz97QtHd4iB58tRKo0ybImsjLpOMGxj6bp9SBfhNqwqkgPMtJWUfPfYX+v9hjo3L7Bw9eJLmge2dTYsErW/9IIL5JhGAbdvLVyZYUGAkVLdFUJaN2GYOYAKv9JFRyIvuiKGOdqd39/UVmekcnLcLow08DYcZ9yC+tTpyO4jYcs3Ek3AAXjnoiFgvs0aEGAoS6aFAAAAA=',
  ],
}

const seasonOf = (scene: SceneId): SeasonName => scene.slice(0, -2) as SeasonName

/** Sunrise and sunset on the good day of each season the pictures were taken on, in hours. */
const DAYS: Readonly<Record<SeasonName, readonly [rise: number, set: number]>> = {
  spring: [4, 19.1],
  summer: [4.1, 19.2],
  autumn: [6.1, 16.5],
  winter: [7.1, 16.1],
}

/** Which third of the picture an upright window sees, as a part of its width from the middle. */
const AIM: Readonly<Record<SceneId, number>> = {
  'spring-1': 0.18,
  'spring-2': 0.24,
  'summer-1': -0.14,
  'summer-2': -0.08,
  'autumn-1': 0,
  'winter-1': 0.08,
}

/** 0 day, 1 dusk or dawn, 2 night. With the real sunrise and sunset the hour is first turned into the place's own, as seasonSky does it for the world. */
export function firstLight(scene: SceneId, hour: number, rise?: number, set?: number): 0 | 1 | 2 {
  const season = seasonOf(scene)
  const [up, down] = DAYS[season]
  let own = hour
  if (rise !== undefined && set !== undefined && set > rise) {
    const light = (down - up) / (set - rise)
    const dark = (24 - down + up) / Math.max(0.1, 24 - set + rise)
    own = hour < rise ? up - (rise - hour) * dark : hour > set ? down + (hour - set) * dark : up + (hour - rise) * light
  }
  if (own < up - 0.6 || own > down + 0.6) return 2
  return Math.min(Math.abs(own - up), Math.abs(own - down)) < (season === 'spring' ? 1.9 : 1.2) ? 1 : 0
}

/** background-position-x for a window this wide and this high, or null where the whole width of the picture shows. */
export function firstAim(scene: SceneId, width: number, height: number): string | null {
  if (!(width > 0 && height > 0)) return null
  const asp = width / height
  const f = asp / 1.6
  if (f >= 1) return null
  const aim = AIM[scene] * Math.max(0, Math.min(1, (1.25 - asp) / 0.55))
  return (((0.5 + aim - f / 2) / (1 - f)) * 100).toFixed(1) + '%'
}

export interface FirstOptions {
  kinEl: HTMLElement
  scene: SceneId
  /** the address of the picture of one's own that hung in front of it last time */
  own?: string | undefined
  /** hour of the day, 0..24 */
  hour?: number
  /** the real sunrise and sunset in hours, if they are known */
  rise?: number
  set?: number
  /** the layer that shows --first; found by itself when it is marked data-lg-role="first" */
  softEl?: HTMLElement | null
  /** nobody waits longer than this, whatever happens */
  timeout?: number
  /** fade quickly instead of coming slowly into focus */
  calm?: boolean
  /** the moment for the page to bring in its words and cards */
  onWake?: () => void
}

/** Shows the placeholder at once and lets go of it when the world sends `kin:awake`. Create it before the world is started. */
export class FirstLight {
  private readonly options: FirstOptions
  private readonly soft: HTMLElement | null
  private timer: ReturnType<typeof setTimeout> | null
  private fading: Animation | null = null

  constructor(options: FirstOptions) {
    const { kinEl, scene } = options
    this.options = options
    this.soft = options.softEl ?? kinEl.querySelector<HTMLElement>('[data-lg-role="first"]')
    if (this.soft) this.soft.hidden = false
    const frame = FIRST_FRAMES[scene][firstLight(scene, options.hour ?? 12, options.rise, options.set)]
    kinEl.style.setProperty('--first', `url(${DATA}${frame})`)
    const aim = firstAim(scene, kinEl.clientWidth, kinEl.clientHeight)
    if (aim) kinEl.style.setProperty('--first-x', aim)
    else kinEl.style.removeProperty('--first-x')
    if (this.soft && options.own) this.soft.style.background = `url(${options.own}) 50% / cover`
    // without WebGL no world will draw a picture of one's own: then the page shows it from the first moment
    kinEl.dataset.waking = typeof WebGL2RenderingContext === 'undefined' ? '' : 'world'
    kinEl.addEventListener('kin:awake', this.wake)
    this.timer = setTimeout(this.wake, options.timeout ?? 7000)
  }

  /** Come into focus. Only the first call does anything. */
  readonly wake = (): void => {
    if (this.timer === null) return
    this.stopWaiting()
    const { kinEl, calm, onWake } = this.options
    delete kinEl.dataset.waking
    const { soft } = this
    if (soft && typeof soft.animate === 'function') {
      this.fading = soft.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: calm ? 200 : 1000,
        easing: 'cubic-bezier(.35,0,.25,1)',
        fill: 'forwards',
      })
      const gone = (): void => {
        if (!this.fading) return
        soft.hidden = true // hidden, not removed: the page made it, the page takes it away
      }
      this.fading.finished.then(gone, gone)
    } else if (soft) soft.hidden = true
    onWake?.()
  }

  /** Forget everything and take back what was written. */
  dispose(): void {
    this.stopWaiting()
    this.fading?.cancel()
    this.fading = null
    if (this.soft) {
      this.soft.hidden = true
      this.soft.style.background = ''
    }
    const { kinEl } = this.options
    delete kinEl.dataset.waking
    kinEl.style.removeProperty('--first')
    kinEl.style.removeProperty('--first-x')
  }

  private stopWaiting(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.options.kinEl.removeEventListener('kin:awake', this.wake)
  }
}
