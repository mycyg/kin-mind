/* The place behind everything: its first light, the world that draws it, and what React tells that world. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { AppearanceData } from '../../api.js'
import { DEFAULT_APPEARANCE_DATA, wallpaperUrlOf } from '../../theme.js'
import { localHourOf } from '../engine/astronomy.js'
import { ColourEngine, DEFAULT_COLOUR } from '../engine/colour.js'
import { FirstLight } from '../engine/first.js'
import type { GlassAdjust, OwnPicture } from '../engine/types.js'
import { LivingWorld } from '../engine/world.js'
import { ambientStore, draftStore, useStore } from '../store.js'
import type { SurfaceMode } from '../store.js'
import { isDomElement } from '../ui/motion.js'
import { setWorld } from '../ui/pane.js'
import { draftValue } from '../views/settings/kit.js'
import { createScenePlateUrlBuilder, detectSceneTier, fetchSceneManifest, sceneSharedSeedsUrl } from '../weather-bridge.js'
import type { SceneManifest } from '../weather-bridge.js'
import { keepLastLook, readLastLook } from './last-look.js'
import type { Look } from './look.js'

export interface Stage {
  readonly kin: RefObject<HTMLElement | null>
  readonly canvas: RefObject<HTMLCanvasElement | null>
  readonly first: RefObject<HTMLElement | null>
}

/** Undefined while it is on its way, null if there is none: the pictures of a place can then still be had, only without their version. */
export function useManifest(enabled = true): SceneManifest | null | undefined {
  const [manifest, setManifest] = useState<SceneManifest | null>()
  useEffect(() => {
    if (!enabled) return
    let here = true
    void fetchSceneManifest().then((value) => {
      if (here) setManifest(value)
    })
    return () => {
      here = false
    }
  }, [enabled])
  return manifest
}

const LAST_PICTURE = 'kin-last-picture'

/** The picture of one's own that hung here when one left, very small. */
function readLastPicture(): string | undefined {
  try {
    return localStorage.getItem(LAST_PICTURE) ?? undefined
  } catch {
    return undefined
  }
}

function keepLastPicture(tiny: string | null): void {
  try {
    if (tiny === null) localStorage.removeItem(LAST_PICTURE)
    else localStorage.setItem(LAST_PICTURE, tiny)
  } catch {
    // a private window keeps nothing
  }
}

/** Before anything has been fetched: what stood here last time, the picture of one's own or the place in the light of this hour. */
export function useFirstLight({ kin, first }: Stage, look: Look): void {
  const opening = useRef(look)
  useLayoutEffect(() => {
    if (!isDomElement(kin.current)) return undefined
    const last = readLastLook()
    const { scene, hour, tz, motion } = opening.current
    const light = new FirstLight({
      kinEl: kin.current,
      scene: last?.scene ?? scene,
      own: readLastPicture(),
      hour: hour ?? localHourOf(Date.now(), tz),
      rise: last?.rise,
      set: last?.set,
      softEl: first.current,
      calm: motion === 'still',
    })
    return () => light.dispose()
  }, [kin, first])
}

export interface Sun {
  readonly rise?: number | undefined
  readonly set?: number | undefined
}

export function useLastLook(look: Look, sun: Sun, known: boolean): void {
  const { scene } = look
  const { rise, set } = sun
  useEffect(() => {
    if (known) keepLastLook({ scene, rise, set })
  }, [known, scene, rise, set])
}

function useColour(appearance: AppearanceData | null | undefined): ColourEngine {
  const glass = appearance?.livingGlass
  const wish = {
    way: glass?.colourWay ?? DEFAULT_COLOUR.way,
    hour: glass?.colourHour ?? DEFAULT_COLOUR.hour,
    weather: glass?.colourWeather ?? DEFAULT_COLOUR.weather,
    strength: glass?.colourStrength ?? DEFAULT_COLOUR.strength,
    hue: glass?.hue ?? DEFAULT_COLOUR.hue,
    vivid: glass?.vivid ?? DEFAULT_COLOUR.vivid,
    second: glass?.second ?? DEFAULT_COLOUR.second,
    hue2: glass?.hue2 ?? DEFAULT_COLOUR.hue2,
    light: glass?.ownLight ?? DEFAULT_COLOUR.light,
  }
  const [engine] = useState(() => new ColourEngine(wish))
  const latest = useRef(wish)
  latest.current = wish
  useEffect(() => {
    engine.set(latest.current)
  }, [engine, glass])
  return engine
}

/** The picture of one's own that hangs in front of the place, with what is just being tried on it in the settings. */
function useOwnPicture(appearance: AppearanceData | null | undefined): OwnPicture | null {
  // while a place is being tried one sees the place
  const isAway = useStore(draftStore, (drafts) => Object.hasOwn(drafts, 'place.scene'))
  const url = isAway ? null : wallpaperUrlOf(appearance ?? undefined)
  const kept = appearance?.wallpaperDisplay
  const { blur, scrim, position } = useStore(draftStore, (drafts) => draftValue(drafts, 'colour.wallpaperDisplay', kept)) ?? DEFAULT_APPEARANCE_DATA.wallpaperDisplay
  const trying = useStore(draftStore, (drafts) => draftValue(drafts, 'colour.wallpaperDisplay', undefined) !== undefined)
  return useMemo(() => (url === null ? null : { url, blur, scrim, position, trying }), [url, blur, scrim, position, trying])
}

/** What a surface does to the glass the world cuts: how much more of the ground is in it, and how much softer it is. */
const SURFACES: Readonly<Record<SurfaceMode, GlassAdjust>> = {
  clear: { dens: 0, blur: 0 },
  frosted: { dens: 0.18, blur: 0.9 },
  solid: { dens: 0.5, blur: 1.2 },
}

export interface Mood {
  readonly surface: SurfaceMode
  /** She is talking aloud. */
  readonly speaking: boolean
  /** Words that leave no trace: mist lies on the glass. */
  readonly mist: boolean
}

export function useWorld({ kin, canvas }: Stage, manifest: SceneManifest | null | undefined, appearance: AppearanceData | null | undefined, look: Look, { surface, speaking, mist }: Mood): void {
  const world = useRef<LivingWorld | null>(null)
  const colour = useColour(appearance)
  const picture = useOwnPicture(appearance)
  const { scene, weather, hour, lat, lon, tz, motion } = look
  const wish = { scene, weather, hour, lat, lon, tz, motion, picture }
  const latest = useRef(wish)
  latest.current = wish

  // only another version of the pictures needs another world; everything else is an update
  useEffect(() => {
    const [pane, paper] = [kin.current, canvas.current]
    if (manifest === undefined || !isDomElement(pane) || !paper) return undefined
    const hash = manifest?.assetHash
    const made = new LivingWorld({
      ...latest.current,
      canvas: paper,
      kinEl: pane,
      date: null,
      urlBuilder: createScenePlateUrlBuilder(hash),
      sharedSeedsUrl: sceneSharedSeedsUrl(hash),
      tier: detectSceneTier(),
      colour,
    })
    world.current = made
    setWorld(pane, made)
    const tell = (): void => {
      if (world.current === made) ambientStore.setState({ webgl: pane.dataset.webgl === 'on' ? 'on' : 'off' })
    }
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(tell) : null
    observer?.observe(pane, { attributes: true, attributeFilter: ['data-webgl'] })
    void made.start().then(tell)
    return () => {
      observer?.disconnect()
      world.current = null
      setWorld(pane, null)
      made.destroy()
    }
  }, [kin, canvas, manifest, colour])

  useEffect(() => {
    const leave = (): void => {
      if (document.hidden && world.current) keepLastPicture(world.current.tiny)
    }
    document.addEventListener('visibilitychange', leave)
    return () => document.removeEventListener('visibilitychange', leave)
  }, [])

  useEffect(() => {
    world.current?.update({ scene, weather, hour, lat, lon, tz, motion, picture, glass: SURFACES[surface], voice: speaking ? 0.65 : 0, fog: mist ? 1 : 0 })
  }, [manifest, scene, weather, hour, lat, lon, tz, motion, picture, surface, speaking, mist])
}
