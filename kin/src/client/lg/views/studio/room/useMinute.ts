import { useEffect, useState } from 'react'

/** The present, often enough for words that count in minutes. */
export function useMinute(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 30_000)
    return () => clearInterval(timer)
  }, [])
  return now
}
