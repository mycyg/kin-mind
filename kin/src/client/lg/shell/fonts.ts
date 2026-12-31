import { useEffect } from 'react'
import { FONT_FACES, fontFacesForPack, normalizeFontPack, type FontFaceId } from '../../../font-packs.js'
import { sceneFontUrl, type SceneManifest } from '../weather-bridge.js'

const styles = new Map<FontFaceId, { style: HTMLStyleElement; users: number }>()

function retainFace(face: FontFaceId, url: string) {
  let entry = styles.get(face)
  if (!entry) {
    const style = document.createElement('style')
    style.dataset.kinFonts = ''
    style.dataset.kinFontFace = face
    document.head.append(style)
    entry = { style, users: 0 }
    styles.set(face, entry)
  }
  const rule = `@font-face{font-family:"${FONT_FACES[face].family}";src:url("${url}") format("woff2");font-display:swap}`
  if (entry.style.textContent !== rule) entry.style.textContent = rule
  entry.users++
  return () => {
    if (--entry.users === 0) {
      entry.style.remove()
      styles.delete(face)
    }
  }
}

export function useFontFaces(faces: readonly FontFaceId[], manifest: SceneManifest | null | undefined): void {
  const key = faces.join(',')
  useEffect(() => {
    if (!manifest?.fonts || typeof document === 'undefined') return
    const release: (() => void)[] = []
    for (const face of new Set(faces)) {
      const file = manifest.fonts[face]
      if (file) release.push(retainFace(face, sceneFontUrl(file, manifest.assetHash)))
    }
    return () => release.forEach(drop => drop())
  }, [key, manifest])
}

export function useFontPack(pack: string | null | undefined, manifest: SceneManifest | null | undefined): void {
  useFontFaces(fontFacesForPack(normalizeFontPack(pack, manifest?.fonts)), manifest)
}
