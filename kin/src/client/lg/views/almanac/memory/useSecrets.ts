/* Some words are kept elsewhere and come as a reference. They are shown, but what is written back holds the reference again. */
import { useCallback } from 'react'
import { useSensitiveRefs } from '../../lg-fetch.js'

export interface Secrets {
  readonly show: (text: string) => string
  readonly hide: (text: string) => string
}

export function useSecrets(texts: readonly (string | null | undefined)[]): Secrets {
  const { resolved, resolve } = useSensitiveRefs(texts.map((text) => text ?? undefined))
  const hide = useCallback((text: string) => Object.entries(resolved).reduce((left, [ref, words]) => (words ? left.replaceAll(words, ref) : left), text), [resolved])
  return { show: resolve, hide }
}
