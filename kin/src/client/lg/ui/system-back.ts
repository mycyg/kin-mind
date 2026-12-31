/* A phone has a way back of its own, a key or a stroke from the edge. It closes what lies on top before it leaves the page.
   Browsers that know CloseWatcher tell us about it (Chrome on Android does); with all others nothing changes. */
interface Watcher {
  onclose: (() => void) | null
  destroy(): void
}

/** Runs `close` when one goes back. The function that comes back ends the watch. */
export function onSystemBack(close: () => void): () => void {
  const Watch = typeof window === 'undefined' ? undefined : (window as unknown as { CloseWatcher?: new () => Watcher }).CloseWatcher
  if (Watch === undefined || !window.matchMedia('(pointer: coarse)').matches) return () => undefined
  const watcher = new Watch()
  watcher.onclose = close
  return () => watcher.destroy()
}
