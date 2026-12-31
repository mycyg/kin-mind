/* What stood in the window last time, so that the next opening begins with that place and that light instead of a guess. */
import type { SceneId } from '../engine/types.js'

const KEY = 'kin-last-look'
const SCENES: readonly SceneId[] = ['spring-1', 'spring-2', 'summer-1', 'summer-2', 'autumn-1', 'winter-1']

export interface LastLook {
  readonly scene: SceneId
  /** Sunrise and sunset in hours, where they are known. */
  readonly rise?: number | undefined
  readonly set?: number | undefined
}

export function readLastLook(): LastLook | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (typeof kept !== 'object' || kept === null) return null
    const { scene, rise, set } = kept as Record<string, unknown>
    if (!SCENES.includes(scene as SceneId)) return null
    return { scene: scene as SceneId, rise: typeof rise === 'number' ? rise : undefined, set: typeof set === 'number' ? set : undefined }
  } catch {
    return null
  }
}

export function keepLastLook(look: LastLook): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(look))
  } catch {
    // a private window keeps nothing
  }
}
