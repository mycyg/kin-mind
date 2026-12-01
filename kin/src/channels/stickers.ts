/**
 * Stickers from her meme library (`<dataDir>/memes/index.json` and `originals/`):
 * reads the best match for a meaning, updates usage stats, and saves incoming memes into the library.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { Sticker } from './transport.js'

interface Meme {
  id: string
  hash?: string
  file: string
  mime?: string
  extension?: string
  bytes?: number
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

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase()
// Words as the library ranks them: latin words whole, Chinese as overlapping pairs of characters.
const terms = (text: string) => [...new Set((text.match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [])
  .flatMap((t) => (/^\p{Script=Han}{2,}$/u.test(t) ? Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2)) : [t])))]
const chars = (text: string) => [...new Set(text.match(/\p{Script=Han}/gu) ?? [])]
const cleanList = (values?: string[]) => [...new Set((values ?? []).map((item) => item.trim()).filter(Boolean))]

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
  writeFileSync(index, JSON.stringify(data, null, 2) + '\n')
}

/** Save an incoming image/meme into `<dir>/originals` and index it in `index.json` (deduped by sha256). */
export function saveSticker(dir: string, input: SaveStickerInput): { sticker: Sticker; existed: boolean } {
  const src = input.file.trim()
  if (!src || !existsSync(src)) throw new Error('找不到这张图片文件')
  const info = statSync(src)
  if (!info.isFile() || !info.size) throw new Error('这不是一个有效的图片文件')
  const ext = (extname(src).toLowerCase() || '.png')
  const mime = IMAGE_MIME[ext]
  if (!mime) throw new Error('只支持保存 png / jpg / webp / gif 表情图')
  const desc = input.description.trim()
  if (!desc) throw new Error('写一句这张表情是什么画面或意思')

  const bytes = readFileSync(src)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const originals = join(dir, 'originals')
  mkdirSync(originals, { recursive: true })
  const filename = `${sha}${ext}`
  const dest = join(originals, filename)
  if (!existsSync(dest)) copyFileSync(src, dest)

  const data = readIndex(dir)
  const existing = Object.values(data.items).find((item) => item.hash === sha || item.file === filename)
  const id = existing?.id ?? `saved-${sha.slice(0, 12)}`
  const tags = cleanList([...(existing?.tags ?? []), ...(input.tags ?? [])])
  const emotions = cleanList([...(existing?.emotions ?? []), ...(input.emotions ?? [])])
  const contexts = cleanList([...(existing?.contexts ?? []), ...(input.contexts ?? [])])
  const sources = [...(existing?.sources ?? [])]
  if (input.sourceChannel || input.sourceId) {
    const entry = { channel: input.sourceChannel || 'chat', id: input.sourceId || sha.slice(0, 12) }
    if (!sources.some((s) => s.channel === entry.channel && s.id === entry.id)) sources.push(entry)
  }
  data.items[id] = {
    ...(existing ?? {}),
    id,
    hash: sha,
    file: existing?.file ?? filename,
    mime: existing?.mime ?? mime,
    extension: existing?.extension ?? ext.slice(1),
    bytes: existing?.bytes ?? info.size,
    state: 'ready',
    description: desc,
    ocr: input.ocr?.trim() || existing?.ocr || '',
    tags,
    emotions,
    contexts,
    aliases: existing?.aliases ?? [],
    uses: existing?.uses ?? [],
    groups: existing?.groups?.length ? existing.groups : ['saved'],
    sources,
    createdAt: existing?.createdAt ?? Date.now(),
    lastUsedAt: existing?.lastUsedAt ?? null,
    useCount: existing?.useCount ?? 0,
  }
  if (!data.packs.saved) data.packs.saved = { id: 'saved', name: '收藏表情', aliases: [] }
  writeFileSync(join(dir, 'index.json'), JSON.stringify(data, null, 2) + '\n')
  return {
    sticker: { id, file: join(originals, data.items[id].file), description: data.items[id].description ?? '' },
    existed: Boolean(existing),
  }
}

export function stickers(dir: string, words: string, limit = 3): Sticker[] {
  const index = join(dir, 'index.json')
  const query = normalize(words.trim())
  if (!query || !existsSync(index)) return []
  const items = Object.values(readIndex(dir).items)
  const queryTerms = terms(query)
  const queryChars = chars(query)
  return items.filter((item) => item.state === 'ready').map((item) => {
    const corpus = normalize([item.description, item.ocr, ...item.tags ?? [], ...item.contexts ?? [], ...item.aliases ?? [],
      ...item.emotions ?? [], ...(item.uses ?? []).flatMap((use) => [use.when, use.reading])].join(' '))
    const bigramScore = queryTerms.filter((term) => corpus.includes(term)).length * 2
    const exactScore = corpus.includes(query) ? 4 : 0
    const charScore = bigramScore === 0 && queryChars.length ? queryChars.filter((ch) => corpus.includes(ch)).length * 0.4 : 0
    const score = bigramScore + exactScore + charScore
    return { item, score }
  }).filter(({ score }) => score >= 0.8)
    .sort((a, b) => b.score - a.score || (a.item.lastUsedAt ?? 0) - (b.item.lastUsedAt ?? 0))
    .slice(0, limit)
    .map(({ item }) => ({ id: item.id, file: join(dir, 'originals', item.file), description: item.description ?? '' }))
}
