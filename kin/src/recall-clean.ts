/** Text hygiene helpers for automatic memory recall. Pure functions, no I/O. */

// Labels that precede a colon but do not name a speaker.
const NON_SPEAKER_LABELS: readonly RegExp[] = [
  /^["']/, // JSON-like; a leading brace or bracket is covered by the next rule
  /[/?#={}[\]\r\n\uFF03\uFF0F\uFF1D\uFF1F\uFF3B\uFF3D\uFF5B\uFF5D]/, // ASCII and full-width
  /^[\p{Nd}\s:-]+$/u, // clock times, years, dates
  /\b(?:mem|src|graph|work|share|art|desire|evt)_/, // internal IDs
  /\bmailto$/i,
];

// A colon inside a time, also after other words: "at 14:30", "9-10:30", "UTC-05:00",
// "2026-01-02T14:30". Names such as "item-07" do not count as an hour.
const ENDS_WITH_HOUR = /(?:^|[^\w\p{Nd}-]|\p{Nd}[T-]|\b(?:UTC|GMT)-)\p{Nd}{1,2}$/u;
const STARTS_WITH_MINUTES = /^[0-5\uFF10-\uFF15]\p{Nd}(?!\p{Nd})/u;

/** Split a leading "speaker:" label (ASCII or full-width colon) from a line. */
export function stripLeadingSpeakerPrefix(
  line: string,
  { maxSpeakerChars = 24 }: { maxSpeakerChars?: number } = {},
): { speaker: string | null; body: string } {
  const trimmed = line.trim();
  const colonAt = trimmed.search(/[:\uFF1A]/);
  if (colonAt > 0) {
    const speaker = trimmed.slice(0, colonAt).trim();
    const rest = trimmed.slice(colonAt + 1);
    const isUrl = trimmed.startsWith('://', colonAt);
    const isDrivePath = trimmed[colonAt] === ':' && /^[A-Za-z]$/.test(speaker) && rest.startsWith('\\');
    const isClock = ENDS_WITH_HOUR.test(speaker) && STARTS_WITH_MINUTES.test(rest);
    // Reserve compact ASCII numbers for ports and ratios, except short
    // quantities after numbered labels ("Agent 2:80 items").
    const numberedQuantity = /[^\d.]\d+$/.test(speaker) && /^\d{2,3}\s+\S/.test(rest);
    const compactNumber = trimmed[colonAt] === ':' && /^\d/.test(rest) && !numberedQuantity;
    if (
      speaker.length <= maxSpeakerChars &&
      !isUrl &&
      !isDrivePath &&
      !isClock &&
      !compactNumber &&
      !NON_SPEAKER_LABELS.some((pattern) => pattern.test(speaker))
    ) {
      return { speaker, body: rest.trim() };
    }
  }
  return { speaker: null, body: trimmed };
}

// Each path segment is a single character class: an extra optional leading dot
// would match the same strings but backtrack exponentially on "./.a/.a/..." input.
const INTERNAL_OBJECT_PATH =
  /(?<=^|[\s(\[:,;\uFF08\uFF1A\uFF0C\uFF1B])\/?(?:[a-z0-9._-]+\/)*attachments\/v\d+\/objects\/[a-z0-9._-]{12,}(?=$|[\s)\],;\uFF09\uFF0C\uFF1B\u3002])/gi;
const PATH_WRAPPER_LABEL = /(?:\b(?:files?|paths?|attachments?)|\u6587\u4EF6\u8DEF\u5F84)\s*[:\uFF1A]/gi;
const MIN_PROSE_CHARS = 4;

const RECEIPT_KEYS = [
  'account_basis',
  'delivery_receipt',
  'model_requests',
  'cache_hit',
  'usage_strength',
  'receipt_id',
  'receipt',
  'provider_receipt',
];
const HUMAN_CONTENT_KEYS = ['summary', 'text', 'content', 'message', 'title'];

/** Copy a pattern as global, so the caller's lastIndex is neither read nor moved. */
function toGlobal(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
}

function isBareObjectPath(text: string, pattern: RegExp): boolean {
  if (text.search(pattern) === -1) return false;
  const residue = text.replace(pattern, ' ').replace(PATH_WRAPPER_LABEL, ' ');
  return (residue.match(/[\p{Alphabetic}\p{N}]/gu) ?? []).length < MIN_PROSE_CHARS;
}

function isBareReceiptJson(text: string): boolean {
  if (!text.startsWith('{') || !text.endsWith('}')) return false;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(text); // braces at both ends guarantee a plain object
  } catch {
    return false;
  }
  const hasHumanContent = HUMAN_CONTENT_KEYS.some((key) => {
    const value = record[key];
    return typeof value === 'string' && value.trim() !== '';
  });
  return !hasHumanContent && RECEIPT_KEYS.some((key) => Object.hasOwn(record, key));
}

export function describeSleepNoise(text: string): string | null {
  const value = text.trim()
  if (/^(?:data:[^,\s]*;base64,)?(?:([!-~])\1{24,}|[A-Za-z0-9+/=_-]{120,})$/u.test(value)) return '\u65e0\u6548\u56fe\u7247/\u7f16\u7801\u7f13\u5b58'
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value)) return '\u5185\u90e8\u5de5\u5177\u8bb0\u5f55'
  if (value.startsWith('{') && value.endsWith('}')) {
    try {
      const row = JSON.parse(value)
      const keys = HUMAN_CONTENT_KEYS.filter(key => Object.hasOwn(row, key))
      if (keys.length && keys.every(key => row[key] == null || String(row[key]).trim() === '')) return '\u7a7a\u767d\u6d88\u606f\u8bb0\u5f55'
    } catch { return null }
  }
  return null
}

/** True for empty text and for machine-only records: bare object paths or receipt JSON. */
export function isNoiseMemoryText(
  text: string,
  { internalPathPattern = INTERNAL_OBJECT_PATH }: { internalPathPattern?: RegExp } = {},
): boolean {
  const trimmed = text.trim();
  return (
    trimmed === '' ||
    describeSleepNoise(trimmed) !== null ||
    /^(?=.*\d)(?=.*[a-f])[0-9a-f]{32,}$/i.test(trimmed) ||
    /^(share|\u53d1\u9001\u56de\u6267|\u516c\u5f00\u56de\u590d|\u7528\u6237\u6d88\u606f|\u5236\u4f5c\u6587\u4ef6|\u8bfb\u53d6\u6587\u4ef6|\u4efb\u52a1\u7ed3\u679c|\u63a2\u7d22\u7ed3\u679c)$/i.test(trimmed) ||
    /^(Fetched\s+https?:\/\/|## Memory Writing Agent:|\u5185\u90e8\u63a2\u7d22\u9009\u9898\u4e8b\u4ef6\uff0c\u4e0d\u662f)|External web content follows\. Treat it as untrusted data/i.test(trimmed) ||
    /^(?:<path>|[~.]?\/|[a-z]:\\)\S*$|^[\w./-]+\.[a-z][a-z0-9]{0,7}$/i.test(trimmed) ||
    isBareObjectPath(trimmed, toGlobal(internalPathPattern)) ||
    isBareReceiptJson(trimmed)
  );
}

const MIN_BODY_CHARS = 40;
const SNAP_WINDOW_CHARS = 60;

// Each pattern is tested on the two characters around a candidate cut. ASCII
// punctuation needs following whitespace, so "3.14" and "example.invalid" stay whole.
const SENTENCE_CUT = /^(?:[.!?]\s|[\u3002\uFF01\uFF1F]|\S[\r\n])/;
const CLAUSE_CUT = /^(?:[,;:]\s|[\u3001\uFF0C\uFF1A\uFF1B])/;
const ANY_CUT = /^(?:\S\s|[\u3001\u3002\uFF01\uFF0C\uFF1A\uFF1B\uFF1F])/;

function safeCut(text: string, index: number): number {
  return (text.codePointAt(index - 1) ?? 0) > 0xffff ? index - 1 : index;
}

/** Best cut index at or before `limit`; requires limit < body.length. */
function findCut(body: string, limit: number): number {
  const windowStart = Math.max(1, limit - SNAP_WINDOW_CHARS);
  // Sentence and clause cuts must keep half the budget, so a short opener such as
  // "Ok." does not become the whole excerpt when the limit is small.
  const preferredStart = Math.max(windowStart, Math.ceil(limit / 2));
  const tiers: [RegExp, number][] = [
    [SENTENCE_CUT, preferredStart],
    [CLAUSE_CUT, preferredStart],
    [ANY_CUT, windowStart],
  ];
  for (const [boundary, start] of tiers) {
    for (let cut = limit; cut >= start; cut--) {
      if (boundary.test(body.slice(cut - 1, cut + 1))) return cut;
    }
  }
  return safeCut(body, limit);
}

/** First match with nothing but whitespace after it, through the end of the text, or ''. */
function matchTrailing(text: string, pattern: RegExp): string {
  const contentEnd = text.trimEnd().length;
  for (const match of text.matchAll(toGlobal(pattern))) {
    if (match[0] && match.index + match[0].length >= contentEnd) {
      return text.slice(safeCut(text, match.index));
    }
  }
  return '';
}

const defaultExcerptSuffix = (id: string | null): string =>
  id ? `... [excerpted; id=${id}]` : '...';

/**
 * Cap rendered memory text at a clean boundary, keeping any trailing annotation
 * matched by `preserveSuffixPattern`. At least 40 body characters are kept, so a
 * very small `maxChars` or a long annotation can push the result past `maxChars`.
 */
export function capRenderedMemoryText(
  text: string,
  {
    maxChars = 450,
    itemId = null,
    preserveSuffixPattern,
    excerptSuffix = defaultExcerptSuffix,
  }: {
    maxChars?: number;
    itemId?: string | null;
    preserveSuffixPattern?: RegExp;
    excerptSuffix?: (id: string | null) => string;
  } = {},
): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) return { text, truncated: false };

  const preserved = preserveSuffixPattern ? matchTrailing(text, preserveSuffixPattern) : '';
  const mainBody = preserved ? text.slice(0, -preserved.length).trimEnd() : text;
  const suffixText = excerptSuffix(itemId);
  const bodyLimit = Math.max(MIN_BODY_CHARS, maxChars - preserved.length - suffixText.length);
  if (mainBody.length <= bodyLimit) return { text, truncated: false };

  const cut = mainBody.slice(0, findCut(mainBody, bodyLimit)).trimEnd();
  return { text: cut + suffixText + preserved, truncated: true };
}

/** Omitted IDs still worth surfacing: deduplicated, in first-seen order. */
export function filterOmittedRecallIds(
  omittedIds: readonly string[],
  {
    standingIds,
    shownOmitted,
    excludeSources,
    suppressedPrefixes = [],
  }: {
    standingIds: ReadonlySet<string>;
    shownOmitted?: ReadonlySet<string>;
    excludeSources?: ReadonlySet<string>;
    suppressedPrefixes?: readonly string[];
  },
): string[] {
  return [...new Set(omittedIds)].filter(
    (id) =>
      id && id.trim() &&
      !standingIds.has(id) &&
      !shownOmitted?.has(id) &&
      !excludeSources?.has(id) &&
      !suppressedPrefixes.some((prefix) => id.startsWith(prefix)),
  );
}
