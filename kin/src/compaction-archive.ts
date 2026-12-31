/** On-disk archive of the full messages a compaction replaced, plus the pointer block that cites it. */

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { ARCHIVES_TAG, ARCHIVE_BLOCK } from './compaction-text.js';
export { ARCHIVES_TAG, removeMarkers, stripArchivePointerBlock } from './compaction-text.js';

const DEFAULT_MAX_FILE_BYTES = 32 * 1024 ** 2;
const DEFAULT_MAX_STORE_BYTES = 1024 ** 3;
const DEFAULT_READ_LIMIT = 200;
const MAX_INLINE_CHARS = 200;
const MAX_BINARY_CHARS = 4000;

export interface CompactionArchiveRef {
  path: string;
  compactionId: string;
  messageCount: number;
}

export interface ArchiveMessageInput {
  id?: string;
  role: string;
  text?: string;
  toolName?: string;
  toolArgs?: unknown;
  toolResult?: unknown;
  isError?: boolean;
  timestamp?: string;
}

interface ArchiveInput {
  sessionId: string;
  compactionId: string;
  messages: readonly ArchiveMessageInput[];
  sourceIds?: readonly string[];
}

interface IndexEntry {
  sessionId: string;
  compactionId: string;
  sourceIds: string[];
  bytes: number;
  createdAt: number;
}

// ---------------------------------------------------------------------------------------------
// Rendering

/** An unbroken base64/base64url run (with its data-URL prefix), or one wrapped at 60-76 columns. */
const BASE64_RUN =
  /(?:data:[^\s,"']{0,200},|(?<![\w+/-]))(?:(?:[A-Za-z0-9+/]{60,76}\r?\n){50,}[A-Za-z0-9+/]*|[\w+/-]{3900,})={0,2}/g;
const CONTROL_CHARS = /[\x00-\x08\x0e-\x1a\x1c-\x1f\x7f\ufffd]/g;

function omitBinary(text: string): string {
  if (text.length <= MAX_BINARY_CHARS) return text;
  const marker = (chars: number) => `[binary omitted: ${chars} chars]`;
  const controls = text.slice(0, MAX_BINARY_CHARS).match(CONTROL_CHARS)?.length ?? 0;
  if (controls > MAX_BINARY_CHARS / 10) return marker(text.length);
  return text.replace(BASE64_RUN, (run) => {
    const isDigestList = /^[\da-f\s]+$/i.test(run) && run.includes('\n');
    return run.length > MAX_BINARY_CHARS && !isDigestList ? marker(run.length) : run;
  });
}

/** Raw text in a code fence longer than any backtick run it contains. */
function fence(text: string, language = 'text'): string {
  let width = 3;
  for (const [run] of text.matchAll(/`{3,}/g)) width = Math.max(width, run.length + 1);
  const ticks = '`'.repeat(width);
  return `${ticks}${language}\n${text}\n${ticks}`;
}

/** Values JSON would mangle or drop, converted to something it can represent. */
function toSerializable(value: unknown): unknown {
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Error) return value.stack ?? String(value);
  if (value instanceof Map || value instanceof Set) return [...value];
  return value;
}

/**
 * Pretty JSON whose long strings, and strings JSON would have to escape, are hoisted into raw
 * blocks below it, so the archive can be grepped for the exact original text.
 */
function renderValue(value: unknown): string {
  if (typeof value === 'string') return fence(omitBinary(value));
  const blocks: string[] = [];
  const ancestors: unknown[] = [];
  const json = JSON.stringify(
    toSerializable(value),
    function (this: Record<string, unknown>, key: string, raw: unknown) {
      const held = this[key];
      if (ArrayBuffer.isView(held)) return `[binary omitted: ${held.byteLength} bytes]`;
      const field = toSerializable(raw);
      if (typeof field === 'object' && field !== null) {
        while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
        if (ancestors.includes(field)) return '[circular]';
        ancestors.push(field);
      }
      if (typeof field !== 'string') return field;
      const text = omitBinary(field);
      if (text.length <= MAX_INLINE_CHARS && JSON.stringify(text).length === text.length + 2) return text;
      blocks.push(`[${blocks.length + 1}] ${key}:\n${fence(text)}`);
      return `[see block ${blocks.length}]`;
    },
    2,
  );
  return [fence(json ?? String(value), 'json'), ...blocks].join('\n\n');
}

function* renderArchive({ sessionId, compactionId, messages }: ArchiveInput): Generator<string> {
  yield `# Compaction archive ${compactionId}\n\nSession ${sessionId}, ${messages.length} messages\n`;
  for (const [i, message] of messages.entries()) {
    const { id, role, text, toolName, toolArgs, toolResult, isError, timestamp } = message;
    const title = [role, toolName, id && `id=${id}`, timestamp, isError && 'ERROR'].filter(Boolean).join(' · ');
    const parts = [`\n## [${i + 1}] ${title}`];
    if (text) parts.push(omitBinary(text));
    if (toolArgs !== undefined) parts.push('### Arguments', renderValue(toolArgs));
    if (toolResult !== undefined) parts.push('### Result', renderValue(toolResult));
    yield `${parts.join('\n\n')}\n`;
  }
}

/** Joins `parts` until `maxBytes` is reached, then cuts on a character boundary and says so. */
function encodeCapped(parts: Iterable<string>, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let size = 0;
  for (const part of parts) {
    const chunk = Buffer.from(part);
    chunks.push(chunk);
    size += chunk.length;
    if (size <= maxBytes) continue;
    const notice = Buffer.from(`\n[TRUNCATED for storage: archive reached its ${maxBytes}-byte cap]\n`);
    const full = Buffer.concat(chunks);
    let end = Math.max(0, maxBytes - notice.length);
    while (end > 0 && (full[end] & 0xc0) === 0x80) end--;
    return Buffer.concat([full.subarray(0, end), notice]).subarray(0, maxBytes);
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------------------------
// Store

/** Filesystem-safe name; ids that had to change get a digest so distinct ids never share a file. */
function safeName(id: string): string {
  const safe = id.replace(/[^\w-]+/g, '_').slice(0, 100);
  return safe && safe === id ? id : `${safe}-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function writeAtomic(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode: 0o600, flush: true });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Single-writer store: one process owns `rootDir`. The index is always written before an archive
 * appears and after one is removed, so a crash can leave a dangling index entry but never an
 * archive that `purgeBySources` cannot find.
 */
export class CompactionArchiveStore {
  readonly #root: string;
  readonly #indexPath: string;
  readonly #maxFileBytes: number;
  readonly #maxStoreBytes: number;

  constructor(rootDir: string, opts: { maxFileBytes?: number; maxStoreBytes?: number } = {}) {
    this.#root = resolve(rootDir);
    this.#indexPath = join(this.#root, 'index.json');
    this.#maxStoreBytes = opts.maxStoreBytes ?? DEFAULT_MAX_STORE_BYTES;
    this.#maxFileBytes = Math.min(opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES, this.#maxStoreBytes);
  }

  writeArchive(input: ArchiveInput): CompactionArchiveRef {
    const { sessionId, compactionId, messages, sourceIds = [] } = input;
    const path = this.#pathOf(input);
    const data = encodeCapped(renderArchive(input), this.#maxFileBytes);
    // Message ids always count as sources: erasing a message must reach every copy of it.
    const messageIds = messages.flatMap(({ id }) => (id ? [id] : []));
    const index = this.#readIndex();
    index.delete(path);
    this.#prune(index, this.#maxStoreBytes - data.length);
    index.set(path, {
      sessionId,
      compactionId,
      sourceIds: [...new Set([...sourceIds, ...messageIds])],
      bytes: data.length,
      createdAt: Date.now(),
    });
    this.#writeIndex(index);
    writeAtomic(path, data);
    return { path, compactionId, messageCount: messages.length };
  }

  /** `grep` filters lines first; `offset`/`limit` then page through whatever is left. */
  readArchive(input: { path: string; grep?: string; offset?: number; limit?: number }, onSources?: (ids: string[]) => void): {
    path: string;
    totalLines: number;
    lines: string[];
    truncated: boolean;
  } {
    const path = resolve(this.#root, input.path);
    if (!isInside(this.#root, path) || !isInside(realpathSync(this.#root), realpathSync(path))) {
      throw new Error(`Archive path is outside the archive store: ${input.path}`);
    }
    // Index order records recency across restarts without changing creation timestamps.
    const index = this.#readIndex();
    const entry = index.get(path);
    if (!entry) throw new Error('Unknown compaction archive');
    const all = readFileSync(path, 'utf8').replace(/\n$/, '').split(/\r?\n/);
    onSources?.(entry.sourceIds);
    if ([...index.keys()].at(-1) !== path) {
      index.delete(path);
      index.set(path, entry);
      this.#writeIndex(index);
    }
    const matching = input.grep ? all.filter(lineMatcher(input.grep)) : all;
    const start = Math.max(0, input.offset ?? 0);
    const end = start + Math.max(0, input.limit ?? DEFAULT_READ_LIMIT);
    return { path, totalLines: all.length, lines: matching.slice(start, end), truncated: end < matching.length };
  }

  purgeBySources(erasedIds: Iterable<string>): { removedPaths: string[]; remaining: number } {
    const erased = new Set(erasedIds);
    const index = this.#readIndex();
    const doomed = [...index].filter(([, entry]) => entry.sourceIds.some((id) => erased.has(id)));
    this.#remove(index, doomed);
    if (doomed.length) this.#writeIndex(index);
    return { removedPaths: doomed.map(([path]) => path), remaining: index.size };
  }

  purgeBySessions(sessionIds: Iterable<string>): { removedPaths: string[]; remaining: number } {
    const gone = new Set(sessionIds);
    const index = this.#readIndex();
    const doomed = [...index].filter(([, entry]) => gone.has(entry.sessionId));
    this.#remove(index, doomed);
    if (doomed.length) this.#writeIndex(index);
    return { removedPaths: doomed.map(([path]) => path), remaining: index.size };
  }

  #pathOf({ sessionId, compactionId }: Pick<IndexEntry, 'sessionId' | 'compactionId'>): string {
    return join(this.#root, safeName(sessionId), `${safeName(compactionId)}.md`);
  }

  /** Drops least recently used archives until the rest fit in `budget` bytes. */
  #prune(index: Map<string, IndexEntry>, budget: number): void {
    let total = 0;
    for (const { bytes } of index.values()) total += bytes;
    const doomed: [string, IndexEntry][] = [];
    for (const pair of index) {
      if (total <= budget) break;
      total -= pair[1].bytes;
      doomed.push(pair);
    }
    this.#remove(index, doomed);
  }

  #remove(index: Map<string, IndexEntry>, doomed: readonly [string, IndexEntry][]): void {
    for (const [key, entry] of doomed) {
      // Derived from the ids, not the index key, so a tampered index cannot aim outside the root.
      const file = this.#pathOf(entry);
      const dir = dirname(file);
      if (existsSync(dir)) {
        // The prefix also catches temp files a crash left behind.
        const base = basename(file);
        for (const name of readdirSync(dir)) {
          if (name === base || (name.startsWith(`${base}.`) && name.endsWith('.tmp'))) rmSync(join(dir, name));
        }
        if (!readdirSync(dir).length) rmdirSync(dir);
      }
      index.delete(key);
    }
  }

  /** A corrupt index throws: treating it as empty would report erased data that is still on disk. */
  #readIndex(): Map<string, IndexEntry> {
    if (!existsSync(this.#indexPath)) return new Map();
    return new Map(Object.entries(JSON.parse(readFileSync(this.#indexPath, 'utf8')) as Record<string, IndexEntry>));
  }

  #writeIndex(index: Map<string, IndexEntry>): void {
    writeAtomic(this.#indexPath, `${JSON.stringify(Object.fromEntries(index), null, 2)}\n`);
  }
}

/** Matches a line containing `pattern` literally or, when it is a valid regex, matching it. */
function lineMatcher(pattern: string): (line: string) => boolean {
  const literal = pattern.toLowerCase();
  let regex: RegExp | undefined;
  try {
    regex = new RegExp(pattern, 'i');
  } catch {
    // Not a valid regex: literal search only.
  }
  return (line) => line.toLowerCase().includes(literal) || (regex?.test(line) ?? false);
}

// ---------------------------------------------------------------------------------------------
// Pointer block

/** One JSON object per line; `<` is escaped so no path can close the block early. */
export function formatArchivePointerBlock(refs: readonly CompactionArchiveRef[]): string {
  if (!refs.length) return '';
  const lines = refs.map(({ path, compactionId, messageCount }) =>
    JSON.stringify({ path, compactionId, messageCount }).replaceAll('<', '\\u003c'),
  );
  return [
    `<${ARCHIVES_TAG}>`,
    'Full text of the compacted messages. Read or grep these archives for any detail missing above.',
    ...lines,
    `</${ARCHIVES_TAG}>`,
  ].join('\n');
}

function parseRef(line: string): CompactionArchiveRef[] {
  try {
    const { path, compactionId, messageCount } = JSON.parse(line) as CompactionArchiveRef;
    const valid = typeof path === 'string' && typeof compactionId === 'string' && Number.isInteger(messageCount);
    return valid ? [{ path, compactionId, messageCount }] : [];
  } catch {
    return [];
  }
}

export function parseArchivePointerBlock(text: string): CompactionArchiveRef[] {
  const blocks = text.match(new RegExp(ARCHIVE_BLOCK, 'g')) ?? [];
  return mergeArchiveRefs(blocks.flatMap((block) => block.split('\n').flatMap(parseRef)), null);
}

/** Unique by path, oldest first; a repeated path keeps its newest ref. */
export function mergeArchiveRefs(
  prior: readonly CompactionArchiveRef[],
  added: CompactionArchiveRef | null,
): CompactionArchiveRef[] {
  const byPath = new Map<string, CompactionArchiveRef>();
  for (const ref of added ? [...prior, added] : prior) {
    byPath.delete(ref.path);
    byPath.set(ref.path, ref);
  }
  return [...byPath.values()];
}
