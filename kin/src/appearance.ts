import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { BadRequestError, type Host } from './index.js'
import { ACCEPTED_FONT_PACK_IDS, type FontPackId, normalizeFontPack } from './font-packs.js'
import { detectAvailableFonts, SCENE_IDS } from './scenes.js'
import { readState } from './steward/workspace.js'

const MAX_BYTES = 8 * 1024 * 1024
const suffix = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const
type ImageMime = keyof typeof suffix
export type ImageVerifier = (tmpPath: string, mime: ImageMime) => Promise<void | boolean> | void | boolean
export interface AppearanceDeps {
  verifyImage?: ImageVerifier
  availableFonts?: () => Readonly<Record<string, string>>
}

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/)
export const locationSource = z.enum(['phone', 'manual', 'phone_fallback_manual'])
const preferences = (getFonts: () => Readonly<Record<string, string>>) => z.strictObject({
  locationSource: locationSource.default('phone_fallback_manual'),
  preset: z.enum(['sakura', 'glacier', 'sage', 'terracotta', 'aurora', 'graphite', 'custom']),
  colorMode: z.enum(['system', 'light', 'dark']),
  surface: z.enum(['glass', 'frosted', 'solid']),
  defaultSection: z.enum(['now', 'swarm', 'chat']),
  uiShell: z.enum(['classic', 'living-glass']).optional(),
  livingGlass: z.strictObject({
    scene: z.enum(SCENE_IDS).optional(),
    followDate: z.boolean().optional(),
    holdHour: z.number().min(0).max(24).nullable().optional(),
    weatherOverride: z.string().max(24).nullable().optional(),
    colourWay: z.enum(['auto', 'own']).optional(),
    colourHour: z.boolean().optional(),
    colourWeather: z.boolean().optional(),
    colourStrength: z.number().min(30).max(140).optional(),
    hue: z.number().min(0).max(360).optional(),
    vivid: z.number().min(0).max(100).optional(),
    second: z.enum(['sky', 'own']).optional(),
    hue2: z.number().min(0).max(360).optional(),
    ownLight: z.boolean().optional(),
    motion: z.enum(['living', 'calm', 'still']).optional(),
    fontPack: z.enum(ACCEPTED_FONT_PACK_IDS).transform((value): FontPackId =>
      normalizeFontPack(value, value === 'native' ? getFonts() : undefined)).optional(),
    manualLocation: z.strictObject({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      city: z.string().max(80).optional(),
      district: z.string().max(80).optional(),
      tz: z.string().min(2).max(64),
    }).nullable().optional(),
  }).optional(),
  customColors: z.strictObject({ accent: color, secondary: color, sky: color }).optional(),
  wallpaperDisplay: z.strictObject({
    blur: z.number().min(0).max(24), scrim: z.number().min(15).max(85),
    position: z.enum(['center', 'top', 'bottom', 'left', 'right']),
  }),
})
const wallpaperName = /^wallpaper-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|webp)$/
const wallpaper = z.strictObject({
  file: z.string().regex(wallpaperName), version: z.uuid(), mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
}).refine(w => w.file === `wallpaper-${w.version}.${suffix[w.mime]}`)
function appearanceSchemas(getFonts: () => Readonly<Record<string, string>>) {
  const prefs = preferences(getFonts)
  const update = prefs.partial().extend({
    locationSource: locationSource.optional(),
    customColors: prefs.shape.customColors.nullable(),
    livingGlass: prefs.shape.livingGlass.nullable(),
  })
  return { update, config: prefs.extend({ wallpaper: wallpaper.nullable() }) }
}
const schemas = appearanceSchemas(detectAvailableFonts)
export const AppearanceConfigSchema = schemas.config
export type AppearanceConfig = z.infer<typeof AppearanceConfigSchema>
export const DEFAULT_APPEARANCE: AppearanceConfig = {
  locationSource: 'phone_fallback_manual', preset: 'sakura', colorMode: 'system', surface: 'glass', defaultSection: 'now',
  wallpaperDisplay: { blur: 0, scrim: 45, position: 'center' }, wallpaper: null,
}

function view({ wallpaper, ...rest }: AppearanceConfig) {
  return { ...rest, wallpaper: wallpaper && { version: wallpaper.version, mime: wallpaper.mime } }
}

async function readUpload(request: Request): Promise<Buffer | null> {
  const reader = request.body?.getReader()
  if (!reader) {
    const bytes = await request.arrayBuffer()
    return bytes.byteLength <= MAX_BYTES ? Buffer.from(bytes) : null
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return Buffer.concat(chunks, size)
      if (size + value.byteLength > MAX_BYTES) {
        await reader.cancel().catch(() => {})
        return null
      }
      if (value.byteLength) chunks.push(value)
      size += value.byteLength
    }
  } finally { reader.releaseLock?.() }
}

function invalid(): never { throw new BadRequestError('请上传完整的 PNG、JPEG 或 WebP 静态图片。') }
function dimensions(width: number, height: number) {
  if (!width || !height || width > 8192 || height > 8192 || width * height > 36_000_000) {
    throw new BadRequestError('图片宽高须在 1 到 8192 像素之间，总像素不能超过 3600 万。')
  }
}

function checkPng(b: Buffer) {
  if (b.length < 33 || b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') invalid()
  dimensions(b.readUInt32BE(16), b.readUInt32BE(20))
  for (let pos = 8; pos < b.length;) {
    if (pos + 12 > b.length) invalid()
    const type = b.toString('latin1', pos + 4, pos + 8)
    const length = b.readUInt32BE(pos)
    pos += 12 + length
    if (pos > b.length || type === 'acTL' || type === 'fcTL' || type === 'fdAT') invalid()
    if (type === 'IEND') {
      if (pos !== b.length || length !== 0 || b.readUInt32BE(pos - 4) !== 0xae426082) invalid()
      return
    }
  }
  invalid()
}

function checkJpeg(b: Buffer) {
  let pos = 2
  while (pos < b.length) {
    if (b[pos] !== 0xff) invalid()
    while (b[pos] === 0xff) pos++
    const marker = b[pos++]
    if (marker === 0xda || marker === 0xd9 || pos + 2 > b.length) invalid()
    const size = b.readUInt16BE(pos)
    if (size < 2 || pos + size > b.length) invalid()
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size < 8) invalid()
      return dimensions(b.readUInt16BE(pos + 5), b.readUInt16BE(pos + 3))
    }
    pos += size
  }
  invalid()
}

function checkWebp(b: Buffer) {
  if (b.readUInt32LE(4) + 8 !== b.length) invalid()
  let hasFrame = false
  for (let pos = 12; pos < b.length;) {
    if (pos + 8 > b.length) invalid()
    const type = b.toString('latin1', pos, pos + 4)
    const size = b.readUInt32LE(pos + 4)
    pos += 8
    if (pos + size > b.length || type === 'ANIM' || type === 'ANMF') invalid()
    if (type === 'VP8X') {
      if (size !== 10 || (b[pos] & 0x02)) invalid()
      dimensions(1 + b.readUIntLE(pos + 4, 3), 1 + b.readUIntLE(pos + 7, 3))
    } else if (type === 'VP8L') {
      if (size < 5 || b[pos] !== 0x2f) invalid()
      const bits = b.readUInt32LE(pos + 1)
      dimensions(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff))
      hasFrame = true
    } else if (type === 'VP8 ') {
      if (size < 10 || b.readUIntBE(pos + 3, 3) !== 0x9d012a) invalid()
      dimensions(b.readUInt16LE(pos + 6) & 0x3fff, b.readUInt16LE(pos + 8) & 0x3fff)
      hasFrame = true
    }
    pos += size + (size & 1)
  }
  if (!hasFrame) invalid()
}

function preflight(b: Buffer): ImageMime {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    checkPng(b)
    return 'image/png'
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    checkJpeg(b)
    return 'image/jpeg'
  }
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    checkWebp(b)
    return 'image/webp'
  }
  return invalid()
}

const FIXED_PIL_VERIFY_SCRIPT = `
import sys
from PIL import Image
with Image.open(sys.argv[1], formats=('PNG', 'JPEG', 'WEBP')) as img:
    img.verify()
with Image.open(sys.argv[1], formats=('PNG', 'JPEG', 'WEBP')) as img:
    width, height = img.size
    if not (1 <= width <= 8192 and 1 <= height <= 8192 and width * height <= 36_000_000):
        sys.exit(1)
    if img.format not in ('PNG', 'JPEG', 'WEBP'):
        sys.exit(1)
    if getattr(img, 'is_animated', False) or getattr(img, 'n_frames', 1) > 1:
        sys.exit(1)
    img.load()
    print('image/' + img.format.lower())
`

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw Error('外观目录不可用。')
  chmodSync(path, 0o700)
}

export function appearanceStore(host: Host, schema = AppearanceConfigSchema) {
  const { dataDir } = host.config
  const configPath = join(dataDir, 'appearance.json')
  function load() {
    try { return readState(configPath, schema, DEFAULT_APPEARANCE) }
    catch { throw Error('无法读取外观配置。') }
  }
  function save(config: AppearanceConfig) {
    const tmp = configPath + '.' + randomUUID()
    try {
      privateDir(dataDir)
      writeFileSync(tmp, JSON.stringify(schema.parse(config)), { flag: 'wx', mode: 0o600 })
      renameSync(tmp, configPath)
    } catch {
      rmSync(tmp, { force: true })
      throw Error('无法保存外观配置。')
    }
    return view(config)
  }

  return { load, save }
}

export function registerAppearanceRoutes(host: Host, deps: AppearanceDeps = {}): void {
  const { dataDir, python } = host.config
  const dir = join(dataDir, 'appearance')
  const verify: ImageVerifier = deps.verifyImage ?? (async (tmp, mime) => {
    const { stdout } = await promisify(execFile)(python, ['-c', FIXED_PIL_VERIFY_SCRIPT, tmp], { timeout: 15_000 })
    return stdout.trim() === mime
  })
  let decoding = Promise.resolve()
  function decode(path: string, mime: ImageMime) {
    const result = decoding.then(() => verify(path, mime))
    decoding = result.then(() => {}, () => {}) // The caller receives the error. Keep the queue usable.
    return result
  }
  const { update, config } = deps.availableFonts ? appearanceSchemas(deps.availableFonts) : schemas
  const { load, save } = appearanceStore(host, config)

  function currentFile(file: string) {
    if (!wallpaperName.test(file)) return
    const expected = join(realpathSync(dataDir), 'appearance', file)
    const path = realpathSync(join(dir, file))
    if (path !== expected) return
    const stat = lstatSync(path)
    if (stat.isFile() && stat.nlink === 1) return path
  }
  function removeOld(old: AppearanceConfig['wallpaper']) {
    if (!old) return
    try {
      const path = currentFile(old.file)
      if (path) rmSync(path, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') host.log('旧壁纸清理失败。')
    }
  }

  host.route('/api/kin/appearance', {
    GET: async request => {
      const value = view(load())
      if (request?.url && new URL(request.url).searchParams.get('effectiveFont') === '1' && !value.livingGlass?.fontPack) {
        const fontPack = normalizeFontPack('native', (deps.availableFonts ?? detectAvailableFonts)())
        return { ...value, livingGlass: { ...value.livingGlass, fontPack } }
      }
      return value
    },
    POST: async request => {
      const patch = update.safeParse(await host.body(request))
      if (!patch.success) throw new BadRequestError('外观参数不正确。请通过壁纸上传或清除功能更改图片。')
      const { customColors, livingGlass, ...changes } = patch.data
      const next = { ...load(), ...changes }
      if (customColors === null) delete next.customColors
      else if (customColors) next.customColors = customColors
      if (livingGlass === null) delete next.livingGlass
      else if (livingGlass) next.livingGlass = { ...next.livingGlass, ...livingGlass }
      const result = save(next)
      host.ctx?.get?.('kinAmbient')?.invalidate?.()
      return result
    },
  })

  host.route('/api/kin/appearance/wallpaper', {
    GET: async () => {
      const missing = () => Response.json({ error: '没有可用的壁纸。' }, { status: 404 })
      const image = load().wallpaper
      if (!image) return missing()
      try {
        const path = currentFile(image.file)
        if (!path) return missing()
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const stat = fstatSync(fd)
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) return missing()
          return new Response(new Uint8Array(readFileSync(fd)), { headers: {
            'content-type': image.mime, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=3600',
          } })
        } finally { closeSync(fd) }
      } catch { return missing() }
    },
    POST: async request => {
      const bytes = await readUpload(request)
      if (!bytes) return Response.json({ error: '壁纸不能超过 8 MiB。' }, { status: 413 })
      const mime = preflight(bytes)
      const version = randomUUID()
      const file = `wallpaper-${version}.${suffix[mime]}`
      const tmp = join(dir, version + '.tmp')
      const target = join(dir, file)
      privateDir(dataDir)
      privateDir(dir)
      try {
        writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
        try {
          if (await decode(tmp, mime) === false) invalid()
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error('图片解码服务不可用。')
          invalid()
        }
        // Re-read after decoding. No await between reading the latest preferences and replacing the pointer.
        const current = load()
        renameSync(tmp, target)
        const next = { ...current, wallpaper: { file, version, mime } }
        try {
          save(next)
        } catch (error) {
          rmSync(target, { force: true })
          throw error
        }
        removeOld(current.wallpaper)
        return view(next)
      } finally { rmSync(tmp, { force: true }) }
    },
  }, { requestBody: 'streaming' })

  host.route('/api/kin/appearance/wallpaper/clear', { POST: async () => {
    const current = load()
    const result = save({ ...current, wallpaper: null })
    removeOld(current.wallpaper)
    return result
  } })
}
