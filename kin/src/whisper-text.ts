/** A reply may begin after prose, and its first key need not be private_note.
 * Never publish a candidate before we know whether it contains a private note. */
export function whisperDeltas() {
  let pending = ''
  return (text: string, end = false): string => {
    pending += text
    const start = pending.search(/\{(?=\s*(?:"|$))|```|`{1,2}$/)
    const visible = start < 0 ? pending : pending.slice(0, start)
    pending = pending.slice(visible.length)
    if (end && pending) {
      const tail = publicText(pending)
      pending = ''
      return visible + tail
    }
    return visible
  }
}

function publicText(raw: string): string {
  const start = raw.indexOf('{')
  if (start < 0) return '```json'.startsWith(raw.trimEnd().toLowerCase()) ? '' : raw
  const stop = raw.lastIndexOf('}') + 1
  let reply: Record<string, unknown>
  try {
    reply = JSON.parse(raw.slice(start, stop))
  } catch {
    // A stream can end even before the first key is complete.
    if (stop <= start && /^\{\s*(?:"|$)/.test(raw.slice(start))) return ''
    return /"private_note|"bubbles"\s*:|"action"\s*:\s*"(?:send|silent)/.test(raw) ? '' : raw
  }
  if (!('private_note' in reply) && !('action' in reply && 'bubbles' in reply)) {
    // A second, incomplete object can follow a complete JSON example.
    return /"private_note"\s*:/.test(raw) ? '' : raw
  }
  if (reply.action === 'silent' || !Array.isArray(reply.bubbles)) return ''
  return reply.bubbles.map(item => typeof item === 'string' ? item.trim()
    : typeof item?.text === 'string' ? item.text.trim() : '').filter(Boolean).join('\n\n')
}
