// Build both halves of dsh-kin into a staging dir and swap atomically into lib/.
import { build, transform } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

// Modules the DSH page shares with every client plugin (its seed module table).
const SHARED = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', 'zod',
  '@tanstack/react-virtual', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit',
]

const tag = `${process.pid}-${Date.now()}`
const stage = `.lib-stage-${tag}`
const backup = `.lib-old-${tag}`
mkdirSync(stage, { recursive: true })

try {
  const styles = ['tokens.css', 'material.css', 'menu.css', 'shell.css', 'presence.css',
    'dialogue.css', 'almanac.css', 'studio.css', 'settings.css']
  const css = await Promise.all(styles.map(async name => {
    const sourcefile = 'src/lg-styles/' + name
    const source = readFileSync(sourcefile, 'utf8')
    const { code, warnings } = await transform(source, { loader: 'css', sourcefile })
    if (warnings.length) throw new Error(sourcefile + ': ' + warnings.map(w => w.text).join('\n'))
    return code
  }))
  writeFileSync(`${stage}/lg-styles.js`, [
    `export const LIVING_GLASS_STYLE_FILES = ${JSON.stringify(styles)}`,
    `export const LIVING_GLASS_CSS = ${JSON.stringify(css.join('\n'))}`,
    '',
  ].join('\n'))

  // Host half: ESM for Node. Packages stay external so DSH resolves its own copies (peers).
  await build({
    entryPoints: ['src/index.ts', 'src/preset.ts', 'src/compaction.ts'],
    outdir: stage,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    packages: 'external',
    sourcemap: true,
    logLevel: 'warning',
  })

  // Browser half: DSH's lazy-CJS factory; shared modules come from the page's module loader.
  await build({
    entryPoints: ['src/client/index.tsx'],
    outfile: `${stage}/client.js`,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    external: SHARED,
    loader: { '.css': 'text' },
    banner: { js: 'window.__ModuleLoader__.load({id:"dsh-kin",factory:(require)=>{var module={exports:{}},exports=module.exports;' },
    footer: { js: 'return module.exports}});' },
    logLevel: 'warning',
  })

  const hadLib = existsSync('lib')
  if (hadLib) renameSync('lib', backup)
  try {
    renameSync(stage, 'lib')
  } catch (swapError) {
    if (hadLib && existsSync(backup) && !existsSync('lib')) renameSync(backup, 'lib')
    throw swapError
  }
  if (existsSync(backup)) rmSync(backup, { recursive: true, force: true })
} catch (error) {
  rmSync(stage, { recursive: true, force: true })
  throw error
}

console.log('dsh-kin built → lib/')
