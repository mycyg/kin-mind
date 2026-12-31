import { useRef } from 'react'

/**
 * The same answer comes every few seconds. As long as it says the same, it stays the same object, so that nothing that is drawn
 * from it begins again. For plain data only.
 */
export function useSteady<T>(value: T): T {
  const kept = useRef<{ from: T; value: T; text: string | undefined } | null>(null)
  if (kept.current?.from !== value || kept.current === null) {
    const text = JSON.stringify(value)
    kept.current = { from: value, value: kept.current !== null && kept.current.text === text ? kept.current.value : value, text }
  }
  return kept.current.value
}
