import { createPortal } from 'react-dom'
import { GlassPopover, type GlassPopoverProps } from '../../../ui/GlassPopover.js'

/** A note in front of everything. Written inside a sheet, it would lie under the next one. */
export function Pop({ kinRef, ...props }: GlassPopoverProps) {
  if (!props.open || kinRef.current === null) return null
  return createPortal(<GlassPopover kinRef={kinRef} {...props} />, kinRef.current)
}
