/** KIN's small line icons: one stroke weight, round ends, drawn on a 24 grid. */
import type { ReactNode } from 'react'

function Icon({ size = 16, className, children, filled }: { size?: number; className?: string; children: ReactNode; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className ? `kin-icon ${className}` : 'kin-icon'}
      fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'}
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  )
}

type P = { size?: number; className?: string }
export const Sparkle = (p: P) => <Icon {...p} filled><path d="M12 2.8l1.9 5.9 5.9 1.9-5.9 1.9L12 18.4l-1.9-5.9-5.9-1.9 5.9-1.9z" /></Icon>
export const Heart = (p: P) => <Icon {...p} filled><path d="M12 20.3s-7.6-4.6-7.6-10.3A4.3 4.3 0 0 1 12 7.3a4.3 4.3 0 0 1 7.6 2.7c0 5.7-7.6 10.3-7.6 10.3z" /></Icon>
export const Stop = (p: P) => <Icon {...p} filled><rect x="7" y="7" width="10" height="10" rx="2.5" /></Icon>
export const Moon = (p: P) => <Icon {...p}><path d="M19.5 14.6A7.8 7.8 0 1 1 9.4 4.5a6.2 6.2 0 0 0 10.1 10.1z" /></Icon>
export const Mail = (p: P) => <Icon {...p}><rect x="3.5" y="5.5" width="17" height="13" rx="2.5" /><path d="M4.5 7l7.5 5.5L19.5 7" /></Icon>
export const Sliders = (p: P) => <Icon {...p}><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></Icon>
export const Back = (p: P) => <Icon {...p}><path d="M14.5 5.5L8 12l6.5 6.5" /></Icon>
export const Check = (p: P) => <Icon {...p}><path d="M5.5 12.5l4.2 4.2L18.5 7.8" /></Icon>
export const Close = (p: P) => <Icon {...p}><path d="M7 7l10 10M17 7L7 17" /></Icon>
export const Search = (p: P) => <Icon {...p}><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></Icon>
export const Helper = (p: P) => <Icon {...p}><circle cx="9" cy="8.5" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><path d="M15.5 5.6a3 3 0 0 1 0 5.8M20.5 19a5.5 5.5 0 0 0-3.6-5.2" /></Icon>
export const Bubble = (p: P) => <Icon {...p}><path d="M5 7a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3h-5l-4.2 3.4V16H8a3 3 0 0 1-3-3z" /></Icon>
export const Pulse = (p: P) => <Icon {...p}><path d="M3 12.5h3.8l2.2-5.2 4.2 10 2.4-4.8H21" /></Icon>
export const Bento = (p: P) => (
  <Icon {...p}><rect x="4" y="4" width="7" height="9.5" rx="2.2" /><rect x="13" y="4" width="7" height="5.5" rx="2.2" /><rect x="13" y="11.5" width="7" height="8.5" rx="2.2" /><rect x="4" y="15.5" width="7" height="4.5" rx="2.2" /></Icon>
)
export const Waves = (p: P) => <Icon {...p}><path d="M4 8.5c2.7-2 5.3 2 8 0s5.3 2 8 0M4 12.5c2.7-2 5.3 2 8 0s5.3 2 8 0M4 16.5c2.7-2 5.3 2 8 0s5.3 2 8 0" /></Icon>
export const Play = (p: P) => <Icon {...p} filled><path d="M8.5 6.4v11.2a1 1 0 0 0 1.5.85l8.8-5.6a1 1 0 0 0 0-1.7L10 5.55a1 1 0 0 0-1.5.85z" /></Icon>
export const Pause = (p: P) => <Icon {...p} filled><rect x="7.5" y="6" width="3.2" height="12" rx="1.2" /><rect x="13.3" y="6" width="3.2" height="12" rx="1.2" /></Icon>
export const Headphones = (p: P) => <Icon {...p}><path d="M4.5 14.5v-2a7.5 7.5 0 0 1 15 0v2" /><rect x="3.5" y="13.5" width="3.5" height="6" rx="1.6" /><rect x="17" y="13.5" width="3.5" height="6" rx="1.6" /></Icon>
export const ChevronDown = (p: P) => <Icon {...p}><path d="M6.5 9.5L12 15l5.5-5.5" /></Icon>
export const ArrowDown = (p: P) => <Icon {...p}><path d="M12 5.5v13M6.5 13.5L12 19l5.5-5.5" /></Icon>
export const Bell = (p: P) => <Icon {...p}><path d="M6.5 15.5V11a5.5 5.5 0 0 1 11 0v4.5l1.5 2H5l1.5-2zM10 19.5a2 2 0 0 0 4 0" /></Icon>
export const Craft = (p: P) => <Icon {...p}><path d="M12 3.5l2.2 5 5.3.6-4 3.6 1.1 5.3-4.6-2.8-4.6 2.8 1.1-5.3-4-3.6 5.3-.6z" /></Icon>
export const Copy = (p: P) => <Icon {...p}><rect x="9" y="9" width="11" height="11" rx="2.2" /><path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" /></Icon>
export const Grip = (p: P) => (
  <Icon {...p} filled>
    {[8, 12, 16].flatMap((y) => [9, 15].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.3" />))}
  </Icon>
)
export const Swarm = (p: P) => (
  <Icon {...p}>
    <path d="m12 2 4.5 2.6v5.2L12 12.4 7.5 9.8V4.6L12 2Zm0 10.4v5.2L7.5 20.2 3 17.6v-5.2l4.5-2.6m9 0 4.5 2.6v5.2l-4.5 2.6-4.5-2.6" />
  </Icon>
)
export const Appearance = (p: P) => <Icon {...p}><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" /></Icon>
export const Folder = (p: P) => <Icon {...p}><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18" /></Icon>
export const Expand = (p: P) => <Icon {...p}><path d="M14 4h6v6m0-6-7 7M4 14v6h6m-6 0 7-7" /></Icon>
