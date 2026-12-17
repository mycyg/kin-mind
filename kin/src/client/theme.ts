import { useEffect, useState, type CSSProperties } from 'react'
import type { AppearanceData, ColorMode, SurfaceMode, ThemePresetId } from './api.js'

export const APPEARANCE_STORAGE_KEY = 'kin:appearance:v1'
export const DEFAULT_APPEARANCE_DATA: AppearanceData = {
  preset: 'sakura', colorMode: 'system', surface: 'glass', defaultSection: 'now',
  wallpaperDisplay: { blur: 0, scrim: 45, position: 'center' }, wallpaper: null,
}

type Mode = 'light' | 'dark'
interface Palette {
  accentSolid: string
  accentDecorative: string
  sky1: string
  sky2: string
  sky3: string
  cardBg: string
}

function palette(accentSolid: string, accentDecorative: string, sky1: string, sky2: string, sky3: string, cardBg: string): Palette {
  return { accentSolid, accentDecorative, sky1, sky2, sky3, cardBg }
}

export const THEME_PRESETS: ReadonlyArray<{
  id: Exclude<ThemePresetId, 'custom'>; name: string; subtitle: string; light: Palette; dark: Palette
}> = [
  { id: 'sakura', name: '朝霞樱粉', subtitle: '晨光与花瓣',
    light: palette('#AE3564', '#E2779F', '#EEE4F7', '#F6E5F0', '#FDE6DC', '#FFFCFE'),
    dark: palette('#FFB1D0', '#DD719C', '#100E22', '#211535', '#372035', '#251C30') },
  { id: 'glacier', name: '静谧冰川', subtitle: '湖蓝与冰晶',
    light: palette('#2B5E9B', '#659DDB', '#DDE6F7', '#E7F0F8', '#DDF4F6', '#FAFDFF'),
    dark: palette('#A2CEFF', '#598AC8', '#0A111F', '#101C2C', '#173244', '#192637') },
  { id: 'sage', name: '雾松林青', subtitle: '松针与晨雾',
    light: palette('#386C59', '#62AA91', '#DCEEE9', '#E8EFE8', '#F5F2DC', '#FBFFFB'),
    dark: palette('#9CDEC3', '#60AB8B', '#10171A', '#12231F', '#21382D', '#1B2D26') },
  { id: 'terracotta', name: '暖陶晨砂', subtitle: '红陶与暖沙',
    light: palette('#994D35', '#D98160', '#F7E3DC', '#F5EBDF', '#FFF1D2', '#FFFCF7'),
    dark: palette('#FFBE9D', '#D18167', '#1D1214', '#281C18', '#392C20', '#30231D') },
  { id: 'aurora', name: '暮色极光', subtitle: '鸢尾与流光',
    light: palette('#5745AA', '#9683DB', '#DFE5FA', '#ECEAF9', '#DDF4EF', '#FCFBFF'),
    dark: palette('#C9BDFF', '#9078E2', '#100D21', '#15142B', '#163143', '#222139') },
  { id: 'graphite', name: '极简石墨', subtitle: '银灰与墨影',
    light: palette('#41454E', '#878E99', '#E2E4E9', '#EFF0F2', '#F6F6F6', '#FDFDFD'),
    dark: palette('#D8DCE4', '#858B96', '#0E1014', '#15171B', '#262A30', '#23252A') },
]

function valid(data: AppearanceData): boolean {
  const display = data?.wallpaperDisplay
  const colors = data?.customColors
  const surfaces: SurfaceMode[] = ['glass', 'frosted', 'solid']
  return !!display && (THEME_PRESETS.some(p => p.id === data.preset) || (data.preset === 'custom' && !!colors))
    && ['system', 'light', 'dark'].includes(data.colorMode) && surfaces.includes(data.surface)
    && ['now', 'swarm', 'chat'].includes(data.defaultSection)
    && Number.isFinite(display.blur) && display.blur >= 0 && display.blur <= 24
    && Number.isFinite(display.scrim) && display.scrim >= 15 && display.scrim <= 85
    && ['center', 'top', 'bottom', 'left', 'right'].includes(display.position)
    && (colors === undefined || (!!colors && [colors.accent, colors.secondary, colors.sky].every(c => typeof c === 'string' && /^#[\da-f]{6}$/i.test(c))))
    && (data.wallpaper === null || (typeof data.wallpaper?.version === 'string' && !!data.wallpaper.version
      && ['image/png', 'image/jpeg', 'image/webp'].includes(data.wallpaper.mime)))
}

export function readCachedAppearance(): AppearanceData {
  try {
    const value = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? 'null')
    if (valid(value)) return value
  } catch { /* Storage may be unavailable in an embedded view. */ }
  return DEFAULT_APPEARANCE_DATA
}

export function writeCachedAppearance(data: AppearanceData): void {
  try { localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(data)) }
  catch { /* The server remains authoritative when browser storage is disabled. */ }
}

export function resolveColorMode(mode: ColorMode, hostDark: boolean): Mode {
  return mode === 'system' ? (hostDark ? 'dark' : 'light') : mode
}

function hostDark() {
  return (typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme'))
    || (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches)
}

export function useHostDarkMode(): boolean {
  const [dark, setDark] = useState(hostDark)
  useEffect(() => {
    const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
    const update = () => setDark(hostDark())
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(update) : null
    observer?.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    media?.addEventListener?.('change', update)
    update()
    return () => {
      observer?.disconnect()
      media?.removeEventListener?.('change', update)
    }
  }, [])
  return dark
}

function linear(hex: string) {
  return [1, 3, 5].map(i => {
    const n = parseInt(hex.slice(i, i + 2), 16) / 255
    return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4
  })
}

function contrast(a: string, b: string) {
  const luminance = (hex: string) => {
    const [r, g, b] = linear(hex)
    return .2126 * r + .7152 * g + .0722 * b + .05
  }
  const ratio = luminance(a) / luminance(b)
  return Math.max(ratio, 1 / ratio)
}

// Linear sRGB ↔ OKLCH. Measure the final, gamut-clipped 8-bit colour, not the requested lightness.
function oklch(hex: string) {
  const [r, g, b] = linear(hex)
  const l = Math.cbrt(.41222147*r + .53633254*g + .05144599*b)
  const m = Math.cbrt(.2119035*r + .68069955*g + .10739696*b)
  const s = Math.cbrt(.08830246*r + .28171884*g + .6299787*b)
  const a = 1.9779985*l - 2.4285922*m + .4505937*s
  const blue = .025904*l + .7827718*m - .8086758*s
  return { L: .21045426*l + .79361779*m - .00407205*s, C: Math.hypot(a, blue), h: Math.atan2(blue, a) }
}

function tone(source: ReturnType<typeof oklch>, L: number, cap: number) {
  const C = Math.min(source.C, cap)
  const a = C * Math.cos(source.h), b = C * Math.sin(source.h)
  const l = (L + .39633778*a + .21580376*b) ** 3
  const m = (L - .10556135*a - .06385417*b) ** 3
  const s = (L - .08948418*a - 1.29148555*b) ** 3
  return '#' + [4.07674166*l - 3.30771159*m + .23096993*s, -1.268438*l + 2.6097574*m - .3413194*s,
    -.00419609*l - .70341861*m + 1.7076147*s].map(n => {
    const channel = n <= .0031308 ? 12.92*n : 1.055*n ** (1/2.4) - .055
    return Math.round(Math.min(1, Math.max(0, channel)) * 255).toString(16).padStart(2, '0')
  }).join('')
}

function readable(source: ReturnType<typeof oklch>, dark: boolean, backgrounds: string[]) {
  for (let step = 0; step < 25; step++) {
    const L = dark ? Math.max(.8, source.L) + step * .01 : Math.min(.49, source.L) - step * .01
    const color = tone(source, L, .16)
    if (backgrounds.every(bg => contrast(color, bg) >= 5)) return color
  }
  return dark ? '#FFFFFF' : '#000000'
}

export function themeStyleFor(data: AppearanceData, resolvedMode: Mode): CSSProperties {
  const dark = resolvedMode === 'dark'
  const custom = data.preset === 'custom' ? data.customColors : undefined
  let p = (THEME_PRESETS.find(t => t.id === data.preset) ?? THEME_PRESETS[0])[resolvedMode]
  let secondary = p.sky1
  const onAccent = dark ? '#12131A' : '#FFFFFF'
  if (custom) {
    const primary = oklch(custom.accent), other = oklch(custom.secondary), sky = oklch(custom.sky)
    const sky1 = tone(other, dark ? .19 : .93, .04)
    const sky2 = tone(sky, dark ? .19 + sky.L * .09 : .9 + sky.L * .07, Math.min(.045, sky.C * .22))
    const sky3 = tone(primary, dark ? .28 : .95, .038)
    const solid = readable(primary, dark, [onAccent, sky1, sky2, sky3])
    p = palette(solid, tone(primary, dark ? .64 : .72, .155), sky1, sky2, sky3, tone(sky, dark ? .25 : .99, .01))
    secondary = tone(other, dark ? .65 : .77, .13)
  }
  const accent = oklch(p.accentDecorative)
  const sakura = data.preset === 'sakura' && !dark
  const start = sakura ? '#F4ABC6' : tone(accent, dark ? .33 : .88, .075)
  const end = sakura ? '#E2779F' : tone(accent, dark ? .4 : .8, .105)
  const ink = dark ? '#FAF9FF' : '#382744'
  const ownerInk = [start, end].every(bg => contrast(ink, bg) >= 4.5) ? ink : (dark ? '#FFFFFF' : '#000000')
  const focus = readable(oklch(p.accentSolid), dark, [p.cardBg, p.sky1, p.sky2, p.sky3, dark ? '#494949' : '#CCCCCC'])
  return {
    '--kin-sky-1': p.sky1, '--kin-sky-2': p.sky2, '--kin-sky-3': p.sky3,
    '--kin-card-bg': p.cardBg, '--kin-accent-decorative': p.accentDecorative,
    '--kin-glow-primary': tone(accent, dark ? .43 : .8, .09),
    '--kin-glow-secondary': tone(oklch(secondary), dark ? .44 : .81, .105),
    '--kin-glow-warm': tone(oklch(p.sky3), dark ? .45 : .83, .09),
    '--kin-orb-core': p.accentDecorative, '--kin-orb-edge': tone(oklch(secondary), .72, .13),
    '--kin-accent-solid': p.accentSolid, '--kin-on-accent': onAccent,
    '--kin-owner-surface': `linear-gradient(140deg, ${start}, ${end})`,
    '--kin-owner-ink': ownerInk,
    '--kin-focus': focus,
  } as CSSProperties
}

export function wallpaperUrlOf(data: AppearanceData | undefined): string | null {
  return data?.wallpaper?.version ? 'api/kin/appearance/wallpaper?v=' + encodeURIComponent(data.wallpaper.version) : null
}
