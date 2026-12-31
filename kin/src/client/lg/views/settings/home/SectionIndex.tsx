/* The index: ten sections in five groups, and at the right of each how it is now. */
import { KinWordmark } from '../../../art/index.js'
import { useEffect, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { GlassIcon } from '../../../ui/Controls.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { useLens } from '../../../ui/useLens.js'
import { GROUPS, nameOf } from './sections.js'
import type { Section } from './sections.js'

export interface SectionIndexProps {
  readonly section: Section
  readonly values: Readonly<Record<Section, string>>
  readonly dirty: (section: Section) => boolean
  /** The picture of the place outside. */
  readonly scene: string
  /** The section one has just come back from, on a phone. */
  readonly cameFrom: Section | null
  readonly onOpen: (section: Section) => void
  /** The arrows walk through the index; where the sheet stands beside it, it goes along. */
  readonly onWalk: (section: Section) => void
}

export function SectionIndex({ section, values, dirty, scene, cameFrom, onOpen, onWalk }: SectionIndexProps) {
  const { groupRef, lensRef } = useLens<HTMLElement>(':scope > [aria-current="true"]')
  // on a low screen the index scrolls by itself: the chosen row stays clear of the dock
  useEffect(() => {
    const row = groupRef.current?.querySelector('[aria-current="true"]')
    const home = row?.closest('.set-home')
    if (!row || !home || home.scrollHeight <= home.clientHeight + 1) return
    const [line, view] = [row.getBoundingClientRect(), home.getBoundingClientRect()]
    const below = line.bottom - (view.bottom - parseFloat(getComputedStyle(home).paddingBottom))
    const above = line.top - view.top - line.height
    const by = below > 0 ? below + line.height / 2 : Math.min(0, above)
    if (by !== 0) home.scrollBy({ top: by, behavior: isReducedMotion() ? 'auto' : 'smooth' })
  }, [groupRef, section])
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    const rows = Array.from(groupRef.current?.querySelectorAll<HTMLElement>('[data-sec]') ?? [])
    const next = rows[rows.indexOf(document.activeElement as HTMLElement) + step]
    event.preventDefault()
    if (!next) return
    next.focus()
    onWalk(next.dataset.sec as Section)
  }
  return (
    <nav className="set-index" aria-label="设置分类" ref={groupRef} onKeyDown={onKeyDown}>
      <i className="set-lens" ref={lensRef} aria-hidden="true" />
      {GROUPS.map(({ name, sections }) => [
        <h3 key={name}>{name === 'Kin' ? <KinWordmark /> : name}</h3>,
        ...sections.map((id) => (
          <button
            key={id}
            type="button"
            data-sec={id}
            aria-current={id === section}
            tabIndex={id === section ? 0 : -1}
            data-dirty={dirty(id) || undefined}
            data-back={id === cameFrom || undefined}
            onClick={() => onOpen(id)}
          >
            <span className="set-name">{nameOf(id)}</span>
            <Value text={values[id]} />
            {id === 'place' ? <i className="set-mark" style={{ backgroundImage: `url("${scene}")` }} aria-hidden="true" /> : null}
            {id === 'colour' ? <i className="set-mark" data-of="colour" aria-hidden="true" /> : null}
            <GlassIcon name="chev-right" size={15} />
          </button>
        )),
      ])}
    </nav>
  )
}

/** The words change softly: the old ones go, the new ones settle. */
function Value({ text }: { readonly text: string }) {
  const [shown, setShown] = useState(text)
  const changing = shown !== text
  useEffect(() => {
    if (!changing) return undefined
    const timer = setTimeout(() => setShown(text), shown === '' ? 0 : 120)
    return () => clearTimeout(timer)
  }, [changing, shown, text])
  return <small data-changing={(changing && shown !== '') || undefined}>{shown}</small>
}
