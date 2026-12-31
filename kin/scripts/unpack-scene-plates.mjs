import { execFileSync } from 'node:child_process'
import { createHash, hash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values: { src, out = resolve(import.meta.dirname, '../assets/scenes') } } = parseArgs({
  options: { src: { type: 'string' }, out: { type: 'string' } },
})
if (!src) throw Error('Usage: node unpack-scene-plates.mjs --src <dir> [--out <dir>]')

const autumn = {
  "fov": 52,
  "pitch": 4,
  "shader": {
    "sun": 1.3,
    "sky": 3.0,
    "clear": 7,
    "sway": "vec2 sway(vec2 q,float g,float d){ float near=clamp(9./d,.25,1.8); vec2 sw=vec2(vn(q*vec2(44.,30.)+vec2(uT*.9,3.)),vn(q*vec2(39.,33.)+vec2(9.,uT*.8)))-.5; return sw*g*(.35+.9*vn(vec2(q.x*3.-uT*.35,q.y*2.)))*uWind*.0034*near; }",
    "grade": "float gold=smoothstep(.45,.85,1.-c.b/max(c.r,1e-4)); c*=mix(vec3(1.),vec3(.97,mix(1.20,1.42,smoothstep(.92,.68,uSunC.g/max(uSunC.r,1e-3))),1.10),gold);",
    "far": "vec3 far(vec3 rd,vec3 m){ float az=atan(rd.x,-rd.z)-atan(uSun.x,-uSun.z); return mix(m,m*vec3(1.16,1.02,.66),.75*exp(-az*az/.5)); }"
  }
}

// The wrapper assigns a single object literal. Only its top-level keys are unquoted.
function unpack(id) {
  const bundle = readFileSync(join(src, id.replace(/-1$/, '') + '-plate.js'), 'utf8')
  const literal = bundle.match(/,\s*\{\s*\w+:\s*(\{.*\})\s*\}\s*\);?\s*$/s)?.[1]
  if (!literal) throw Error('Invalid plate bundle: ' + id)
  return JSON.parse(literal.replace(/([{,])\s*(meta|[ABCDSMLN]):/g, '$1"$2":'))
}

function payload(bundle, key) {
  const data = bundle[key]?.match(/^data:image\/webp;base64,([a-zA-Z0-9+/]+=*)$/)
  if (!data) throw Error('Invalid WebP: ' + key)
  return Buffer.from(data[1], 'base64')
}

const hashes = new Map()
function save(path, data) {
  const target = join(out, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, data)
  hashes.set(path, hash('sha256', data))
}
const json = value => JSON.stringify(value, null, 2) + '\n'
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 16 << 20 })
const encode = (file, filter, quality) => ffmpeg('-i', file, '-filter_complex', filter,
  '-c:v', 'libwebp', '-quality', String(quality), '-f', 'webp', 'pipe:1')

function repack(rgb) {
  const dir = mkdtempSync(join(tmpdir(), 'plate-'))
  try {
    const png = join(dir, 'depth.png')
    writeFileSync(join(dir, 'rgb.webp'), rgb)
    ffmpeg('-i', join(dir, 'rgb.webp'), png)
    return encode(png, 'format=gbrp,extractplanes=r+g+b[r][g][b];[b]split[b1][b2];[r][b1]blend=all_mode=multiply[rp];[rp][g][b2]vstack=3,format=gray', 94)
  } finally { rmSync(dir, { recursive: true }) }
}

const scale = 'scale=1440:900:flags=lanczos'
const planes = 'split=3[a][b][c];' + ['a', 'b', 'c'].map((name, i) =>
  '[' + name + ']crop=2160:1350:0:' + i * 1350 + ',' + scale + '[p' + i + '];'
).join('') + '[p0][p1][p2]vstack=3,format=gray'

const scenes = {}, thumbs = [], shared = { seeds: 'shared/seeds.webp' }
for (const id of ['spring-1', 'spring-2', 'summer-1', 'summer-2', 'autumn-1', 'winter-1']) {
  const bundle = unpack(id)
  const meta = id === 'autumn-1' ? autumn : bundle.meta
  if (!meta) throw Error('Missing metadata: ' + id)
  if (id.startsWith('spring')) {
    const seeds = payload(bundle, 'N')
    if (id === 'spring-1') save(shared.seeds, seeds)
    else if (hash('sha256', seeds) !== hashes.get(shared.seeds)) throw Error('Spring seeds differ')
    meta.seeds = shared.seeds
  }
  thumbs.push(id + '.jpg')
  save('thumbs/' + id + '.jpg', readFileSync(join(src, 'thumbs', id + '.jpg')))
  save(id + '/meta.json', json(meta))
  const files = []
  for (const key of id === 'winter-1' ? 'ABCSDML' : 'ABCSD') {
    const path = id + '/' + key + '.webp'
    const bytes = payload(bundle, key)
    const depth = key === 'D'
    save(path, depth && id === 'autumn-1' ? repack(bytes) : bytes)
    save('mobile/' + path, encode(join(out, path), depth ? planes : scale, depth ? 92 : 86))
    files.push(key + '.webp')
  }
  scenes[id] = { files, meta }
}
const digest = createHash('sha256')
for (const path of [...hashes.keys()].sort()) digest.update(path).update(hashes.get(path))
const assetHash = digest.digest('hex').slice(0, 10)
const prior = join(out, 'manifest.json')
const fonts = existsSync(prior) ? JSON.parse(readFileSync(prior, 'utf8')).fonts ?? {} : {}
delete fonts['muyao-softbrush']
delete fonts['muyao-suixin']
if (!Object.keys(fonts).length) Object.assign(fonts, { wenkai: 'wenkai-lite-r1.woff2', 'zcool-kuaile': 'zcool-kuaile-r1.woff2' })
save('manifest.json', json({ assetHash, mobileTier: true, thumbs, shared, scenes, fonts }))
console.log(assetHash, hashes.size, 'files')
