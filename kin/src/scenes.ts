import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import type { Host } from './index.js'
import { LOCAL_FONT_FILES } from './font-packs.js'

const root = resolve(import.meta.dirname, '../assets')
const prefix = '/api/kin/scene/'
export const SCENE_IDS = ['spring-1', 'spring-2', 'summer-1', 'summer-2', 'autumn-1', 'winter-1'] as const
const font = /^[a-z0-9-]+\.woff2$/
const mime: Record<string, string> = { '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' }
const files = new Map([['manifest', 'scenes/manifest.json'], ['shared/seeds.webp', 'scenes/shared/seeds.webp']])
for (const id of SCENE_IDS) {
  files.set('thumb/' + id + '.jpg', 'scenes/thumbs/' + id + '.jpg')
  for (const key of id === 'winter-1' ? 'ABCSDML' : 'ABCSD') {
    files.set('plate/' + id + '/' + key + '.webp', 'scenes/' + id + '/' + key + '.webp')
  }
  files.set('plate/' + id + '/meta.json', 'scenes/' + id + '/meta.json')
}

function checkedFile<T>(base: string, path: string, read: (fd: number, stat: Stats) => T): T {
  const target = join(base, path)
  const real = realpathSync(target)
  if (!real.startsWith(base + sep) || real !== target) throw Error('Invalid asset path')
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid asset file')
    return read(fd, stat)
  } finally { closeSync(fd) }
}

function localFontInfo(base: string) {
  const fonts: Record<string, string> = {}
  const fingerprint: string[] = []
  for (const [face, file] of Object.entries(LOCAL_FONT_FILES)) {
    try {
      checkedFile(base, 'fonts/local/' + file, (_, { ino, mtimeMs, size }) => {
        fonts[face] = file
        fingerprint.push(face, String(ino), String(mtimeMs), String(size))
      })
    } catch { /* Missing or unsafe local faces are unavailable. */ }
  }
  return { fonts, fingerprint }
}

export function detectLocalFonts(assetsRoot = root): Record<string, string> {
  try { return localFontInfo(realpathSync(assetsRoot)).fonts }
  catch { return {} }
}

export function detectAvailableFonts(assetsRoot = root): Record<string, string> {
  const local = detectLocalFonts(assetsRoot)
  try {
    return checkedFile(realpathSync(assetsRoot), 'scenes/manifest.json',
      fd => ({ ...JSON.parse(readFileSync(fd, 'utf8')).fonts, ...local }))
  } catch { return local }
}

function resolvePath({ pathname, searchParams: query }: URL) {
  if (!pathname.startsWith(prefix)) return
  let key = pathname.slice(prefix.length)
  const params = key === 'plate' ? ['scene', 'file'] : key === 'thumb' || key === 'font' ? ['file'] : []
  for (const name of query.keys()) {
    if ((!params.includes(name) && name !== 'v' && name !== 'tier') || query.getAll(name).length !== 1) return
  }
  for (const name of params) {
    const value = query.get(name)
    if (!value || value.includes('/')) return
    key += '/' + value
  }
  if (key.startsWith('font/') && font.test(key.slice(5))) return 'fonts/' + key.slice(5)
  return files.get(key)
}

export function resolveSceneAssetRequest(request: Request, assetsRoot: string): Response {
  const missing = () => new Response(null, { status: 404, headers: { 'x-content-type-options': 'nosniff' } })
  const url = new URL(request.url)
  let path = resolvePath(url)
  if (!path || request.method !== 'GET') return missing()
  try {
    const base = realpathSync(assetsRoot)
    const manifest = files.get('manifest')!
    const version = url.searchParams.get('v')
    const immutable = path !== manifest && !!version && checkedFile(base, manifest,
      fd => JSON.parse(readFileSync(fd, 'utf8')).assetHash === version)
    if (url.searchParams.get('tier') === 'm' && path.endsWith('.webp') && !path.startsWith('scenes/shared/')) {
      const mobile = path.replace('scenes/', 'scenes/mobile/')
      if (existsSync(join(base, mobile))) path = mobile
    }
    // A dangling link still occupies the public slot. Only an absent entry may fall through.
    if (path.startsWith('fonts/') && !lstatSync(join(base, path), { throwIfNoEntry: false })) {
      const name = path.slice('fonts/'.length)
      if (!Object.values(LOCAL_FONT_FILES).some(file => file === name)) return missing()
      path = 'fonts/local/' + name
    }
    const headers = new Headers({
      'content-type': mime[extname(path)], 'x-content-type-options': 'nosniff',
      'cache-control': path === manifest ? 'private, max-age=300'
        : path.startsWith('fonts/local/') ? 'private, no-cache'
        : immutable ? 'public, max-age=31536000, immutable' : 'private, max-age=3600',
    })
    return checkedFile(base, path, (fd, { ino, mtimeMs, size }) => {
      const local = path === manifest ? localFontInfo(base) : undefined
      const etag = '"' + [ino, mtimeMs, size, ...(local?.fingerprint ?? [])].join('-') + '"'
      headers.set('etag', etag)
      if (request.headers.get('if-none-match')?.split(',').some(t => ['*', etag].includes(t.trim().replace(/^W\//, '')))) {
        return new Response(null, { status: 304, headers })
      }
      if (local) {
        const parsed = JSON.parse(readFileSync(fd, 'utf8'))
        parsed.fonts = { ...parsed.fonts, ...local.fonts }
        return new Response(JSON.stringify(parsed), { headers })
      }
      return new Response(readFileSync(fd), { headers })
    })
  } catch { return missing() }
}

export function registerSceneRoutes(host: Host, assetsRoot = root) {
  const fonts = join(assetsRoot, 'fonts')
  const routes = new Set([...files.keys(), 'thumb', 'plate', 'font'])
  for (const dir of [fonts, join(fonts, 'local')]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) break
    for (const name of readdirSync(dir)) if (font.test(name)) routes.add('font/' + name)
  }
  for (const key of routes) {
    host.route(prefix + key, { GET: async req => resolveSceneAssetRequest(req, assetsRoot) }, { allowBeforeReady: true })
  }
}
