/* Colours, glass, letters and movement are tried on the pane itself: one sees them everywhere at once, and only the save bar decides whether they stay.
   The shell dresses the pane in what is kept; this lays what is being tried over it, also after the shell has put on its own again. */
import { normalizeFontPack, type FontPackId } from '../../../../../font-packs.js'
import { useEffect } from 'react'
import { DEFAULT_COLOUR } from '../../../engine/colour.js'
import type { ColourConfig } from '../../../engine/colour.js'
import type { GlassAdjust, MotionMode } from '../../../engine/types.js'
import { useFontPack } from '../../../shell/fonts.js'
import { useManifest } from '../../../shell/world.js'
import { draftStore, useStore } from '../../../store.js'
import type { DraftState, SurfaceMode } from '../../../store.js'
import { worldOf } from '../../../ui/pane.js'
import { asLgAppearance } from '../../lg-fetch.js'
import type { AppearancePatch, LivingGlassPreferences } from '../../lg-fetch.js'
import type { SettingsViewProps } from '../../types.js'
import { draftValue } from '../kit.js'

export type FontPack = FontPackId
export type WallDisplay = NonNullable<AppearancePatch['wallpaperDisplay']>

/** Where each part of the colour is kept. */
const COLOUR_FIELDS = {
  way: 'colourWay', hour: 'colourHour', weather: 'colourWeather', strength: 'colourStrength',
  hue: 'hue', vivid: 'vivid', second: 'second', hue2: 'hue2', light: 'ownLight',
} as const satisfies Record<keyof ColourConfig, keyof LivingGlassPreferences>

/** On the save bar the colour is one thing, whatever was changed about it. */
export const COLOUR_KEY = 'colour.look'
const COLOUR_PARTS = Object.keys(COLOUR_FIELDS) as (keyof ColourConfig)[]

export function keptColour(prefs: LivingGlassPreferences | null | undefined): ColourConfig {
  const entries = COLOUR_PARTS.map((part) => [part, prefs?.[COLOUR_FIELDS[part]] ?? DEFAULT_COLOUR[part]])
  return { ...DEFAULT_COLOUR, ...(Object.fromEntries(entries) as Partial<ColourConfig>) }
}

/** The colour as one sees it now: the one that is being tried, or the one that is kept. */
export const colourOf = (prefs: LivingGlassPreferences | null | undefined, drafts: DraftState): ColourConfig => draftValue(drafts, COLOUR_KEY, keptColour(prefs))

/** What of it has changed, as it is written down. */
export function colourPatch(from: ColourConfig, to: ColourConfig): LivingGlassPreferences {
  return Object.fromEntries(COLOUR_PARTS.filter((part) => from[part] !== to[part]).map((part) => [COLOUR_FIELDS[part], to[part]]))
}

export const surfaceOf = (kept: string | undefined): SurfaceMode => (kept === 'frosted' || kept === 'solid' ? kept : 'clear')

/** What a surface does to the glass the world cuts. The same measures as in the shell. */
const GLASS: Readonly<Record<SurfaceMode, GlassAdjust>> = { clear: { dens: 0, blur: 0 }, frosted: { dens: 0.18, blur: 0.9 }, solid: { dens: 0.5, blur: 1.2 } }

interface Wardrobe {
  wanted: Partial<ColourConfig>
  /** Only as long as a finger rests on it. */
  passing: Partial<ColourConfig> | null
}
const wardrobes = new WeakMap<HTMLElement, Wardrobe>()
const wardrobeOf = (kin: HTMLElement): Wardrobe => {
  const known = wardrobes.get(kin)
  if (known) return known
  const made: Wardrobe = { wanted: {}, passing: null }
  wardrobes.set(kin, made)
  return made
}

/** flows: the light changes through every step in between instead of jumping. */
function dress(kin: HTMLElement, flows: boolean): void {
  const world = worldOf(kin)
  if (!world) return
  const { wanted, passing } = wardrobeOf(kin)
  if (!world.colour.set(passing ?? wanted)) return
  if (flows) void world.change({ fade: 0 })
  world.hurry(520)
}

/** Lets the whole app wear a colour for as long as a finger is on it; null puts back what was worn before. */
export function passColour(kin: HTMLElement | null, passing: Partial<ColourConfig> | null): void {
  if (!kin) return
  wardrobeOf(kin).passing = passing
  dress(kin, passing === null)
}

/** From now on it wears this one. */
export function wearColour(kin: HTMLElement | null, wanted: ColourConfig): void {
  if (!kin) return
  wardrobeOf(kin).passing = null
  wardrobeOf(kin).wanted = wanted
  dress(kin, true)
}

export function useTriedLook({ paneRef, appearance }: Pick<SettingsViewProps, 'paneRef' | 'appearance'>): void {
  const drafts = useStore(draftStore, (state) => state)
  const kept = asLgAppearance(appearance)
  const prefs = kept?.livingGlass
  const colour = colourOf(prefs, drafts)
  const worn = JSON.stringify(colour)
  useEffect(() => {
    // after the shell, which answers to the same news with what is kept
    let on = true
    queueMicrotask(() => {
      const kin = paneRef.current
      if (!on || !kin) return
      wardrobeOf(kin).wanted = JSON.parse(worn) as ColourConfig
      if (wardrobeOf(kin).passing === null) dress(kin, true)
    })
    return () => {
      on = false
    }
  }, [paneRef, appearance, worn])

  const surface = draftValue(drafts, 'colour.surface', surfaceOf(kept?.surface))
  const motion = draftValue<MotionMode | null>(drafts, 'colour.motion', prefs?.motion ?? null)
  const manifest = useManifest()
  const font = draftValue<FontPack>(drafts, 'colour.fontPack', normalizeFontPack(prefs?.fontPack, manifest?.fonts))
  useFontPack(font, manifest)
  useEffect(() => {
    const kin = paneRef.current
    if (!kin || !kept) return
    kin.dataset.surface = surface
    kin.dataset.fontPack = font
    if (motion) kin.dataset.motion = motion
    worldOf(kin)?.update({ glass: GLASS[surface], ...(motion ? { motion } : {}) })
  }, [paneRef, kept, surface, font, motion])

  const wall = draftValue(drafts, 'colour.wallpaperDisplay', kept?.wallpaperDisplay as WallDisplay | undefined)
  useEffect(() => {
    const style = paneRef.current?.style
    if (!style || !wall || !kept?.wallpaper) return
    style.setProperty('--wp-blur', `${wall.blur}px`)
    style.setProperty('--wp-scrim', String(wall.scrim / 100))
    style.setProperty('--wp-pos', wall.position)
  }, [paneRef, kept, wall])
}
