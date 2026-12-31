/* What a knot says: one sentence, and who says it. */
import { beside, helperName, howMany, human, inARow, stanceSays } from '../../../words.js'
import type { Profiles } from '../../../words.js'
import type { WeaveClaim } from '../../lg-fetch.js'

type Stance = WeaveClaim['stance']
interface Side { readonly seat: number; readonly words: string }
export interface Tie {
  readonly key: string
  readonly stance: Stance
  readonly title: string
  /** 三个人达成共识, 只有 Gemini 提到，但温度日志印证 */
  readonly says: string
  readonly seats: readonly number[]
  /** Where they differ: what each of them said. */
  readonly sides: readonly Side[]
}

const ASIDE = /^(.+?)\s*[（(]([^（()）]*)[）)]\s*$/
/** The knot shows by its shape how they stand to each other; the backend says it once more in brackets. */
const STANCE_AGAIN = /^(?:独见|共识|分歧|一致)\s*[，,、；;]?\s*/

export function tieOf(claim: WeaveClaim, index: number, seats: readonly string[], profiles: Profiles, said: (text: string) => string): Tie {
  const whole = said(claim.summary), [, main = whole, inBrackets = ''] = ASIDE.exec(whole) ?? []
  const names = inARow(claim.seats.map(id => helperName(id, profiles)))
  const who = claim.stance === 'agree' ? beside(claim.seats.length === seats.length && seats.length > 2 ? howMany(seats.length, '个人') : names, '达成共识')
    : claim.stance === 'diverge' ? beside(names, '存在分歧') : stanceSays(claim, profiles)
  const aside = human(inBrackets.replace(STANCE_AGAIN, ''))
  const isList = aside.includes('、') && !aside.includes('，')
  return {
    key: `${index}-${claim.id}`,
    stance: claim.stance,
    title: human(main).replace(/。$/, ''),
    says: aside ? `${who}${isList ? '：' : '，'}${aside}` : who,
    seats: claim.seats.map(id => seats.indexOf(id)).filter(at => at >= 0),
    sides: claim.stance !== 'diverge' ? [] : claim.seats.flatMap(id => {
      const words = claim.ev.filter(piece => piece.specialistId === id).map(piece => said(piece.quote).trim()).filter(Boolean).join('，')
      return words ? [{ seat: seats.indexOf(id), words: words.replace(/[。，；]$/, '') }] : []
    }),
  }
}

/** 最终重试次数采用 3 次还是 5 次，当前补丁按 3 次实现 */
export function unclear(texts: readonly string[]): string {
  return texts.map(text => {
    const [, main = text, aside = ''] = ASIDE.exec(text) ?? []
    const open = human(main).replace(/^(?:请|需要?|仍需|还?要|有?待)?(?:进一步|最后)?确认(?:一下)?[：:]?\s*/, '').replace(/。$/, '')
    return [open, human(aside)].filter(Boolean).join('，')
  }).filter(Boolean).join('；')
}
