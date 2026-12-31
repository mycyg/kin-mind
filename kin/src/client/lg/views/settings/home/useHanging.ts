/* One's own picture in front of the place: hung and taken down. */
import { useState } from 'react'
import { pushToast } from '../../../store.js'
import { sayError } from '../../../words.js'
import { clearWallpaper, uploadWallpaper, wallpaperUrl } from '../../lg-fetch.js'
import type { LgAppearanceData } from '../../lg-fetch.js'

export const KINDS = ['image/png', 'image/jpeg', 'image/webp']
const LARGEST = 8 * 1024 * 1024

export interface Hanging {
  /** Where the picture that hangs now can be had. */
  readonly picture: string | null
  readonly busy: boolean
  readonly hang: (file: Blob | undefined) => void
  /** It is kept in the hand until one no longer wants it back; then `again` puts back what belongs to it. */
  readonly takeDown: (says?: string, again?: () => void) => Promise<void>
}

export function useHanging(data: LgAppearanceData | null | undefined, refresh: () => Promise<unknown>): Hanging {
  const [busy, setBusy] = useState(false)
  const picture = data?.wallpaper ? wallpaperUrl(data.wallpaper.version) : null
  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      await work()
      await refresh()
      return true
    } catch (error) {
      pushToast({ message: sayError(error, 'save'), tone: 'bad' })
      return false
    } finally {
      setBusy(false)
    }
  }
  const hang = (file: Blob | undefined, then?: () => void): void => {
    if (!file || busy) return
    if (!KINDS.includes(file.type)) pushToast({ message: '图片格式不支持，请选择 PNG、JPG 或 WebP', tone: 'warn' })
    else if (file.size > LARGEST) pushToast({ message: '图片大小不能超过 8 MB', tone: 'warn' })
    else void run(() => uploadWallpaper(file)).then((hangs) => { if (hangs) then?.() })
  }
  const takeDown = async (says = '壁纸已移除', again?: () => void): Promise<void> => {
    if (!picture || busy) return
    const kept = await fetch(picture).then((answer) => (answer.ok ? answer.blob() : null), () => null)
    if (!kept || !KINDS.includes(kept.type) || !kept.size || kept.size > LARGEST) {
      pushToast({ message: '原图备份失败，壁纸未移除', tone: 'warn' })
      return
    }
    if (await run(clearWallpaper)) pushToast({ message: says, tone: 'ok', ...(kept ? { action: { label: '撤销', run: () => hang(kept, again) } } : {}) })
  }
  return { picture, busy, hang, takeDown }
}
