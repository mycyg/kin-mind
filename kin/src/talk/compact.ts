/**
 * Presentation-layer compaction for read-tool JSON shown in chat.
 * Removes telemetry and empty noise; ids, revisions, file paths and timestamps are kept.
 */

export interface ChatCompactOptions {
  /** Optional hint attached when autonomous plan list entries omit older receipts/history. */
  planListHint?: string
}

type JsonObject = Record<string, unknown>

type Compactor = (payload: JsonObject, args: unknown, options: ChatCompactOptions | undefined) => JsonObject

interface PruneRules {
  /** Keys removed whatever their value. */
  drop: ReadonlySet<string>
  /** Keys removed only when their value is false. */
  dropFalse?: ReadonlySet<string>
  /** Keys whose empty array is meaningful and stays. */
  keepEmpty?: ReadonlySet<string>
}

const HISTORY_NOISE = new Set(['budget_text', 'cache_hit', 'model_requests', 'instruction_authority'])
const HISTORY_ID_LISTS = new Set(['omitted_ids', 'needs_review_ids'])
const AFFECT_NOISE = new Set(['scope', 'profile_version', 'instruction_authority', 'detail_tool'])

const HISTORY_RECORD_RULES: PruneRules = { drop: new Set(['recorded_at', 'source_age_hours']) }

const PLAN_TELEMETRY = new Set([
  'sha256', 'bytes', 'inspection', 'content_verified', 'format',
  'provider', 'model', 'protocol', 'reported_model', 'requested_model', 'request_id',
  'elapsed_ms', 'usage', 'input_tokens', 'output_tokens', 'usage_status',
  'lease_until', 'fence', 'found',
])
const PLAN_ARRAYS = new Set(['plans', 'steps', 'receipts', 'history'])
const PLAN_DETAIL_RULES: PruneRules = { drop: PLAN_TELEMETRY, keepEmpty: PLAN_ARRAYS }
const PLAN_LIST_RULES: PruneRules = {
  drop: PLAN_TELEMETRY,
  dropFalse: new Set(['needs_review', 'review_required', 'checkpoint_retained']),
}

const PATH_KEYS = new Set(['artifact_paths', 'path', 'files'])
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/])/
/** Allow package versions and URL queries, stopping before another handle or trailing prose punctuation. */
const REF_TOKEN = /@(?:kin-)?ref:(?:[\w+/=.:#%~?&-]|@(?!(?:kin-)?ref:))*(?:[\w=]|-(?!>))/g

// Node 24 supports raw JSON numbers even when targeting older TypeScript library definitions.
const jsonExt = JSON as typeof JSON & {
  rawJSON?: (source: string) => object
  isRawJSON?: (value: unknown) => value is { rawJSON: string }
}
const rawJSON = typeof jsonExt.rawJSON === 'function' ? jsonExt.rawJSON.bind(JSON) : undefined
const isRawJSON = (value: unknown): value is { rawJSON: string } =>
  typeof jsonExt.isRawJSON === 'function' && jsonExt.isRawJSON(value)

/** Preserve numeric ids and fractional timestamps that a double would round. */
function parseExact(text: string): unknown {
  if (!rawJSON) return JSON.parse(text)
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    const source = context?.source
    return typeof value === 'number' && source && String(value) !== source ? rawJSON(source) : value
  })
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isRawJSON(value)
}

function isEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === '' || isEmptyArray(value)
}

function filterKeys(source: JsonObject, keep: (key: string, value: unknown) => boolean): JsonObject {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => keep(key, value)))
}

/** Recursively removes keys by rule, plus every key holding null, "" or []. Array items are never removed. */
function prune(value: unknown, rules: PruneRules): unknown {
  if (Array.isArray(value)) return value.map((item) => prune(item, rules))
  return isObject(value) ? pruneObject(value, rules) : value
}

function pruneObject(source: JsonObject, rules: PruneRules): JsonObject {
  const kept = filterKeys(source, (key, value) => {
    if (rules.drop.has(key) || (value === false && rules.dropFalse?.has(key))) return false
    return !isEmpty(value) || (isEmptyArray(value) && rules.keepEmpty?.has(key) === true)
  })
  for (const key of Object.keys(kept)) {
    if (typeof kept[key] === 'object') kept[key] = prune(kept[key], rules)
  }
  return kept
}

/** Shallow cleanup shared by history index entries and affect dimensions. */
function compactEntry(entry: unknown): unknown {
  if (!isObject(entry)) return entry
  return filterKeys(entry, (key, value) => value != null && !(key === 'needs_review' && value === false))
}

function compactJsonLine(line: string): string {
  if (!line.startsWith('{')) return line
  try {
    return JSON.stringify(prune(parseExact(line), HISTORY_RECORD_RULES))
  } catch {
    return line
  }
}

function compactHistory(payload: JsonObject): JsonObject {
  const out = filterKeys(payload, (key, value) =>
    !HISTORY_NOISE.has(key) && !(HISTORY_ID_LISTS.has(key) && isEmptyArray(value)))
  if (Array.isArray(out.index)) out.index = out.index.map(compactEntry)
  if (typeof out.text === 'string') out.text = out.text.replace(/[^\r\n]+/g, compactJsonLine)
  return out
}

/** File descriptors stay in receipts. Only their paths and opaque handles belong in artifact_paths. */
function collectPaths(value: unknown, found: Set<string>, isPath = false): void {
  if (typeof value === 'string') {
    if (isPath && value.trim()) found.add(value)
    else for (const ref of value.match(REF_TOKEN) ?? []) found.add(ref)
  } else if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, found, isPath)
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      // A file map can be keyed by path, or use a label for each path.
      if (isPath && ABSOLUTE_PATH.test(key)) found.add(key)
      else if (key.includes('@')) collectPaths(key, found)
      const file = isPath && !value.path && typeof child === 'string' &&
        (key === 'name' || ABSOLUTE_PATH.test(child))
      collectPaths(child, found, PATH_KEYS.has(key) || file)
    }
  }
}

function omitWindow(window: unknown): boolean {
  return isObject(window) && window.state === 'unbounded' && window.review_required !== true
}

function compactListStep(step: unknown): unknown {
  if (!isObject(step)) return step
  const { receipts, ...fields } = step
  if (omitWindow(fields.execution_window)) delete fields.execution_window
  const out = pruneObject(fields, PLAN_LIST_RULES)

  if (Array.isArray(receipts) && receipts.length > 1) {
    const omitted = receipts.slice(0, -1)
    out.receipts = prune(receipts.slice(-1), PLAN_LIST_RULES)
    const prior = step.receipts_omitted
    const count = isRawJSON(prior) ? Number(prior.rawJSON) : prior
    out.receipts_omitted = typeof count === 'number' && count > omitted.length ? prior : omitted.length

    const hoisted = new Set<string>()
    collectPaths(omitted, hoisted)
    const present = new Set<string>()
    collectPaths(step.artifact_paths, present, true)
    for (const path of present) hoisted.delete(path)
    if (hoisted.size) out.artifact_paths = [out.artifact_paths ?? [], ...hoisted].flat()
  } else if (!isEmpty(receipts)) out.receipts = prune(receipts, PLAN_LIST_RULES)
  return out
}

function compactListPlan(plan: unknown): unknown {
  if (!isObject(plan) || !Array.isArray(plan.steps)) return prune(plan, PLAN_LIST_RULES)
  const { steps, ...fields } = plan
  return { ...pruneObject(fields, PLAN_LIST_RULES), steps: steps.map(compactListStep) }
}

function summarizedPlan(plan: unknown): boolean {
  return isObject(plan) && Array.isArray(plan.steps) && plan.steps.some((step) => isObject(step) && (
    omitWindow(step.execution_window) || (Array.isArray(step.receipts) && step.receipts.length > 1) ||
    (typeof step.receipts_omitted === 'number' && step.receipts_omitted > 0)
  ))
}

function isPlanDetail(args: unknown): boolean {
  if (!isObject(args)) return false
  return args.history === true || (typeof args.identifier === 'string' && args.identifier.trim() !== '')
}

function compactPlans(payload: JsonObject, args: unknown, options: ChatCompactOptions | undefined): JsonObject {
  const detail = isPlanDetail(args)
  const out = filterKeys(payload, (key, value) => {
    if (key === 'state_meanings' && !detail) return false
    if (key === 'next_cursor') return value != null
    return !isEmpty(value) || (isEmptyArray(value) && (key === 'plans' || (detail && PLAN_ARRAYS.has(key))))
  })
  for (const key of ['plans', 'plan', 'steps', 'execution', 'plan_run', 'receipts', 'history']) {
    if (key === 'plans' && !detail && Array.isArray(out.plans)) continue
    if (key in out) out[key] = prune(out[key], detail ? PLAN_DETAIL_RULES : PLAN_LIST_RULES)
  }
  if (detail || !Array.isArray(payload.plans)) return out

  const plans = payload.plans.map(compactListPlan)
  out.plans = plans
  const summarized = payload.state_meanings != null || payload.plans.some(summarizedPlan)
  if (options?.planListHint && plans.length > 0 && summarized) out.detail_hint ??= options.planListHint
  return out
}

function compactDiary(payload: JsonObject): JsonObject {
  const out = filterKeys(payload, (key, value) =>
    !(key === 'cursor' && value == null) && !(key === 'replies' && isEmptyArray(value)))
  if (Array.isArray(out.entries)) {
    out.entries = out.entries.map((entry: unknown) => isObject(entry)
      ? filterKeys(entry, (key, value) => value != null && !(key === 'replies' && isEmptyArray(value)))
      : entry)
  }
  return out
}

function compactAffectiveState(payload: JsonObject): JsonObject {
  const out = filterKeys(payload, (key, value) =>
    !AFFECT_NOISE.has(key) && !(key === 'omitted_ids' && isEmptyArray(value)))
  if (isObject(out.dimensions)) {
    out.dimensions = Object.fromEntries(
      Object.entries(out.dimensions).map(([name, dimension]) => [name, compactEntry(dimension)]))
  }
  return out
}

const COMPACTORS = new Map<string, Compactor>([
  ['read_work_history', compactHistory],
  ['read_share_history', compactHistory],
  ['read_autonomous_plans', compactPlans],
  ['read_diary', compactDiary],
  ['read_affective_state', compactAffectiveState],
])

/** Compacts the JSON text of the supported read tools. Whatever cannot be compacted safely is returned as is. */
export function compactChatToolOutput(
  toolName: string,
  text: string,
  args?: unknown,
  options?: ChatCompactOptions,
): string {
  const compact = COMPACTORS.get(toolName)
  if (!compact) return text
  try {
    const payload = parseExact(text)
    return isObject(payload) ? JSON.stringify(compact(payload, args, options)) : text
  } catch {
    return text
  }
}
