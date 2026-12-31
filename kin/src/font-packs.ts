export const FONT_PACK_IDS = ['muyao', 'suixin', 'sunny', 'wenkai', 'clean'] as const
export type FontPackId = (typeof FONT_PACK_IDS)[number]
export const LEGACY_FONT_PACK_IDS = ['native', 'source-han'] as const
export type LegacyFontPackId = (typeof LEGACY_FONT_PACK_IDS)[number]
export const ACCEPTED_FONT_PACK_IDS = [...FONT_PACK_IDS, ...LEGACY_FONT_PACK_IDS] as const
export type AcceptedFontPackId = (typeof ACCEPTED_FONT_PACK_IDS)[number]
export const FONT_FACE_IDS = ['wenkai', 'zcool-kuaile', 'muyao-softbrush', 'muyao-suixin'] as const
export type FontFaceId = (typeof FONT_FACE_IDS)[number]

export const PUBLIC_FONT_FILES = { wenkai: 'wenkai-lite-r1.woff2', 'zcool-kuaile': 'zcool-kuaile-r1.woff2' } as const
export const LOCAL_FONT_FILES = { 'muyao-softbrush': 'muyao-softbrush-r1.woff2', 'muyao-suixin': 'muyao-suixin-r1.woff2' } as const
export const FONT_FACES = {
  wenkai: { family: 'Kin-wenkai', file: PUBLIC_FONT_FILES.wenkai, near: '"LXGW WenKai Lite", "LXGW WenKai"' },
  'zcool-kuaile': { family: 'Kin-zcool-kuaile', file: PUBLIC_FONT_FILES['zcool-kuaile'], near: '"ZCOOL KuaiLe"' },
  'muyao-softbrush': { family: 'Kin-muyao-softbrush', file: LOCAL_FONT_FILES['muyao-softbrush'], near: '"Muyao-Softbrush"' },
  'muyao-suixin': { family: 'Kin-muyao-suixin', file: LOCAL_FONT_FILES['muyao-suixin'], near: '"Muyao-Suixin"' },
} as const

export interface FontPackDefinition {
  readonly id: FontPackId
  readonly display: FontFaceId | 'chrome'
  readonly voice: FontFaceId | 'chrome'
  readonly localFaces: readonly FontFaceId[]
}
export const FONT_PACKS: Readonly<Record<FontPackId, FontPackDefinition>> = {
  muyao: { id: 'muyao', display: 'muyao-softbrush', voice: 'wenkai', localFaces: ['muyao-softbrush'] },
  suixin: { id: 'suixin', display: 'muyao-suixin', voice: 'muyao-suixin', localFaces: ['muyao-suixin'] },
  sunny: { id: 'sunny', display: 'zcool-kuaile', voice: 'wenkai', localFaces: [] },
  wenkai: { id: 'wenkai', display: 'wenkai', voice: 'wenkai', localFaces: [] },
  clean: { id: 'clean', display: 'chrome', voice: 'chrome', localFaces: [] },
}

type Fonts = Readonly<Record<string, string>> | null

export function isFontPackId(value: unknown): value is FontPackId {
  return FONT_PACK_IDS.some(id => id === value)
}

export function isAcceptedFontPackId(value: unknown): value is AcceptedFontPackId {
  return ACCEPTED_FONT_PACK_IDS.some(id => id === value)
}

export function defaultFontPack(fonts?: Fonts): FontPackId {
  return fonts?.['muyao-softbrush'] ? 'muyao' : 'sunny'
}

export function availableFontPacks(fonts?: Fonts): readonly FontPackId[] {
  return FONT_PACK_IDS.filter(id => FONT_PACKS[id].localFaces.every(face => fonts?.[face]))
}

export function normalizeFontPack(value: string | null | undefined, fonts?: Fonts): FontPackId {
  if (value === 'source-han') return 'wenkai'
  return isFontPackId(value) ? value : defaultFontPack(fonts)
}

export function fontFacesForPack(pack: FontPackId): readonly FontFaceId[] {
  const { display, voice } = FONT_PACKS[pack]
  const faces = new Set<FontFaceId>()
  if (display !== 'chrome') faces.add(display)
  if (voice !== 'chrome') faces.add(voice)
  if (faces.size) faces.add('wenkai')
  return [...faces]
}
