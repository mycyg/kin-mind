import { BadRequestError } from './index.js'

/** Rows are chronological. Delta sync takes the earliest unseen page, backfill the latest older page. */
export function cursorPage<T>(rows: T[], params: URLSearchParams, seq: (row: T) => number, fallback = 40) {
  const before = Number(params.get('beforeSeq') ?? Number.MAX_SAFE_INTEGER)
  const since = Number(params.get('sinceSeq') ?? -1)
  const size = Number(params.get('limit') ?? fallback)
  if (![before, since, size].every(Number.isSafeInteger) || before < 0 || since < -1)
    throw new BadRequestError('分页参数无效')
  const limit = Math.min(200, Math.max(1, size))
  const matching = rows.filter(row => seq(row) > since && seq(row) < before)
  const page = since >= 0 ? matching.slice(0, limit) : matching.slice(-limit)
  return { page, hasMore: matching.length > limit,
    oldestSeq: page.length ? seq(page[0]) : null, newestSeq: page.length ? seq(page.at(-1)!) : null }
}
