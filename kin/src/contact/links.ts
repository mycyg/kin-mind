/**
 * Pure URL sanitization, proxy unwrapping, and relevance ranking for verified public web URLs
 * extracted from Kin's self-explorations. Zero Node builtins so browser-bundled callers of
 * `render.ts` stay platform-agnostic.
 */

const MAX_UNWRAP_DEPTH = 4
const MAX_URL_LENGTH = 2048
const ERASED_MARKER = '[已删除]'
const JINA_PREFIX_RE = /^https?:\/\/r\.jina\.ai\/(https?:\/\/.+)$/i
const JINA_ENCODED_PREFIX_RE = /^https?:\/\/r\.jina\.ai\/(https?%3a%2f%2f.+)$/i
const JINA_TEXT_RE = /https?:\/\/r\.jina\.ai\/https?:\/\/[^\s<>[\]{}"'`\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F]+/gi
const YOUTUBE_OEMBED_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'])
const ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|json|map|xml)$/i
const TRAILING_PUNCT_RE = /[.,;:'"<>!?。，、；：！？）》】」』”’]$/
const MATCHING_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const RAW_WS_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f]/

export interface ShareableLinkCandidate {
  url: string
  title?: string
  topic?: string
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = IPV4_RE.exec(host)
  if (!match) return null
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as [number, number, number, number]
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null
}

function isNonPublicIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 shared/CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255 broadcast
  return false
}

function parseIpv6(addr: string): number[] | null {
  if (!addr || addr.includes('%')) return null
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const expandSide = (part: string): number[] | null => {
    if (!part) return []
    const tokens = part.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (i === tokens.length - 1 && token.includes('.')) {
        const ipv4 = parseIpv4(token)
        if (!ipv4) return null
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      } else {
        if (!HEX_GROUP_RE.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0]!)
  const right = halves.length === 2 ? expandSide(halves[1]!) : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isNonPublicIpv6(g: number[]): boolean {
  const leadingZeros = (count: number) => g.slice(0, count).every((v) => v === 0)
  if (leadingZeros(8)) return true // :: unspecified
  if (leadingZeros(7) && g[7] === 1) return true // ::1 loopback
  if (leadingZeros(5) && g[5] === 0xffff) {
    // ::ffff:0:0/96 IPv4-mapped
    return isNonPublicIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff])
  }
  if (leadingZeros(4) && g[4] === 0xffff && g[5] === 0) {
    // ::ffff:0:0:0/96 IPv4-translated
    return isNonPublicIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff])
  }
  if (leadingZeros(6)) return true // ::/96 IPv4-compatible
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true // 64:ff9b:: NAT64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true // 0100::/64 discard
  if (g[0] === 0x2001 && g[1] === 0) return true // 2001::/32 Teredo
  if (g[0] === 0x2001 && g[1] === 2 && g[2] === 0) return true // 2001:2::/48 benchmarking
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // 2001:db8::/32 documentation
  if (g[0] === 0x2002) return true // 2002::/16 6to4
  if ((g[0]! & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
  if ((g[0]! & 0xff00) === 0xff00) return true // ff00::/8 multicast
  return false
}

function isPublicHost(host: string): boolean {
  if (!host) return false
  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseIpv6(host.slice(1, -1))
    return groups !== null && !isNonPublicIpv6(groups)
  }
  if (host.includes(':')) return false
  const ipv4 = parseIpv4(host)
  if (ipv4) return !isNonPublicIpv4(ipv4)
  if (!host.includes('.') || host.includes('..')) return false
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
    || host.endsWith('.localdomain')
  ) {
    return false
  }
  return true
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (chunk) => {
      try {
        return decodeURIComponent(chunk)
      } catch {
        return chunk
      }
    })
  }
}

function hasForbiddenEncodedContent(text: string): boolean {
  const once = safeDecode(text)
  if (once.includes(ERASED_MARKER) || CONTROL_CHAR_RE.test(once)) return true
  if (once !== text) {
    const twice = safeDecode(once)
    if (twice.includes(ERASED_MARKER) || CONTROL_CHAR_RE.test(twice)) return true
  }
  return false
}

function stripTrailingUrlPunctuation(raw: string): { core: string; trailing: string } {
  let core = raw
  let trailing = ''
  while (core.length > 0) {
    const last = core[core.length - 1]!
    if (TRAILING_PUNCT_RE.test(last)) {
      core = core.slice(0, -1)
      trailing = last + trailing
      continue
    }
    const open = MATCHING_OPEN[last]
    if (open) {
      let opens = 0
      let closes = 0
      for (const ch of core) {
        if (ch === open) opens++
        else if (ch === last) closes++
      }
      if (closes > opens) {
        core = core.slice(0, -1)
        trailing = last + trailing
        continue
      }
    }
    break
  }
  return { core, trailing }
}

/**
 * Unwrap Jina reader proxies and YouTube oEmbed wrappers, then validate that the target is a
 * public human-readable `http://` or `https://` URL without credentials, local/private hosts,
 * or raw asset endpoints.
 */
export function cleanShareableUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null
  let current = raw.trim()
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    current = stripTrailingUrlPunctuation(current.trim()).core
    if (
      !current
      || current.length > MAX_URL_LENGTH
      || RAW_WS_OR_CONTROL_RE.test(current)
      || current.includes(ERASED_MARKER)
      || hasForbiddenEncodedContent(current)
    ) {
      return null
    }
    if (!/^https?:\/\//i.test(current)) return null
    if (/^https?:\/\/[^/?#]*@/.test(current)) return null
    const jinaMatch = JINA_PREFIX_RE.exec(current)
    if (jinaMatch) {
      current = jinaMatch[1]!.trim()
      continue
    }
    const jinaEncoded = JINA_ENCODED_PREFIX_RE.exec(current)
    if (jinaEncoded) {
      try {
        current = decodeURIComponent(jinaEncoded[1]!).trim()
      } catch {
        return null
      }
      continue
    }
    let parsed: URL
    try {
      parsed = new URL(current)
    } catch {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    if (!host) return null
    if (host === 'r.jina.ai') {
      const inner = (parsed.pathname.slice(1) + parsed.search + parsed.hash).trim()
      if (/^https?:\/\//i.test(inner)) {
        current = inner
        continue
      }
      return null
    }
    const rawPath = parsed.pathname.replace(/\/+$/, '').toLowerCase()
    const decodedPath = safeDecode(parsed.pathname).replace(/\/+$/, '').toLowerCase()
    if (YOUTUBE_OEMBED_HOSTS.has(host) && (rawPath === '/oembed' || decodedPath === '/oembed')) {
      const target = parsed.searchParams.get('url')?.trim()
      if (!target) return null
      current = target
      continue
    }
    if (
      rawPath === '/oembed'
      || rawPath.endsWith('/oembed')
      || decodedPath === '/oembed'
      || decodedPath.endsWith('/oembed')
    ) {
      return null
    }
    if (ASSET_EXT_RE.test(rawPath) || ASSET_EXT_RE.test(decodedPath)) return null
    if (!isPublicHost(host)) return null
    const href = parsed.href
    if (href.length > MAX_URL_LENGTH || href.includes(ERASED_MARKER) || hasForbiddenEncodedContent(href)) return null
    return href
  }
  return null
}

/**
 * Safety net for outgoing message text: unwraps `r.jina.ai` proxy URLs to their cleaned original
 * URL while preserving surrounding CJK and ASCII punctuation cleanly.
 */
export function unwrapProxyUrlsInText(text: string): string {
  if (!text || !/r\.jina\.ai/i.test(text)) return text
  return text.replace(JINA_TEXT_RE, (match) => {
    const { core, trailing } = stripTrailingUrlPunctuation(match)
    const cleaned = cleanShareableUrl(core)
    return cleaned ? cleaned + trailing : match
  })
}

function tokensOf(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const word of lower.match(/[a-z0-9]{2,}/g) ?? []) tokens.add(word)
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) {
      tokens.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
    }
  }
  return tokens
}

/**
 * Clean, deduplicate by normalized URL, and rank candidate links by lexical overlap with
 * `queryText` (preserving original order on ties), capped at `maxCount`.
 */
export function rankShareableLinks<T extends ShareableLinkCandidate>(
  links: readonly T[],
  queryText: string,
  maxCount = 8,
): Array<T & { url: string; title: string }> {
  if (maxCount <= 0 || !links.length) return []
  const queryTokens = tokensOf(queryText)
  const seen = new Set<string>()
  const deduped: Array<{ item: T & { url: string; title: string }; score: number; index: number }> = []
  for (let i = 0; i < links.length; i++) {
    const raw = links[i]!
    const cleaned = cleanShareableUrl(raw.url)
    if (!cleaned || seen.has(cleaned)) continue
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : ''
    if (rawTitle.includes(ERASED_MARKER)) continue
    const title = rawTitle || new URL(cleaned).hostname
    seen.add(cleaned)
    let score = 0
    if (queryTokens.size > 0) {
      const labelTokens = tokensOf(`${title} ${typeof raw.topic === 'string' ? raw.topic : ''}`)
      const urlTokens = tokensOf(cleaned)
      for (const token of queryTokens) {
        if (labelTokens.has(token)) score += 2
        else if (urlTokens.has(token)) score += 1
      }
    }
    deduped.push({ item: { ...raw, url: cleaned, title }, score, index: deduped.length })
  }
  deduped.sort((a, b) => (b.score - a.score) || (a.index - b.index))
  return deduped.slice(0, maxCount).map((entry) => entry.item)
}
