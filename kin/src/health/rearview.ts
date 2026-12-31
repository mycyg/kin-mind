/**
 * Rearview: a local ledger of which subsystems an execution passed through and
 * how honestly it can claim to have succeeded.
 *
 * Nothing outside the closed waypoint vocabulary is ever stored. Session and
 * work ids live in a separate `local` object that no public export reads.
 */
import type { TokenUsage } from '@deepseek-ai/dsh-llm';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const WAYPOINTS = [
  'turn',
  'recall',
  'tool',
  'mcp',
  'skill',
  'model',
  'compaction',
  'heartbeat',
  'appraisal',
  'proactive',
  'delivery',
  'swarm',
  'specialist',
  'gate',
  'checkpoint',
  'archive',
  'health',
] as const;

export type Waypoint = (typeof WAYPOINTS)[number];
export type Receipt = 'ok' | 'unknown' | 'fail';
export type ReceiptMark = '✓' | '?' | '!';

/** Correlation ids that must never leave this machine. */
export interface RearviewLocal {
  sessionId?: string;
  workId?: string;
}

export interface RearviewEntry {
  /** When the chain started, UTC, minute precision: `YYYY-MM-DDTHH:MMZ`. */
  at: string;
  /** `rv_` + 8 hex characters, random. */
  id: string;
  /** For example `turn>recall>tool!>model`. */
  chain: string;
  receipt: ReceiptMark;
  /** Local-only; `{}` when there is nothing to correlate. */
  local: RearviewLocal;
  tokenUsage?: TokenUsage;
}

export interface RearviewStats {
  total: number;
  ok: number;
  unknown: number;
  fail: number;
  byRoot: Record<string, number>;
}

const DEFAULT_STALE_MS = 60 * 60_000;
const DEFAULT_LIMIT = 20;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const NEWLINE = 0x0a;

const VOCABULARY: ReadonlySet<string> = new Set(WAYPOINTS);
const DYNAMIC_PREFIXES = ['mcp', 'skill', 'specialist'] as const satisfies readonly Waypoint[];

const RANK: Record<Receipt, number> = { ok: 0, unknown: 1, fail: 2 };
const MARKS: Record<Receipt, ReceiptMark> = { ok: '✓', unknown: '?', fail: '!' };

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const ID = /^rv_[0-9a-f]{8}$/;

export function formatReceipt(receipt: Receipt): ReceiptMark {
  return MARKS[toReceipt(receipt)];
}

/** Returns the worse of the two receipts, so a later success never hides an earlier failure. */
export function degradeReceipt(current: Receipt, incoming: Receipt): Receipt {
  const from = toReceipt(current);
  const to = toReceipt(incoming);
  return RANK[to] > RANK[from] ? to : from;
}

/** Maps a raw name onto the closed vocabulary, or `null` when it does not belong there. */
export function normalizeWaypoint(raw: string): Waypoint | null {
  if (typeof raw !== 'string') return null;
  if (isWaypoint(raw)) return raw;
  return DYNAMIC_PREFIXES.find((prefix) => raw.startsWith(`${prefix}:`)) ?? null;
}

interface OpenChain {
  startedAt: number;
  steps: string[];
  /** Worst outcome reported by a step or finish attempt. */
  worst: Receipt;
  local: RearviewLocal;
}

/**
 * Single-writer and synchronous. Open chains are held in memory, and each one
 * becomes exactly one JSONL line when it is finished or settled.
 */
export class RearviewLedger {
  readonly #dir: string;
  readonly #now: () => number;
  readonly #staleMs: number;
  readonly #open = new Map<string, OpenChain>();

  constructor(dir: string, opts: { now?: () => number; staleMs?: number } = {}) {
    this.#dir = dir;
    this.#now = opts.now ?? Date.now;
    this.#staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  }

  /**
   * Opens a chain and returns its id. Until it is finished its receipt is
   * `'unknown'`, which is what `settleStale` records if nobody comes back.
   *
   * A root outside the vocabulary opens nothing and returns `''`, an id that
   * `step` and `finish` ignore.
   */
  startChain(root: Waypoint, local?: RearviewLocal): string {
    const waypoint = normalizeWaypoint(root);
    if (!waypoint) return '';
    let id: string;
    do id = `rv_${randomBytes(4).toString('hex')}`;
    while (this.#open.has(id));
    this.#open.set(id, {
      startedAt: this.#now(),
      steps: [waypoint],
      worst: 'ok',
      local: pickLocal(local),
    });
    return id;
  }

  /** Appends a step. Returns `false`, recording nothing, for an unknown chain or waypoint. */
  step(chainId: string, waypoint: string, receipt: Receipt = 'ok'): boolean {
    const chain = this.#open.get(chainId);
    const name = normalizeWaypoint(waypoint);
    if (!chain || !name) return false;
    const outcome = toReceipt(receipt);
    chain.steps.push(outcome === 'ok' ? name : name + MARKS[outcome]);
    chain.worst = degradeReceipt(chain.worst, outcome);
    return true;
  }

  /**
   * Closes a chain and persists it. The recorded receipt is never better than
   * the chain's worst step. Returns `null` if the chain is not open.
   */
  finish(chainId: string, receipt: Receipt, usage?: TokenUsage): RearviewEntry | null {
    const chain = this.#open.get(chainId);
    if (!chain) return null;
    chain.worst = degradeReceipt(chain.worst, receipt);
    const entry: RearviewEntry = {
      at: toMinute(chain.startedAt),
      id: chainId,
      chain: chain.steps.join('>'),
      receipt: MARKS[chain.worst],
      local: { ...chain.local },
      ...pickUsage(usage),
    };
    // Persist before forgetting: if the write throws, the chain is still open to retry.
    this.#append(entry);
    this.#open.delete(chainId);
    return entry;
  }

  /**
   * Closes every chain that started more than `staleMs` ago as `'unknown'`,
   * since its outcome was never observed. One with a failed step stays `'fail'`.
   */
  settleStale(now: number = this.#now()): RearviewEntry[] {
    const settled: RearviewEntry[] = [];
    for (const [id, chain] of this.#open) {
      if (now - chain.startedAt <= this.#staleMs) continue;
      const entry = this.finish(id, 'unknown');
      if (entry) settled.push(entry);
    }
    return settled;
  }

  /** The latest persisted entries, newest first. They include `local`; do not publish them. */
  recent(limit: number = DEFAULT_LIMIT): RearviewEntry[] {
    let entries: RearviewEntry[] = [];
    for (const file of this.#monthFiles().reverse()) {
      if (entries.length >= limit) break;
      // Chains are appended as they finish, so order by start; ties go to the later line.
      const month = readEntries(file).reverse();
      entries = entries.concat(month.sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1)));
    }
    return entries.slice(0, Math.max(0, limit));
  }

  /** Totals over every persisted entry. Chains that are still open are not counted. */
  stats(): RearviewStats {
    const stats: RearviewStats = { total: 0, ok: 0, unknown: 0, fail: 0, byRoot: {} };
    for (const file of this.#monthFiles()) {
      for (const { chain, receipt } of readEntries(file)) {
        stats.total += 1;
        stats[receipt === '✓' ? 'ok' : receipt === '?' ? 'unknown' : 'fail'] += 1;
        const root = waypointNames(chain)[0];
        stats.byRoot[root] = (stats.byRoot[root] ?? 0) + 1;
      }
    }
    return stats;
  }

  /**
   * Shareable plain text, one `<at>  <id>  <chain>  <receipt>` line per entry,
   * newest first. Covers the latest 20 entries unless `limit` says otherwise.
   */
  exportSanitizedSnapshot(opts: { limit?: number } = {}): string {
    return this.recent(opts.limit)
      .map(({ at, id, chain, receipt }) => [at, id, chain, receipt].join('  '))
      .join('\n');
  }

  /**
   * Clears `local.sessionId` / `local.workId` wherever they equal an erased id,
   * on disk and in chains that are still open (which would otherwise write the
   * id back on finish). Returns the number of chains cleared.
   *
   * Lines that do not parse cannot be shown to be free of an erased id, so they
   * are removed. Every reader already skips them.
   */
  redactLocalRefs(erasedIds: Iterable<string>): number {
    // A bare string is an iterable of its characters, which is never what was meant.
    const erased = new Set(typeof erasedIds === 'string' ? [erasedIds] : erasedIds);
    if (erased.size === 0) return 0;

    let cleared = 0;
    for (const chain of this.#open.values()) {
      if (clearRefs(chain.local, erased)) cleared += 1;
    }
    for (const file of this.#monthFiles()) {
      // Left behind only by a crash mid-rewrite, and holds the unredacted siblings.
      rmSync(tmpPath(file), { force: true });
      const lines = readLines(file);
      const entries = lines.map(parseEntry).filter((entry) => entry !== null);
      const hits = entries.filter((entry) => clearRefs(entry.local, erased)).length;
      if (hits === 0 && entries.length === lines.length) continue;
      replaceFile(file, entries.map(toLine).join(''));
      cleared += hits;
    }
    return cleared;
  }

  #append(entry: RearviewEntry): void {
    mkdirSync(this.#dir, { recursive: true, mode: DIR_MODE });
    const fd = openSync(join(this.#dir, `${entry.at.slice(0, 7)}.jsonl`), 'a+', FILE_MODE);
    try {
      fchmodSync(fd, FILE_MODE);
      // A crash can leave a line without its newline; do not glue this one onto it.
      appendFileSync(fd, (endsMidLine(fd) ? '\n' : '') + toLine(entry));
    } finally {
      closeSync(fd);
    }
  }

  /** Paths of the monthly files, oldest first. */
  #monthFiles(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return names
      .filter((name) => MONTH_FILE.test(name))
      .sort()
      .map((name) => join(this.#dir, name));
  }
}

function isWaypoint(name: string): name is Waypoint {
  return VOCABULARY.has(name);
}

/** Anything that is not a recognised receipt is no evidence of success. */
function toReceipt(value: unknown): Receipt {
  return value === 'ok' || value === 'fail' ? value : 'unknown';
}

function toMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

/** The waypoint names in a chain, without their `!` / `?` suffixes. */
function waypointNames(chain: string): string[] {
  return chain.split('>').map((step) => step.replace(/[!?]$/, ''));
}

/** Copies the two known ids and nothing else. */
function pickLocal(source: unknown): RearviewLocal {
  const { sessionId, workId } = (source ?? {}) as Record<string, unknown>;
  const local: RearviewLocal = {};
  if (typeof sessionId === 'string' && sessionId) local.sessionId = sessionId;
  if (typeof workId === 'string' && workId) local.workId = workId;
  return local;
}

function clearRefs(local: RearviewLocal, erased: ReadonlySet<string>): boolean {
  let cleared = false;
  for (const key of ['sessionId', 'workId'] as const) {
    const ref = local[key];
    if (ref === undefined || !erased.has(ref)) continue;
    delete local[key];
    cleared = true;
  }
  return cleared;
}

function pickUsage(raw: unknown): { tokenUsage?: TokenUsage } {
  if (!raw || typeof raw !== 'object') return {};
  const usage = raw as TokenUsage;
  const count = (n?: number): n is number => Number.isSafeInteger(n) && n! >= 0;
  if (!count(usage.inputTokens) || !count(usage.outputTokens)) return {};
  const tokenUsage: TokenUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  for (const key of ['totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    if (count(usage[key])) tokenUsage[key] = usage[key];
  }
  return { tokenUsage };
}

function toLine(entry: RearviewEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

/** Re-validates a stored line, so an edited file cannot smuggle free text into an export. */
function parseEntry(line: string): RearviewEntry | null {
  let raw: Record<string, unknown> | null;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const { at, id, chain, receipt, local } = raw ?? {};
  if (typeof at !== 'string' || !AT.test(at)) return null;
  if (typeof id !== 'string' || !ID.test(id)) return null;
  if (typeof chain !== 'string' || !waypointNames(chain).every(isWaypoint)) return null;
  if (receipt !== '✓' && receipt !== '?' && receipt !== '!') return null;
  return { at, id, chain, receipt, local: pickLocal(local), ...pickUsage(raw?.tokenUsage) };
}

function readLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

function readEntries(file: string): RearviewEntry[] {
  return readLines(file)
    .map(parseEntry)
    .filter((entry) => entry !== null);
}

function endsMidLine(fd: number): boolean {
  const { size } = fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  return last[0] !== NEWLINE;
}

function tmpPath(file: string): string {
  return `${file}.tmp`;
}

/** Swaps in new content by rename, so readers see the old file or the new one, never a mix. */
function replaceFile(file: string, content: string): void {
  const tmp = tmpPath(file);
  try {
    const fd = openSync(tmp, 'wx', FILE_MODE);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
