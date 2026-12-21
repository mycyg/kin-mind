/**
 * Kin's living work-skill library (`<dataDir>/KIN/skills/<kebab-name>/SKILL.md`).
 *
 * Registered globally on DSH's `ctx.skills` registry (unscoped layer, CUSTOM_RANK = 300) so
 * Kin's steward workers (`work.ts`), autonomous creators (`create.ts`), computer explorers
 * (`explore.ts`), AND the owner's ordinary DSH coding sessions all discover and invoke the same
 * reusable skills natively through DSH's `skill` tool without bloating prompts.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import type { Host } from '../index.js'

class SkillRequestError extends Error {
  readonly status = 400
}

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const KIN_SKILL_RANK = 300
const MAX_SKILL_BYTES = 128 * 1024

export interface KinSkillEntry {
  name: string
  description: string
  whenToUse?: string
  path: string
  dir: string
  updatedAt: string
  bytes: number
}

interface ParsedSkillFile {
  name: string
  description: string
  whenToUse?: string
  body: string
  metadata?: Record<string, unknown>
}

interface SkillRegistryLike {
  registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => {
    readonly name: string
    readonly list: (options?: { cwd?: string; signal?: AbortSignal }) => Promise<readonly Record<string, unknown>[]>
    readonly get: (candidate: Record<string, unknown>, options?: { cwd?: string; signal?: AbortSignal }) => Promise<Record<string, unknown> | undefined>
  }): () => void
}

/** Parse YAML-style frontmatter (`--- ... ---`) from a SKILL.md file without external dependencies. */
export function parseSkillMarkdown(raw: string, fallbackName: string): ParsedSkillFile | null {
  const normalized = raw.replace(/\r\n/g, '\n')
  let name = fallbackName.trim().toLowerCase()
  let description = ''
  let whenToUse: string | undefined
  let body = normalized.trim()

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4)
    if (endIdx !== -1) {
      const header = normalized.slice(4, endIdx)
      const after = normalized.slice(endIdx + 4).replace(/^\s*\n/, '')
      body = after.trim()
      for (const line of header.split('\n')) {
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
        if (!match) continue
        const key = match[1]!.toLowerCase()
        let val = match[2]!.trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1).trim()
        }
        if (key === 'name' && val) name = val.toLowerCase()
        else if (key === 'description' && val) description = val
        else if ((key === 'when_to_use' || key === 'whentouse') && val) whenToUse = val
      }
    }
  }

  if (!SKILL_NAME_RE.test(name)) return null
  if (!description) {
    const firstLine = body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean)
    description = (firstLine ?? `Kin work skill: ${name}`).slice(0, 180)
  }
  if (!body) return null
  return { name, description: description.slice(0, 240), ...(whenToUse ? { whenToUse: whenToUse.slice(0, 240) } : {}), body }
}

/** Scan `<skillsDir>` for valid `<kebab-name>/SKILL.md` bundles (or flat `<kebab-name>.md` files). */
export function scanKinSkills(skillsDir: string): KinSkillEntry[] {
  if (!existsSync(skillsDir)) return []
  let rootReal: string
  try { rootReal = realpathSync(skillsDir) } catch { return [] }
  let entries
  try { entries = readdirSync(rootReal, { withFileTypes: true }) } catch { return [] }

  const out: KinSkillEntry[] = []
  const seen = new Set<string>()
  for (const dirent of entries) {
    if (dirent.name.startsWith('.')) continue
    let filePath: string
    let dirPath: string
    let fallbackName: string
    if (dirent.isDirectory()) {
      dirPath = join(rootReal, dirent.name)
      filePath = join(dirPath, 'SKILL.md')
      fallbackName = dirent.name
    } else if (dirent.isFile() && dirent.name.endsWith('.md') && dirent.name !== 'README.md') {
      dirPath = rootReal
      filePath = join(rootReal, dirent.name)
      fallbackName = dirent.name.slice(0, -3)
    } else {
      continue
    }
    if (!existsSync(filePath)) continue
    let st
    let realFile: string
    try {
      realFile = realpathSync(filePath)
      if (!realFile.startsWith(rootReal + sep)) continue
      st = statSync(realFile)
      if (!st.isFile() || st.size === 0 || st.size > MAX_SKILL_BYTES) continue
    } catch { continue }

    let raw: string
    try { raw = readFileSync(realFile, 'utf8') } catch { continue }
    const parsed = parseSkillMarkdown(raw, fallbackName)
    if (!parsed || seen.has(parsed.name)) continue
    seen.add(parsed.name)
    out.push({
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
      path: realFile,
      dir: dirPath,
      updatedAt: st.mtime.toISOString(),
      bytes: st.size,
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Concise 3-line worker prompt guide for reusing & crystallizing skills into `skillsDir`. */
export function skillsGuide(skillsDir: string): string {
  const existing = scanKinSkills(skillsDir)
  const catalog = existing.length
    ? `当前已有自沉淀技能：${existing.slice(0, 12).map((s) => `${s.name}（${s.description.slice(0, 36)}）`).join('；')}。`
    : ''
  return (
    `技能复用与沉淀（技能库路径：${skillsDir}）：`
    + `干活前先看看 skill 工具里的可用技能（含内置 office 办公套件与 Kin 沉淀技能），能复用直接复用。${catalog}`
    + `如果这轮工作摸出了可跨任务复用的领域流程、文档/表格解析脚本、排版规范或避坑清单，顺手沉淀或迭代到 ${skillsDir}/<kebab-name>/SKILL.md`
    + `（YAML frontmatter 含 name 与 description，正文精炼 < 6000 字，脚本可放同目录 scripts/；严禁写入私密聊天原文、密码、Token 或一次性临时数据）。`
  )
}

/** Register `<dataDir>/KIN/skills` globally on DSH's `ctx.skills` registry and mount `/api/kin/skills`. */
export function skills(host: Host): { dir: string; list: () => KinSkillEntry[]; guide: () => string } {
  const dir = resolve(join(host.config.dataDir, 'KIN', 'skills'))
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch {}

  const bindProvider = (registry: SkillRegistryLike) => {
    return registry.registerProvider((control) => {
      let watcher: FSWatcher | undefined
      let debounce: NodeJS.Timeout | undefined
      const triggerInvalidate = () => {
        if (control.signal.aborted) return
        clearTimeout(debounce)
        debounce = setTimeout(() => {
          debounce = undefined
          if (!control.signal.aborted) control.invalidate()
        }, 150)
        debounce.unref()
      }
      try {
        watcher = watch(dir, { recursive: true }, () => triggerInvalidate())
      } catch {
        // Recursive fs.watch may fail in restricted environments; fallback relies on fresh scan.
      }
      const stopWatch = () => {
        clearTimeout(debounce)
        debounce = undefined
        try { watcher?.close() } catch {}
        watcher = undefined
      }
      watcher?.on('error', (error) => {
        stopWatch()
        host.log('技能目录监听已停止：' + error.message)
      })
      control.signal.addEventListener('abort', stopWatch, { once: true })

      return {
        name: 'kin-skills',
        async list() {
          const items = scanKinSkills(dir)
          return items.map((item) => ({
            name: item.name,
            description: item.description,
            ...(item.whenToUse ? { whenToUse: item.whenToUse } : {}),
            path: item.path,
            source: 'custom',
            provider: 'kin-skills',
            rank: KIN_SKILL_RANK,
            invocation: { modelInvocable: true, userInvocable: true },
            resourceBase: { kind: 'directory', path: item.dir },
            locator: { path: item.path, dir: item.dir, name: item.name },
          }))
        },
        async get(candidate) {
          const locator = candidate.locator as { path?: string; dir?: string; name?: string } | undefined
          if (!locator?.path || !existsSync(locator.path)) return undefined
          let raw: string
          try { raw = readFileSync(locator.path, 'utf8') } catch { return undefined }
          const parsed = parseSkillMarkdown(raw, locator.name ?? basename(locator.dir ?? '', '.md'))
          if (!parsed) return undefined
          return {
            name: parsed.name,
            description: parsed.description,
            ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
            path: locator.path,
            source: 'custom',
            provider: 'kin-skills',
            invocation: { modelInvocable: true, userInvocable: true },
            ...(locator.dir ? { resourceBase: { kind: 'directory', path: locator.dir } } : {}),
            content: parsed.body,
          }
        },
      }
    })
  }

  // Register globally via Cordis inject when available, falling back to immediate `ctx.get('skills')`.
  const ctxAny = host.ctx as unknown as {
    inject?: (deps: readonly string[], fn: (c: { skills?: SkillRegistryLike; get?: (k: string) => unknown }) => void) => void
    get?: (k: string) => unknown
    effect?: (fn: () => (() => void) | void, label?: string) => void
  }
  let registered = false
  if (typeof ctxAny.inject === 'function') {
    try {
      ctxAny.inject(['skills'], (c) => {
        const reg = c.skills ?? (c.get?.('skills') as SkillRegistryLike | undefined)
        if (!reg || registered) return
        registered = true
        bindProvider(reg)
      })
    } catch {
      // Fallback below when mock test contexts omit inject.
    }
  }
  if (!registered && typeof ctxAny.get === 'function') {
    const reg = ctxAny.get('skills') as SkillRegistryLike | undefined
    if (reg && typeof reg.registerProvider === 'function') {
      registered = true
      const dispose = bindProvider(reg)
      ctxAny.effect?.(() => dispose, 'kin global skills provider')
    }
  }

  if (typeof host.route === 'function') {
    host.route('/api/kin/skills', {
      GET: async () => ({
        dir,
        skills: scanKinSkills(dir),
      }),
    })
    host.route('/api/kin/skills/delete', {
      POST: async (request) => {
        const body = await host.body<{ name?: string }>(request)
        const name = (body?.name ?? '').trim().toLowerCase()
        if (!name || !SKILL_NAME_RE.test(name)) {
          throw new SkillRequestError('技能名不合法（需 kebab-case，如 ppt-review-guide）')
        }
        const entry = scanKinSkills(dir).find((item) => item.name === name)
        if (!entry) throw new SkillRequestError(`没找到技能：${name}`)
        const rootReal = realpathSync(dir)
        const target = entry.dir !== rootReal ? entry.dir : entry.path
        const targetReal = realpathSync(target)
        if (!targetReal.startsWith(rootReal + sep)) throw new SkillRequestError('路径不在技能目录内')
        rmSync(targetReal, { recursive: true, force: true })
        return { deleted: true, name }
      },
    })
  }

  return {
    dir,
    list: () => scanKinSkills(dir),
    guide: () => skillsGuide(dir),
  }
}
