/**
 * Stickers from her meme library (`<dataDir>/memes/index.json` and `originals/`):
 * matches intents via synonym expansion + bigrams + optional local embeddings,
 * manages CRUD/upload for the desktop meme manager, tracks usage, and caches
 * compressed copies (`memes/send/`) for oversized static stickers.
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { imageType } from './store.js'
import type { Sticker } from './transport.js'

const execFileAsync = promisify(execFile)

interface Meme {
  id: string
  hash?: string
  file: string
  mime?: string
  extension?: string
  bytes?: number
  width?: number
  height?: number
  animated?: boolean
  state: string
  description?: string
  ocr?: string
  tags?: string[]
  contexts?: string[]
  aliases?: string[]
  emotions?: string[]
  uses?: { when: string; reading: string }[]
  groups?: string[]
  sources?: { channel: string; id: string }[]
  createdAt?: number
  lastUsedAt?: number | null
  useCount?: number
}

export interface StickerItem {
  id: string
  file: string
  url: string
  description: string
  tags: string[]
  useCount: number
  width?: number
  height?: number
  animated?: boolean
  addedAt?: string
}

export interface SaveStickerInput {
  file: string
  description: string
  tags?: string[]
  emotions?: string[]
  contexts?: string[]
  ocr?: string
  sourceChannel?: string
  sourceId?: string
}

const MAX_STICKER_BYTES = 16 * 1024 * 1024
const SEND_COMPRESS_THRESHOLD = 256 * 1024
const EMBEDDING_TIMEOUT_MS = 250
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
}

/** Bidirectional Chinese intent/emotion synonym clusters to lift sticker recall across everyday phrasing. */
const INTENT_SYNONYMS: readonly (readonly string[])[] = [
  ['摸鱼', '偷懒', '划水', '摆烂', '躺平', '不想上班', '摸一会', '溜号', '偷闲', '打工', '下班', '开摆', '摸鱼中'],
  ['无语', '翻白眼', '汗', '汗颜', '裂开', '沉默', '呵呵', '服了', '离谱', '尴尬', '社死', '麻了', '淡定', '冷漠', '面无表情', '无言', '好吧'],
  ['开心', '高兴', '快乐', '好耶', '耶', '欢呼', '兴奋', '雀跃', '蹦跶', '转圈', '美滋滋', '爽', '乐', '喜悦', '愉快'],
  ['哈哈', '大笑', '笑死', '偷笑', '捂嘴笑', '得意', '奸笑', '坏笑', '嘻嘻', '乐了', '搞笑', '好笑', '滑稽', '笑', '得意偷笑', '嘚瑟'],
  ['委屈', '难过', '伤心', '哭', '大哭', '泪目', '哽咽', '可怜', '瘪嘴', '心碎', '破防', '丧', '郁闷', '委屈巴巴', '求安慰'],
  ['抱抱', '求抱', '贴贴', '蹭蹭', '拥抱', '安慰', '摸头', '摸摸', '揉揉', '拍拍', '温暖', '治愈', '抱', '求抱抱'],
  ['困', '犯困', '好困', '困倦', '打哈欠', '睡觉', '想睡', '晚安', '好梦', '熬夜', '躺下', '瘫', '累', '疲惫', '没电', '困了', '睡了'],
  ['早安', '早上好', '起床', '醒了', '打招呼', '嗨', '哈喽', '在吗', '招手', '挥手', '早上'],
  ['加油', '冲', '冲鸭', '努力', '打气', '鼓励', '战斗', '搬砖', '认真', '专注', '奥利给', '干劲'],
  ['点赞', '赞', '棒', '厉害', '牛', '优秀', '鼓掌', '拍手', '夸夸', '绝了', '满分', '佩服', '崇拜', '太强了', '好棒', '真棒'],
  ['震惊', '惊讶', '惊呆', '惊吓', '吃惊', '目瞪口呆', '呆住', '吓到', '天哪', '啊这', '震撼', '瞳孔地震', '惊'],
  ['害羞', '脸红', '不好意思', '娇羞', '扭捏', '捂脸', '心动', '喜欢', '爱你', '比心', '么么哒', '亲亲', '害羞脸红'],
  ['撒娇', '装乖', '卖萌', '黏人', '乖巧', '讨好', '眨眼', '星星眼', '期待', '眼巴巴', '求夸', '求顺毛'],
  ['生气', '气死', '哼', '恼火', '愤怒', '抓狂', '暴躁', '炸毛', '打人', '锤', '瞪', '吃醋', '酸了', '气鼓鼓', '生气气'],
  ['摊手', '耸肩', '没办法', '无奈', '叹气', '唉', '随便', '行吧', '算了', '耸耸肩', '无能为力'],
  ['发呆', '放空', '愣住', '呆', '思考', '想一想', '疑惑', '问号', '不懂', '懵', '迷茫', '困惑', '发愣', '黑人问号'],
  ['吃瓜', '围观', '看戏', '暗中观察', '窥屏', '偷看', '探头', '路过', '悄悄', '溜了', '撤退', '瓜'],
  ['谢谢', '感谢', '多谢', '辛苦了', '拜托', '求求', '鞠躬', '收到', '明白', '好的', '没问题', 'ok', '安排', '遵命'],
  ['逗嘴', '吐槽', '拆台', '嘲笑', '调皮', '挑眉', '鬼脸', '吐舌', '傲娇', '拽', '阴阳怪气', '调侃'],
  ['吃饭', '干饭', '饿', '馋', '好吃', '香', '奶茶', '咖啡', '喝水', '干杯', '庆祝', '举杯', '吃货'],
]

function writeIndex(dir: string, data: unknown) {
  mkdirSync(dir, { recursive: true })
  const index = join(dir, 'index.json')
  const tmp = `${index}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, index)
}

function toStickerItem(item: Meme): StickerItem {
  return {
    id: item.id,
    file: item.file,
    url: '/api/kin/media?path=' + encodeURIComponent('memes/originals/' + basename(item.file)),
    description: item.description ?? '',
    tags: item.tags ?? [],
    useCount: item.useCount ?? 0,
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
    ...(item.animated !== undefined ? { animated: item.animated } : {}),
    ...(item.createdAt ? { addedAt: new Date(item.createdAt).toISOString() } : {}),
  }
}

function imageMeta(bytes: Buffer, kind: string): { width?: number; height?: number; animated?: boolean } {
  if (kind === 'png' && bytes.length >= 24 && bytes.subarray(12, 16).toString('latin1') === 'IHDR') {
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    const animated = bytes.includes(Buffer.from('acTL'))
    return { ...(width > 0 && height > 0 ? { width, height } : {}), animated }
  }
  if (kind === 'gif' && bytes.length >= 10) {
    const width = bytes.readUInt16LE(6)
    const height = bytes.readUInt16LE(8)
    // Count Graphic Control Extension blocks (0x21 0xF9 0x04) to detect multi-frame animated GIFs.
    let gce = 0
    for (let i = 10; i + 2 < bytes.length && gce < 2; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) gce++
    }
    return { ...(width > 0 && height > 0 ? { width, height } : {}), animated: gce > 1 }
  }
  if (kind === 'jpg' && bytes.length >= 4) {
    let pos = 2
    while (pos + 8 < bytes.length) {
      if (bytes[pos] !== 0xff) break
      while (pos < bytes.length && bytes[pos] === 0xff) pos++
      if (pos >= bytes.length) break
      const marker = bytes[pos++]!
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (pos + 2 > bytes.length) break
      const len = bytes.readUInt16BE(pos)
      if (len < 2 || pos + len > bytes.length) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && len >= 7) {
        const height = bytes.readUInt16BE(pos + 3)
        const width = bytes.readUInt16BE(pos + 5)
        return { ...(width > 0 && height > 0 ? { width, height } : {}), animated: false }
      }
      pos += len
    }
    return { animated: false }
  }
  if (kind === 'webp' && bytes.length >= 20) {
    const chunk = bytes.subarray(12, 16).toString('latin1')
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff, animated: false }
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, animated: false }
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const animated = Boolean(bytes[20]! & 0x02)
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
      return { width, height, animated }
    }
  }
  return {}
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase()
const chars = (text: string) => [...new Set(text.match(/\p{Script=Han}/gu) ?? [])]
const cleanList = (values?: string[]) => [...new Set((values ?? []).map((item) => item.trim()).filter(Boolean))]

/** Extracts latin words (>=2 chars unless single-token) and Han bigrams/phrases without single-char inflation in long queries. */
function terms(text: string): string[] {
  const tokens = text.match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? []
  const totalHan = chars(text).length
  const out: string[] = []
  for (const token of tokens) {
    if (/^\p{Script=Han}+$/u.test(token)) {
      if (token.length >= 2) {
        if (token.length <= 4) out.push(token)
        for (let i = 0; i < token.length - 1; i++) out.push(token.slice(i, i + 2))
      } else if (totalHan <= 2) {
        out.push(token)
      }
    } else if (token.length >= 2 || tokens.length === 1) {
      out.push(token)
    }
  }
  return [...new Set(out)]
}

function expandSynonyms(query: string, queryTerms: string[], queryChars: string[]): string[] {
  const expanded = new Set<string>()
  for (const group of INTENT_SYNONYMS) {
    const matched = group.some((word) => {
      const w = normalize(word)
      if (w === query) return true
      if (w.length >= 2 && (query.includes(w) || (query.length >= 2 && w.includes(query)))) return true
      if (w.length === 1 && query.length <= 6 && queryChars.includes(w)) return true
      return queryTerms.includes(w)
    })
    if (!matched) continue
    for (const word of group) {
      const w = normalize(word)
      if (w !== query) expanded.add(w)
    }
  }
  return [...expanded]
}

function readIndex(dir: string): { schema: number; scope: string; packs: Record<string, unknown>; items: Record<string, Meme> } {
  const index = join(dir, 'index.json')
  if (!existsSync(index)) return { schema: 1, scope: 'owner', packs: {}, items: {} }
  const data = JSON.parse(readFileSync(index, 'utf8'))
  return { schema: data.schema ?? 1, scope: data.scope ?? 'owner', packs: data.packs ?? {}, items: data.items ?? {} }
}

/** Notes that a sticker was sent, so usage counts stay accurate and the next pick among equals varies. */
export function markUsed(dir: string, id: string) {
  const index = join(dir, 'index.json')
  if (!existsSync(index)) return
  const data = readIndex(dir)
  if (!data.items?.[id]) return
  data.items[id].lastUsedAt = Date.now()
  data.items[id].useCount = (data.items[id].useCount ?? 0) + 1
  writeIndex(dir, data)
}

function saveStickerBytes(
  dir: string,
  bytes: Buffer,
  input: Omit<SaveStickerInput, 'file'>,
): { sticker: Sticker; item: StickerItem; existed: boolean } {
  if (!bytes.length) throw new Error('这不是一个有效的图片文件')
  if (bytes.length > MAX_STICKER_BYTES) throw new Error('图片文件太大了（上限 16 MB）')
  const desc = input.description.trim()
  if (!desc) throw new Error('写一句这张表情是什么画面或意思')

  const detected = imageType(bytes)
  if (!detected) throw new Error('只支持保存有效的 png / jpg / webp / gif 表情图')
  const ext = '.' + detected
  const mime = IMAGE_MIME[ext]
  if (!mime) throw new Error('只支持保存 png / jpg / webp / gif 表情图')

  const meta = imageMeta(bytes, detected)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const originals = join(dir, 'originals')
  mkdirSync(originals, { recursive: true })
  const filename = `${sha}${ext}`
  const dest = join(originals, filename)
  if (!existsSync(dest)) {
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, bytes, { mode: 0o600 })
    renameSync(tmp, dest)
  }

  const data = readIndex(dir)
  const existing = Object.values(data.items).find((item) => item.hash === sha || item.file === filename)
  const id = existing?.id ?? `saved-${sha.slice(0, 12)}`
  const tags = cleanList([...(existing?.tags ?? []), ...(input.tags ?? [])])
  const emotions = cleanList([...(existing?.emotions ?? []), ...(input.emotions ?? [])])
  const contexts = cleanList([...(existing?.contexts ?? []), ...(input.contexts ?? [])])
  const keptDescription = existing?.description?.trim() ? existing.description : desc
  const aliases = cleanList([
    ...(existing?.aliases ?? []),
    ...(existing?.description?.trim() && existing.description.trim() !== desc ? [desc] : []),
  ])
  const sources = [...(existing?.sources ?? [])]
  if (input.sourceChannel || input.sourceId) {
    const entry = { channel: input.sourceChannel || 'chat', id: input.sourceId || sha.slice(0, 12) }
    if (!sources.some((s) => s.channel === entry.channel && s.id === entry.id)) sources.push(entry)
  }
  const savedItem: Meme = {
    ...(existing ?? {}),
    id,
    hash: sha,
    file: existing?.file ?? filename,
    mime: existing?.mime ?? mime,
    extension: existing?.extension ?? detected,
    bytes: existing?.bytes ?? bytes.length,
    ...(existing?.width ?? meta.width ? { width: existing?.width ?? meta.width } : {}),
    ...(existing?.height ?? meta.height ? { height: existing?.height ?? meta.height } : {}),
    ...(existing?.animated !== undefined ? { animated: existing.animated } : meta.animated !== undefined ? { animated: meta.animated } : {}),
    state: 'ready',
    description: keptDescription,
    ocr: input.ocr?.trim() || existing?.ocr || '',
    tags,
    emotions,
    contexts,
    aliases,
    uses: existing?.uses ?? [],
    groups: existing?.groups?.length ? existing.groups : ['saved'],
    sources,
    createdAt: existing?.createdAt ?? Date.now(),
    lastUsedAt: existing?.lastUsedAt ?? null,
    useCount: existing?.useCount ?? 0,
  }
  data.items[id] = savedItem
  if (!data.packs.saved) data.packs.saved = { id: 'saved', name: '收藏表情', aliases: [] }
  writeIndex(dir, data)
  return {
    sticker: { id, file: join(originals, savedItem.file), description: savedItem.description ?? '' },
    item: toStickerItem(savedItem),
    existed: Boolean(existing),
  }
}

/** Save an incoming image/meme into `<dir>/originals` and index it in `index.json` (deduped by sha256). */
export function saveSticker(dir: string, input: SaveStickerInput): { sticker: Sticker; existed: boolean } {
  const src = input.file.trim()
  if (!src) throw new Error('找不到这张图片文件')
  let realSrc: string
  try {
    realSrc = realpathSync(src)
  } catch {
    throw new Error('找不到这张图片文件')
  }
  const info = statSync(realSrc)
  if (!info.isFile() || !info.size) throw new Error('这不是一个有效的图片文件')
  if (info.size > MAX_STICKER_BYTES) throw new Error('图片文件太大了（上限 16 MB）')
  const bytes = readFileSync(realSrc)
  const { sticker, existed } = saveStickerBytes(dir, bytes, input)
  return { sticker, existed }
}

/** Lists all ready stickers in `<dir>/index.json` for the Desktop Meme Manager UI. */
export function listStickers(dir: string): StickerItem[] {
  const index = join(dir, 'index.json')
  if (!existsSync(index)) return []
  const originals = join(dir, 'originals')
  return Object.values(readIndex(dir).items)
    .filter((item) => item.state === 'ready' && Boolean(item.file) && existsSync(join(originals, item.file)))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (b.useCount ?? 0) - (a.useCount ?? 0))
    .map(toStickerItem)
}

/** Updates an existing sticker's description and tags atomically. */
export function updateSticker(dir: string, input: { id: string; description: string; tags?: string[] }): StickerItem {
  const id = input.id?.trim()
  if (!id) throw new Error('缺少表情包编号')
  const desc = input.description?.trim()
  if (!desc) throw new Error('描述不能为空')
  const data = readIndex(dir)
  const existing = data.items[id]
  if (!existing) throw Object.assign(new Error('找不到这张表情包'), { status: 404 })
  existing.description = desc
  if (Array.isArray(input.tags)) existing.tags = cleanList(input.tags)
  writeIndex(dir, data)
  return toStickerItem(existing)
}

/** Removes a sticker from `index.json` and safely unlinks its file inside `memes/originals/` (and any cached send copy). */
export function deleteSticker(dir: string, id: string): { id: string } {
  const cleanId = id?.trim()
  if (!cleanId) throw new Error('缺少表情包编号')
  const data = readIndex(dir)
  const existing = data.items[cleanId]
  if (!existing) throw Object.assign(new Error('找不到这张表情包'), { status: 404 })
  const originalsDir = join(dir, 'originals')
  if (existing.file && existsSync(originalsDir)) {
    const originalsRoot = realpathSync(originalsDir)
    const candidate = resolve(originalsRoot, existing.file)
    if (existsSync(candidate)) {
      const target = realpathSync(candidate)
      if (!target.startsWith(originalsRoot + sep)) throw new Error('非法表情包文件路径')
      // Only unlink if no other index entry shares the same file.
      const shared = Object.values(data.items).some((other) => other.id !== cleanId && other.file === existing.file)
      if (!shared) rmSync(target, { force: true })
    }
  }
  if (existing.hash) {
    const sendDir = join(dir, 'send')
    for (const ext of ['.jpg', '.png']) {
      rmSync(join(sendDir, `${existing.hash.slice(0, 24)}${ext}`), { force: true })
    }
  }
  delete data.items[cleanId]
  writeIndex(dir, data)
  return { id: cleanId }
}

/** Uploads a sticker from a browser base64 dataURL with 16 MiB cap and magic-byte validation. */
export function uploadSticker(
  dir: string,
  input: { dataUrl: string; filename?: string; description: string; tags?: string[] },
): { item: StickerItem; existed: boolean } {
  const dataUrl = typeof input.dataUrl === 'string' ? input.dataUrl.trim() : ''
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl)
  if (!match) throw new Error('图片格式无效，请提供 base64 dataURL')
  const base64 = match[2]!.replace(/\s+/g, '')
  if (base64.length > Math.ceil(MAX_STICKER_BYTES * 4 / 3) + 64) {
    throw new Error('图片文件太大了（上限 16 MB）')
  }
  const bytes = Buffer.from(base64, 'base64')
  const { item, existed } = saveStickerBytes(dir, bytes, {
    description: input.description ?? '',
    tags: Array.isArray(input.tags) ? input.tags : [],
    sourceChannel: 'app',
    sourceId: input.filename?.trim() || 'upload',
  })
  return { item, existed }
}

function itemSummary(item: Meme): string {
  return [item.description, ...(item.tags ?? []), ...(item.emotions ?? []), ...(item.aliases ?? []),
    ...(item.contexts ?? []), item.ocr, ...(item.uses ?? []).flatMap((u) => [u.when, u.reading])].filter(Boolean).join(' ')
}

function scoreStickers(items: Meme[], rawWords: string, now = Date.now()) {
  const query = normalize(rawWords.trim())
  if (!query) return []
  const queryTerms = terms(query)
  const queryChars = chars(query)
  const synonyms = expandSynonyms(query, queryTerms, queryChars)

  return items.filter((item) => item.state === 'ready').map((item) => {
    const tagList = [...(item.tags ?? []), ...(item.emotions ?? []), ...(item.aliases ?? [])].map(normalize).filter(Boolean)
    const tagCorpus = tagList.join(' ')
    const fullCorpus = normalize(itemSummary(item))

    const exactTag = tagList.includes(query) ? 6 : 0
    const exactCorpus = fullCorpus.includes(query) ? 5 : 0
    const tagTermHits = queryTerms.filter((t) => tagCorpus.includes(t)).length * 3
    const corpusTermHits = queryTerms.filter((t) => fullCorpus.includes(t)).length * 2

    let synTagScore = 0
    let synCorpusScore = 0
    if (synonyms.length) {
      const synTagHits = synonyms.filter((s) => (s.length >= 2 ? tagCorpus.includes(s) : tagList.includes(s))).length
      const synMultiCorpus = synonyms.filter((s) => s.length >= 2 && fullCorpus.includes(s)).length
      const synSingleCorpus = synonyms.filter((s) => s.length === 1 && fullCorpus.includes(s)).length
      synTagScore = Math.min(6, synTagHits * 2.5)
      synCorpusScore = Math.min(4.5, synMultiCorpus * 1.8 + Math.min(1, synSingleCorpus) * 1.1)
    }

    let base = exactTag + exactCorpus + tagTermHits + corpusTermHits + synTagScore + synCorpusScore
    if (base === 0 && queryChars.length) {
      const tagCharHits = queryChars.filter((ch) => tagCorpus.includes(ch)).length
      const fullCharHits = queryChars.filter((ch) => fullCorpus.includes(ch)).length
      if (queryChars.length === 1) {
        if (tagCharHits === 1) base = 1.2
        else if (fullCharHits === 1) base = 0.9
      } else if (fullCharHits / queryChars.length >= 0.5 && (tagCharHits >= 1 || fullCharHits >= 2)) {
        base = fullCharHits * 0.45 + tagCharHits * 0.35
      }
    }

    const ageMs = item.lastUsedAt ? Math.max(0, now - item.lastUsedAt) : Infinity
    const recencyPenalty = ageMs < 30 * 60_000 ? 0.6 : ageMs < 2 * 3_600_000 ? 0.25 : 0
    return { item, base, effective: Math.max(0, base - recencyPenalty) }
  })
}

function rankAndPick(
  dir: string,
  scored: { item: Meme; base: number; effective: number }[],
  limit: number,
  randomize = true,
): Sticker[] {
  const candidates = scored
    .filter(({ base }) => base >= 0.9)
    .sort((a, b) => b.effective - a.effective || (a.item.lastUsedAt ?? 0) - (b.item.lastUsedAt ?? 0) || (a.item.useCount ?? 0) - (b.item.useCount ?? 0))
  if (!candidates.length) return []
  if (randomize && candidates.length > 1) {
    const topScore = candidates[0]!.effective
    const close = candidates.slice(0, 3).filter((c) => c.effective >= topScore * 0.85)
    if (close.length > 1) {
      const weights = close.map((c) => Math.max(0.1, c.effective) / (1 + (c.item.useCount ?? 0) * 0.15))
      const total = weights.reduce((a, b) => a + b, 0)
      let roll = Math.random() * total
      let chosenIdx = 0
      for (let i = 0; i < close.length; i++) {
        roll -= weights[i]!
        if (roll <= 0) { chosenIdx = i; break }
      }
      if (chosenIdx > 0) {
        const [winner] = candidates.splice(chosenIdx, 1)
        candidates.unshift(winner!)
      }
    }
  }
  return candidates.slice(0, limit).map(({ item }) => ({
    id: item.id,
    file: join(dir, 'originals', item.file),
    description: item.description ?? '',
  }))
}

export function stickers(dir: string, words: string, limit = 3): Sticker[] {
  const index = join(dir, 'index.json')
  if (!words.trim() || !existsSync(index)) return []
  const items = Object.values(readIndex(dir).items)
  return rankAndPick(dir, scoreStickers(items, words), limit, true)
}

// Fast-timeout optional local embedding boost cache (keyed by dir + index mtimeMs).
const embeddingCache = new Map<string, { mtimeMs: number; vectors: Map<string, number[]> }>()

function cosine(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!, bv = b[i]!
    dot += av * bv; na += av * av; nb += bv * bv
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0
}

async function fetchEmbeddings(texts: string[], timeoutMs = EMBEDDING_TIMEOUT_MS): Promise<number[][] | undefined> {
  const url = process.env.KIN_EMBEDDING_URL || 'http://127.0.0.1:8321/v1/embeddings'
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return undefined
    const body = await res.json() as { data?: { embedding?: number[] }[] }
    const vectors = body.data?.map((d) => d.embedding)
    if (!vectors || vectors.length !== texts.length || vectors.some((v) => !Array.isArray(v) || !v.length)) return undefined
    return vectors as number[][]
  } catch {
    return undefined
  }
}

/** Async sticker match adding an optional fast-timeout (~250ms) local embedding boost with silent fallback. */
export async function stickersAsync(dir: string, words: string, limit = 3): Promise<Sticker[]> {
  const index = join(dir, 'index.json')
  const trimmed = words.trim()
  if (!trimmed || !existsSync(index)) return []
  const items = Object.values(readIndex(dir).items).filter((item) => item.state === 'ready')
  const scored = scoreStickers(items, trimmed)
  try {
    const mtimeMs = statSync(index).mtimeMs
    let cached = embeddingCache.get(dir)
    if (!cached || cached.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, vectors: new Map() }
      embeddingCache.set(dir, cached)
    }
    const missing = items.filter((item) => !cached!.vectors.has(item.id)).slice(0, 64)
    const inputs = [trimmed, ...missing.map((item) => itemSummary(item).slice(0, 200))]
    const vectors = await fetchEmbeddings(inputs)
    if (vectors) {
      const queryVec = vectors[0]!
      for (let i = 0; i < missing.length; i++) cached.vectors.set(missing[i]!.id, vectors[i + 1]!)
      for (const entry of scored) {
        const vec = cached.vectors.get(entry.item.id)
        if (!vec) continue
        const sim = cosine(queryVec, vec)
        if (sim > 0.35) {
          const boost = (sim - 0.3) * 6
          entry.base += boost
          entry.effective += boost
        }
      }
    }
  } catch { /* silent fallback to lexical + synonym matching */ }
  return rankAndPick(dir, scored, limit, true)
}

/**
 * Lazily compresses oversized (>256 KB) static PNG/JPEG stickers to `<= 512px` in `<memesDir>/send/`,
 * returning the cached path when smaller, or falling back safely to the original file.
 */
export async function prepareStickerForSend(memesDir: string, filePath: string, ffmpeg?: string): Promise<string> {
  try {
    const info = statSync(filePath)
    if (!info.isFile() || info.size <= SEND_COMPRESS_THRESHOLD) return filePath
    const bytes = readFileSync(filePath)
    const kind = imageType(bytes)
    if (kind !== 'png' && kind !== 'jpg') return filePath
    if (kind === 'png' && bytes.includes(Buffer.from('acTL'))) return filePath // keep animated PNG intact
    const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 24)
    const sendDir = join(memesDir, 'send')
    mkdirSync(sendDir, { recursive: true })
    const ext = kind === 'jpg' ? '.jpg' : '.png'
    const cached = join(sendDir, `${sha}${ext}`)
    if (existsSync(cached) && statSync(cached).size > 0 && statSync(cached).size < info.size) return cached

    const tmp = `${cached}.${process.pid}.${randomBytes(4).toString('hex')}.tmp${ext}`
    try {
      if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
        const args = kind === 'jpg'
          ? ['-Z', '512', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', filePath, '--out', tmp]
          : ['-Z', '512', filePath, '--out', tmp]
        await execFileAsync('/usr/bin/sips', args, { timeout: 15_000 })
      } else if (ffmpeg) {
        await execFileAsync(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', filePath, '-vf', "scale='min(512,iw)':-2", tmp], { timeout: 15_000 })
      } else {
        return filePath
      }
      if (existsSync(tmp)) {
        const outSize = statSync(tmp).size
        if (outSize > 0 && outSize < info.size) {
          renameSync(tmp, cached)
          return cached
        }
      }
    } finally {
      rmSync(tmp, { force: true })
    }
  } catch { /* fall back to original file */ }
  return filePath
}
