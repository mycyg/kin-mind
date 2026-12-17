import { useEffect, useState, type CSSProperties } from 'react'

export function Sky({ warmth, wallpaperUrl, wallpaperDisplay }: {
  warmth: number
  wallpaperUrl?: string | null
  wallpaperDisplay?: { blur: number; scrim: number; position: string }
}) {
  const [decoded, setDecoded] = useState<string | null>(null)
  useEffect(() => {
    if (!wallpaperUrl || typeof Image === 'undefined') {
      setDecoded(null)
      return
    }
    let active = true
    const image = new Image()
    const ready = typeof image.decode === 'function' ? null : new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = reject
    })
    image.src = wallpaperUrl
    void (ready ?? image.decode()).then(
      () => { if (active) setDecoded(wallpaperUrl) },
      () => { if (active) setDecoded(null) },
    )
    return () => { active = false }
  }, [wallpaperUrl])

  if (wallpaperUrl && decoded) {
    const { blur, scrim, position } = wallpaperDisplay ?? { blur: 0, scrim: 45, position: 'center' }
    return <>
      <div className="kin-wallpaper" aria-hidden="true" style={{
        backgroundImage: `url("${decoded}")`, backgroundPosition: position, '--kin-wp-blur': blur + 'px',
      } as CSSProperties} />
      <div className="kin-wallpaper-scrim" aria-hidden="true" style={{ opacity: scrim / 100 }} />
    </>
  }
  return (
    <div className="kin-sky" style={{ '--kin-warmth': Math.round(warmth * 100) + '%' } as CSSProperties} aria-hidden="true">
      <i data-glow="1" />
      <i data-glow="2" />
      <i data-glow="3" />
      <i data-glow="4" />
      <i className="kin-sky-clouds" />
      <i className="kin-sky-stars" />
      <i className="kin-sky-grain" />
    </div>
  )
}
