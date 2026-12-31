import { useLayoutEffect, useRef } from 'react'
import { E, isDomElement, isReducedMotion } from '../../../ui/motion.js'

/** A number or a time. Only the digits that change move, and they move the way time goes. */
export function Digits({ text, className }: { readonly text: string; readonly className?: string | undefined }) {
  const root = useRef<HTMLSpanElement | null>(null)
  const before = useRef(text)
  useLayoutEffect(() => {
    const was = before.current
    before.current = text
    const node = root.current
    if (was === text || was.length !== text.length || !isDomElement(node) || isReducedMotion()) return
    const way = text > was ? 1 : -1
    Array.from(text).forEach((char, index) => {
      const slot = node.children[index]
      const digit = slot?.firstElementChild
      if (char === was[index] || !slot || !digit) return
      const old = digit.cloneNode() as HTMLElement
      old.textContent = was[index] ?? ''
      slot.append(old)
      const gone = (): void => old.remove()
      old.animate([{ transform: 'none', opacity: 1 }, { transform: `translateY(${-way * 60}%)`, opacity: 0 }], { duration: 150, easing: 'ease-out', fill: 'forwards' }).finished.then(gone, gone)
      digit.animate([{ transform: `translateY(${way * 60}%)`, opacity: 0 }, { transform: 'none', opacity: 1 }], { ...E.settle })
    })
  }, [text])
  return (
    <span ref={root} className={className === undefined ? 'digits' : `digits ${className}`} role="img" aria-label={text}>
      {Array.from(text, (char, index) => (
        <span key={index} className="rolls" aria-hidden="true">
          <i>{char}</i>
        </span>
      ))}
    </span>
  )
}
