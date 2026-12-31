import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isDomElement } from '../../../ui/motion.js'

/** The name is changed where it stands: Enter or a press elsewhere keeps it, Escape does not. */
export function Rename({ name, keep, close }: { name: string; keep: (name: string) => void; close: () => void }) {
  const [value, setValue] = useState(name)
  const field = useRef<HTMLTextAreaElement>(null)
  const done = useRef(false)
  useLayoutEffect(() => {
    if (!isDomElement(field.current)) return
    field.current.focus({ preventScroll: true })
    field.current.select()
  }, [])
  const end = (kept: boolean) => {
    if (done.current) return
    done.current = true
    if (kept) keep(value)
    close()
  }
  return <textarea ref={field} className="rename" rows={1} aria-label="新名称" data-escape="own" maxLength={80} spellCheck={false} value={value}
    onChange={(event) => setValue(event.currentTarget.value.replace(/\n/g, ' '))}
    onClick={(event) => event.stopPropagation()}
    onBlur={() => end(true)}
    onKeyDown={(event) => {
      event.stopPropagation()
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key !== 'Enter' && event.key !== 'Escape') return
      event.preventDefault()
      end(event.key === 'Enter')
    }} />
}

/** When the field is gone the keyboard stands on the thing whose name was changed, and not nowhere. */
export function useBackFromRename(editing: boolean, thing: () => HTMLElement | null | undefined) {
  const was = useRef(editing)
  useEffect(() => {
    if (was.current && !editing && document.activeElement === document.body) thing()?.focus({ preventScroll: true })
    was.current = editing
  }, [editing])
}
