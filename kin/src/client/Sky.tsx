import { useEffect, useRef, useState, type CSSProperties } from 'react'

export function Sky({ warmth, wallpaperUrl, wallpaperDisplay, silk = false, themeKey = '' }: {
  warmth: number
  wallpaperUrl?: string | null
  wallpaperDisplay?: { blur: number; scrim: number; position: string }
  silk?: boolean
  themeKey?: string
}) {
  const [decoded, setDecoded] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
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

  useEffect(() => {
    const canvas = canvasRef.current
    if (!silk || (wallpaperUrl && decoded) || !canvas || typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    if (window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches) return
    const ctx = canvas.getContext?.('2d')
    if (!ctx) return
    const width = 96
    const height = 64
    canvas.width = width
    canvas.height = height
    const readPalette = () => {
      const style = window.getComputedStyle?.(canvas.parentElement ?? canvas)
      return [
        style?.getPropertyValue('--kin-glow-primary').trim() || '#f2a7c3',
        style?.getPropertyValue('--kin-glow-secondary').trim() || '#c3b4f1',
        style?.getPropertyValue('--kin-glow-warm').trim() || '#f6c3a4',
        style?.getPropertyValue('--kin-accent-decorative').trim() || '#e2779f',
      ]
    }
    const colors = readPalette()
    const start = performance.now()
    let last = 0
    let raf = 0
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw)
      if (now - last < 42) return
      last = now
      const t = (now - start) * 0.00022
      ctx.clearRect(0, 0, width, height)
      const drift = 0.08 + warmth * 0.06
      const lobes = [
        { x: width * (0.24 + Math.sin(t * 0.9) * drift), y: height * (0.26 + Math.cos(t * 0.7) * 0.1), r: width * 0.44, c: colors[0] },
        { x: width * (0.76 + Math.cos(t * 0.8) * drift), y: height * (0.34 + Math.sin(t * 0.65) * 0.12), r: width * 0.42, c: colors[1] },
        { x: width * (0.48 + Math.sin(t * 0.6 + 1.8) * 0.14), y: height * (0.78 + Math.cos(t * 0.75) * 0.08), r: width * (0.42 + warmth * 0.08), c: colors[2] },
        { x: width * (0.56 + Math.cos(t * 0.95 + 3.1) * 0.12), y: height * (0.46 + Math.sin(t * 0.85) * 0.09), r: width * 0.28, c: colors[3] },
      ]
      for (const lobe of lobes) {
        const grad = ctx.createRadialGradient(lobe.x, lobe.y, 0, lobe.x, lobe.y, lobe.r)
        grad.addColorStop(0, lobe.c)
        grad.addColorStop(1, 'transparent')
        ctx.fillStyle = grad
        ctx.fillRect(0, 0, width, height)
      }
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [silk, wallpaperUrl, decoded, warmth, themeKey])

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
      {silk && <canvas ref={canvasRef} className="kin-sky-mesh" aria-hidden="true" />}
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
