/** Text-only marker handling shared by the browser and the archive store. */
export const ARCHIVES_TAG = 'compaction_archives';

export const ARCHIVE_BLOCK = `<${ARCHIVES_TAG}>(?:(?!<${ARCHIVES_TAG}>)[\\s\\S])*?</${ARCHIVES_TAG}>`;

/**
 * Removes matches of the regex source `marker`, closing the gap a marker on its own line leaves.
 * Markers wrapped in backticks are someone writing about the marker, and stay.
 */
export function removeMarkers(text: string, marker: string): string {
  const newlines = '(?:\\r?\\n)';
  const unquoted = `(?:(?<!\`)(?:${marker})|(?:${marker})(?!\`))`;
  const pattern = new RegExp(`(?:(?<!\\n)${newlines}+|)(?:${unquoted}${newlines}*)+`, 'g');
  const separator = new RegExp(unquoted);
  return text.replace(pattern, (match: string, at: number) => {
    if (at === 0) return '';
    const gaps = match.split(separator);
    if (at + match.length === text.length) return gaps.at(-1)!;
    return gaps.reduce((a, b) => a.length > b.length ? a : b);
  });
}

export function stripArchivePointerBlock(text: string): string {
  return removeMarkers(text, ARCHIVE_BLOCK);
}

/** Allows one level of nested brackets inside the notice. */
const DETAILS = String.raw`(?:[^\[\]\n]|\[[^\[\]\n]*\])*`;
const TRUNCATED_NOTICE = String.raw`\[TRUNCATED for storage:${DETAILS}\]`;
const COMPACTED_MARKER = String.raw`\.\.\.\[compacted \d[\d,]* chars\b${DETAILS}\]\.\.\.`;

export function stripInternalMarkers(text: string): string {
  if (!text.includes('<compaction_archives>') && !text.includes('[TRUNCATED for storage:') && !text.includes('...[compacted ')) return text;
  return removeMarkers(stripArchivePointerBlock(text), `${TRUNCATED_NOTICE}|${COMPACTED_MARKER}`);
}
