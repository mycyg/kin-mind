/**
 * Reconciles streamed messages with server snapshots, so that a snapshot
 * requested before a live write can neither erase nor rewind it.
 *
 * Pure client-side state: no I/O, no timers, no framework.
 */

export interface LedgerMessage {
  id: string;
  /** The id the client gave the message before the server persisted it. */
  optimisticId?: string;
  role: string;
  text?: string;
  /** Carried through but never compared: it may come from the server's clock. */
  updatedAt?: number;
  [key: string]: unknown;
}

const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_PENDING_REPLACEMENT_TTL_MS = 5 * 60_000;
const NEVER = Number.NEGATIVE_INFINITY;

/**
 * Remembers when each message was last written, deleted, or marked for
 * replacement. All timestamps, including `requestedAt`, are client-clock ms.
 */
export class ThreadStateLedger {
  readonly #maxEntries: number;
  readonly #pendingTtlMs: number;
  readonly #now: () => number;

  readonly #liveWrites = new Map<string, number>();
  /** Newest request that supplied or removed each message, keyed by send key. */
  readonly #snapshotTimes = new Map<string, number>();
  readonly #tombstones = new Map<string, number>();
  readonly #pendingReplacements = new Map<string, number>();

  constructor(
    opts: { maxEntries?: number; pendingReplacementTtlMs?: number; now?: () => number } = {},
  ) {
    this.#maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#pendingTtlMs = opts.pendingReplacementTtlMs ?? DEFAULT_PENDING_REPLACEMENT_TTL_MS;
    this.#now = opts.now ?? Date.now;
  }

  /** Call on every streamed or optimistic write to a message. */
  markLiveWrite(messageId: string, at: number = this.#now()): void {
    this.#record(this.#liveWrites, [messageId], at);
  }

  /**
   * Marks a message as deleted. Tombstoning an optimistic id also covers the
   * server row it was persisted as, because that is the same message.
   */
  addTombstone(messageId: string, at: number = this.#now()): void {
    this.#record(this.#tombstones, [messageId], at);
  }

  isTombstoned(messageId: string): boolean {
    return this.#tombstones.has(messageId);
  }

  /** Allows a message to disappear while its replacement is on the way. Expires after the TTL. */
  markPendingReplacement(messageId: string, at: number = this.#now()): void {
    this.#record(this.#pendingReplacements, [messageId], at);
  }

  clearPendingReplacement(messageId: string): void {
    this.#pendingReplacements.delete(messageId);
  }

  /**
   * Merges a server snapshot into the current messages and returns a new array.
   *
   * A message missing from the snapshot is dropped only if it is tombstoned, is
   * pending replacement, or was last written strictly before the snapshot was
   * requested. A snapshot sighting can protect against an older response,
   * but is never evidence of a live write.
   *
   * Existing messages keep their position. New snapshot rows go next to their
   * snapshot neighbours, ahead of anything written since the request.
   */
  reconcileSnapshot<T extends LedgerMessage>(
    prev: readonly T[],
    snapshot: readonly T[],
    requestedAt: number,
  ): T[] {
    // Either side may be the only one that still carries the optimistic id.
    const aliases = new Map<string, string>();
    for (const row of [...prev, ...snapshot]) {
      if (row.optimisticId) aliases.set(row.id, row.optimisticId);
    }
    const keyOf = (row: T) => aliases.get(row.id) ?? row.id;
    const deleted = new Map(this.#tombstones);
    for (const [id, key] of aliases) {
      const deletedAt = deleted.get(id) ?? deleted.get(key);
      if (deletedAt === undefined) continue;
      deleted.set(key, deletedAt);
      this.#record(this.#tombstones, [id, key], deletedAt);
    }

    const incoming = new Map<string, T>();
    for (const row of snapshot) {
      const key = keyOf(row);
      if (deleted.has(key)) continue;
      // A persisted echo takes precedence over a draft with the same send key.
      const previous = incoming.get(key);
      if (previous && previous.id !== key && row.id === key) continue;
      incoming.set(key, key !== row.id && !row.optimisticId ? { ...row, optimisticId: key } : row);
    }

    // Keep the first position, but use the freshest live copy if both twins exist.
    const kept = new Map<string, T>();
    const removed: string[] = [];
    for (const row of prev) {
      const key = keyOf(row);
      if (deleted.has(key)) continue;
      if (!incoming.has(key) && this.#mayDrop(row, requestedAt)) {
        removed.push(key);
        continue;
      }
      const prior = kept.get(key);
      if (!prior || (this.#liveWrites.get(row.id) ?? NEVER) > (this.#liveWrites.get(prior.id) ?? NEVER)) {
        kept.set(key, row);
      }
    }

    for (const [key, row] of incoming) {
      const prior = kept.get(key);
      if ((this.#snapshotTimes.get(key) ?? NEVER) > requestedAt) {
        if (!prior) incoming.delete(key);
      } else if (prior) {
        kept.set(key, this.#merge(prior, row, requestedAt));
      }
    }
    this.#record(this.#snapshotTimes, [...removed, ...incoming.keys()], requestedAt);
    return this.#interleave(kept, incoming, requestedAt);
  }

  /** Picks the newer content for one message, always under the server's id. */
  #merge<T extends LedgerMessage>(prior: T, incoming: T, requestedAt: number): T {
    const lastWrite = this.#lastLiveWrite(prior);
    if (prior.id !== incoming.id) {
      // A draft's local id can differ from both its send key and its server id.
      if (lastWrite !== NEVER && prior.id !== sendKeyOf(incoming)) {
        this.markLiveWrite(incoming.id, lastWrite);
      }
      return lastWrite >= requestedAt && prior.text !== undefined
        ? { ...incoming, text: prior.text }
        : incoming;
    }
    if (lastWrite < requestedAt) return incoming;
    return incoming.optimisticId && !prior.optimisticId
      ? { ...prior, optimisticId: incoming.optimisticId }
      : prior;
  }

  /** Places snapshot-only rows among the kept ones. */
  #interleave<T extends LedgerMessage>(
    kept: ReadonlyMap<string, T>,
    incoming: ReadonlyMap<string, T>,
    requestedAt: number,
  ): T[] {
    // Group new rows by the shared row they follow in the snapshot.
    const leading: T[] = [];
    const following = new Map<string, T[]>();
    let group = leading;
    for (const [key, row] of incoming) {
      if (kept.has(key)) following.set(key, (group = []));
      else group.push(row);
    }

    const result: T[] = [];
    let waiting = leading;
    for (const [key, row] of kept) {
      const newRows = following.get(key);
      if (newRows || this.#lastLiveWrite(row) >= requestedAt) {
        result.push(...waiting);
        waiting = newRows ?? [];
      }
      result.push(row);
    }
    return result.concat(waiting);
  }

  #mayDrop(row: LedgerMessage, requestedAt: number): boolean {
    if (this.#isPendingReplacement(row.id)) return true;
    const lastWrite = this.#lastLiveWrite(row);
    const lastSnapshot = this.#snapshotTimes.get(sendKeyOf(row)) ?? NEVER;
    return lastWrite !== NEVER && requestedAt > lastWrite && requestedAt > lastSnapshot;
  }

  /** Writes recorded under the optimistic id still count once the server id takes over. */
  #lastLiveWrite(row: LedgerMessage): number {
    return Math.max(
      this.#liveWrites.get(row.id) ?? NEVER,
      this.#liveWrites.get(sendKeyOf(row)) ?? NEVER,
    );
  }

  #isPendingReplacement(messageId: string): boolean {
    const markedAt = this.#pendingReplacements.get(messageId);
    if (markedAt === undefined) return false;
    if (this.#now() - markedAt < this.#pendingTtlMs) return true;
    this.#pendingReplacements.delete(messageId);
    return false;
  }

  /** Timestamps only move forward. Past `maxEntries`, the oldest are forgotten. */
  #record(log: Map<string, number>, ids: Iterable<string>, at: number): void {
    for (const id of ids) log.set(id, Math.max(at, log.get(id) ?? NEVER));
    const excess = log.size - this.#maxEntries;
    if (excess <= 0) return;
    const oldestFirst = [...log].sort(([, a], [, b]) => a - b);
    for (const [id] of oldestFirst.slice(0, excess)) log.delete(id);
  }
}

/** The identity a message keeps from optimistic send to persisted row. Use it as the render key. */
export function sendKeyOf(message: Pick<LedgerMessage, 'id' | 'optimisticId'>): string {
  return message.optimisticId || message.id;
}

/**
 * Whether a turn-state event means a turn just finished. Reconnects replay
 * state with reason `'reset'` or `'sync'`, which must not trigger completion
 * side effects; neither must an event saying that generation is still running.
 */
export function isTurnCompletionEvent(
  event: { type?: string; reason?: string; generating?: boolean } | null | undefined,
): boolean {
  if (!event || event.generating || event.reason === 'reset' || event.reason === 'sync') return false;
  if (event.type !== undefined && event.type !== 'turn') return false;
  return event.generating === false || event.reason === 'stop' || event.reason === 'completed';
}

/**
 * Whether to play the entry animation: once per send key, and only if an event
 * earned it. Records the key in `alreadyAnimated` when it returns `true`.
 */
export function shouldAnimateEntry(
  sendKey: string,
  earnedKeys: ReadonlySet<string>,
  alreadyAnimated: Set<string>,
): boolean {
  if (!earnedKeys.has(sendKey) || alreadyAnimated.has(sendKey)) return false;
  alreadyAnimated.add(sendKey);
  return true;
}
