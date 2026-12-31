import { StringDecoder } from 'node:string_decoder'
import { constants, openSync, closeSync, fstatSync, readSync } from 'node:fs'

type Event = Record<string, unknown>
export function nativeSession(event: Event) {
  const nested = (event.init ?? event.result) as Event | undefined
  const id = event.session_id ?? event.thread_id ?? event.conversation_id ?? nested?.conversation_id ?? nested?.session_id ?? nested?.thread_id ?? event.sessionId
  return typeof id === 'string' ? id : undefined
}

// Only consume a file already associated with this attempt by the host.
export class CliObserver {
  private streams = new Map<string, { decoder: StringDecoder; tail: string }>()
  private seen = new Set<string>()
  private tools = new Set<string>()
  private offset = 0
  private file?: string
  last = Date.now()
  progress = this.last
  firstEventAt?: number
  nativeId?: string
  constructor(private report?: (event: Event) => void) {}
  push(chunk: Buffer | string, stream = 'stdout') {
    const state = this.streams.get(stream) ?? { tail: '', decoder: new StringDecoder('utf8') }
    this.streams.set(stream, state)
    const lines = (state.tail + (typeof chunk === 'string' ? chunk : state.decoder.write(chunk))).split(/\r?\n/)
    state.tail = lines.pop()!
    this.last = Date.now()
    for (const line of lines) {
      let e: Event
      try { e = JSON.parse(line) } catch { continue }
      if (!e || typeof e !== 'object') continue
      const item = e.item as Event | undefined
      const kind = String(e.event ?? e.type ?? '')
      const key = e.uuid ?? e.event_id
      if (typeof key === 'string' && this.seen.has(key)) continue
      this.report?.(e)
      if (typeof key === 'string') this.seen.add(key)
      this.firstEventAt ??= this.last
      this.nativeId ??= nativeSession(e)
      if (!['heartbeat', 'ping'].includes(kind)) this.progress = this.last
      const id = String(e.tool_use_id ?? e.callId ?? item?.id ?? 'tool')
      if (/tool[._-]?(start|use|call)|item\.started/.test(kind)) this.tools.add(id)
      if (/tool[._-]?(end|finish|result)|item\.completed/.test(kind)) this.tools.delete(id)
    }
  }
  read(path: string, skipExisting = false) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid-transcript')
      const key = stat.dev + ':' + stat.ino
      if (key !== this.file || stat.size < this.offset) {
        this.offset = !this.file && skipExisting ? stat.size : 0
        this.file = key
        this.streams.delete('file')
      }
      const buf = Buffer.alloc(65536)
      while (this.offset < stat.size) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - this.offset), this.offset)
        if (!n) break
        this.push(buf.subarray(0, n), 'file')
        this.offset += n
      }
    } finally { closeSync(fd) }
  }
  state(silenceMs: number, stallMs: number, now = Date.now()) {
    if (!this.tools.size && now - this.progress >= stallMs && this.last > this.progress) return 'stalled'
    return now - this.last >= silenceMs ? 'quiet' : 'running'
  }
}

export function reconcileLaunch(receipt?: { runId?: string; nativeSessionId?: string; notStarted?: boolean }) {
  return receipt?.runId || receipt?.nativeSessionId ? 'observe' : receipt?.notStarted ? 'retry' : 'pending'
}
