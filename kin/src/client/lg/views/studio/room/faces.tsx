import type { SpecialistQuota } from '../../lg-fetch.js'
import { BeadFace, Face, faceNode as paint } from '../../../art/index.js'
import { GlassIcon } from '../../../ui/Controls.js'
import { iconNode } from '../../../ui/icons.js'
import { helperName, leftOf } from '../../../words.js'
import type { Profiles } from '../../../words.js'
import { EVERYONE } from './drafts.js'

const HER = new Set(['kin', 'master', 'kin-approver'])
export const isKin = (id: string | undefined) => !id || HER.has(id)

interface FaceOfProps { id?: string; profiles: Profiles; quota?: SpecialistQuota; busy?: boolean; size?: number }

const leftShare = (quota: SpecialistQuota | undefined) => { const left = leftOf(quota); return left === null ? null : left * 100 }

/** Kin is the bead with the place in it, a helper is a lit ball with its sign, and everybody together are three points. */
export function FaceOf({ id, profiles, quota, busy, size }: FaceOfProps) {
  if (id === EVERYONE) return <span className="who" data-id="all" aria-hidden="true"><GlassIcon name="studio" size={15} /></span>
  if (isKin(id)) return <BeadFace busy={busy} size={size} />
  return <Face id={id!} name={helperName(id, profiles)} left={leftShare(quota)} busy={busy} size={size} />
}

/** The same for a menu, which React does not draw. */
export function faceNode({ id, profiles, quota, busy }: FaceOfProps): () => HTMLElement {
  return () => {
    if (id !== EVERYONE) return paint(isKin(id) ? { id: 'kin', busy } : { id: id!, name: helperName(id, profiles), left: leftShare(quota), busy })
    const all = document.createElement('span')
    all.className = 'who'
    all.dataset.id = EVERYONE
    all.setAttribute('aria-hidden', 'true')
    all.append(iconNode(document, 'studio', 15))
    return all
  }
}
