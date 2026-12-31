import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const temp = mkdtempSync(join(root, '.test-fonts-'))
after(() => rmSync(temp, { recursive: true, force: true }))
const modules = ['font-packs', 'scenes', 'appearance']
await build({ entryPoints: modules.map(name => join(root, 'src', name + '.ts')), outdir: temp,
  platform: 'node', format: 'esm', bundle: true, splitting: true, packages: 'external' })
const [packs, scenes, appearance] = await Promise.all(modules.map(name => import(pathToFileURL(join(temp, name + '.js')))))
const { PUBLIC_FONT_FILES: published, LOCAL_FONT_FILES: local } = packs
const read = file => readFileSync(join(root, file), 'utf8')

test('pack roles, unique faces and handwritten glyph fallback', () => {
  const roles = {
    muyao: ['muyao-softbrush', 'wenkai', ['muyao-softbrush']],
    suixin: ['muyao-suixin', 'muyao-suixin', ['muyao-suixin']],
    sunny: ['zcool-kuaile', 'wenkai', []],
    wenkai: ['wenkai', 'wenkai', []],
    clean: ['chrome', 'chrome', []],
  }
  assert.deepEqual(packs.FONT_PACK_IDS, Object.keys(roles))
  for (const [id, [display, voice, localFaces]] of Object.entries(roles)) {
    assert.ok(packs.isFontPackId(id) && packs.isAcceptedFontPackId(id))
    assert.deepEqual(packs.FONT_PACKS[id], { id, display, voice, localFaces })
    assert.deepEqual(packs.fontFacesForPack(id), id === 'clean' ? [] : id === 'wenkai' ? ['wenkai'] : [display, 'wenkai'])
    assert.equal(packs.normalizeFontPack(id, published), id)
  }
  for (const [key, file] of Object.entries({ ...published, ...local })) {
    assert.equal(packs.FONT_FACES[key].family, 'Kin-' + key)
    assert.equal(packs.FONT_FACES[key].file, file)
  }
})

test('local availability controls choices and defaults without discarding saved preferences', () => {
  const publicIds = ['sunny', 'wenkai', 'clean']
  assert.deepEqual(packs.availableFontPacks(), publicIds)
  assert.deepEqual(packs.availableFontPacks(published), publicIds)
  assert.deepEqual(packs.availableFontPacks(local), packs.FONT_PACK_IDS)
  assert.deepEqual(packs.availableFontPacks({ ...local, 'muyao-softbrush': '' }), ['suixin', ...publicIds])
  assert.equal(packs.defaultFontPack(), 'sunny')
  assert.equal(packs.defaultFontPack(local), 'muyao')
  for (const value of [undefined, null, '', 'native', 'unknown']) {
    assert.equal(packs.normalizeFontPack(value), 'sunny')
    assert.equal(packs.normalizeFontPack(value, local), 'muyao')
  }
  for (const id of ['native', 'source-han']) {
    assert.ok(!packs.isFontPackId(id) && packs.isAcceptedFontPackId(id))
  }
  assert.ok(!packs.isAcceptedFontPackId('comic-sans'))
  assert.equal(packs.normalizeFontPack('source-han', local), 'wenkai')
})

function assets() {
  const dir = mkdtempSync(join(temp, 'assets-'))
  const fonts = join(dir, 'fonts'), slot = join(fonts, 'local')
  mkdirSync(slot, { recursive: true })
  mkdirSync(join(dir, 'scenes'))
  writeFileSync(join(dir, 'scenes', 'manifest.json'), JSON.stringify({ assetHash: 'v1', fonts: published }))
  const get = (key, tag) => scenes.resolveSceneAssetRequest(new Request('https://fixture.invalid/api/kin/scene/' + key,
    { headers: tag ? { 'If-None-Match': tag } : {} }), dir)
  return { dir, fonts, slot, get }
}

test('manifest validators follow local installation, replacement and removal', async () => {
  const { dir, slot, get } = assets()
  const name = local['muyao-softbrush']
  const path = join(slot, name)
  const initial = get('manifest').headers.get('etag')
  assert.deepEqual(scenes.detectLocalFonts(dir), {})
  writeFileSync(path, 'first')
  const response = get('manifest', initial)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  const tag = response.headers.get('etag')
  assert.notEqual(tag, initial)
  const fonts = { ...published, 'muyao-softbrush': name }
  assert.deepEqual(await response.json(), { assetHash: 'v1', fonts })
  assert.deepEqual(scenes.detectAvailableFonts(dir), fonts)
  assert.equal(get('manifest', tag).status, 304)
  assert.equal(await get('font/' + name).text(), 'first')
  assert.equal(get('font/' + name + '?v=v1').headers.get('cache-control'), 'private, no-cache')
  writeFileSync(join(slot, 'unlisted.woff2'), 'not a pack')
  assert.equal(get('font/unlisted.woff2').status, 404)
  writeFileSync(path, 'second')
  const changed = get('manifest', tag)
  assert.equal(changed.status, 200)
  const next = changed.headers.get('etag')
  assert.notEqual(next, tag)
  rmSync(path)
  assert.deepEqual((await get('manifest', next).json()).fonts, published)
  assert.equal(get('font/' + name).status, 404)
})

test('both font directories reject traversal, links and unsafe public shadows', async () => {
  const { dir, fonts, slot, get } = assets()
  const name = local['muyao-suixin']
  for (const folder of [slot, fonts]) {
    const target = join(folder, name)
    writeFileSync(join(folder, 'sample.woff2'), 'sample')
    for (const query of ['..%2Fsample.woff2', 'local%2Fsample.woff2', 'Sample.woff2', '..woff2']) {
      assert.equal(get('font?file=' + query).status, 404)
    }
    for (const link of ['sample.woff2', 'missing.woff2']) {
      symlinkSync(link, target)
      assert.equal(get('font/' + name).status, 404)
      if (folder === slot) assert.deepEqual(scenes.detectLocalFonts(dir), {})
      rmSync(target)
    }
    linkSync(join(folder, 'sample.woff2'), target)
    assert.equal(get('font/' + name).status, 404)
    if (folder === slot) assert.deepEqual(scenes.detectLocalFonts(dir), {})
    rmSync(target)
    writeFileSync(target, folder === slot ? 'local' : 'public')
  }
  assert.equal(await get('font?file=' + name).text(), 'public')
})

test('appearance normalizes on read and write, preserves omission and rejects invalid patches', async () => {
  const dataDir = mkdtempSync(join(temp, 'config-'))
  const file = join(dataDir, 'appearance.json')
  let api
  const host = { config: { dataDir }, body: body => body, route(path, handlers) {
    if (path === '/api/kin/appearance') api = handlers
  } }
  for (const [fonts, legacy, expected] of [[local, 'native', 'muyao'], [published, 'native', 'sunny'], [local, 'source-han', 'wenkai']]) {
    appearance.registerAppearanceRoutes(host, { availableFonts: () => fonts })
    const config = { ...appearance.DEFAULT_APPEARANCE, livingGlass: { hue: 120, fontPack: legacy } }
    writeFileSync(file, JSON.stringify(config))
    assert.deepEqual((await api.GET()).livingGlass, { hue: 120, fontPack: expected })
    assert.deepEqual(JSON.parse(readFileSync(file)), config)
    await api.POST({ surface: 'solid' })
    assert.equal(JSON.parse(readFileSync(file)).livingGlass.fontPack, expected)
    await api.POST({ livingGlass: null })
    assert.deepEqual((await api.POST({ livingGlass: { hue: 30 } })).livingGlass, { hue: 30 })
    assert.deepEqual((await api.GET(new Request('https://fixture.test/?effectiveFont=1'))).livingGlass,
      { hue: 30, fontPack: fonts === local ? 'muyao' : 'sunny' })
    assert.deepEqual((await api.GET()).livingGlass, { hue: 30 })
    assert.deepEqual(JSON.parse(readFileSync(file)).livingGlass, { hue: 30 })
    assert.deepEqual((await api.POST({ livingGlass: { fontPack: legacy } })).livingGlass, { hue: 30, fontPack: expected })
    await assert.rejects(api.POST({ livingGlass: { fontPack: 'comic-sans' } }), { status: 400 })
    assert.equal(JSON.parse(readFileSync(file)).livingGlass.fontPack, expected)
  }
})

test('scene repack keeps public font entries, strips private slots and seeds an empty manifest', () => {
  const src = mkdtempSync(join(temp, 'plates-'))
  const out = join(src, 'out')
  mkdirSync(join(src, 'thumbs'))
  const payload = Object.fromEntries([...'ABCDSMLN'].map(key => [key, 'data:image/webp;base64,YQ==']))
  for (const id of scenes.SCENE_IDS) {
    writeFileSync(join(src, id.replace(/-1$/, '') + '-plate.js'), 'load(0,{plate:' + JSON.stringify({ meta: {}, ...payload }) + '})')
    writeFileSync(join(src, 'thumbs', id + '.jpg'), 'thumb')
  }
  // Run the actual packer with synthetic image bytes in place of the external encoder.
  const stub = "import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';cp.execFileSync=()=>Buffer.from('image');syncBuiltinESMExports()"
  const manifest = join(out, 'manifest.json')
  const run = () => {
    execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stub),
      join(root, 'scripts/unpack-scene-plates.mjs'), '--src', src, '--out', out])
    return JSON.parse(readFileSync(manifest)).fonts
  }
  assert.deepEqual(run(), published)
  writeFileSync(manifest, JSON.stringify({ fonts: { ...local, wenkai: 'custom.woff2' } }))
  assert.deepEqual(run(), { wenkai: 'custom.woff2' })
  writeFileSync(manifest, '{"fonts":{}}')
  assert.deepEqual(run(), published)
})

test('both shells keep chrome, dedicated numerals and public-only assets', () => {
  const paths = ['src/lg-styles', 'src/client'].flatMap(dir =>
    readdirSync(join(root, dir)).filter(name => name.endsWith('.css')).map(name => join(dir, name)))
  for (const path of [...paths, 'src/client/lg/shell/fonts.ts']) {
    assert.doesNotMatch(read(path), /Songti|STSong|SimSun|FangSong|Source Han Serif|Noto Serif|ui-serif|,\s*serif\b|Bodoni|Didot/i, path)
  }
  const tokens = read('src/lg-styles/tokens.css')
  assert.equal(tokens.match(/--font-chrome: ([^;]+);/)[1], '"Avenir Next", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", system-ui, sans-serif')
  assert.match(tokens, /--font-numeral: [^;]+;/)
  const numeral = read('src/lg-styles/material.css').match(/\.numeral\s*\{([^}]+)\}/)[1]
  assert.match(numeral, /font-family: var\(--font-numeral\)/)
  assert.match(numeral, /lining-nums tabular-nums/)
  assert.match(numeral, /font-feature-settings: var\(--feat-numeral\)/)
  assert.match(read('.gitignore'), /^assets\/fonts\/local\/$/m)
  const manifest = read('assets/scenes/manifest.json')
  assert.doesNotMatch(manifest, /muyao/i)
  assert.deepEqual(JSON.parse(manifest).fonts, published)
})

test('npm publishes public fonts and excludes a populated private slot', () => {
  const cwd = mkdtempSync(join(temp, 'package-'))
  writeFileSync(join(cwd, 'package.json'), read('package.json'))
  const fonts = join(cwd, 'assets/fonts')
  mkdirSync(join(fonts, 'local'), { recursive: true })
  for (const name of Object.values(published)) writeFileSync(join(fonts, name), 'public')
  writeFileSync(join(fonts, 'local', 'fixture.woff2'), 'private')
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--offline', '--json'], {
    cwd, env: { ...process.env, npm_config_cache: join(temp, 'npm-cache') },
  }))
  assert.deepEqual(pack.files.map(f => f.path).filter(path => path.startsWith('assets/fonts/')).sort(),
    Object.values(published).map(name => 'assets/fonts/' + name).sort())
})
