/** Technical handles (paths, URLs, hashes, ids) that a compaction summary must not lose. */

export const MAX_IDENTIFIERS = 200;

const MAX_LINE = 160;
const MAX_HANDLE = 200;

const COMMIT_HASH = /^(?=.*\d)[0-9a-f]{7,40}$/i;
const THREE_DIGITS = /\d\D*\d\D*\d/;
const COMPOUND_NAME = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$/;
const PROSE_SLASH = /^(?:and\/or|either\/or|yes\/no|on\/off|true\/false|n\/a|i\/o|w\/o)$/i;
const WORD = /[\p{L}\p{N}]/u;

const CODE_SPAN = /(?<!`)(`+)([^`\n]+)\1/g;
const BARE_URL = /https?:\/\/(?:\[[\da-f:.]+\]|[\p{L}\p{N}])[^\s<>"'`[\]{}|\\^（），。；：！？、】》」』…]*/giu;
// Keep Chinese path segments without absorbing prose around an ASCII path.
const BARE_TOKEN = /(?:(?<!\p{Script=Han})\p{Script=Han}+(?=\/)|\/\p{Script=Han}+|[\w@#~./:+\\-])+/gu;
const CHECKLIST_ITEM = /^- `([^`]+)` — (.*)$/;
const CLOSING_TAG = /<\/[\w-]+>/g;
/** Bare counts, ratios, decimals and clock times change every round; they are not ids. */
const QUANTITY = /^(?:\d{1,3}|\d+[.:/]\d+)$/;
const BARE_PROSE = /^(?:follow-up|(?:re|double)-check|re-run|in-progress|to-do)$/i;
/** ASCII token fragment left dangling where a line was cut at MAX_LINE. */
const CUT_TOKEN = /[`\w@#~./:+\\?=&%-]*$/;

export interface ExtractedIdentifier {
  value: string;
  line: string;
}

/** First `max` code points of `text`; never splits a surrogate pair. */
export function clip(text: string, max: number): string {
  return Array.from(text.slice(0, max * 2)).slice(0, max).join('');
}

export function looksLikeHandle(value: string): boolean {
  if (value.length < 2 || value.length > MAX_HANDLE || /\s/.test(value) || !WORD.test(value)) return false;
  const isLocator = /[/:]/.test(value.replace(/:+$/, '')) && !PROSE_SLASH.test(value);
  return isLocator || COMMIT_HASH.test(value) || THREE_DIGITS.test(value) || COMPOUND_NAME.test(value);
}

/** Drops sentence punctuation and any unbalanced closing parenthesis (Markdown links). */
function trimUrl(raw: string): string {
  const url = raw.replace(/[.,;:!?*]+$/, '');
  const unbalanced = url.endsWith(')') && url.split(')').length > url.split('(').length;
  return unbalanced ? trimUrl(url.slice(0, -1)) : url;
}

function handlesInLine(line: string): string[] {
  const found: { at: number; value: string }[] = [];
  const rest = line.replace(CODE_SPAN, (span: string, _ticks: string, body: string, at: number) => {
    const value = body.trim();
    if (!looksLikeHandle(value)) return span;
    found.push({ at, value });
    return ' '.repeat(span.length);
  });
  for (const match of rest.matchAll(BARE_URL)) {
    const value = trimUrl(match[0]);
    if (looksLikeHandle(value)) found.push({ at: match.index, value });
  }
  return found.sort((a, b) => a.at - b.at).map(({ value }) => value);
}

/** Handles in order of their latest mention, oldest first, keeping only the latest `max`. */
export function extractIdentifiers(text: string, max = MAX_IDENTIFIERS): ExtractedIdentifier[] {
  const latest = new Map<string, string>();
  const lines = text.split('\n');
  let inChecklist = false;
  for (let i = lines.length - 1; i >= 0 && latest.size < max; i--) {
    const line = lines[i].trim();
    if (line === '</identifiers>') inChecklist = true;
    if (line === '<identifiers>') inChecklist = false;
    // The context is a quotation, not a fresh mention of every handle in it.
    const item = inChecklist && CHECKLIST_ITEM.exec(line);
    const values = item && looksLikeHandle(item[1]) ? [item[1]] : handlesInLine(line).reverse();
    for (const value of values) {
      if (latest.size < max && !latest.has(value)) latest.set(value, clip(item ? item[2] : line, MAX_LINE));
    }
  }
  return Array.from(latest, ([value, line]) => ({ value, line })).reverse();
}

export function checklistEntry({ value, line }: ExtractedIdentifier): string {
  const context = Array.from(line).length >= MAX_LINE ? line.replace(CUT_TOKEN, '…') : line;
  const prefix = `- \`${value}\` — `;
  return context.startsWith(prefix) ? context : prefix + context;
}

export function identifierChecklist(transcript: string, max = MAX_IDENTIFIERS): string {
  const entries = extractIdentifiers(transcript, max).map(checklistEntry);
  return entries.length ? `\n\n<identifiers>\n${entries.join('\n')}\n</identifiers>` : '';
}

function isBareId(token: string): boolean {
  if (QUANTITY.test(token) || BARE_PROSE.test(token)) return false;
  return looksLikeHandle(token) || /^#?\w*\d\w*$/.test(token);
}

function bareAtoms(text: string): string[] {
  const urls: string[] = [];
  const rest = text.replace(BARE_URL, (match) => {
    urls.push(trimUrl(match));
    return ' ';
  });
  const tokens = rest.replace(CLOSING_TAG, ' ').match(BARE_TOKEN) ?? [];
  return [...urls, ...tokens.map((token) => token.replace(/^[:+\\-]+|[.:+\\#@~-]+$/g, '')).filter(isBareId)];
}

/**
 * Atomic handles of one line, used to decide whether two differently worded lines carry the same
 * facts. A multi-word code span (a command) yields the handles inside it, or itself if it has none.
 */
export function extractIdentifierAtoms(line: string): string[] {
  const spans: string[] = [];
  const rest = line.replace(CODE_SPAN, (_span: string, _ticks: string, body: string) => {
    const span = body.trim();
    const inner = /\s/.test(span) ? bareAtoms(span) : [];
    if (inner.length) spans.push(...inner);
    else if (span.length >= 2 && WORD.test(span)) spans.push(span);
    return ' ';
  });
  return [...new Set([...spans, ...bareAtoms(rest)])];
}
