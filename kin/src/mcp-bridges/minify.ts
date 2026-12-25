/** Lossless whitespace minification for JSON text blocks inside MCP tool results. */

export interface McpContentBlock {
  type?: string
  text?: string
  [key: string]: unknown
}

export interface McpToolResultLike {
  content?: McpContentBlock[]
  [key: string]: unknown
}

/** Rewrites a decimal literal as sign, significant digits and exponent, so equal values give equal strings. */
function canonicalNumber(literal: string): string {
  const [mantissa = '', exponent = '0'] = literal.toLowerCase().split('e')
  const [whole = '', fraction = ''] = mantissa.replace('-', '').split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  const significant = digits.replace(/(?<!0)0+$/, '')
  const scale = significant ? Number(exponent) - fraction.length + digits.length - significant.length : 0
  return `${literal.startsWith('-') ? '-' : ''}${significant}e${scale}`
}

const rawJSON = typeof (JSON as typeof JSON & { rawJSON?: (source: string) => object }).rawJSON === 'function'
  ? (JSON as typeof JSON & { rawJSON(source: string): object }).rawJSON.bind(JSON)
  : undefined

/** Keep the source digits when normal serialization would change the value. */
function preserveNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  const source = context?.source
  if (typeof value !== 'number' || !source) return value
  const printed = String(value)
  if (source === printed || canonicalNumber(printed) === canonicalNumber(source)) return value
  if (!rawJSON) throw new Error('unsafe-number-precision')
  return rawJSON(source)
}

function minifyBlock(block: McpContentBlock): McpContentBlock {
  if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return block
  const { text } = block
  if (!/[\n\r]|[:,]\s/.test(text) || !/^[{[]/.test(text.trimStart())) return block
  try {
    const compact = JSON.stringify(JSON.parse(text, preserveNumber))
    if (compact.length >= text.length) return block
    return { ...block, text: compact }
  } catch {
    return block
  }
}

/** Returns `result` itself when nothing changed, otherwise a shallow copy with minified text blocks. */
export function minifyMcpJsonResult<T>(result: T): T {
  if (typeof result !== 'object' || result === null) return result
  const { content } = result as McpToolResultLike
  if (!Array.isArray(content)) return result
  const minified = content.map(minifyBlock)
  return minified.some((block, index) => block !== content[index]) ? { ...result, content: minified } : result
}
