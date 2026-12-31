import type { Host } from './index.js'

const routes = new Set(['impressions/refresh', 'traits/consolidate', 'memory/sleep/run', 'wechat-archive/sync', 'health/check']
  .map(name => '/api/kin/' + name))
export const isOperationRoute = (path: string) => routes.has(path)

export type Progress = (patch: Partial<{
  doneBatches: number
  remainingDirty: boolean
  processedPeople: number
  remainingPeople: number
}>) => void

type Operation = {
  progress?: Parameters<Progress>[0]
  operationId: string
  key?: string
  state: 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'
  result?: unknown
  code?: string
  error?: string
}
const file = 'operations.json'
const active = (row: Operation) => row.state === 'queued' || row.state === 'running'

function compactSleep(result: Record<string, unknown>) {
  const { run_id, archived, synthesized, skipped, status, archive_proposed } = result
  const archive_ids = Array.isArray(archive_proposed)
    ? archive_proposed.map(entry => entry?.archive_id).filter(id => typeof id === 'string')
    : result.archive_ids
  return { run_id, archived, synthesized, skipped, status, archive_ids }
}

export function operations(host: Pick<Host, 'load' | 'save' | 'route' | 'log' | 'onForgot'>) {
  const rows = host.load<Operation[]>(file, [])
  let forgotten = 0
  const liveSleep = new WeakMap<Operation, unknown>()
  const save = () => {
    let terminal = 0
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!active(rows[i]!) && ++terminal > 50) rows.splice(i, 1)
    }
    host.save(file, rows)
  }
  host.onForgot(ids => {
    forgotten++
    for (const row of rows) {
      liveSleep.delete(row)
      if (!row.result) continue
      const snapshot = JSON.stringify(row.result)
      if (row.key?.includes('/memory/sleep/run') || row.key?.includes('/impressions/refresh')
        || (typeof row.result === 'object' && ('archive_ids' in row.result || 'refreshed' in row.result))
        || ids.some(id => snapshot.includes(id))) delete row.result
    }
    save()
  })
  // The DSH connection registry matches exact paths, including after a restart.
  function expose({ operationId }: Operation) {
    host.route('/api/kin/operations/' + operationId, { GET: async () => {
      const row = rows.find(item => item.operationId === operationId)
      if (!row) return Response.json({ error: '操作记录已清理' }, { status: 404 })
      const { key, ...status } = row
      if (liveSleep.has(row)) status.result = liveSleep.get(row)
      else if (row.result && typeof row.result === 'object' && 'archive_ids' in row.result && Array.isArray(row.result.archive_ids)) {
        // A client polling across a restart still needs the archive IDs for undo.
        status.result = { ...row.result, archive_proposed: row.result.archive_ids.map(archive_id => ({ archive_id })) }
      }
      return Response.json(status, { headers: { 'Cache-Control': 'no-store' } })
    } }, { allowBeforeReady: true })
  }
  let recovered = rows.length > 50
  for (const row of rows) {
    if (active(row)) {
      Object.assign(row, { state: 'failed', code: 'host_restarted', error: '主机重启，请核对结果' })
      recovered = true
    }
    if (row.result && typeof row.result === 'object' && 'archive_proposed' in row.result) {
      row.result = compactSleep(row.result)
      recovered = true
    }
  }
  if (recovered) save()
  rows.forEach(expose)

  async function run(row: Operation, path: string, handler: (progress: Progress) => Promise<unknown>) {
    const generation = forgotten
    try {
      row.state = 'running'
      save()
      const result = await handler(patch => {
        if (row.state !== 'running') return
        row.progress = { ...row.progress, ...patch }
        save()
      }) as Record<string, unknown> | null
      const partial = result?.hasMore === true || result?.has_more === true || result?.remainingDirty === true ||
        (typeof result?.remainingDirty === 'number' && result.remainingDirty > 0) ||
        (Array.isArray(result?.failed) && result.failed.length > 0)
      if (result?.state === 'cancelled') row.state = 'cancelled'
      else if (!partial && (result?.ok === false || result?.state === 'failed'))
        Object.assign(row, { state: 'failed', code: result.code ?? 'operation_failed', error: result.error ?? '操作失败' })
      else row.state = partial || result?.state === 'partial' ? 'partial' : 'completed'
      if (generation === forgotten) {
        if (path.endsWith('/memory/sleep/run') && result) {
          liveSleep.set(row, result)
          row.result = compactSleep(result)
        } else row.result = result
      }
    } catch (error) {
      const e = error as Error & { code?: string }
      row.state = e?.name === 'AbortError' ? 'cancelled' : 'failed'
      row.code = e?.code ?? 'operation_failed'
      row.error = e?.message ?? '操作失败'
    }
    // Retain the latest completions even when an older job took longer.
    rows.splice(rows.indexOf(row), 1)
    rows.push(row)
    save()
  }

  return async (path: string, request: Request, handler: (req: Request, progress?: Progress) => Promise<unknown>) => {
    if (request.method !== 'POST' || !isOperationRoute(path)) return handler(request)
    const body = await request.clone().json().catch(() => null)
    if (body?.async !== true) return handler(request)
    const id = typeof body.requestId === 'string' && body.requestId.trim()
    const field = path.endsWith('/refresh') ? String(body.personId ?? '').trim() || (body.all === true || body.mode === 'all' ? 'all' : '') :
      path.endsWith('/sync') ? body.forceEventize === true : null
    const key = id ? JSON.stringify([path, id, field]) : undefined
    let row = key ? rows.find(r => r.key === key) : undefined
    if (!row) {
      const created: Operation = { operationId: crypto.randomUUID(), key, state: 'queued' }
      rows.push(created)
      try { save() } catch (error) { rows.pop(); throw error }
      expose(created)
      const detached = new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(body) })
      setImmediate(() => void run(created, path, progress => handler(detached, progress)).catch(error => host.log('保存操作结果失败 ' + error)))
      row = created
    }
    return Response.json({ accepted: true, operationId: row.operationId, state: row.state }, { status: 202, headers: { 'Cache-Control': 'no-store' } })
  }
}
