/* Colours by name: the one they have in their place, or how they look. Never by number. */
import type { ColourConfig, Swatch } from '../../../engine/colour.js'

const SWATCH_NAMES: Readonly<Record<string, string>> = {
  dawn: '晨曦', grass: '新草', dandelion: '蒲公英', leaf: '叶光', stream: '清溪', hydrangea: '绣球',
  ginkgo: '银杏', persimmon: '柿子', violet: '暮紫', ice: '月下冰', frost: '霜花', lamp: '窗灯',
}
export const swatchName = (swatch: Swatch): string => SWATCH_NAMES[swatch.id] ?? ''

/** Each up to this hue. */
const HUES: readonly (readonly [until: number, name: string])[] = [
  [22, '玫瑰'], [41, '珊瑚'], [56, '柿子'], [73, '杏子'], [96, '金黄'], [113, '麦秆'], [133, '青草'], [155, '叶绿'],
  [181, '薄荷'], [215, '溪水蓝'], [240, '天蓝'], [264, '冰蓝'], [289, '绣球紫'], [315, '紫罗兰'], [340, '兰花'], [361, '牡丹'],
]
export const hueName = (hue: number): string => HUES.find(([until]) => ((hue % 360) + 360) % 360 < until)?.[1] ?? '玫瑰'

export const swatchOf = (colour: ColourConfig, swatches: readonly Swatch[]): Swatch | undefined =>
  swatches.find((one) => one.hue === colour.hue && one.vivid === colour.vivid && (colour.second === 'sky' || one.hue2 === colour.hue2))

/** 柿子, 淡淡的薄荷, 很亮的天蓝 */
export function colourName(colour: ColourConfig, swatches: readonly Swatch[]): string {
  const swatch = swatchOf(colour, swatches)
  if (swatch) return swatchName(swatch)
  const how = colour.vivid < 20 ? '淡淡的' : colour.vivid < 40 ? '柔和的' : colour.vivid > 84 ? '鲜亮的' : ''
  return how + hueName(colour.hue)
}

/** How much of it: 淡一点, 刚好, 浓一点. */
export const strengthWord = (strength: number): string =>
  strength < 50 ? '很淡' : strength < 85 ? '淡一点' : strength <= 112 ? '刚好' : strength < 128 ? '浓一点' : '很浓'
export const vividWord = (vivid: number): string => (vivid < 20 ? '很淡' : vivid < 40 ? '柔和' : vivid < 65 ? '适中' : vivid <= 84 ? '鲜明' : '很鲜亮')
