/**
 * Feishu's long connection: events are pushed over a WebSocket the bot opens itself, so no public address is
 * needed. The protocol is the one the official SDK speaks (legacy listener ran it through @larksuiteoapi/node-sdk):
 * ask `/callback/ws/endpoint` for a URL, then binary protobuf `Frame`s — pings from us, events from them, and an
 * answer to every event frame. Ported without the SDK: the frame is nine fields.
 */

/** A protobuf field: varints as bigint, length-delimited fields as bytes. */
export type Field = [number, bigint | Uint8Array]

export function decode(bytes: Uint8Array): Field[] {
  const fields: Field[] = []
  let at = 0
  // A frame cut short, or a number that never ends, is refused: read on, it would never return.
  const varint = () => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (at >= bytes.length) break
      const byte = bytes[at++]!
      value |= BigInt(byte & 0x7f) << shift
      if (byte < 0x80) return value
    }
    throw new Error('malformed protobuf varint')
  }
  while (at < bytes.length) {
    const key = Number(varint())
    if ((key & 7) === 0) fields.push([key >> 3, varint()])
    else if ((key & 7) === 2) {
      const length = Number(varint())
      if (length > bytes.length - at) throw new Error('protobuf field longer than its frame')
      fields.push([key >> 3, bytes.subarray(at, (at += length))])
    } else throw new Error('unexpected protobuf wire type ' + (key & 7))
  }
  return fields
}

export function encode(fields: Field[]): Uint8Array {
  const parts: Uint8Array[] = []
  const varint = (value: bigint) => {
    const out: number[] = []
    do {
      const byte = Number(value & 0x7fn)
      value >>= 7n
      out.push(value ? byte | 0x80 : byte)
    } while (value)
    parts.push(Uint8Array.from(out))
  }
  for (const [number, value] of fields) {
    if (typeof value === 'bigint') {
      varint(BigInt(number << 3))
      varint(value)
    } else {
      varint(BigInt((number << 3) | 2))
      varint(BigInt(value.length))
      parts.push(value)
    }
  }
  return Buffer.concat(parts)
}

// Frame: 1 SeqID, 2 LogID, 3 service, 4 method (0 control, 1 data), 5 headers {1 key, 2 value}, 8 payload.
const text = new TextDecoder()
const bytes = (value: string) => new TextEncoder().encode(value)
export const header = (key: string, value: string): Field => [5, encode([[1, bytes(key)], [2, bytes(value)]])]
export function headersOf(frame: Field[]) {
  const out: Record<string, string> = {}
  for (const [n, value] of frame) {
    if (n !== 5 || !(value instanceof Uint8Array)) continue
    const pair = decode(value)
    const keyField = pair.find(([field]) => field === 1)?.[1]
    const valueField = pair.find(([field]) => field === 2)?.[1]
    if (!(keyField instanceof Uint8Array)) continue
    out[text.decode(keyField)] = valueField instanceof Uint8Array ? text.decode(valueField) : ''
  }
  return out
}

const MAX_PART_ENTRIES = 128
const MAX_PART_SUM = 64
const PART_TTL_MS = 60_000

export interface Socket {
  close(): void
}

/**
 * Keeps the long connection up, reconnecting after a drop (5 s, then up to 2 min apart), and hands every pushed
 * event to `onEvent`. A rejected `onEvent` answers the frame with 500, so the platform delivers it again.
 */
export function connect({ domain, appId, appSecret, onEvent, onState }: {
  domain: string
  appId: string
  appSecret: string
  onEvent: (event: any) => Promise<void>
  onState: (state: 'connected' | 'connecting' | 'failed', reason?: string) => void
}): Socket {
  let closed = false
  let socket: WebSocket | undefined
  let wake = () => {}

  const session = (url: string, pingMs: number) => new Promise<void>((done) => {
    const service = BigInt(new URL(url).searchParams.get('service_id') ?? 0)
    const ws = (socket = new WebSocket(url))
    ws.binaryType = 'arraybuffer'
    const parts = new Map<string, { chunks: (Uint8Array | undefined)[]; at: number }>()
    let ping: NodeJS.Timeout | undefined
    let settled = false
    let lastActivity = Date.now()
    let missedPings = 0
    const finish = () => {
      if (settled) return
      settled = true
      clearInterval(ping)
      parts.clear()
      done()
    }
    const sendFrame = (payload: Uint8Array) => {
      if (ws.readyState !== WebSocket.OPEN) return false
      try {
        ws.send(payload)
        return true
      } catch {
        return false
      }
    }
    const pruneParts = (now: number) => {
      for (const [id, entry] of parts) {
        if (now - entry.at > PART_TTL_MS) parts.delete(id)
      }
      while (parts.size >= MAX_PART_ENTRIES) {
        const oldest = parts.keys().next().value
        if (oldest === undefined) break
        parts.delete(oldest)
      }
    }
    ws.onopen = () => {
      lastActivity = Date.now()
      missedPings = 0
      onState('connected')
      const staleLimitMs = Math.max(pingMs * 2 + 15_000, 30_000)
      ping = setInterval(() => {
        if (missedPings >= 2 || Date.now() - lastActivity > staleLimitMs) {
          try { ws.close() } catch {}
          finish()
          return
        }
        missedPings++
        if (!sendFrame(encode([[1, 0n], [2, 0n], [3, service], [4, 0n], header('type', 'ping')]))) {
          try { ws.close() } catch {}
          finish()
        }
      }, pingMs)
    }
    const receive = async (frame: Field[]) => {
      lastActivity = Date.now()
      missedPings = 0
      const headers = headersOf(frame)
      const method = frame.find(([n]) => n === 4)?.[1]
      if (method === 0n) return
      if (method !== 1n || headers.type !== 'event') return
      // A large event comes in `sum` parts under one message id.
      const sum = Number(headers.sum ?? 1)
      const seq = Number(headers.seq ?? 0)
      if (!Number.isInteger(sum) || sum < 1 || sum > MAX_PART_SUM || !Number.isInteger(seq) || seq < 0 || seq >= sum) return
      const payload = (frame.find(([n]) => n === 8)?.[1] as Uint8Array | undefined) ?? new Uint8Array()
      let assembled: Uint8Array
      if (sum === 1) {
        assembled = payload
      } else {
        const id = headers.message_id
        if (!id) return
        const now = Date.now()
        pruneParts(now)
        const entry = parts.get(id) ?? { chunks: new Array<Uint8Array | undefined>(sum), at: now }
        entry.chunks[seq] = payload
        entry.at = now
        if (entry.chunks.filter(Boolean).length < sum) return void parts.set(id, entry)
        parts.delete(id)
        assembled = Buffer.concat(entry.chunks as Uint8Array[])
      }
      const started = Date.now()
      const code = await onEvent(JSON.parse(text.decode(assembled))).then(() => 200, () => 500)
      sendFrame(encode([...frame.filter(([n]) => n !== 8), header('biz_rt', String(Date.now() - started)), [8, bytes(JSON.stringify({ code }))]]))
    }
    // A frame nobody can read is left unanswered: the platform sends that event again.
    ws.onmessage = ({ data }) => void Promise.resolve().then(() => receive(decode(new Uint8Array(data as ArrayBuffer)))).catch(() => {})
    ws.onerror = () => {
      try { ws.close() } catch {}
      finish()
    }
    ws.onclose = () => finish()
  })

  void (async () => {
    for (let failures = 0; !closed; ) {
      onState('connecting')
      try {
        const response = await fetch(domain.replace(/\/$/, '') + '/callback/ws/endpoint', {
          method: 'POST', headers: { 'content-type': 'application/json', locale: 'zh' },
          body: JSON.stringify({ AppID: appId, AppSecret: appSecret }), signal: AbortSignal.timeout(15_000),
        })
        const answer = await response.json() as { code: number; msg?: string; data?: { URL: string; ClientConfig?: { PingInterval?: number } } }
        if (answer.code !== 0 || !answer.data) throw new Error(`飞书不给长连接：${answer.code} ${answer.msg ?? ''}`.trim())
        // Closed while the address was being asked for: no connection is made after all.
        if (closed) break
        const opened = Date.now()
        await session(answer.data.URL, (answer.data.ClientConfig?.PingInterval ?? 120) * 1000)
        failures = Date.now() - opened > 60_000 ? 0 : failures + 1
        if (!closed) onState('connecting', '长连接断了，正在重连')
      } catch (error) {
        failures++
        onState('failed', (error as Error).message)
      }
      if (closed) break
      await new Promise<void>((resume) => {
        const timer = setTimeout(resume, Math.min(5_000 * 2 ** Math.max(failures - 1, 0), 120_000))
        wake = () => { clearTimeout(timer); resume() }
      })
    }
  })()

  return {
    close() {
      closed = true
      socket?.close()
      wake()
    },
  }
}
