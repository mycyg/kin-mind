/**
 * Pure helpers that keep conversation history compact: attachment filtering and
 * deduplication, folding of inline media paths on older lines, and same-day
 * timestamp shortening. No I/O, no clock access, no input mutation.
 */

export interface AttachmentRecord {
  path: string
  kind: 'image' | 'file' | 'video' | 'voice'
  timestampMs: number
  /** Pre-rendered bullet body without leading "- " */
  line: string
  /** Lowercased search haystack (line + caption + path + kind) */
  searchable: string
  /** True for failed, pending, needs-review, or unconfirmed deliveries */
  abnormal?: boolean
  /** True for normal voice TTS or sticker library copies */
  ephemeral?: boolean
}

export interface DatedDialogueLine {
  /** Local date key, e.g. "2026-01-15" */
  dateKey: string
  /** Short clock label, e.g. "14:20" */
  timeLabel: string
  /** Full date+time stamp, e.g. "2026-01-15 Thu 14:20" */
  fullStamp: string
  /** Optional relative suffix for the newest line, e.g. " (2h ago)" */
  relativeSuffix?: string
  text: string
}

export interface CompactDialogueResult {
  lines: Array<{ when: string; text: string }>
  /** Exact absolute paths preserved verbatim in the kept recent lines */
  shownPaths: Set<string>
}

export interface DefaultAttachmentSelection {
  kept: AttachmentRecord[]
  omittedCount: number
}

export interface AllAttachmentSelection {
  kept: AttachmentRecord[]
  totalMatched: number
  omittedCount: number
}

interface MediaTagMatch {
  start: number
  end: number
  tag: string
  label: string | undefined
  path: string
}

type FoldedTagFormatter = (tag: string, label: string | undefined, fileName: string) => string

const DEFAULT_MAX_RECENT = 3
const DEFAULT_ALL_LIMIT = 30
const MAX_ALL_LIMIT = 60
const DEFAULT_KEEP_RECENT_PATHS = 4
const DEFAULT_MEDIA_TAG_RE = /\[(image|file|video|voice)(?::([^\]]*))?\]\s*(\/[^\n\r]+)/g

export function isEphemeralAttachment(input: {
  kind: string
  stickerId?: string
  abnormal?: boolean
}): boolean {
  return !input.abnormal && (input.kind === 'voice' || Boolean(input.stickerId))
}

export function extractPathsFromText(text: string, mediaTagRe: RegExp): string[] {
  return [...new Set(findMediaTags(text, mediaTagRe).map((match) => match.path).filter(Boolean))]
}

export function selectDefaultAttachments(
  records: readonly AttachmentRecord[],
  inlineShownPaths: ReadonlySet<string>,
  maxRecent: number = DEFAULT_MAX_RECENT,
): DefaultAttachmentSelection {
  const candidates = dedupeNewestFirst(records).filter((record) => !record.ephemeral)
  const abnormalList = candidates.filter((record) => record.abnormal)
  const normalList = candidates.filter(
    (record) => !record.abnormal && !inlineShownPaths.has(record.path),
  )
  const cap = Math.max(0, Math.trunc(maxRecent))
  const recentNormal = normalList.slice(0, cap)
  return {
    // Failure alerts lead so they are visible immediately.
    kept: [...abnormalList, ...recentNormal],
    omittedCount: normalList.length - recentNormal.length,
  }
}

export function selectAllAttachments(
  records: readonly AttachmentRecord[],
  terms: readonly string[],
  limit: number = DEFAULT_ALL_LIMIT,
): AllAttachmentSelection {
  const needles = terms.map((term) => term.trim().toLowerCase()).filter(Boolean)
  // Ephemeral records stay hidden unless a search explicitly matches them.
  const matched = dedupeNewestFirst(records).filter((record) =>
    needles.length === 0
      ? !record.ephemeral
      : needles.some((needle) => record.searchable.includes(needle)),
  )
  const requested = Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_ALL_LIMIT
  const kept = matched.slice(0, Math.min(MAX_ALL_LIMIT, Math.max(1, requested)))
  return {
    kept,
    totalMatched: matched.length,
    omittedCount: matched.length - kept.length,
  }
}

export function compactDialogueLines(
  lines: readonly DatedDialogueLine[],
  options: {
    keepRecentPaths?: number
    foldOlderPaths?: boolean
    mediaTagRe?: RegExp
    formatFoldedTag?: FoldedTagFormatter
  } = {},
): CompactDialogueResult {
  const {
    keepRecentPaths = DEFAULT_KEEP_RECENT_PATHS,
    foldOlderPaths = true,
    mediaTagRe = DEFAULT_MEDIA_TAG_RE,
    formatFoldedTag = defaultFoldedTag,
  } = options
  const recentStart = Math.max(0, lines.length - Math.max(0, Math.trunc(keepRecentPaths)))
  const shownPaths = new Set<string>()
  let prevDateKey = ''

  const out = lines.map((line, index) => {
    let text = line.text
    if (foldOlderPaths && index < recentStart) {
      text = foldMediaPaths(text, mediaTagRe, formatFoldedTag)
    } else {
      for (const path of extractPathsFromText(text, mediaTagRe)) shownPaths.add(path)
    }

    let when = line.dateKey === prevDateKey ? line.timeLabel : line.fullStamp
    prevDateKey = line.dateKey
    if (index === lines.length - 1) when += line.relativeSuffix ?? ''

    return { when, text }
  })

  return { lines: out, shownPaths }
}

/** One record per exact path, newest first; equal timestamps keep the order paths first appear. */
function dedupeNewestFirst(records: readonly AttachmentRecord[]): AttachmentRecord[] {
  const byPath = new Map<string, AttachmentRecord>()
  for (const record of records) {
    const current = byPath.get(record.path)
    const winner = current && !supersedes(record, current) ? current : record
    // A path is ephemeral only while every record merged into it is ephemeral and
    // normal, so one durable or abnormal record is enough to keep it listed.
    const ephemeral = isDisposable(record) && (!current || isDisposable(current))
    byPath.set(
      record.path,
      Boolean(winner.ephemeral) === ephemeral ? winner : { ...winner, ephemeral },
    )
  }
  return [...byPath.values()].sort((a, b) => b.timestampMs - a.timestampMs)
}

/** Abnormal beats normal; otherwise strictly newer wins, so ties keep the earlier input. */
function supersedes(candidate: AttachmentRecord, current: AttachmentRecord): boolean {
  const candidateAbnormal = Boolean(candidate.abnormal)
  if (candidateAbnormal !== Boolean(current.abnormal)) return candidateAbnormal
  return candidate.timestampMs > current.timestampMs
}

function isDisposable(record: AttachmentRecord): boolean {
  return Boolean(record.ephemeral) && !record.abnormal
}

/**
 * Locate every media tag; `path` is trimmed and may be empty with a custom regex. Expects
 * `(tag, label, path)` groups; with fewer than three the last group is the path, any group
 * before it is the tag, and a missing tag reads as "file".
 */
function findMediaTags(text: string, mediaTagRe: RegExp): MediaTagMatch[] {
  // A fresh global clone starts at index 0 and never touches the caller's lastIndex.
  const flags = mediaTagRe.flags.includes('g') ? mediaTagRe.flags : `${mediaTagRe.flags}g`
  const found: MediaTagMatch[] = []
  for (const match of text.matchAll(new RegExp(mediaTagRe.source, flags))) {
    const pathGroup = Math.min(3, match.length - 1)
    const start = match.index ?? 0
    found.push({
      start,
      end: start + match[0].length,
      tag: (pathGroup > 1 ? match[1] : undefined) ?? 'file',
      label: pathGroup === 3 ? match[2] : undefined,
      path: (match[pathGroup] ?? '').trim(),
    })
  }
  return found
}

function foldMediaPaths(text: string, mediaTagRe: RegExp, format: FoldedTagFormatter): string {
  let out = ''
  let cursor = 0
  for (const { start, end, tag, label, path } of findMediaTags(text, mediaTagRe)) {
    out += text.slice(cursor, start) + format(tag, label, baseName(path))
    cursor = end
  }
  return out + text.slice(cursor)
}

function defaultFoldedTag(tag: string, label: string | undefined, fileName: string): string {
  return `[${tag}: ${label?.trim() || fileName}]`
}

/** Last non-empty segment, so a trailing slash still leaves a usable name. */
function baseName(path: string): string {
  const segments = path.split('/').filter(Boolean)
  return segments[segments.length - 1] ?? path
}
