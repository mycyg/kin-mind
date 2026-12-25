/** Work seen for less than this long is still settling: its state changes are not news. */
export const ALERT_STARTUP_MS = 20_000;
/** How long after its last activity a work item may still raise a "blocked" alert. */
export const ALERT_BLOCKED_AFTER_WORK_MS = 120_000;
/** Minimum time between two "done" alerts for the same work item. */
export const ALERT_DONE_COOLDOWN_MS = 60_000;

/** Decides which state changes of a work item or run deserve a notification. */
export class AlertGate {
  /** When each id was first seen. */
  private readonly born = new Map<string, number>();
  /** When each id was last known to be working. */
  private readonly worked = new Map<string, number>();
  /** When each id last raised a "done" alert. */
  private readonly finished = new Map<string, number>();

  /** Register ids as they appear. Ids that are already known keep their first-seen time. */
  seen(ids: Iterable<string>, now: number): void {
    for (const id of ids) {
      if (!this.born.has(id)) this.born.set(id, now);
    }
  }

  /**
   * True when the change should alert. Pass every state change, including those that never
   * alert, because the gate learns from them when an id was last working.
   */
  allow(change: { id: string; from: string; to: string }, now: number): boolean {
    const { id, from, to } = change;
    this.seen([id], now);
    if (from === 'working' || to === 'working') this.worked.set(id, now);

    if (from === to || now - (this.born.get(id) ?? now) < ALERT_STARTUP_MS) return false;

    switch (to) {
      case 'blocked':
      case 'needs_you':
        // Covers a change straight from "working" too, which was recorded just above.
        return now - (this.worked.get(id) ?? -Infinity) <= ALERT_BLOCKED_AFTER_WORK_MS;
      case 'done':
      case 'completed':
        if (now - (this.finished.get(id) ?? -Infinity) < ALERT_DONE_COOLDOWN_MS) return false;
        this.finished.set(id, now);
        return true;
      default:
        return false;
    }
  }
}

/** The headline is near the top, so there is no point in processing more than this. */
const MAX_GIST_INPUT_CHARS = 20_000;

const FILLER_OPENER =
  /^(?:(?:heads[\s-]?up|quick update|fyi)\s*(?:[:：,，.!]|\s[–—-]+\s|[–—])|(?:好的|收到|汇报一下|先说结论)\s*[，,：:。.！!、])\s*/i;

const PUNCTUATION_ONLY = /^[\p{P}\p{Sm}\p{Sk}\s]*$/u;

/**
 * Boil Markdown output down to one plain line for a notification: the first line that says
 * something, without markup, filler or trailing punctuation. Lines that repeat `skipTitle` are
 * dropped. Lead-ins ("Here is what changed:"), lone emoji, code and tables are used only if
 * nothing else is left. Returns '' when there is nothing to say.
 */
export function gist(text: string | null | undefined, skipTitle?: string, maxLen = 180): string {
  const title = comparable(stripMarkdown(skipTitle ?? ''));
  let fallback = '';

  for (const { line, literal } of contentLines((text ?? '').slice(0, MAX_GIST_INPUT_CHARS))) {
    let plain = literal ? line : stripMarkdown(line);
    if (title !== '' && comparable(plain) === title) continue;
    while (FILLER_OPENER.test(plain)) plain = plain.replace(FILLER_OPENER, '').replace(LINE_MARKER, '');

    const headline = trimEnd(plain);
    if (PUNCTUATION_ONLY.test(headline) || (title !== '' && comparable(headline) === title)) continue;
    if (!literal && /[\p{L}\p{N}]/u.test(headline) && !/[:：]$/.test(plain)) return clip(headline, maxLen);
    fallback ||= headline;
  }
  return clip(fallback, maxLen);
}

/** Non-empty lines in order. Code and table lines come last, marked as `literal`. */
function contentLines(text: string): { line: string; literal: boolean }[] {
  const prose: string[] = [];
  const literal: string[] = [];
  let fence: string | undefined;

  for (const raw of text.split(/\r\n|[\r\n\u2028\u2029]/)) {
    const line = raw.trim();
    const marker = /^(?:>\s*)*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence)) fence = undefined;
      else if (line !== '') literal.push(line);
    } else if (marker !== undefined) fence = marker;
    else if (/^\|.*\|$/.test(line)) literal.push(line);
    else if (line !== '') prose.push(line);
  }
  return [
    ...prose.map((line) => ({ line, literal: false })),
    ...literal.map((line) => ({ line, literal: true })),
  ];
}

const RULE = /^(?:[-*_=]\s*){3,}$/;
const LINK_DEFINITION = /^\[[^\]]+\]:\s*\S+/;
const LINE_MARKER = /^(?:#{1,6}(?:\s+|$)|>\s*|[-*+•]\s+(?:\[[ xX]\]\s+)?|\d{1,3}(?:[.)]\s+|、\s*))/;

/** Plain text of a single Markdown line. */
function stripMarkdown(source: string): string {
  let line = source.trim();
  while (LINE_MARKER.test(line) && !RULE.test(line)) line = line.replace(LINE_MARKER, '');
  if (RULE.test(line) || LINK_DEFINITION.test(line)) return '';

  // Park code spans and escaped characters so that their contents are not taken for markup.
  const parked: string[] = [];
  const park = (content: string): string => `\uE000${parked.push(content) - 1}\uE001`;

  line = line
    .replace(/\s#+$/, '')
    .replace(/[\uE000\uE001]/g, '')
    .replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_match, _ticks, code: string) => park(code.trim()))
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, (_match, char: string) => park(char))
    .replace(/!?\[((?:[^[\]]|\[[^[\]]*\])*)\](?:\((?:[^()]|\([^()]*\))*\)|\[[^[\]]*\])/g, '$1')
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, '$1');

  return stripEmphasis(line)
    .replace(/\uE000(\d+)\uE001/g, (_match, index: string) => parked[Number(index)] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Leaves lone asterisks and underscores alone: "2 * 3", "src/*.ts", "snake_case_name". */
function stripEmphasis(text: string): string {
  let before: string;
  do {
    before = text;
    text = text
      .replace(/(\*{2,3})(?=[^\s*/])(.+?)(?<=[^\s*/])\1/g, '$2')
      .replace(/(?<![\w/*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, '$1')
      .replace(/(?<![\w/])(_{1,3})(?=[^\s_])(.+?)(?<=[^\s_])\1(?!\w)/g, '$2')
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1');
  } while (text !== before);
  // Bold text that was opened or closed on another line.
  return text.replace(/^\*{2,3}(?=[^\s*/])|(?<=[^\s*/])\*{2,3}$/g, '');
}

/** Letters and digits only, so that case, punctuation and emoji do not matter. */
function comparable(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Drop trailing punctuation, except question marks: those change what the line says. */
function trimEnd(text: string): string {
  return text.replace(/(?<![\s.。,，;；:：、!！…])[\s.。,，;；:：、!！…]+$/, '');
}

/** Shorten to `maxLen` including the ellipsis, between words and never inside a character. */
function clip(line: string, maxLen: number): string {
  if (line.length <= maxLen) return line;
  if (maxLen < 1) return '';

  let head = '';
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line)) {
    if (head.length + segment.length > maxLen - 1) break;
    head += segment;
  }
  // Back up to the last space if a word was cut, unless that would lose most of the line.
  if (/^[\p{L}\p{N}]/u.test(line.slice(head.length))) {
    const wordStart = /(?<=\s)[^\s\p{Script=Han}]+$/u.exec(head)?.index ?? 0;
    if (wordStart > maxLen / 2) head = head.slice(0, wordStart);
  }
  return `${trimEnd(head)}…`;
}
