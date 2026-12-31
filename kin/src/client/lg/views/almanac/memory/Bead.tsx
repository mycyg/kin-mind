/* A glass bead with the first letter of a name, empty without one: round for a person, a rounded square for a group. */
import type { CSSProperties } from 'react'

/** Quiet colours, one for each name and always the same one. */
const TINTS = ['#7fb3a4', '#d9a066', '#8a9bf5', '#7fcfa3', '#c78fb8', '#8fa4c8', '#a8a08e', '#d98f7f'] as const
function tintOf(name: string): string {
  let sum = 7
  for (const letter of name) sum = (sum * 31 + letter.codePointAt(0)!) % 9973
  return TINTS[sum % TINTS.length]!
}

interface BeadProps {
  /** Decides the colour; it stays when the name is changed. */
  readonly id: string
  readonly name: string
  readonly group?: boolean | undefined
  /** You: the bead has the light of the place. */
  readonly you?: boolean | undefined
  readonly className?: string | undefined
}

export function Bead({ id, name, group = false, you = false, className = '' }: BeadProps) {
  return (
    <span className={`bead-face ${className}`} data-group={group ? '' : undefined} style={{ '--h': you ? 'color-mix(in srgb, var(--lum) 60%, var(--depth))' : tintOf(id) } as CSSProperties} aria-hidden="true">
      {you ? '你' : [...name.trim()][0]?.toUpperCase()}
    </span>
  )
}
