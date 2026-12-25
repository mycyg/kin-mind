/** Keeps storage and compaction bookkeeping out of what users see and what receipts claim. */

import { stripVTControlCharacters } from 'node:util';
export { stripInternalMarkers } from './compaction-text.js';

function normalize(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n/g, '\n');
}

/**
 * Corrects a tool receipt whose text was altered before storage: `*Complete` flags become false and
 * `*Truncated` flags true. Only existing booleans change; line-ending and ANSI cleanup do not count.
 */
export function reconcileTruncatedReceipt<T extends Record<string, unknown>>(
  obj: T,
  originalText: string,
  cleanedText: string,
): T {
  if (normalize(originalText) === normalize(cleanedText)) return obj;
  const corrected = Object.entries(obj).flatMap(([key, value]) => {
    if (typeof value !== 'boolean') return [];
    if (/^complete$|Complete$/.test(key)) return [[key, false]];
    if (/^truncated$|Truncated$/.test(key)) return [[key, true]];
    return [];
  });
  return { ...obj, ...Object.fromEntries(corrected) };
}
