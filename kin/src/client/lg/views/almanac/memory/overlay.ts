/* What was changed here is shown at once, and stays until the backend comes with a newer version of the thing. */
import { createStore, useStore } from '../../../store.js'

interface Change { readonly base: number; readonly fields: Readonly<Record<string, unknown>> }
interface Changed { readonly by: Readonly<Record<string, Change>>; readonly gone: Readonly<Record<string, true>> }

interface Overlay<T> {
  /** The list as it is after everything done here. */
  readonly over: (list: readonly T[]) => T[]
  readonly set: (id: string, base: number, fields: Partial<T>) => void
  readonly drop: (id: string) => void
}

export function createOverlay<T extends object>(idOf: (thing: T) => string | null, versionOf: (thing: T) => number) {
  const store = createStore<Changed>({ by: {}, gone: {} })
  const api: Overlay<T> = {
    over: (list) => {
      const { by, gone } = store.getSnapshot()
      return list.filter((thing) => !gone[idOf(thing) ?? '']).map((thing) => {
        const change = by[idOf(thing) ?? '']
        return change && versionOf(thing) <= change.base ? { ...thing, ...change.fields } : thing
      })
    },
    set: (id, base, fields) => store.setState(({ by }) => ({ by: { ...by, [id]: { base, fields: { ...by[id]?.fields, ...fields } } } })),
    drop: (id) => store.setState(({ gone }) => ({ gone: { ...gone, [id]: true } })),
  }
  return {
    ...api,
    /** Renders again when something was changed. */
    use: (): Overlay<T> => {
      useStore(store, (state) => state)
      return api
    },
  }
}
