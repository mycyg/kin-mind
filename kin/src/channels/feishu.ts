/**
 * Feishu, as legacy/feishu did it: messages pushed over the long connection, and a catch-up every 15 s that
 * lists each chat she knows from where the last complete one began (5 min overlap, never more than a day back),
 * so what a dropped connection missed still comes in, once. Attachments are saved to her data dir. Sends carry
 * an idempotency key Feishu keeps for an hour; delivery retries reuse that key.
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { matchesMention } from '../mentions.js'
import { connect, type Socket } from './feishu-socket.js'
import { call, hash, imageType, keep, outcome, preview, sent, Store, type State } from './store.js'
import type { Address, Inbound, Part, Sent, Transport } from './transport.js'
import { oggDuration } from './voice.js'

export interface FeishuAccount {
  appId: string
  appSecret: string
  /** The Feishu (or Lark) open platform address, e.g. https://open.<domain>. */
  domain: string
  replyInThread?: boolean
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const CATCH_UP_EVERY = 15_000
const OVERLAP = 5 * MINUTE
const LOOKBACK = 24 * 60 * MINUTE
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991664])
const FILE_TYPES: Record<string, string> = { '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt', '.mp4': 'mp4' }

interface FeishuState extends State {
  /** Every chat she has heard from or written to, and the time before which nothing in it is missing. */
  chats: Record<string, { kind: Address['kind']; covered: number; latest?: { id: string; at: number } }>
}

/** One message as a pushed event and a listed one both describe it. */
interface Message {
  id: string
  chat: string
  kind: Address['kind']
  type: string
  content: string
  sender: string
  fromBot: boolean
  mentions: { key: string; id?: string; name?: string }[]
  at: number
  parentId?: string
  threadId?: string
}

interface SendRequest {
  msg_type: string
  content: string
  uuid: string
  receive_id?: string
  replyToId?: string
}

function mentions(value: unknown): Message['mentions'] {
  if (!Array.isArray(value)) return []
  return value.filter(m => m && typeof m === 'object' && typeof m.key === 'string' && m.key.trim())
    .map(m => ({ key: m.key, id: typeof m.id === 'string' ? m.id : m.id?.open_id, name: typeof m.name === 'string' ? m.name : undefined }))
}

const MAX_PARENT_CACHE = 256

type Resource = { key: string; type: 'image' | 'file'; kind: 'image' | 'voice' | 'video' | 'file'; name?: string; sticker?: boolean }

export class Feishu implements Transport {
  readonly id = 'feishu'
  private readonly store: Store<FeishuState>
  private token?: { value: string; until: number }
  private tokenPending?: Promise<string>
  private bot?: Promise<{ open_id: string; app_name?: string }>
  private socket?: Socket
  private timer?: NodeJS.Timeout
  private readonly preparing = new Set<string>()
  private readonly unavailable = new Map<string, number>()
  private catchingUp = false
  /** Messages being taken in, by chat: each chat in its own order, so one chat's download holds up no other. */
  private readonly intake = new Map<string, Promise<void>>()
  /** Bounded LRU cache of quoted parent message snippets so replied-to context stays intact without extra API calls. */
  private readonly parentSnippets = new Map<string, string>()
  private closed = false
  private problem?: string
  private current: ReturnType<Transport['status']> = { state: 'stopped' }
  private inbound: (message: Inbound) => void = () => {}

  constructor(
    private readonly account: FeishuAccount,
    private readonly dir: string,
    private readonly log: (message: string) => void,
    private readonly onConnected?: () => void,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.store = new Store(join(dir, 'state.json'), { seen: {}, sent: {}, chats: {} }, true)
    this.store.eraseRequests(new Set())
  }

  eraseRequests(ids: ReadonlySet<string>) {
    for (const part of this.preparing) {
      if (ids.has(part) || ids.has(part.replace(/:\d+$/, ''))) this.preparing.delete(part)
    }
    for (const id of ids) this.parentSnippets.delete(id.replace(/^feishu:/, ''))
    this.store.eraseRequests(ids)
  }

  async start(inbound: (message: Inbound) => void) {
    this.inbound = inbound
    this.socket = connect({
      ...this.account,
      onEvent: (event) => this.pushed(event),
      onState: (state, reason) => {
        if (this.closed) return
        const prev = this.current.state
        this.current = { state, ...(reason ? { reason } : {}) }
        if (state === 'connected' && prev !== 'connected') this.onConnected?.()
      },
    })
    this.timer = setInterval(() => void this.catchUp(), CATCH_UP_EVERY)
    void this.catchUp()
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    this.socket?.close()
    this.current = { state: 'stopped' }
    // It hands over and writes nothing more, so it cannot undo what the connection opened next keeps. A message
    // it was still taking in was never marked seen: that one is given to the next connection again (a push left
    // unanswered is sent again, and catch-up lists the rest).
    this.store.close()
  }

  status() {
    return this.problem && this.current.state === 'connected' ? { ...this.current, reason: this.problem } : this.current
  }

  async send(to: Address, part: Part, id: string, retryUnknown = false): Promise<Sent> {
    const prior = this.store.value.sent[id]
    if (prior?.state === 'unknown' && (prior.expired || Date.now() - prior.at >= HOUR)) {
      if (prior.request) this.store.eraseRequests(new Set([id]))
      return { ...sent(prior), expired: true, reason: '超过飞书 1 小时去重窗口，无法安全重试' }
    }
    if (prior && (prior.state === 'accepted' || (prior.state === 'unknown' && !retryUnknown))) return sent(prior)
    if (retryUnknown && !prior) return this.check(to, id)
    const fail = (reason: string) => this.store.settle(id, retryUnknown && prior?.state === 'unknown'
      ? { ...prior, reason }
      : { chat: to.chat, at: Date.now(), state: 'failed', reason })
    if ('file' in part && (part.kind === 'file' || part.kind === 'video') && !part.named) return fail('飞书上只发对方点名要的文件')
    const chat = this.store.value.chats[to.chat] ??= { kind: to.kind, covered: Date.now() }
    const replyToId = this.account.replyInThread === true && to.kind === 'group' ? chat.latest?.id : undefined
    const existing = retryUnknown && prior?.state === 'unknown' && prior.request && typeof prior.request === 'object'
      ? prior.request as SendRequest
      : undefined
    this.preparing.add(id)
    let message: { msg_type: string; content: string } | undefined
    try {
      if (!existing) message = 'text' in part ? { msg_type: 'text', content: JSON.stringify({ text: part.text }) } : await this.upload(part, id)
      await this.tenant()
    } catch (error) {
      const stillPreparing = this.preparing.delete(id)
      if (!stillPreparing || (error as { withdrawn?: boolean })?.withdrawn) {
        return { state: 'failed', reason: '来源已撤回' }
      }
      return fail((error as Error).message)
    }
    if (!this.preparing.delete(id)) return { state: 'failed', reason: '来源已撤回' }
    // The same delivery id always gives the same uuid: Feishu makes at most one message of it within the hour.
    const request = existing ?? {
      ...(replyToId ? { replyToId } : { receive_id: to.chat }), ...message!, uuid: hash(id).slice(0, 32),
    }
    const receipt = {
      ...(prior?.state === 'unknown' ? prior : { chat: to.chat, at: Date.now() }),
      request, state: 'unknown' as const, reason: 'sending',
    }
    // Erasure may remove request from this same object while the send is in flight.
    this.store.settle(id, receipt)
    const result = await this.submit(id, request)
    if (retryUnknown && prior?.state === 'unknown' && result.state === 'failed') {
      return this.store.settle(id, { ...receipt, reason: result.reason })
    }
    return this.store.settle(id, { ...receipt, ...result, reason: result.reason })
  }

  async check(_to: Address, id: string): Promise<Sent> {
    const receipt = this.store.value.sent[id]
    // A missing receipt cannot prove that the original submission failed.
    if (!receipt) return { state: 'unknown', expired: true, reason: '这条发送的记录已经不在了，没法确认' }
    if (receipt.state !== 'unknown') return sent(receipt)
    if (receipt.platformId) {
      const data = await this.api('GET', '/open-apis/im/v1/messages/' + encodeURIComponent(receipt.platformId)).catch(() => null)
      if (data?.items?.some((item: { chat_id: string }) => item.chat_id === receipt.chat)) {
        return this.store.settle(id, { ...receipt, state: 'accepted', reason: undefined })
      }
    }
    if (Date.now() - receipt.at >= HOUR) {
      return { ...sent(receipt), expired: true, reason: '超过飞书 1 小时去重窗口，无法安全重试' }
    }
    return sent(receipt)
  }

  private async submit(id: string, request: SendRequest, refreshed = false): Promise<Omit<import('./store.js').Receipt, 'chat' | 'at'>> {
    const token = await this.tenant()
    if (this.closed || this.store.value.sent[id]?.request !== request) {
      return { state: 'failed', reason: '发送已中止' }
    }
    const { replyToId, ...body } = request
    const path = replyToId
      ? `/open-apis/im/v1/messages/${encodeURIComponent(replyToId)}/reply`
      : '/open-apis/im/v1/messages?receive_id_type=chat_id'
    const answer = await call(this.url(path), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(replyToId ? { ...body, reply_in_thread: true } : body),
    }, 12_000)
    if (!refreshed && !('error' in answer) && (answer.status === 401 || TOKEN_INVALID_CODES.has(answer.body?.code))) {
      this.token = undefined
      return this.submit(id, request, true)
    }
    return outcome(answer,
      (body) => (Number.isInteger(body.code) && body.code !== 0 ? `飞书拒绝了：${body.code} ${body.msg ?? ''}`.trim() : undefined),
      ({ body }) => body.data?.message_id)
  }

  private async upload(part: Exclude<Part, { text: string }>, id?: string) {
    const info = statSync(part.file)
    if (!info.isFile() || info.size === 0 || info.size > MAX_UPLOAD_BYTES) {
      throw new Error('附件不存在、不是普通文件或超过 50 MB 上限')
    }
    const bytes = readFileSync(part.file)
    const name = basename(part.file)
    const beforeSend = id ? () => !this.closed && this.preparing.has(id) : undefined
    if (part.kind === 'image') {
      const { image_key } = await this.api('POST', '/open-apis/im/v1/images', () => {
        const form = new FormData()
        form.set('image_type', 'message')
        form.set('image', new Blob([bytes]), name)
        return form
      }, false, beforeSend)
      return { msg_type: 'image', content: JSON.stringify({ image_key }) }
    }
    const voice = part.kind === 'voice'
    const duration = voice ? oggDuration(bytes) : undefined
    const { file_key } = await this.api('POST', '/open-apis/im/v1/files', () => {
      const form = new FormData()
      form.set('file_type', voice ? 'opus' : FILE_TYPES[extname(name).toLowerCase()] ?? 'stream')
      form.set('file_name', name)
      if (duration) form.set('duration', String(duration))
      form.set('file', new Blob([bytes]), name)
      return form
    }, false, beforeSend)
    return { msg_type: voice ? 'audio' : 'file', content: JSON.stringify({ file_key }) }
  }

  private async pushed(event: any) {
    if (event.header?.event_type !== 'im.message.receive_v1') return
    const { message, sender } = event.event ?? {}
    if (!message?.message_id || !message?.chat_id) return
    // ACK WebSocket events within Feishu's 3s deadline instead of awaiting slow media downloads.
    void this.enqueue({
      id: message.message_id, chat: message.chat_id, kind: message.chat_type === 'p2p' ? 'direct' : 'group',
      type: message.message_type, content: message.content, sender: sender?.sender_id?.open_id, fromBot: sender?.sender_type !== 'user',
      mentions: mentions(message.mentions), at: Number(message.create_time),
      ...(message.parent_id ? { parentId: String(message.parent_id) } : {}),
      ...(message.thread_id ? { threadId: String(message.thread_id) } : {}),
    })
  }

  /** Lists every known chat from where its coverage ends; one failing chat never starves the rest. */
  private async catchUp() {
    if (this.catchingUp) return
    this.catchingUp = true
    const failures: string[] = []
    const isTransient = (error: unknown) =>
      /fetch failed|econnreset|etimedout|enotfound|eai_again|socket|timeout|aborted|HTTP (?:429|502|503|504)\b/i.test(String((error as Error)?.message ?? error))
    const fetchPage = async (url: string) => {
      try {
        return await this.api('GET', url)
      } catch (error) {
        if (this.closed || !isTransient(error)) throw error
        await new Promise<void>(resolve => { const t = setTimeout(resolve, 1_200); t.unref() })
        if (this.closed) throw error
        return await this.api('GET', url)
      }
    }
    try {
      for (const [chat, known] of Object.entries(this.store.value.chats)) {
        if (this.closed) return
        try {
          const began = Date.now()
          if ((this.unavailable.get(chat) ?? 0) > began) continue
          const from = Math.max(known.covered - OVERLAP, began - LOOKBACK)
          let page = ''
          do {
            const data = await fetchPage(`/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chat)}`
              + `&start_time=${Math.floor(from / 1000)}&sort_type=ByCreateTimeAsc&page_size=50${page && '&page_token=' + encodeURIComponent(page)}`)
            if (this.closed) return
            for (const item of data.items ?? []) {
              if (item.deleted || item.upper_message_id) continue
              await this.enqueue({
                id: item.message_id, chat, kind: known.kind, type: item.msg_type, content: item.body?.content ?? '{}',
                sender: item.sender?.id, fromBot: item.sender?.sender_type !== 'user',
                mentions: mentions(item.mentions), at: Number(item.create_time),
                ...(item.parent_id ? { parentId: String(item.parent_id) } : {}),
                ...(item.thread_id ? { threadId: String(item.thread_id) } : {}),
              })
            }
            page = data.has_more ? data.page_token ?? '' : ''
          } while (page)
          this.unavailable.delete(chat)
          known.covered = began
          this.store.save()
        } catch (error) {
          const reason = (error as Error).message
          if (/230002|230001.*chat|not (?:in|a member)|chat (?:not found|does not exist|disbanded)|不在群|群已解散/i.test(reason)) {
            if (!this.unavailable.has(chat)) this.log('飞书会话已失效或已退群，稍后再补拉')
            this.unavailable.set(chat, Date.now() + HOUR)
          } else failures.push(reason)
        }
      }
      if (failures.length) {
        const message = failures[0]!
        if (this.problem !== message) this.log(`feishu catch-up failed: ${message}`)
        this.problem = message
      } else {
        this.problem = undefined
      }
    } finally {
      this.catchingUp = false
    }
  }

  private enqueue(message: Message) {
    const taken = (this.intake.get(message.chat) ?? Promise.resolve()).then(() => this.take(message))
    const settled = taken.catch(() => {}).finally(() => { if (this.intake.get(message.chat) === settled) this.intake.delete(message.chat) })
    this.intake.set(message.chat, settled)
    return taken
  }

  private async take(message: Message) {
    if (this.closed) return
    this.unavailable.delete(message.chat)
    const at = message.at || Date.now()
    const chat = this.store.value.chats[message.chat] ??= { kind: message.kind, covered: at }
    if (message.fromBot || this.store.value.seen[message.id]) return
    const { text, resources, mentioned } = await this.read(message)
    const quoted = message.parentId ? await this.parentSnippet(message.parentId) : undefined
    const files: NonNullable<Inbound['files']> = []
    const notes: string[] = []
    for (const [index, resource] of resources.entries()) {
      try {
        let bytes: Uint8Array
        if (resource.sticker) {
          try {
            bytes = await this.download(message.id, resource)
          } catch {
            bytes = await this.download(message.id, { ...resource, type: resource.type === 'file' ? 'image' : 'file' })
          }
        } else {
          bytes = await this.download(message.id, resource)
        }
        const detected = resource.kind === 'image' ? imageType(bytes) : undefined
        const name = resource.sticker
          ? `sticker.${detected ?? 'webp'}`
          : (resource.name ?? (resource.kind === 'image' ? `image.${detected ?? 'png'}` : 'file'))
        const path = keep(join(this.dir, 'media', hash(message.id).slice(0, 16)), `${index + 1}-${name}`, bytes)
        const look = resource.kind === 'image' ? await preview(path, bytes) : undefined
        files.push({ path, kind: resource.kind, ...(resource.name ? { name: resource.name } : {}), ...(look ? { preview: look } : {}) })
      } catch (error) {
        // The message still goes in; this attachment is named as missing.
        this.log(`feishu attachment not downloaded: ${(error as Error).message}`)
        notes.push(resource.sticker
          ? '[表情]'
          : `[${{ image: '图片', voice: '语音', video: '视频', file: '文件' }[resource.kind]}没下载下来${resource.name ? '：' + resource.name : ''}]`)
      }
    }
    const selfSummary = text || (files[0] ? `[${{ image: '图片', voice: '语音', video: '视频', file: '文件' }[files[0].kind]}${files[0].name ? '：' + files[0].name : ''}]` : '')
    if (selfSummary) this.cacheParentSnippet(message.id, selfSummary)
    const said = [quoted ? `[回复引用：${quoted}]` : '', text, ...notes].filter(Boolean).join('\n')
    if (this.closed) return
    // Seen once it is handed over, not while it downloads: another chat's save meanwhile must not mark it taken.
    // A delayed catch-up page can be older than the latest push.
    if (message.kind === 'group' && (!chat.latest || at >= chat.latest.at)) chat.latest = { id: message.id, at }
    this.store.fresh(message.id)
    this.inbound({
      transport: this.id, id: message.id, chat: message.chat, kind: message.kind, sender: message.sender,
      ...(message.kind === 'group' ? { mentioned } : {}), ...(said ? { text: said } : {}), ...(files.length ? { files } : {}),
      at: new Date(at).toISOString(),
    })
    this.store.save()
  }

  private cacheParentSnippet(id: string, snippet: string) {
    const clean = snippet.replace(/\s+/g, ' ').trim().slice(0, 160)
    if (this.parentSnippets.has(id)) this.parentSnippets.delete(id)
    else if (this.parentSnippets.size >= MAX_PARENT_CACHE) {
      const oldest = this.parentSnippets.keys().next().value
      if (oldest !== undefined) this.parentSnippets.delete(oldest)
    }
    this.parentSnippets.set(id, clean)
  }

  private async parentSnippet(parentId: string): Promise<string | undefined> {
    if (this.parentSnippets.has(parentId)) {
      const hit = this.parentSnippets.get(parentId)!
      this.parentSnippets.delete(parentId)
      this.parentSnippets.set(parentId, hit)
      return hit || undefined
    }
    const data = await this.api('GET', `/open-apis/im/v1/messages/${encodeURIComponent(parentId)}`).catch(() => null)
    const item = data?.items?.[0]
    if (!item) return undefined
    let snippet = ''
    try {
      const content = JSON.parse(item.body?.content || '{}') ?? {}
      switch (item.msg_type) {
        case 'text': snippet = String(content.text ?? ''); break
        case 'post': {
          const post = content.content ? content : (Object.values(content)[0] as any) ?? {}
          const lines = (post.content ?? []).map((line: any[]) => line.map((el) => el.text ?? (el.tag === 'img' ? '[图片]' : '')).join(''))
          snippet = [post.title, ...lines].filter(Boolean).join(' ')
          break
        }
        case 'image': snippet = '[图片]'; break
        case 'audio': snippet = '[语音]'; break
        case 'file': snippet = content.file_name ? `[文件：${content.file_name}]` : '[文件]'; break
        case 'media': snippet = content.file_name ? `[视频：${content.file_name}]` : '[视频]'; break
        case 'sticker': snippet = '[表情]'; break
        default: snippet = item.msg_type ? `[${item.msg_type}]` : ''
      }
    } catch { /* ignore unparseable parent body */ }
    this.cacheParentSnippet(parentId, snippet)
    return this.parentSnippets.get(parentId) || undefined
  }

  /** Text and attachments of one message; mentions read as @name, hers taken out. */
  private async read(message: Message) {
    let content
    try {
      content = JSON.parse(message.content || '{}') ?? {}
    } catch {
      this.log('飞书单条消息格式异常，已跳过无法解析的正文')
      return { text: '[消息内容无法解析]', resources: [], mentioned: false }
    }
    const resources: Resource[] = []
    let text = ''
    switch (message.type) {
      case 'text': text = typeof content.text === 'string' ? content.text : ''; break
      case 'post': {
        // Pushed and listed posts may come wrapped in a locale.
        const post = content.content ? content : (Object.values(content)[0] as any) ?? {}
        const lines = (Array.isArray(post.content) ? post.content : []).filter(Array.isArray).map((line: any[]) => line.filter(Boolean).map((element) => {
          if (element.tag === 'img') resources.push({ key: element.image_key, type: 'image', kind: 'image' })
          if (element.tag === 'media') resources.push({ key: element.file_key, type: 'file', kind: 'video', name: element.file_name })
          if (element.tag === 'at') return String(element.user_id ?? '').startsWith('@_') ? element.user_id : '@' + (element.user_name ?? '')
          if (element.tag === 'a') {
            const label = String(element.text ?? '').trim()
            const href = String(element.href ?? '').trim()
            return href ? (label && label !== href ? `${label} (${href})` : href) : label
          }
          return element.text ?? ''
        }).join(''))
        text = [post.title, ...lines].filter(Boolean).join('\n')
        break
      }
      case 'image': resources.push({ key: content.image_key, type: 'image', kind: 'image' }); break
      case 'file': resources.push({ key: content.file_key, type: 'file', kind: 'file', name: content.file_name }); break
      case 'audio': resources.push({ key: content.file_key, type: 'file', kind: 'voice', name: 'voice.opus' }); break
      case 'media': resources.push({ key: content.file_key, type: 'file', kind: 'video', name: content.file_name ?? 'video.mp4' }); break
      case 'sticker':
        if (content.file_key) resources.push({ key: content.file_key, type: 'file', kind: 'image', sticker: true })
        else text = '[表情]'
        break
      default: text = `[${message.type}]`
    }
    const mentions = message.mentions ?? []
    const groupMention = message.kind === 'group' && /[@＠]/.test(text)
    const bot = mentions.length || groupMention ? await this.botInfo().catch(() => undefined) : undefined
    const isBot = (id?: string) => Boolean(bot?.open_id && id === bot.open_id)
    // Keep structured identities authoritative, even if another person has the bot's display name.
    let unclaimed = text
    for (const mention of mentions) {
      const replacement = isBot(mention.id) ? '' : '@' + (mention.name ?? '')
      unclaimed = unclaimed.replaceAll(mention.key, mention.id ? ' ' : replacement)
      text = text.replaceAll(mention.key, replacement)
    }
    const mentioned = mentions.some(m => isBot(m.id)) || (groupMention && matchesMention(unclaimed, {
      id: 'bot', names: ['Kin', bot?.app_name ?? ''],
    }))
    return { text: text.trim(), resources, mentioned }
  }

  private async download(messageId: string, resource: Resource) {
    let refreshedToken = false
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(resource.key)}?type=${encodeURIComponent(resource.type)}`
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(this.url(path), {
          headers: { authorization: 'Bearer ' + await this.tenant() }, signal: AbortSignal.timeout(120_000),
        })
        if (response.status === 401 && !refreshedToken) {
          refreshedToken = true
          this.token = undefined
          continue
        }
        if (!response.ok) {
          const error = Object.assign(new Error(`飞书附件下载 ${response.status}`), {
            fatal: response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429,
          })
          throw error
        }
        return new Uint8Array(await response.arrayBuffer())
      } catch (error) {
        if ((error as { fatal?: boolean }).fatal || attempt === 3) throw error
        await new Promise((resume) => setTimeout(resume, attempt * 2000))
      }
    }
  }

  private botInfo() {
    this.bot ??= this.api('GET', '/open-apis/bot/v3/info').then((data) => data.bot)
    return this.bot.catch((error) => {
      this.bot = undefined
      throw error
    })
  }

  private async api(method: string, path: string, body?: FormData | (() => FormData), refreshed = false, beforeSend?: () => boolean): Promise<any> {
    const token = await this.tenant()
    if (beforeSend && !beforeSend()) throw Object.assign(new Error('来源已撤回'), { withdrawn: true })
    const payload = typeof body === 'function' ? body() : body
    const response = await fetch(this.url(path), {
      method, headers: { authorization: 'Bearer ' + token }, body: payload, signal: AbortSignal.timeout(payload ? 180_000 : 30_000),
    })
    let value: { code?: number; msg?: string; data?: any } | undefined
    try { value = await response.json() as { code?: number; msg?: string; data?: any } } catch { /* non-JSON error */ }
    if (!refreshed && (response.status === 401 || (value?.code !== undefined && TOKEN_INVALID_CODES.has(value.code)))) {
      this.token = undefined
      return this.api(method, path, body, true, beforeSend)
    }
    if (!value) throw new Error(`飞书响应无法解析 ${path.split('?')[0]}：http ${response.status}`)
    if (value.code !== 0) throw new Error(`飞书拒绝了 ${path.split('?')[0]}：${value.code} ${value.msg ?? ''}`.trim())
    return value.data ?? value
  }

  async probe() {
    const socketState = this.status().state
    if (!this.account.appId || !this.account.appSecret || !this.account.domain) return { ok: false, socketState, error: '请先配置飞书账号' }
    try {
      const signal = AbortSignal.timeout(10_000)
      const { tenant_access_token } = await this.authenticate(signal)
      const response = await fetch(this.url('/open-apis/bot/v3/info'), {
        method: 'GET', headers: { authorization: 'Bearer ' + tenant_access_token }, signal,
      })
      const info = await response.json() as { code: number; bot?: { app_name?: string; open_id?: string } }
      if (!response.ok || info.code || !info.bot) throw Error('bot-info')
      return { ok: true, socketState, botName: info.bot.app_name, openId: info.bot.open_id }
    } catch { return { ok: false, socketState, error: '飞书鉴权或机器人信息读取失败' } }
  }

  private async authenticate(signal: AbortSignal) {
    const response = await fetch(this.url('/open-apis/auth/v3/tenant_access_token/internal'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: this.account.appId, app_secret: this.account.appSecret }), signal,
    })
    const value = await response.json() as { code: number; msg?: string; tenant_access_token: string; expire: number }
    if (value.code !== 0) throw new Error(`飞书不认这个应用：${value.code} ${value.msg ?? ''}`.trim())
    if (!response.ok || !value.tenant_access_token) throw Error('飞书未返回凭据')
    return value
  }

  private async tenant(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value
    if (this.tokenPending) return this.tokenPending
    const pending = (async () => {
      const value = await this.authenticate(AbortSignal.timeout(15_000))
      this.token = { value: value.tenant_access_token, until: Date.now() + (value.expire - 300) * 1000 }
      return this.token.value
    })().finally(() => { if (this.tokenPending === pending) this.tokenPending = undefined })
    this.tokenPending = pending
    return pending
  }

  private url(path: string) {
    return this.account.domain.replace(/\/$/, '') + path
  }
}
