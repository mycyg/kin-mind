export interface MentionCandidate {
  id: string
  names: readonly string[]
}

const normalize = (value: string) => value.replaceAll('＠', '@').replaceAll('\uFE0F', '').replace(/[A-Z]/g, c => c.toLowerCase())
const emoji = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D]|[0-9#*]\u20E3/gu
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]$/u

/** A longer display name owns the entire mention, even when its prefix is another name. */
export function extractMentions(text: string, candidates: readonly MentionCandidate[]): string[] {
  const input = normalize(text)
  const aliases = candidates.flatMap(({ id, names }) => names.flatMap(name => {
    const full = normalize(name).trim()
    const plain = full.replace(emoji, '').trim().replace(/\s+/g, ' ')
    return [...new Set([full, plain])].filter(Boolean).map(value => ({ id, value }))
  })).sort((a, b) => b.value.length - a.value.length)

  const found = new Set<string>()
  for (const match of input.matchAll(/(?<![\w./+%-])@/g)) {
    const start = match.index! + 1
    for (const { id, value } of aliases) {
      if (!input.startsWith(value, start)) continue
      const rest = input.slice(start + value.length)
      if ([...value].length === 1 && /^[\p{L}\p{M}\p{N}_]/u.test(rest)) continue
      if (!unspaced.test(value) && /\w$/.test(value) && /^\w/.test(rest)) continue
      found.add(id)
      break
    }
  }
  return [...found]
}

export function matchesMention(text: string, candidate: MentionCandidate): boolean {
  return extractMentions(text, [candidate]).includes(candidate.id)
}
