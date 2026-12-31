import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isKinRef, type SensitiveRefStore } from '../sensitive-refs.js'
import { internalId } from './orchestrator-config.js'
import { seatOutcome, type RoomBatchEntry, type RoomEvent } from './room.js'
import { readState, saveState } from './workspace.js'

export const OUTPUT_PAGE_CODE_POINTS = 4000
type ResolveRef = (ref: string) => string | { text: string; sourceIds?: readonly string[] } | null | undefined

function resolveBody(ref: string, resolve?: ResolveRef) {
  const result = resolve?.(ref)
  if (result == null) throw Error('output-reference-unavailable')
  return typeof result === 'string' ? { text: result, sourceIds: [] } : result
}

export function projectOutputPrefix(text: string, runId: string, resolveRef?: ResolveRef) {
  const points = Array.from(isKinRef(text) ? resolveBody(text, resolveRef).text : text)
  return { summary: points.slice(0, OUTPUT_PAGE_CODE_POINTS).join(''), runId,
    truncated: points.length > OUTPUT_PAGE_CODE_POINTS, codePoints: points.length }
}

const work = z.object({ workId: internalId, generation: z.number().int().positive() })
const scopeSchema = z.union([work, z.object({ requestId: z.string().min(1), sessionId: z.string().min(1).optional() })])
export type OutputScope = z.infer<typeof scopeSchema>
function same(a: OutputScope, b: OutputScope) {
  return 'workId' in a ? 'workId' in b && a.workId === b.workId && a.generation === b.generation
    : 'requestId' in b && a.requestId === b.requestId && a.sessionId === b.sessionId
}
function outputKey(scope: OutputScope, runId: string) {
  return JSON.stringify('workId' in scope ? ['work', scope.workId, scope.generation, runId]
    : ['request', scope.requestId, scope.sessionId, runId])
}

const record = z.strictObject({
  runId: internalId, specialistId: internalId.optional(), seatIndex: z.number().int().nonnegative(),
  status: seatOutcome, codePoints: z.number().int().nonnegative(), file: z.string().optional(),
  resultRef: z.string().refine(isKinRef).optional(), sourceIds: z.array(z.string().min(1)), retracted: z.boolean().optional(),
})
const manifestSchema = z.strictObject({
  scope: scopeSchema, batchId: internalId.optional(), seats: z.array(record).nonempty(),
}).refine(({ scope, batchId, seats }) =>
  (batchId ? 'workId' in scope : seats.length === 1) &&
  new Set(seats.map(e => e.runId)).size === seats.length &&
  seats.every((e, i) => e.seatIndex === i && (!batchId || e.specialistId) &&
    (e.status === 'ok' && !e.retracted
      ? e.codePoints > 0 && (e.resultRef ? !e.file : e.file === i + '.txt')
      : !e.file && !e.resultRef && !e.codePoints)), 'invalid-output-manifest')
type Manifest = z.infer<typeof manifestSchema>
type Entry = z.infer<typeof record>
type Output = { runId: string; sourceIds?: readonly string[]; text?: string; resultRef?: string }
type Seat = Output & { specialistId: string; seatIndex: number; status: Entry['status'] }
type Batch = z.infer<typeof work> & { batchId: string; seats: readonly Seat[] }
type Location = { dir: string; manifest: Manifest }

export interface OutputStoreOptions {
  /** Return validated, unfiltered room history. Missing rooms are distinct from unavailable storage. */
  roomEvents?: (workId: string) => readonly RoomEvent[] | undefined
  /** Older rooms also contain speeches without an associated output. */
  expectsOutput?: (workId: string, event: RoomEvent) => boolean
  assertCurrent?: (scope: OutputScope, sourceIds: readonly string[]) => void
  refs?: Pick<SensitiveRefStore, 'get' | 'purgeBySources'>
  resolveRef?: ResolveRef
  protectSummary?: (summary: string, sourceIds: readonly string[], resultRef: string) => string
}

// A directory becomes recoverable only after its manifest is durable. The room alone reveals a batch.
function outputFile(dir: string, index: number) {
  const file = index + '.txt'
  const temp = join(dir, file + '.tmp')
  const fd = openSync(temp, 'wx', 0o600)
  let closed = false
  let summary = '', codePoints = 0
  return {
    append(text: string) {
      if (!text) return
      writeFileSync(fd, text)
      for (const point of text) if (++codePoints <= OUTPUT_PAGE_CODE_POINTS) summary += point
    },
    finish() {
      fsyncSync(fd)
      closeSync(fd)
      closed = true
      renameSync(temp, join(dir, file))
      return { file, summary, codePoints }
    },
    close() { if (!closed) closeSync(fd) },
  }
}

export function createOutputStore(rootDir: string, opts: OutputStoreOptions = {}) {
  mkdirSync(rootDir, { recursive: true, mode: 0o700 })
  const resolve = opts.resolveRef ?? ((ref: string) => opts.refs?.get(ref))
  const diagnosticsPath = join(rootDir, 'attempts.json')
  const attempt = z.object({ workId: internalId, generation: z.number(), runId: internalId, attemptId: internalId,
    specialistId: internalId, backend: z.string(), requestedAt: z.number(), slotAcquiredAt: z.number().optional(),
    processStartedAt: z.number().optional(), firstEventAt: z.number().optional(), endedAt: z.number(),
    nativeSessionId: internalId.optional(), effectiveMode: z.string(), health: z.string(), exitCode: z.number().nullable(),
    deniedAction: z.string().optional(), targetScope: z.string().optional(),
    resumable: z.boolean(), failureLayer: z.string().optional(), lastEvidenceAt: z.number().optional(),
    sourceIds: z.array(z.string()) })
  type Attempt = z.infer<typeof attempt>
  let attempts = readState(diagnosticsPath, z.array(attempt), [])
  function recordAttempt(input: Attempt) {
    opts.assertCurrent?.(input, input.sourceIds)
    const rows = [...attempts, attempt.parse(input)]
    saveState(diagnosticsPath, rows)
    attempts = rows
  }
  function purgeAttempts(matches: (row: Attempt) => boolean) {
    const rows = attempts.filter(row => !matches(row))
    if (rows.length !== attempts.length) saveState(diagnosticsPath, rows)
    attempts = rows
  }
  const index = new Map<string, Location>()
  const writing = new Set<{ scope: OutputScope; runId: string; sourceIds: string[] }>()
  const path = (dir: string) => join(dir, 'manifest.json')
  const load = (dir: string) => readState(path(dir), manifestSchema, null)
  const allocate = () => {
    const dir = join(rootDir, 'output-' + randomUUID())
    mkdirSync(dir, { mode: 0o700 })
    return dir
  }
  function scan() {
    const found: Location[] = [], abandoned: string[] = []
    for (const item of readdirSync(rootDir, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^output-[a-f0-9-]{36}$/.test(item.name)) continue
      const dir = join(rootDir, item.name)
      const manifest = load(dir)
      if (manifest) found.push({ dir, manifest })
      else abandoned.push(dir)
    }
    return { found, abandoned }
  }
  function register(location: Location) {
    for (const seat of location.manifest.seats) {
      if (seat.status !== 'ok' || seat.retracted) continue
      index.set(outputKey(location.manifest.scope, seat.runId), location)
    }
  }
  function reindex() {
    const entries = scan()
    index.clear()
    for (const location of entries.found) register(location)
    return entries
  }
  reindex()

  function publish(dir: string, value: Manifest) {
    const manifest = manifestSchema.parse(value)
    for (const seat of manifest.seats) opts.assertCurrent?.(manifest.scope, seat.sourceIds)
    for (const { manifest: old } of new Set(index.values())) {
      if (!same(old.scope, manifest.scope)) continue
      if (manifest.batchId && old.batchId === manifest.batchId)
        throw Error('duplicate-output-batch')
      if (manifest.seats.some(e => old.seats.some(s => s.runId === e.runId))) throw Error('duplicate-output-run')
    }
    saveState(path(dir), manifest)
    register({ dir, manifest })
  }

  function prepare(dir: string, output: Output, seatIndex = 0) {
    const { runId, text } = output
    const resultRef = output.resultRef ?? (isKinRef(text) ? text : undefined)
    const sources = new Set(output.sourceIds)
    const entry: Entry = { runId, seatIndex, status: 'ok', codePoints: 0, sourceIds: [] }
    let summary: string
    if (resultRef) {
      if (!isKinRef(resultRef)) throw Error('invalid-output-reference')
      const body = resolveBody(resultRef, resolve)
      for (const id of body.sourceIds ?? []) sources.add(id)
      const prefix = projectOutputPrefix(body.text, runId)
      summary = prefix.summary
      entry.codePoints = prefix.codePoints
      entry.resultRef = resultRef
    } else {
      if (!text) throw Error('missing-output')
      const writer = outputFile(dir, seatIndex)
      try {
        writer.append(text)
        const result = writer.finish()
        summary = result.summary
        entry.file = result.file
        entry.codePoints = result.codePoints
      } finally { writer.close() }
    }
    entry.sourceIds = [...sources]
    return { entry, summary }
  }

  function writeRunOutput(input: Output & { scope: OutputScope }) {
    const dir = allocate()
    try {
      const { entry, summary } = prepare(dir, input)
      publish(dir, { scope: input.scope, seats: [entry] })
      return { summary, runId: entry.runId, codePoints: entry.codePoints, truncated: entry.codePoints > OUTPUT_PAGE_CODE_POINTS }
    } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
  }

  /** Plain backend output only. Managed references go through writeRunOutput. */
  async function writeRunStream(input: { scope: OutputScope; runId: string; sourceIds?: readonly string[] },
    chunks: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>) {
    const pendingRun = { scope: scopeSchema.parse(input.scope), runId: internalId.parse(input.runId),
      sourceIds: [...new Set(input.sourceIds)] }
    const dir = allocate()
    let writer: ReturnType<typeof outputFile> | undefined
    writing.add(pendingRun)
    try {
      writer = outputFile(dir, 0)
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      let pending = ''
      for await (const chunk of chunks) {
        if (!writing.has(pendingRun)) throw Error('output-withdrawn')
        const text = pending + (typeof chunk === 'string' ? decoder.decode() + chunk : decoder.decode(chunk, { stream: true }))
        pending = /[\uD800-\uDBFF]$/.test(text) ? text.slice(-1) : ''
        writer.append(pending ? text.slice(0, -1) : text)
      }
      if (!writing.has(pendingRun)) throw Error('output-withdrawn')
      writer.append((pending ? '\uFFFD' : '') + decoder.decode())
      const { file, summary, codePoints } = writer.finish()
      const { runId, scope, sourceIds } = pendingRun
      publish(dir, { scope, seats: [{ runId, file, seatIndex: 0, status: 'ok', codePoints, sourceIds }] })
      return { runId, summary, codePoints, truncated: codePoints > OUTPUT_PAGE_CODE_POINTS }
    } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
    finally { writing.delete(pendingRun); writer?.close() }
  }

  function stageBatch(input: Batch, sealed = false): RoomBatchEntry[] {
    const scope = work.parse(input)
    const batchId = internalId.parse(input.batchId)
    const seats = [...input.seats].sort((a, b) => a.seatIndex - b.seatIndex)
    if (!sealed && !seats.some(s => s.status === 'ok')) return []
    if (seats.some((s, i) => s.seatIndex !== i) ||
      new Set(seats.map(s => s.runId)).size !== seats.length ||
      new Set(seats.map(s => s.specialistId)).size !== seats.length) throw Error('invalid-output-batch')
    const dir = allocate()
    try {
      const entries: Entry[] = []
      const rows = seats.map(seat => {
        const { runId, specialistId, seatIndex, status } = seat
        let message: string | undefined
        if (status === 'ok') {
          const { entry, summary } = prepare(dir, seat, seatIndex)
          entries.push({ ...entry, specialistId })
          message = summary
          if (entry.resultRef) {
            message = entry.codePoints <= OUTPUT_PAGE_CODE_POINTS ? entry.resultRef
              : opts.protectSummary?.(summary, entry.sourceIds, entry.resultRef)
            if (!isKinRef(message) || (entry.codePoints > OUTPUT_PAGE_CODE_POINTS && message === entry.resultRef))
              throw Error('protected-summary-required')
          }
        } else {
          entries.push({ runId, specialistId, seatIndex, status, codePoints: 0, sourceIds: [...new Set(seat.sourceIds)] })
        }
        return { batchId, generation: scope.generation, runId, specialistId, seatIndex,
          seatTotal: seats.length, seatOutcome: status, message }
      })
      publish(dir, { scope, batchId, seats: entries })
      return rows
    } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
  }

  function batchRows({ scope, batchId, seats }: Manifest, history: readonly RoomEvent[]) {
    if (!batchId || !('workId' in scope)) throw Error('invalid-output-batch')
    const rows = history.filter(e => e.generation === scope.generation && e.batchId === batchId)
    if (!rows.length) return []
    if (rows.length !== seats.length || seats.some((s, i) => {
      const row = rows[i]
      return row.seq !== rows[0].seq + i || row.seatTotal !== seats.length || row.seatIndex !== i ||
        row.seatOutcome !== s.status || row.runId !== s.runId || row.specialistId !== s.specialistId ||
        row.kind !== (s.status === 'ok' && !row.retracted ? 'speech' : 'status')
    })) throw Error('incomplete-output-batch')
    return rows
  }

  function readBody(dir: string, seat: Entry, resolveRef = resolve) {
    const file = seat.file && join(dir, seat.file)
    if (file && !lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error('output-file-missing')
    const text = file ? readFileSync(file, 'utf8') : resolveBody(seat.resultRef!, resolveRef).text
    const points = Array.from(text)
    if (points.length !== seat.codePoints) throw Error('incomplete-output')
    return points
  }

  type ReadRequest = { runId: string; offset?: number; scope: OutputScope; resolveRef?: ResolveRef }

  function authorizedOutput({ runId, scope, offset = 0 }: ReadRequest) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw RangeError('offset 必须是非负安全整数')
    const key = outputKey(scopeSchema.parse(scope), runId)
    if (!index.has(key)) reindex()
    const dir = index.get(key)?.dir
    const manifest = dir && load(dir)
    if (!dir || !manifest || !same(manifest.scope, scope)) throw Error('output-unavailable')
    const seat = manifest.seats.find(e => e.runId === runId)
    if (!seat || seat.status !== 'ok' || seat.retracted) throw Error('output-unavailable')
    opts.assertCurrent?.(manifest.scope, seat.sourceIds)
    if ('workId' in manifest.scope) {
      const { generation } = manifest.scope
      const history = opts.roomEvents?.(manifest.scope.workId) ?? []
      if (manifest.batchId) {
        const row = batchRows(manifest, history)[seat.seatIndex]
        if (!row || row.sealed || row.retracted) throw Error('output-not-revealed')
      } else if (history.some(e => e.generation === generation && e.runId === runId && e.retracted))
        throw Error('output-unavailable')
    }
    return { dir, seat }
  }

  function readRunOutput(request: ReadRequest) {
    const rows = attempts.filter(a => same(a, request.scope) && a.runId === request.runId)
    if (rows.length && !index.has(outputKey(request.scope, request.runId))) {
      opts.assertCurrent?.(request.scope, rows.flatMap(r => r.sourceIds))
      if (!Number.isSafeInteger(request.offset ?? 0) || (request.offset ?? 0) < 0) throw RangeError('offset')
      const diagnostics = rows.map(({ sourceIds, nativeSessionId, ...row }) => row)
      return { ...page(request, Array.from(JSON.stringify(diagnostics))), diagnostics }
    }
    const { dir, seat } = authorizedOutput(request)
    if ((request.offset ?? 0) > seat.codePoints) throw RangeError('offset 超出全文码点范围')
    const result = page(request, readBody(dir, seat, request.resolveRef))
    return rows.length ? { ...result, diagnostics: rows.map(({ sourceIds, nativeSessionId, ...row }) => row) } : result
  }

  function readSanitizedOutput(request: ReadRequest, readSafe: () => string | undefined) {
    try {
      authorizedOutput(request)
      const safe = readSafe()
      if (safe !== undefined) return page(request, Array.from(safe))
    } catch (error) {
      if (error instanceof RangeError) throw error
      throw Error('sanitized-output-unavailable', { cause: error })
    }
    throw Error('sanitized-output-unavailable')
  }

  function page({ runId, offset = 0 }: ReadRequest, points: string[]) {
    if (offset > points.length) throw RangeError('offset 超出全文码点范围')
    const end = offset + OUTPUT_PAGE_CODE_POINTS
    return { runId, offset, codePoints: points.length, text: points.slice(offset, end).join(''),
      ...(end < points.length && { nextOffset: end }) }
  }

  function discard({ dir, manifest }: Location) {
    for (const { runId } of manifest.seats) index.delete(outputKey(manifest.scope, runId))
    rmSync(dir, { recursive: true, force: true })
  }
  function retract(location: Location, matches: (e: Entry) => boolean) {
    const { dir, manifest } = location
    const removed = manifest.seats.filter(e => !e.retracted && matches(e))
    if (!removed.length) return []
    if (!manifest.batchId) discard(location)
    else {
      // Keep only seat identities for matching the surviving rows against the original commit.
      const seats = manifest.seats.map(e => removed.includes(e) ? {
        seatIndex: e.seatIndex, runId: e.runId, specialistId: e.specialistId, status: e.status,
        retracted: true, codePoints: 0, sourceIds: [],
      } : e)
      saveState(path(dir), { ...manifest, seats })
      for (const e of removed) index.delete(outputKey(manifest.scope, e.runId))
      register({ dir, manifest: { ...manifest, seats } })
      for (const e of removed) if (e.file) rmSync(join(dir, e.file), { force: true })
    }
    return removed.map(e => e.runId)
  }
  function removeRun(runId: string, scope?: OutputScope) {
    purgeAttempts(a => a.runId === runId && (!scope || same(scope, a)))
    for (const run of writing) if (run.runId === runId && (!scope || same(scope, run.scope))) writing.delete(run)
    return scan().found.flatMap(location => scope && !same(scope, location.manifest.scope) ? []
      : retract(location, e => e.runId === runId))
  }
  function purgeBySources(sourceIds: Iterable<string>) {
    const erased = new Set(sourceIds)
    purgeAttempts(a => a.sourceIds.some(id => erased.has(id)))
    for (const run of writing) if (run.sourceIds.some(id => erased.has(id))) writing.delete(run)
    opts.refs?.purgeBySources(erased)
    return scan().found.flatMap(location => retract(location, e => e.sourceIds.some(id => erased.has(id))))
  }
  function purgeWork(workId: string, generation?: number) {
    const removed: string[] = []
    const matches = (scope: OutputScope) => 'workId' in scope && scope.workId === workId &&
      (generation === undefined || generation === scope.generation)
    purgeAttempts(matches)
    for (const run of writing) if (matches(run.scope)) writing.delete(run)
    for (const location of scan().found) {
      const { scope, seats } = location.manifest
      if (matches(scope)) {
        discard(location)
        removed.push(...seats.filter(s => !s.retracted).map(s => s.runId))
      }
    }
    return removed
  }

  /** At startup, before accepting writers. Include rooms with no remaining manifest in workIds. */
  function recover(workIds: Iterable<string> = []) {
    const { found, abandoned } = reindex()
    const problems: string[] = [], orphaned: Location[] = []
    const histories = new Map<string, readonly RoomEvent[]>()
    const ids = new Set(workIds)
    for (const { manifest: { scope } } of found) if ('workId' in scope) ids.add(scope.workId)
    for (const id of ids) {
      const history = opts.roomEvents?.(id)
      if (!history) {
        if (found.some(({ manifest: m }) => m.batchId && 'workId' in m.scope && m.scope.workId === id))
          problems.push('room-unavailable:' + id)
        continue
      }
      histories.set(id, history)
      const missing = new Set<string>()
      for (const row of history) {
        if (row.retracted) continue
        if (row.batchId) {
          if (!found.some(({ manifest: m }) => m.batchId === row.batchId && 'workId' in m.scope &&
            m.scope.workId === id && m.scope.generation === row.generation)) missing.add(row.batchId)
        } else if (opts.expectsOutput?.(id, row) &&
          !index.has(outputKey({ workId: id, generation: row.generation }, row.runId))) missing.add(row.runId)
      }
      for (const key of missing) problems.push('missing-output-manifest:' + key)
    }
    for (const location of found) {
      const { dir, manifest } = location
      const { scope, batchId, seats } = manifest
      const history = 'workId' in scope ? histories.get(scope.workId) : undefined
      if (history && batchId) {
        let rows
        try { rows = batchRows(manifest, history) }
        catch { problems.push('incomplete-output-batch:' + batchId); continue }
        if (!rows.length) { orphaned.push(location); continue }
        retract(location, e => !!rows[e.seatIndex].retracted)
      } else if (history && 'workId' in scope && history.some(e => e.generation === scope.generation &&
        e.runId === seats[0].runId && e.retracted)) {
        discard(location)
        continue
      }
      const current = load(dir)!
      for (const seat of current.seats) {
        if (seat.retracted || seat.status !== 'ok' || (seat.resultRef && !opts.resolveRef && !opts.refs)) continue
        try { readBody(dir, seat) }
        catch { problems.push('output-unavailable:' + seat.runId) }
      }
      const files = new Set(current.seats.map(s => s.file))
      for (const file of readdirSync(dir)) {
        if (!files.has(file) && /^(?:\d+\.txt(?:\.tmp)?|manifest\.json\.[a-f0-9-]{36})$/.test(file))
          abandoned.push(join(dir, file))
      }
    }
    for (const location of orphaned) discard(location)
    for (const item of abandoned) rmSync(item, { recursive: true, force: true })
    return { problems, removed: orphaned.length + abandoned.length }
  }

  function trackedSources() {
    return [...new Set([...attempts.flatMap(a => a.sourceIds), ...scan().found.flatMap(({ manifest }) => manifest.seats.flatMap(e => e.sourceIds))])]
  }
  const hasAttempt = (scope: OutputScope, runId: string) => attempts.some(a => same(a, scope) && a.runId === runId)
  return { hasAttempt, recordAttempt, writeRunOutput, writeRunStream, stageBatch, readRunOutput, readSanitizedOutput, recover, rebuildIndex() { reindex() }, trackedSources,
    removeRun, purgeBySources, purgeWork, purgeGeneration: (workId: string, generation: number) => purgeWork(workId, generation) }
}
