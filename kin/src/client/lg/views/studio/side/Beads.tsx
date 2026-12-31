/* Who takes part: a row of glass balls with Kin among them. A touch lights one from inside and its colour drifts into the
   glass around it; another touch puts the light out. As long as nobody is lit, Kin picks. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { KinBirdMark, KinWordmark, coloursOf, Mark } from '../../../art/index.js'
import { useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { human, leftLines, leftOf } from '../../../words.js'
import type { SpecialistQuota } from '../../lg-fetch.js'
import { nameOf } from './crew.js'
import type { Profile } from './crew.js'

interface BeadsProps {
  readonly profiles: readonly Profile[]
  readonly quotas: ReadonlyMap<string, SpecialistQuota>
  readonly lit: readonly string[]
  /** Something in the task must stay in the house: nobody else can be asked. */
  readonly shut: boolean
  readonly onLit: (ids: readonly string[]) => void
}

/** What somebody is good at, in the first two things their settings say of them. */
const goodAt = (profile: Profile) => human('strengths' in profile ? String(profile.strengths ?? '') : '').split(/[，。；、]/).filter(Boolean).slice(0, 2)

export function Beads({ profiles, quotas, lit, shut, onLit }: BeadsProps) {
  const row = useRef<HTMLDivElement>(null)
  const before = Math.ceil(profiles.length / 2)
  const toggle = (id: string) => onLit(profiles.map((profile) => profile.id).filter((one) => one === id ? !lit.includes(id) : lit.includes(one)))
  useHeld(row, '.orb[data-id]:not([data-id="kin"])', ({ dataset: { id = '' } }): MenuList => {
    const profile = profiles.find((one) => one.id === id)
    if (!profile || shut) return []
    return [
      ...goodAt(profile).map((label) => ({ label, disabled: true })),
      ...leftLines(quotas.get(id)).map((label) => ({ label, disabled: true })),
      '-',
      { label: '仅选择此帮手', icon: 'person', run: () => onLit([id]) },
    ]
  }, ({ dataset: { id = '' } }) => nameOf(id, profiles), { width: 236 })

  const orb = (profile: Profile) => <Orb key={profile.id} id={profile.id} name={nameOf(profile.id, profiles)} left={leftOf(quotas.get(profile.id))}
    on={lit.includes(profile.id)} shut={shut} press={() => toggle(profile.id)} />
  return <div className="beads" ref={row} role="group" aria-label="选择帮手" style={{ '--count': profiles.length + 1, '--half': Math.ceil((profiles.length + 1) / 2) } as CSSProperties}
    data-many={profiles.length > 4 ? '' : undefined}>
    {profiles.slice(0, before).map(orb)}
    <Orb id="kin" name="Kin" left={null} on shut={false} />
    {profiles.slice(before).map(orb)}
  </div>
}

interface OrbProps {
  readonly id: string
  readonly name: string
  /** 0..1, or null when nobody counts it. */
  readonly left: number | null
  readonly on: boolean
  readonly shut: boolean
  /** Kin is always there: she only answers with a wave of light. */
  readonly press?: () => void
}

function Orb({ id, name, left, on, shut, press }: OrbProps) {
  const ball = useRef<HTMLSpanElement>(null)
  const [waves, setWaves] = useState(0)
  const was = useRef(on)
  const wave = () => {
    setWaves((count) => count + 1)
    if (!isReducedMotion()) ball.current?.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(.84)', offset: 0.24 }, { transform: 'scale(1.05)', offset: 0.62 }, { transform: 'scale(1)' }], { duration: 560, easing: 'cubic-bezier(.3,.9,.4,1)' })
  }
  useLayoutEffect(() => { // whoever lit it, a hand or Kin
    if (on && !was.current) wave()
    was.current = on
  }, [on])
  const percent = left === null ? null : Math.round(left * 100)
  return <button type="button" className="orb" data-id={id} data-on={on ? '' : undefined} aria-pressed={press ? on : undefined} disabled={shut}
    aria-label={press ? [name, on ? '已激活' : percent === null ? '' : `还剩 ${percent}%`].filter(Boolean).join('，') : 'Kin，总指挥'}
    style={coloursOf(id)}
    onClick={() => { navigator.vibrate?.(8); if (press) press(); else wave() }}>
    <span className="orb-glass" aria-hidden="true">
      <span className="orb-mist" />
      {percent !== null && <svg className="orb-ring" viewBox="0 0 90 90"><circle cx="45" cy="45" r="44" /><circle cx="45" cy="45" r="44" pathLength={100} strokeDasharray={`${percent} 100`} /></svg>}
      {waves > 0 && <i className="orb-wave" key={waves} />}
      <span className="orb-ball" ref={ball}>{id === 'kin' ? <KinBirdMark className="mark kin-bird-mark" /> : <Mark id={id} name={name} />}</span>
    </span>
    <b>{id === 'kin' ? <KinWordmark /> : name}</b>
    <small aria-hidden="true">{press ? <><span>{percent === null ? '' : `还剩 ${percent}%`}</span><span>已激活</span></> : <span>总指挥</span>}</small>
  </button>
}
