/** Failed generations tolerated in a row, i.e. without any progress in between. */
export const GENERATION_RETRY_MAX = 6;
/** Failed generations tolerated over the whole run, progress or not. */
export const GENERATION_RETRY_TOTAL_MAX = 24;
export const GENERATION_RETRY_BASE_DELAY_MS = 1000;
export const GENERATION_RETRY_MAX_DELAY_MS = 30_000;

/**
 * Two-level retry budget for one run. The consecutive cap stops a hard outage quickly; the
 * total cap stops a run that keeps making a little progress between failures from retrying
 * forever.
 */
export class GenerationRetryBudget {
  private consecutive = 0;
  private total = 0;

  constructor(
    private readonly consecutiveMax: number = GENERATION_RETRY_MAX,
    private readonly totalMax: number = GENERATION_RETRY_TOTAL_MAX,
  ) {}

  /** Restore a budget from persisted counters. Counters that make no sense count as zero. */
  static from(consecutive: number, total: number): GenerationRetryBudget {
    const budget = new GenerationRetryBudget();
    budget.consecutive = toCount(consecutive);
    budget.total = toCount(total);
    return budget;
  }

  /**
   * Record a failure. Returns true when it may be retried: the failures before this one had
   * exhausted neither cap, so `consecutiveMax` retries in a row are granted and the next
   * failure is refused. Refused failures are counted too.
   */
  fail(): boolean {
    const retry = this.consecutive < this.consecutiveMax && this.total < this.totalMax;
    this.consecutive += 1;
    this.total += 1;
    return retry;
  }

  /** The run moved forward: the streak is over, but the total is never refunded. */
  progressed(): void {
    this.consecutive = 0;
  }

  /** Delay before the retry granted by the latest `fail()`: 1s, 2s, 4s, ... capped at 30s. */
  backoffMs(): number {
    const exponent = Math.max(0, this.consecutive - 1);
    return Math.min(GENERATION_RETRY_MAX_DELAY_MS, GENERATION_RETRY_BASE_DELAY_MS * 2 ** exponent);
  }

  /** Failures in the current streak, which is also the 1-based number of the pending retry. */
  get attempt(): number {
    return this.consecutive;
  }

  /** Failures over the whole run. */
  get failures(): number {
    return this.total;
  }
}

function toCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export const TRANSPORT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

/** Anything longer is a reply that talks about errors, not a bare error line. */
const MAX_ERROR_LINE_CHARS = 600;

interface ErrorRule {
  pattern: RegExp;
  /** Fixed label. Defaults to the rule's first capture group, or the matched text. */
  reason?: string;
  prefix?: string;
  /** Error codes are reported in their usual upper case, everything else in lower case. */
  upperCase?: boolean;
}

/**
 * Failures a retry cannot fix. The status-code rule skips numbers that are plainly something
 * else: part of a longer number, a port, a `file.js:404:12` location, or a duration in ms.
 */
const PERMANENT_RULES: readonly ErrorRule[] = [
  {
    pattern: /(?:\bhttp|(?<![\w.]|\d:))(400|401|402|403|404|413|429)(?!\w|[.:]\d|\s*ms\b)/i,
    prefix: 'HTTP ',
  },
  { pattern: /prompt is too long/i },
  { pattern: /\/login\b/i },
  { pattern: /logged in/i },
  { pattern: /(?<!de|un)limit/i, reason: 'limit' },
  { pattern: /quota/i },
  // "accounts.google.com" is a host that can fail to resolve, not an account problem.
  { pattern: /account(?!s\.)/i, reason: 'account' },
  { pattern: /credits?\b/i, reason: 'credits' },
  { pattern: /blocked/i },
  { pattern: /region/i },
  { pattern: /invalid/i },
  { pattern: /not allowed/i },
];

const TRANSIENT_RULES: readonly ErrorRule[] = [
  {
    pattern: /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND)\b/i,
    upperCase: true,
  },
  { pattern: /\bEAI AGAIN\b/i, reason: 'EAI_AGAIN' },
  { pattern: /socket hang up/i },
  {
    pattern:
      /\bconnection(?:\s+to\s+\S+)?(?:\s+(?:was|is|has|been|got|unexpectedly|suddenly|prematurely|abruptly|forcibly)){0,3}[\s_-]+(dropped|lost|reset|refused|closed)\b/i,
    prefix: 'connection ',
  },
  {
    pattern: /\bstream(?:\s+(?:was|has|been|got|unexpectedly)){0,3}\s+disconnected\b/i,
    reason: 'stream disconnected',
  },
  // A bare 5xx number means nothing ("updated 500 rows"), so it needs HTTP context: words
  // before it ("status code 502", "statusCode=503", "upstream returned a 504") ...
  {
    pattern:
      /\b(?:(?:https?(?:\/\d(?:\.\d)?)?|status|error|code|response|server|upstream|gateway|proxy|origin)(?:\s+(?:returned|responded|replied|sent)(?:\s+with)?(?:\s+an?)?)?[\s_"':=([-]{0,4}){1,4}(500|502|503|504|529)(?!\w|\.\d)/i,
    prefix: 'HTTP ',
  },
  // ... or the number opening the line ("503: try again", "502", "529 {...}").
  {
    pattern: /^[\s[(]*(500|502|503|504|529)[\])]*\s*(?:$|[:{–—-]|(?:internal|server|error|status)\b)/i,
    prefix: 'HTTP ',
  },
  { pattern: /internal server error/i },
  { pattern: /bad gateway/i },
  { pattern: /service (?:is )?(?:temporarily |currently )?unavailable/i, reason: 'service unavailable' },
  { pattern: /gateway time-?out/i, reason: 'gateway timeout' },
  { pattern: /overloaded/i },
  { pattern: /network[\s_-]?error/i, reason: 'network error' },
  { pattern: /fetch failed/i },
];

function firstReason(rules: readonly ErrorRule[], text: string): string | undefined {
  for (const { pattern, reason, prefix = '', upperCase } of rules) {
    const match = pattern.exec(text);
    if (!match) continue;
    const found = match[1] ?? match[0];
    return reason ?? prefix + (upperCase ? found.toUpperCase() : found.toLowerCase());
  }
  return undefined;
}

/**
 * Decide whether an error line is a transient transport/upstream failure worth retrying.
 * Permanent failures win when both kinds match. `reason` names what matched, so a
 * non-retryable result without a reason means the text was not recognised as an error.
 */
export function classifyTransportError(text: string | null | undefined): {
  retryable: boolean;
  reason?: string;
} {
  const line = text?.trim() ?? '';
  if (line === '' || line.length > MAX_ERROR_LINE_CHARS) return { retryable: false };

  // Match API error identifiers such as MODEL_NOT_ALLOWED and ERR_CONNECTION_RESET as words.
  const words = line.replaceAll('_', ' ');
  const permanent = firstReason(PERMANENT_RULES, words);
  if (permanent !== undefined) return { retryable: false, reason: permanent };

  const transient = firstReason(TRANSIENT_RULES, words);
  return transient === undefined ? { retryable: false } : { retryable: true, reason: transient };
}

export type TransportRetryDecision =
  | { action: 'retry'; attempt: number; delayMs: number; error: string }
  | { action: 'give_up'; error: string; retries: number };

/** Counts transport retries per key (session, run, ...) along `TRANSPORT_RETRY_DELAYS_MS`. */
export class TransportRetryTracker {
  private readonly retries = new Map<string, number>();

  /**
   * Call whenever `key` stops. Returns null when the stop was not a transport failure, which
   * also ends the streak. Once the delays are used up it keeps returning `give_up` until the
   * streak ends, so a caller that ignores one cannot retry forever.
   */
  onStop(key: string, errorText: string | null | undefined): TransportRetryDecision | null {
    if (!classifyTransportError(errorText).retryable) {
      this.reset(key);
      return null;
    }
    const error = (errorText ?? '').trim();
    const used = this.attempts(key);
    const delayMs = TRANSPORT_RETRY_DELAYS_MS[used];
    if (delayMs === undefined) return { action: 'give_up', error, retries: used };

    this.retries.set(key, used + 1);
    return { action: 'retry', attempt: used + 1, delayMs, error };
  }

  /** Forget the streak, e.g. because the user sent a new message. */
  reset(key: string): void {
    this.retries.delete(key);
  }

  /** Retries granted in the current streak. */
  attempts(key: string): number {
    return this.retries.get(key) ?? 0;
  }
}
