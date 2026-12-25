import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

export const ID_FIELDS = ['svrid', 'svr_id', 'server_id', 'msg_id', 'msgid', 'message_id', 'new_msg_id', 'client_id'] as const
const uint64 = new RegExp(`("(?:${ID_FIELDS.filter(key => key !== 'client_id').join('|')})"\\s*:\\s*)(0|[1-9]\\d*)(?=\\s*[,}])`, 'g')

/** iLink sends unsigned integers as JSON numbers, including in nested quotes. */
export function parseWeixinJson(text: string) {
  return JSON.parse(text.replace(uint64, '$1"$2"'))
}

export function idsOf(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object') return []
  const ids = new Set<string>()
  for (const key of ID_FIELDS) {
    const value = (obj as Record<string, unknown>)[key]
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') continue
    const id = String(value).trim()
    if (id && id !== '0') ids.add(id)
  }
  return [...ids]
}

interface Entry { ids: string[]; text: string; sources: string[] }

/** All aliases of one message share its text, recency and deletion. */
export class RecentTextStore {
  private readonly entries = new Set<Entry>()
  private readonly byId = new Map<string, Entry>()
  private dirty = false

  constructor(private readonly file?: string, private readonly limit = 2000) {
    if (!file || !existsSync(file)) return
    const rows: Entry[] = JSON.parse(readFileSync(file, 'utf8'))
    for (const row of rows) this.remember(row.ids, row.text, row.sources)
    this.dirty = rows.length !== this.entries.size
  }

  remember(ids: readonly string[], text: string, sources: string[] = []) {
    const keys = [...new Set(ids.filter(id => id && id !== '0'))]
    if (!keys.length || !text.trim() || this.limit <= 0) return
    for (const id of keys) {
      const previous = this.byId.get(id)
      if (previous) this.remove(previous)
    }
    if (this.entries.size >= this.limit) this.remove(this.entries.values().next().value!)
    const entry = { ids: keys, text, sources }
    this.entries.add(entry)
    for (const id of keys) this.byId.set(id, entry)
    this.dirty = true
  }

  lookup(ids: readonly string[]): string | undefined {
    for (const id of ids) {
      const entry = this.byId.get(id)
      if (!entry) continue
      this.entries.delete(entry)
      this.entries.add(entry)
      this.dirty = true
      return entry.text
    }
  }

  forget(ids: Iterable<string>) {
    const gone = new Set(ids)
    for (const entry of this.entries) {
      if (entry.ids.some(id => gone.has(id)) || entry.sources.some(id => gone.has(id))) this.remove(entry)
    }
    this.flush()
  }

  clear() {
    this.entries.clear()
    this.byId.clear()
    this.dirty = true
    this.flush()
  }

  private remove(entry: Entry) {
    this.entries.delete(entry)
    for (const id of entry.ids) this.byId.delete(id)
    this.dirty = true
  }

  flush() {
    if (!this.file || !this.dirty) return
    writeFileSync(this.file + '.tmp', JSON.stringify([...this.entries]), { mode: 0o600 })
    renameSync(this.file + '.tmp', this.file)
    this.dirty = false
  }
}
