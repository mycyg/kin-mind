/* A folder or a file of her computer, asked for from a menu: the computer's own window where it has one, otherwise ours. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { PathBrowser } from '../../../ui/PathBrowser.js'
import { Unfold } from '../../../ui/Unfold.js'
import { pickPath } from '../../lg-fetch.js'
import type { FsPickResult } from '../../lg-fetch.js'

type Kind = 'directory' | 'file'
interface Wish { readonly kind: Kind; readonly take: (result: FsPickResult) => void }

const purposeOf = (kind: Kind) => kind === 'directory' ? 'project-folder' as const : 'browse-dir' as const

export function usePlace(onTrouble: (words: string) => void): { readonly ask: (wish: Wish) => void; readonly busy: boolean; readonly browser: ReactNode } {
  const [wish, setWish] = useState<Wish | null>(null)
  const [busy, setBusy] = useState(false)
  const asked = useRef(0)
  const pane = useRef<HTMLElement | null>(null)
  useEffect(() => {
    pane.current = document.querySelector<HTMLElement>('.kin[data-shell="living-glass"]')
    return () => { asked.current++ }
  }, [])

  const ask = useCallback(async (next: Wish) => {
    const mine = ++asked.current
    setBusy(true)
    try {
      const result = await pickPath({ kind: next.kind, purpose: purposeOf(next.kind) })
      if (asked.current !== mine) return
      if (result.unsupported && result.mode === 'browse') setWish(next)
      else if (result.path && !result.cancelled) next.take(result)
    } catch { if (asked.current === mine) onTrouble('选择失败，请重试') }
    finally { if (asked.current === mine) setBusy(false) }
  }, [onTrouble])

  const browser = <Unfold kinRef={pane} open={wish !== null} sourceEl={null} label={wish?.kind === 'file' ? '选择文件' : '选择文件夹'} width={520} onClose={() => setWish(null)}>
    {wish && <PathBrowser kind={wish.kind} purpose={purposeOf(wish.kind)} onChoose={result => { setWish(null); if (result.path) wish.take(result) }} />}
  </Unfold>
  return { ask: next => void ask(next), busy, browser }
}
