import { useCallback, useRef } from 'react'
import { apiErrorStatus } from '../../lg-fetch.js'

/** The same wish keeps its number until it was heard: when only the answer got lost on the way, a second try is not carried out twice. */
export function useTries() {
  const numbers = useRef(new Map<string, string>())
  return useCallback(async <T>(wish: string, send: (requestId: string) => Promise<T>): Promise<T> => {
    const requestId = numbers.current.get(wish) ?? crypto.randomUUID()
    numbers.current.set(wish, requestId)
    try {
      const answer = await send(requestId)
      numbers.current.delete(wish)
      return answer
    } catch (error) {
      if (apiErrorStatus(error) === 409) numbers.current.delete(wish) // something has changed meanwhile, so the next one is another wish
      throw error
    }
  }, [])
}
