type JsonRecord = Record<string, unknown>

export interface ArchiveCompactOptions {
  /** Optional hint attached at top level when event-list items omit embedded timelines. */
  detailHint?: string
}

/** Top-level keys whose presence is meaningful even when the value is empty. */
const PRESERVED_TOP_LEVEL_KEYS = new Set([
  'locator',
  'history_scanned',
  'messages',
  'hits',
  'events',
  'matches',
])

/** Provenance keys that a `latest_timeline` preview leaves to `event_detail`. */
const TIMELINE_PROVENANCE_KEYS = new Set(['episode_ids', 'conv_name', 'source'])

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMissing(value: unknown): boolean {
  return value === null || value === undefined || value === ''
}

function isEmpty(value: unknown): boolean {
  return isMissing(value) || (Array.isArray(value) && value.length === 0)
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0
}

function omit(record: JsonRecord, shouldDrop: (key: string, value: unknown) => boolean): JsonRecord {
  return Object.fromEntries(Object.entries(record).filter(([key, value]) => !shouldDrop(key, value)))
}

function omitEmpty(record: JsonRecord): JsonRecord {
  return omit(record, (_key, value) => isEmpty(value))
}

/** Maps object items only, so malformed entries pass through and the item count never changes. */
function mapRecords(items: unknown[], transform: (item: JsonRecord) => JsonRecord): unknown[] {
  return items.map((item) => (isRecord(item) ? transform(item) : item))
}

/** Drops empty object fields at every depth. Array items are kept so positions stay stable. */
function compactDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactDeep)
  if (!isRecord(value)) return value
  const compacted = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, compactDeep(child)]),
  )
  return omit(compacted, (_key, child) => isEmpty(child) || isEmptyRecord(child))
}

function compactMessage(message: JsonRecord, omitConvMeta: boolean): JsonRecord {
  const hasOccurredAt = typeof message.occurred_at === 'string' && message.occurred_at !== ''
  const source = isRecord(message.quote) || Array.isArray(message.quote)
    ? { ...message, quote: compactDeep(message.quote) }
    : message
  return omit(source, (key, value) => {
    if (isEmpty(value)) return true
    switch (key) {
      case 'sender_person_id':
        return true
      case 'create_time':
        return hasOccurredAt
      case 'is_owner':
        return value === false
      case 'kind':
        return value === 'text'
      case 'conv_id':
      case 'conv_name':
        return omitConvMeta
      case 'quote':
        return isEmptyRecord(value)
      default:
        return false
    }
  })
}

function compactThread(payload: JsonRecord): JsonRecord {
  const compacted = omit(
    payload,
    (key, value) => !PRESERVED_TOP_LEVEL_KEYS.has(key) && isMissing(value),
  )
  const { messages } = payload
  if (!Array.isArray(messages)) return compacted
  const items = messages.filter(isRecord)
  const distinct = (key: string) => [
    ...new Set([payload, ...items].map((item) => item[key]).filter((value) => !isEmpty(value))),
  ]
  const ids = distinct('conv_id')
  const names = distinct('conv_name')
  const sharedName = names.length === 1 && typeof names[0] === 'string'
  const hasThreadId = !isEmpty(payload.conv_id)

  // A common display name does not establish that the conversation IDs match.
  if (sharedName && isEmpty(payload.conv_name) && (!hasThreadId || ids.length === 1)) {
    compacted.conv_name = names[0]
  }
  const uniformId =
    ids.length === 0 ||
    (ids.length === 1 && (hasThreadId || items.every((item) => !isEmpty(item.conv_id))))
  const omitConvMeta = (names.length === 0 || sharedName) && uniformId
  if (omitConvMeta && ids.length === 1) compacted.conv_id = ids[0]
  compacted.messages = mapRecords(messages, (message) => compactMessage(message, omitConvMeta))
  return compacted
}

function compactSearch(payload: JsonRecord): JsonRecord {
  if (!Array.isArray(payload.hits)) return { ...payload }
  return { ...payload, hits: mapRecords(payload.hits, (hit) => compactMessage(hit, false)) }
}

/** True when `file` already states the conversation of every context message. */
function sharesFileConversation(messages: unknown[], file: JsonRecord): boolean {
  return (
    !isMissing(file.conv_id) &&
    messages.every(
      (message) =>
        isRecord(message) &&
        message.conv_id === file.conv_id &&
        (isMissing(message.conv_name) || message.conv_name === file.conv_name),
    )
  )
}

/** Handles both `{ file, context }` wrappers and flat file messages carrying `messages`. */
function compactMatch(match: JsonRecord): JsonRecord {
  const file = isRecord(match.file) ? match.file : match
  const compacted =
    file === match
      ? compactMessage(match, false)
      : { ...omitEmpty(match), file: compactMessage(file, false) }
  for (const key of ['context', 'messages']) {
    const messages = match[key]
    if (!Array.isArray(messages) || messages.length === 0) continue
    const omitConvMeta = sharesFileConversation(messages, file)
    compacted[key] = mapRecords(messages, (message) => compactMessage(message, omitConvMeta))
  }
  return compacted
}

function hasTimeline(event: unknown): boolean {
  return isRecord(event) && Array.isArray(event.timeline) && event.timeline.length > 0
}

function summarizeEvent(event: JsonRecord): JsonRecord {
  const { timeline, last_at, updated_at, end_at, first_at, start_at, ...summary } = omitEmpty(event)
  const lastAt = last_at || updated_at || end_at
  const firstAt = first_at || start_at
  if (lastAt) summary.last_at = lastAt
  if (firstAt && firstAt !== lastAt) summary.first_at = firstAt

  if (Array.isArray(timeline)) {
    summary.timeline_count = timeline.length
    delete summary.latest_timeline
    const latest: unknown = timeline[timeline.length - 1]
    if (isRecord(latest)) {
      const preview = omit(
        latest,
        (key, value) => isEmpty(value) || TIMELINE_PROVENANCE_KEYS.has(key),
      )
      if (!isEmptyRecord(preview)) summary.latest_timeline = preview
    }
  } else if (timeline !== undefined) summary.timeline = timeline
  return summary
}

function compactEventList(payload: JsonRecord, options?: ArchiveCompactOptions): JsonRecord {
  const { events } = payload
  if (!Array.isArray(events)) return { ...payload }
  const compacted: JsonRecord = { ...payload, events: mapRecords(events, summarizeEvent) }
  const hint = options?.detailHint
  if (
    typeof hint === 'string' && hint !== '' &&
    isMissing(payload.detail_hint) && events.some(hasTimeline)
  ) {
    compacted.detail_hint = hint
  }
  return compacted
}

function compactFileContext(payload: JsonRecord, options?: ArchiveCompactOptions): JsonRecord {
  const compacted = compactEventList(payload, options)
  if (Array.isArray(payload.matches)) compacted.matches = mapRecords(payload.matches, compactMatch)
  return compacted
}

function compactTimelineEntry(
  entry: JsonRecord,
  eventConvNames: unknown[],
  eventSource: unknown,
): JsonRecord {
  // With several conversations on the event, a listed name alone does not say which one
  // this entry belongs to, so it is redundant only when the entry also carries conv_id.
  const isConvRedundant =
    isMissing(entry.conv_name) ||
    (eventConvNames.includes(entry.conv_name) &&
      (eventConvNames.length === 1 || !isMissing(entry.conv_id)))
  const defaultSource = isMissing(eventSource) ? 'chat' : eventSource
  return omit(
    entry,
    (key, value) =>
      isEmpty(value) ||
      (isConvRedundant && key === 'conv_name') ||
      (isConvRedundant && key === 'source' && value === defaultSource),
  )
}

function compactEventDetail(payload: JsonRecord): JsonRecord {
  const { event } = payload
  if (!isRecord(event)) return { ...payload }
  const compacted = omitEmpty(event)
  if (Array.isArray(event.timeline)) {
    const convNames = Array.isArray(event.conv_names) ? event.conv_names : []
    compacted.timeline = mapRecords(event.timeline, (entry) =>
      compactTimelineEntry(entry, convNames, event.source),
    )
  }
  return { ...payload, event: compacted }
}

/**
 * Compacts a message-archive query payload by removing empty, default and duplicated
 * fields. The input is never mutated; unknown ops return it unchanged.
 */
export function compactArchiveResult(
  op: string,
  payload: Record<string, unknown>,
  options?: ArchiveCompactOptions,
): Record<string, unknown> {
  switch (op) {
    case 'thread':
      return compactThread(payload)
    case 'search':
      return compactSearch(payload)
    case 'events':
      return compactEventList(payload, options)
    case 'event_detail':
      return compactEventDetail(payload)
    case 'file_context':
      return compactFileContext(payload, options)
    default:
      return payload
  }
}
