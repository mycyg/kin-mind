/** As many whole clauses as fit, so that nothing has to be cut off with three dots. */
export function firstClauses(text: string, room: number): string {
  if (text.length <= room) return text
  const clauses = text.match(/[^，。；！？]+[，。；！？]?/g) ?? [text]
  let out = ''
  for (const clause of clauses) {
    if (out && out.length + clause.length > room) break
    out += clause
  }
  return out.replace(/[，；]$/, '。')
}
