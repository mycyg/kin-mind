/* How far something is, when only a sentence says so. */

/** 已整理 1,210 / 3,310 张: what is counted has to be named, or 12/30 would be a share and not a day. */
const COUNTED = /(\d[\d,]*)\s*[/／]\s*(\d[\d,]*)\s*[张个页条份次步封项件章段行篇本首集组]/
/** 已完成 37% */
const PERCENT = /(?:进度|完成|已经?|做到)\D{0,6}(\d{1,3}(?:\.\d+)?)\s*[%％]/

const numberIn = (text: string | undefined): number => Number((text ?? '').replaceAll(',', ''))

/** 0..100 for `WaveFill`, or null if the sentence measures nothing. */
export function shareIn(sentence: string | null | undefined): number | null {
  if (!sentence) return null
  const counted = COUNTED.exec(sentence)
  const share = counted ? (numberIn(counted[1]) / numberIn(counted[2])) * 100 : numberIn(PERCENT.exec(sentence)?.[1] ?? 'nothing')
  return share >= 0 && share <= 100 ? Math.round(share) : null
}
