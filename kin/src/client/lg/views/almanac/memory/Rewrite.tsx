/* A sentence becomes a field in its own place and in its own letters, and a sentence again when it is done. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isThumb } from '../../../ui/pane.js'
import { keepFocusNear } from './moves.js'

interface RewriteProps {
  readonly text: string
  /** What is written here, for somebody who cannot see it. */
  readonly label: string
  /** The new words; null when it was left as it was. */
  readonly onDone: (text: string | null) => void
  readonly placeholder?: string | undefined
  readonly maxLength?: number | undefined
  readonly className?: string | undefined
}

/** Enter keeps and so does going elsewhere; Escape leaves it as it was. */
export function Rewrite({ text, label, onDone, placeholder, maxLength = 2000, className = '' }: RewriteProps) {
  const [value, setValue] = useState(text)
  const field = useRef<HTMLTextAreaElement>(null)
  const over = useRef(false)
  const end = (keep: boolean, byKey: boolean): void => {
    if (over.current) return
    over.current = true
    const node = field.current
    const now = value.replace(/\s+/g, ' ').trim()
    onDone(keep && now && now !== text ? now : null)
    if (byKey) keepFocusNear(node)
  }
  useLayoutEffect(() => {
    const node = field.current
    if (!node) return
    node.focus({ preventScroll: true })
    node.setSelectionRange(node.value.length, node.value.length)
  }, [])
  useEffect(() => { // the keyboard of a phone needs a moment, then the field is brought above it
    const timer = setTimeout(() => field.current?.scrollIntoView({ block: isThumb() ? 'center' : 'nearest', behavior: 'smooth' }), isThumb() ? 320 : 0)
    return () => clearTimeout(timer)
  }, [])
  return (
    <textarea
      ref={field}
      className={`rewriting ${className}`}
      data-escape="own"
      rows={1}
      aria-label={label}
      placeholder={placeholder}
      maxLength={maxLength}
      enterKeyHint="done"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => end(true, false)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter' && !event.shiftKey) end(true, true)
        else if (event.key === 'Escape') end(false, true)
        else return
        event.preventDefault()
        event.stopPropagation()
      }}
    />
  )
}
