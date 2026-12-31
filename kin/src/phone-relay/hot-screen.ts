import { createHash, randomUUID } from 'node:crypto'
import type { Host } from '../index.js'
import type { AmbientSnapshot } from '../ambient.js'
import { WITHDRAWN } from '../sensitive-refs.js'
import { chatHistory } from './chat-stream.js'

type Ask = { id?: string; askId?: string; kind?: string; tool?: string }
type Task = { id: string; label: string; tainted?: string | boolean; state: string; generation?: number; pendingApprovalCount?: number
  asks?: Ask[]; waiting?: Ask[] }
type HotCalendarInput = {
  id: string; kind: string; title: string; at?: string; until?: string; done?: boolean
  cycleId?: string; cycleState?: string; purpose?: string; predictedFor?: string; noteCode?: string
}
type Push = (frame: Record<string, unknown>) => Promise<void>
const maxBytes = 128 * 1024
const NOTIFIED_FILE = 'phone-relay-notified.json'
const WEATHER_DEDUP_TTL_MS = 48 * 3_600_000
type WeatherAlertInput = { id?: string; typeName?: string; levelLabel?: string; headline?: string; expireTime?: string }
function weatherAlertKey(alert: WeatherAlertInput): string {
  const type = typeof alert.typeName === 'string' ? alert.typeName.trim() : ''
  const level = typeof alert.levelLabel === 'string' ? alert.levelLabel.trim() : ''
  if (type && level) return `weather:${type}|${level}`
  const id = typeof alert.id === 'string' ? alert.id.trim() : ''
  if (id) return `weather-id:${id}`
  return `weather-text:${String(alert.headline ?? '').trim()}`
}
function weatherAlertUntil(alert: WeatherAlertInput, now: number): number {
  const exp = typeof alert.expireTime === 'string' ? Date.parse(alert.expireTime) : NaN
  return Number.isFinite(exp) && exp > now ? Math.min(exp, now + 7 * 24 * 3_600_000) : now + WEATHER_DEDUP_TTL_MS
}
const scrub = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/@kin-ref:[\w-]*/g, WITHDRAWN))
const LEGACY_PERIOD_RE = /(?:生理期|月经|例假|姨妈|经期)/
const KIN_CYCLE_CLAUSE_RE = /[；;][^；;\n]*\bkin_cycle\b[^\n]*/g
const KIN_CYCLE_CALL_RE = /\bkin_cycle\s*\([^)\n]*\)?/g

function sanitizeHotCalendarTitle(item: HotCalendarInput): string {
  const fallback = item.kind === 'reminder' ? '周期提醒' : '周期事项'
  const raw = typeof item.title === 'string' ? item.title : ''
  if (item.purpose === 'period') return fallback
  if (!item.purpose && (item.kind === 'cycle' || item.cycleId) && LEGACY_PERIOD_RE.test(raw)) return fallback
  const cleaned = raw.replace(KIN_CYCLE_CLAUSE_RE, '').replace(KIN_CYCLE_CALL_RE, '').trim()
  return cleaned || ((item.kind === 'cycle' || item.cycleId) ? fallback : raw.trim())
}

// Send the phone's weather fields without per-read clocks and continuously moving sky angles.
function phoneWeather(snapshot?: AmbientSnapshot) {
  if (!snapshot) return null
  const { ok, source, stale, now, hourly24, warnings, location } = snapshot
  const { ageSec, updatedAt, ...place } = location ?? { ageSec: undefined, updatedAt: undefined }
  return { ok, source, stale, now, hourly24, warnings, location: location ? place : null }
}

export async function compileHotScreenBundle(host: Host, rev = Date.now(), signal = new AbortController().signal) {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  end.setDate(end.getDate() + 7)
  async function read(path: string) {
    const response = await host.dispatchRoute(new Request('https://kin.local/api/kin/' + path, { signal }))
    return response.ok ? await response.json() : {}
  }
  // Reading /home would mark the owner present even when the phone is asleep.
  const [presence, ambient, history, agenda, work, diary, dreams, letters, notes] = await Promise.all([
    host.mind.call('read', { projection: 'page' }), host.ctx.get('kinAmbient')?.snapshot?.(),
    chatHistory(host, new URLSearchParams({ limit: '40' }), signal),
    host.ctx.get('kinCalendar')?.items(start, end) ?? [], read('work?limit=40'),
    read('diary'), read('dreams'), read('letters'), read('window-notes'),
  ])
  const state = presence.state ?? {}
  const studioRoomTails: Record<string, unknown[]> = {}
  const tasks = (work.work ?? []) as Task[]
  const asksOf = (t: Task) => t.asks ?? t.waiting ?? []
  const studioActive = await Promise.all(tasks.filter((t, i) => i < 5 || t.state === 'running' || t.pendingApprovalCount || asksOf(t).length).map(async t => {
    const asks = asksOf(t)
    const pendingApprovalCount = typeof t.pendingApprovalCount === 'number' && Number.isFinite(t.pendingApprovalCount)
      ? Math.max(0, Math.floor(t.pendingApprovalCount))
      : asks.length
    const needsApproval = pendingApprovalCount > 0 || asks.length > 0
    const generation = typeof t.generation === 'number' && Number.isFinite(t.generation) ? t.generation : 1
    if (t.tainted) {
      return { id: t.id, generation, tainted: true as const, state: t.state, needsApproval, pendingApprovalCount }
    }
    const room = await read('work/room?id=' + encodeURIComponent(t.id) + '&limit=15')
    studioRoomTails[t.id] = (room.events ?? []).slice(-15)
    return { id: t.id, label: t.label, state: t.state, generation, needsApproval, pendingApprovalCount,
      asks: asks.map(a => ({ id: a.askId ?? a.id ?? t.id, kind: a.kind ?? 'approval', toolName: a.tool })) }
  }))
  const pages = (kind: string, rows: Record<string, string>[] = []) => rows.slice(0, 8).map(row => ({
    kind, id: row.id ?? row.source_id, at: row.at ?? row.unlock_at ?? row.created_at,
    title: kind === 'letter' ? '时光信' : (row.title ?? row.topic ?? row.text ?? '').slice(0, 100),
  }))
  const bundle = scrub({
    type: 'hot_screen_push', rev, etag: 'kin-' + rev, capturedAt: new Date().toISOString(),
    sessionId: history.sessionId ?? null,
    presence: { affect: state.affect_layers, whisper: state.appraisal_summary, dimensions: state.dimensions,
      rhythm: state.rhythm, drives: presence.drives, heartbeat: host.heartbeat.beats },
    ambient: phoneWeather(ambient), dialogueTail: history.turns,
    calendar7d: (agenda as HotCalendarInput[]).filter(i => i.kind !== 'work' && i.at).map(item => {
      const { id, kind, at, until, done, cycleState, cycleId, purpose, predictedFor, noteCode } = item
      return {
        id, kind, title: sanitizeHotCalendarTitle(item), at, until, done, cycleState,
        ...(typeof cycleId === 'string' && cycleId ? { cycleId } : {}),
        ...(typeof purpose === 'string' && purpose ? { purpose } : {}),
        ...(typeof predictedFor === 'string' && predictedFor ? { predictedFor } : {}),
        ...(typeof noteCode === 'string' && noteCode ? { noteCode } : {}),
      }
    }),
    pagesPreview: [...pages('diary', diary.entries), ...pages('dream', dreams.dreams), ...pages('letter', letters.items),
      ...pages('note', notes.notes)].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 8),
    studioActive, studioRoomTails, truncatedSections: [] as string[],
  })
  const markTruncated = (section: string) => {
    if (!bundle.truncatedSections.includes(section)) bundle.truncatedSections.push(section)
  }
  const oversized = () => Buffer.byteLength(JSON.stringify(bundle), 'utf8') > maxBytes
  while (oversized()) {
    const tails = Object.values(bundle.studioRoomTails)
    if (tails.some(t => t.length)) {
      markTruncated('studioRoomTails')
      for (const tail of tails) tail.splice(0, Math.ceil(tail.length / 2))
    } else if (Object.keys(bundle.studioRoomTails).length) {
      markTruncated('studioRoomTails')
      for (const k of Object.keys(bundle.studioRoomTails)) delete bundle.studioRoomTails[k]
    } else if (bundle.pagesPreview.length) {
      markTruncated('pagesPreview')
      bundle.pagesPreview.pop()
    } else if (bundle.dialogueTail.length) {
      markTruncated('dialogueTail')
      bundle.dialogueTail.splice(0, Math.ceil(bundle.dialogueTail.length / 4))
    } else if (bundle.calendar7d.length) {
      markTruncated('calendar7d')
      bundle.calendar7d.splice(Math.floor(bundle.calendar7d.length / 2))
    } else if (bundle.ambient) {
      markTruncated('ambient')
      bundle.ambient = null
    } else if (Object.keys(bundle.presence).length) {
      markTruncated('presence')
      for (const k of Object.keys(bundle.presence)) Reflect.deleteProperty(bundle.presence, k)
    } else if (bundle.studioActive.length) {
      markTruncated('studioActive')
      bundle.studioActive.pop()
    } else throw Error('hot-screen-too-large')
  }
  return bundle
}

export function hotContentHash({ rev, etag, capturedAt, ...visible }: Record<string, unknown>) {
  const canonical = JSON.stringify(visible, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  return createHash('sha256').update(canonical).digest('hex')
}

export class HotScreenPublisher {
  private timer?: NodeJS.Timeout
  private heartbeat?: NodeJS.Timeout
  private dirty = false
  private current?: AbortController
  private rev = Date.now()
  private lastHash?: string
  private pushedAt = 0
  private notified: Set<string>
  private notifiedWeather: Map<string, number>
  constructor(
    private host: Host,
    private push: Push,
    shared?: { notified?: Set<string>; weather?: Map<string, number> },
  ) {
    this.notified = shared?.notified ?? new Set<string>()
    this.notifiedWeather = shared?.weather ?? this.loadNotifiedWeather()
  }
  private loadNotifiedWeather(): Map<string, number> {
    const out = new Map<string, number>()
    const now = Date.now()
    const raw = typeof this.host.load === 'function' ? this.host.load<Record<string, unknown>>(NOTIFIED_FILE, {}) : {}
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, until] of Object.entries(raw)) {
        if (typeof until === 'number' && Number.isFinite(until) && until > now) out.set(key, until)
      }
    }
    return out
  }
  private saveNotifiedWeather(now: number) {
    for (const [key, until] of this.notifiedWeather) {
      if (!Number.isFinite(until) || until <= now) this.notifiedWeather.delete(key)
    }
    if (typeof this.host.save === 'function') {
      this.host.save(NOTIFIED_FILE, Object.fromEntries(this.notifiedWeather))
    }
  }
  start() {
    this.heartbeat = setInterval(() => this.changed(), 900_000).unref()
    this.changed(true)
  }
  stop() {
    clearInterval(this.heartbeat)
    clearTimeout(this.timer)
    this.timer = undefined
    this.dirty = false
    this.current?.abort()
    this.current = undefined
  }
  revoked() {
    this.current?.abort()
    this.current = undefined
    this.dirty = false
    this.lastHash = undefined
    this.changed(true)
  }
  changed(immediate = false) {
    // A burst can share the next snapshot, but must not postpone a revocation or a keep-alive.
    if (this.timer && !immediate) return
    if (this.current) { this.dirty = true; return }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.publish()
    }, immediate ? 0 : 3500).unref()
  }
  async alert(kind: 'approval' | 'question' | 'proactive' | 'weather_warn' | 'task_completed', targetId?: string, tainted = false, titleHint?: string) {
    await this.push(scrub({ type: 'alert_push', alertId: randomUUID(), kind, createdAt: new Date().toISOString(),
      titleHint: tainted ? (kind === 'task_completed' ? '私密任务已结束' : '私密任务有新进展') : titleHint?.slice(0, 160), targetId, tainted }))
  }
  private async publish() {
    const controller = this.current = new AbortController()
    try {
      const bundle = await compileHotScreenBundle(this.host, this.rev, controller.signal)
      if (this.current !== controller || controller.signal.aborted) return
      const hash = hotContentHash(bundle)
      if (hash !== this.lastHash) {
        bundle.rev = ++this.rev
        bundle.etag = 'kin-' + bundle.rev
      } else if (Date.now() - this.pushedAt < 45 * 60_000) return
      await this.push(bundle)
      if (this.current !== controller || controller.signal.aborted) return
      this.lastHash = hash
      this.pushedAt = Date.now()
      const now = Date.now()
      const freshAsks = new Set<string>()
      for (const t of bundle.studioActive) {
        if (!t.needsApproval) continue
        const asks = 'asks' in t && t.asks?.length ? t.asks : [{ id: t.id, kind: 'approval' }]
        const label = 'label' in t ? t.label : undefined
        for (const ask of asks) {
          freshAsks.add(ask.id)
          if (!this.notified.has(ask.id)) await this.alert(ask.kind === 'question' ? 'question' : 'approval', t.id, !!t.tainted, label)
        }
      }
      this.notified.clear()
      for (const id of freshAsks) this.notified.add(id)
      if (Array.isArray(bundle.ambient?.warnings)) {
        const freshByKey = new Map<string, WeatherAlertInput>()
        let pruned = false
        for (const [key, until] of this.notifiedWeather) {
          if (until <= now) { this.notifiedWeather.delete(key); pruned = true }
        }
        for (const alert of bundle.ambient.warnings as WeatherAlertInput[]) {
          const exp = typeof alert.expireTime === 'string' ? Date.parse(alert.expireTime) : NaN
          if (Number.isFinite(exp) && exp <= now) continue
          const key = weatherAlertKey(alert)
          const idKey = alert.id ? `weather-id:${alert.id}` : undefined
          if ((this.notifiedWeather.get(key) ?? 0) > now || (idKey && (this.notifiedWeather.get(idKey) ?? 0) > now)) continue
          if (!freshByKey.has(key)) freshByKey.set(key, alert)
        }
        if (freshByKey.size > 0) {
          const items = [...freshByKey.values()]
          const titleHint = items.length === 1
            ? items[0]!.headline
            : items.map(w => w.typeName && w.levelLabel ? `${w.typeName}${w.levelLabel}预警` : (w.headline ?? '')).filter(Boolean).join('、')
          await this.alert('weather_warn', undefined, false, titleHint)
          for (const [key, alert] of freshByKey) {
            const until = weatherAlertUntil(alert, now)
            this.notifiedWeather.set(key, until)
            if (alert.id) this.notifiedWeather.set(`weather-id:${alert.id}`, until)
          }
          this.saveNotifiedWeather(now)
        } else if (pruned) {
          this.saveNotifiedWeather(now)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = error instanceof Error && error.message ? `（${error.message}）` : ''
        this.host.log(`phone-relay: 首屏同步失败${reason}`)
      }
    } finally {
      if (this.current === controller) {
        this.current = undefined
        if (this.dirty) {
          this.dirty = false
          this.changed(true)
        }
      }
    }
  }
}
