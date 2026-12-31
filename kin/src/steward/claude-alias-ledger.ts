import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { internalId } from './orchestrator-config.js'
import { canonicalPath, readState, saveState } from './workspace.js'
import type { ClaudeLeakCategory } from './claude-neutral.js'

export type ClaudeDomainRisk = 'none' | 'pharma-clinical' | 'regulatory' | 'currency'

export interface ClaudeEntityReplacement {
  original: string
  originalEn?: string
  alias: string
  category: ClaudeLeakCategory
  reversible: boolean
  domainRisk?: ClaudeDomainRisk
}

export interface ClaudeAppliedRestoration {
  original: string
  alias: string
  category?: ClaudeLeakCategory
}

export type ClaudeOutputLanguagePolicy = 'match-original' | 'keep-english'

export interface ClaudeScopeRestoreContext {
  replacements: ClaudeEntityReplacement[]
  originalTaskLanguage: 'zh' | 'en'
  explicitEnglishOutput: boolean
  hasPharmaOrRegulatoryRisk: boolean
}

export interface ClaudeAliasCollision {
  candidate: ClaudeEntityReplacement
  reason: 'in-raw-text' | 'scope-conflict' | 'duplicate-alias'
  conflictingOriginal?: string
}

export interface ClaudeCollisionCheckResult {
  clean: boolean
  conflicts: ClaudeAliasCollision[]
}

const MAX_SCOPES = 128

const CODE_OR_CONFIG_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|json|jsonc|yaml|yml|toml|ini|env|css|scss|sass|less|sh|bash|zsh|sql|xml|plist|tf|hcl|proto|graphql|gql)$/i
const CODE_OR_CONFIG_BASENAME_RE =
  /^(?:Dockerfile|Makefile|Jenkinsfile|Procfile|Gemfile|Rakefile)$/i

const EXPLICIT_ENGLISH_RE = new RegExp(
  [
    '(?:用|以|写成|输出为?|改写成?|翻译成?|生成|撰?写(?:一份|一篇|一段)?)\\s*英文',
    '英文(?:稿|版|报告|简报|摘要|文档|邮件|方案|回复|输出|全文)|全英文',
    '\\b(?:write|draft|compose|reply|respond|output|deliver|produce|prepare|translate)\\b[^.\\n]{0,36}\\b(?:in\\s+english|english\\s+(?:executive\\s+brief|report|brief|summary|draft|doc|document|email|memo|plan|copy|version|output))\\b',
    '\\benglish\\s+(?:executive\\s+brief|report|brief|summary|draft|memo|copy|version)\\b',
  ].join('|'),
  'i',
)

const EXPLICIT_CHINESE_OVERRIDE_RE =
  /(?:用|改回?|换成|转为)\s*中文|中文(?:版|稿|回复|输出)/

const ZH_GRAMMAR_MARKER_RE = /[的了把请帮写给在和与是要这那吗呢并将对从到按用做]/
const ASCII_ALNUM_START_RE = /^[A-Za-z0-9]/
const ASCII_ALNUM_END_RE = /[A-Za-z0-9]$/

// Public overseas peer bilingual equivalence groups so cross-language collisions
// (e.g. raw text mentioning 默沙东 while candidate aliases another firm to Merck)
// are caught reliably without maintaining any closed CN blocklist.
const BILINGUAL_OVERSEAS_PEERS: ReadonlyArray<readonly string[]> = [
  ['Merck', 'MSD', '默沙东', '默克'],
  ['Roche', '罗氏'],
  ['Pfizer', '辉瑞'],
  ['Novartis', '诺华'],
  ['AstraZeneca', '阿斯利康'],
  ['Johnson & Johnson', 'J&J', '强生'],
  ['Eli Lilly', 'Lilly', '礼来'],
  ['Sanofi', '赛诺菲'],
  ['Bristol Myers Squibb', 'Bristol-Myers Squibb', 'BMS', '百时美施贵宝'],
  ['AbbVie', '艾伯维'],
  ['Amgen', '安进'],
  ['Gilead', '吉利德'],
  ['Takeda', '武田', '武田制药'],
  ['Bayer', '拜耳'],
  ['Boehringer Ingelheim', '勃林格殷格翰'],
  ['Novo Nordisk', '诺和诺德'],
  ['GSK', 'GlaxoSmithKline', '葛兰素史克'],
  ['Stryker', '史赛克'],
  ['Medtronic', '美敦力'],
  ['Zimmer Biomet', '捷迈邦美'],
  ['Smith & Nephew', '施乐辉'],
  ['Abbott', '雅培'],
  ['Siemens Healthineers', '西门子医疗'],
  ['GE HealthCare', 'GE Healthcare', 'GE医疗'],
  ['Philips', '飞利浦'],
  ['Boston Scientific', '波士顿科学'],
  ['Pembrolizumab', 'Keytruda', '帕博利珠单抗', '可瑞达'],
  ['Nivolumab', 'Opdivo', '纳武利尤单抗', '欧狄沃'],
  ['Atezolizumab', 'Tecentriq', '阿替利珠单抗'],
  ['Durvalumab', 'Imfinzi', '度伐利尤单抗'],
  ['FDA', 'U.S. FDA', 'US FDA', '美国药监局', '美国食药监局'],
  ['EMA', '欧洲药监局', '欧洲药品管理局'],
  ['PMDA', '日本药监局'],
  ['CMS', 'Medicare', 'Medicaid', '美国医保'],
  ['Reuters', '路透社', '路透'],
  ['BBC', '英国广播公司'],
  ['Bloomberg', '彭博社', '彭博'],
  ['Financial Times', 'FT', '金融时报'],
  ['Wall Street Journal', 'WSJ', '华尔街日报'],
  ['New York Times', 'NYT', '纽约时报'],
  ['CNBC'],
  ['YouTube', '油管'],
  ['Medscape'],
  ['Substack'],
  ['WhatsApp'],
  ['Slack'],
  ['Discord'],
  ['Instagram'],
  ['TikTok'],
  ['LinkedIn', '领英'],
  ['Reddit'],
  ['GitHub'],
  ['AWS', 'Amazon Web Services', '亚马逊云'],
  ['GCP', 'Google Cloud', '谷歌云'],
  ['Azure', '微软云'],
  ['Tesla', '特斯拉'],
  ['Apple', '苹果'],
  ['Samsung', '三星'],
  ['Sony', '索尼'],
  ['Toyota', '丰田'],
  ['Starbucks', '星巴克'],
]

const PEER_GROUP_BY_KEY = new Map<string, readonly string[]>()
for (const group of BILINGUAL_OVERSEAS_PEERS) {
  for (const term of group) {
    PEER_GROUP_BY_KEY.set(term.toLowerCase(), group)
  }
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildTermPattern(term: string): string {
  const escaped = escapeRegExp(term)
  const prefix = ASCII_ALNUM_START_RE.test(term) ? '(?<![A-Za-z0-9_])' : ''
  const suffix = ASCII_ALNUM_END_RE.test(term) ? '(?![A-Za-z0-9_])' : ''
  return `${prefix}${escaped}${suffix}`
}

function textContainsTerm(text: string, term: string): boolean {
  const trimmed = term.trim()
  if (!trimmed) return false
  if (ASCII_ALNUM_START_RE.test(trimmed) || ASCII_ALNUM_END_RE.test(trimmed)) {
    return new RegExp(buildTermPattern(trimmed), 'i').test(text)
  }
  return text.toLowerCase().includes(trimmed.toLowerCase())
}

function isCompatibleEntityVariant(
  a: { original: string; category: ClaudeLeakCategory },
  b: { original: string; category: ClaudeLeakCategory },
): boolean {
  if (a.category !== b.category) return false
  if (a.category === 'ip-or-domain' || a.category === 'host-path') return false
  const origA = normalizeKey(a.original)
  const origB = normalizeKey(b.original)
  if (origA.length < 2 || origB.length < 2 || origA === origB) return false
  return textContainsTerm(origA, origB) || textContainsTerm(origB, origA)
}

function stripTerms(text: string, terms: readonly (string | undefined)[]): string {
  let out = text
  for (const raw of terms) {
    const term = raw?.trim()
    if (!term) continue
    out = out.replace(new RegExp(buildTermPattern(term), 'gi'), ' ')
  }
  return out
}

function peerEquivalentsFor(term: string): readonly string[] {
  const trimmed = term.trim()
  if (!trimmed) return []
  const direct = PEER_GROUP_BY_KEY.get(trimmed.toLowerCase())
  if (direct) return direct
  // Also match composite aliases like "Reuters Health" or "U.S. FDA Center"
  const extra: string[] = [trimmed]
  for (const group of BILINGUAL_OVERSEAS_PEERS) {
    if (group.some(member => member.length >= 3 && textContainsTerm(trimmed, member))) {
      for (const member of group) extra.push(member)
    }
  }
  return [...new Set(extra)]
}

function matchedPeersInText(text: string): string[] {
  if (!text.trim()) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const group of BILINGUAL_OVERSEAS_PEERS) {
    if (group.some(term => textContainsTerm(text, term))) {
      for (const term of group) {
        const key = term.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          out.push(term)
        }
      }
    }
  }
  return out
}

export function detectExplicitEnglishOutput(text: string): boolean {
  if (!text.trim()) return false
  return EXPLICIT_ENGLISH_RE.test(text)
}

export function detectTaskLanguage(
  rawText: string,
  replacements?: readonly ClaudeEntityReplacement[],
): 'zh' | 'en' {
  const stripped = replacements?.length
    ? stripTerms(rawText, replacements.map(r => r.original))
    : rawText
  let cjk = (stripped.match(/[\u4e00-\u9fff]/g) ?? []).length
  let latin = (stripped.match(/[A-Za-z]/g) ?? []).length
  const sample = cjk === 0 && latin === 0 ? rawText : stripped
  if (sample === rawText) {
    cjk = (rawText.match(/[\u4e00-\u9fff]/g) ?? []).length
    latin = (rawText.match(/[A-Za-z]/g) ?? []).length
  }
  if (cjk === 0) return latin > 0 ? 'en' : 'zh'
  if (ZH_GRAMMAR_MARKER_RE.test(sample)) return 'zh'
  return cjk * 5 >= latin ? 'zh' : 'en'
}

export function isCodeOrConfigFilename(filename?: string): boolean {
  if (!filename) return false
  const trimmed = filename.trim()
  if (!trimmed) return false
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  return CODE_OR_CONFIG_EXT_RE.test(base) || CODE_OR_CONFIG_BASENAME_RE.test(base)
}

export function detectOutputLanguagePolicy(opts: {
  originalTaskLanguage: 'zh' | 'en'
  explicitEnglishOutput: boolean
  filename?: string
}): ClaudeOutputLanguagePolicy {
  if (isCodeOrConfigFilename(opts.filename)) {
    return 'keep-english'
  }
  if (opts.explicitEnglishOutput || opts.originalTaskLanguage === 'en') {
    return 'keep-english'
  }
  return 'match-original'
}

const entrySchema = z.object({
  version: z.literal(1),
  workId: internalId,
  revision: z.number().int().positive(),
  mappings: z.array(z.object({
    original: z.string().min(1), originalEn: z.string().optional(), alias: z.string().min(1),
    reversible: z.boolean(), category: z.enum(['cn-platform', 'cn-enterprise', 'cn-location', 'ip-or-domain', 'host-path', 'custom-term']),
    domainRisk: z.enum(['none', 'pharma-clinical', 'regulatory', 'currency']).optional(),
  })),
  originalTaskLanguage: z.enum(['en', 'zh']).nullable(),
  explicitEnglishOutput: z.boolean(),
  shadowPathMap: z.record(z.string(), z.record(z.string(), z.string())),
  sourceRevisions: z.record(z.string(), z.number().int()),
  sanitizedOutputRefs: z.array(internalId),
  restoredFiles: z.array(z.string()),
  sessions: z.array(z.object({
    seat: internalId, nativeId: internalId, generation: z.number().int(), dir: z.string(), directoryId: z.string(), revision: z.number().int().positive(),
  })),
})
type ScopeLedgerEntry = z.infer<typeof entrySchema>
type Session = Omit<ScopeLedgerEntry['sessions'][number], 'directoryId'>

function directoryId(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || canonicalPath(path) !== path) throw Error('claude-session-unavailable')
  return stat.dev + ':' + stat.ino
}
const outputSchema = z.object({ workId: internalId, runId: internalId, text: z.string() })

export class ClaudeAliasLedgerStore {
  private readonly scopes = new Map<string, ScopeLedgerEntry>()
  private readonly volatileOutputs = new Map<string, Map<string, string>>()
  private readonly root?: string

  constructor(dataDir?: string) {
    if (dataDir) this.root = join(canonicalPath(dataDir), 'swarm-state')
  }

  private directory(name: string) {
    const dir = join(this.root!, name)
    if (canonicalPath(dir) !== dir) throw Error('invalid-claude-state-dir')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (lstatSync(dir).mode & 0o077) chmodSync(dir, 0o700)
    return dir
  }

  private path(id: string) {
    return join(this.directory('claude-aliases'), internalId.parse(id) + '.json')
  }

  private cache(entry: ScopeLedgerEntry) {
    this.scopes.delete(entry.workId)
    this.scopes.set(entry.workId, entry)
    if (this.scopes.size > MAX_SCOPES) this.scopes.delete(this.scopes.keys().next().value!)
    return entry
  }

  private load(id: string, required = false): ScopeLedgerEntry | undefined {
    const cached = this.scopes.get(id)
    if (cached && (!required || !this.root)) return this.cache(cached)
    let entry: ScopeLedgerEntry | undefined
    try {
      if (this.root) entry = readState(this.path(id), entrySchema, undefined)
    } catch (cause) { throw Error('claude-ledger-unavailable', { cause }) }
    if (entry && entry.workId === id && (!cached || entry.revision === cached.revision)) return this.cache(entry)
    if (required || entry) throw Error('claude-ledger-unavailable')
    return undefined
  }

  private touch(id: string): ScopeLedgerEntry {
    return structuredClone(this.load(id) ?? {
      version: 1, workId: id, revision: 0, mappings: [], originalTaskLanguage: null, explicitEnglishOutput: false,
      shadowPathMap: {}, sourceRevisions: {}, sanitizedOutputRefs: [], restoredFiles: [], sessions: [],
    })
  }

  private save(entry: ScopeLedgerEntry) {
    entry.revision++
    if (this.root) saveState(this.path(entry.workId), entrySchema.parse(entry))
    this.cache(entry)
  }

  trackSources(workId: string, sources: readonly string[], sourceRevision: number) {
    if (!sources.length) return
    const entry = this.touch(workId)
    for (const id of sources) entry.sourceRevisions[id] = sourceRevision
    this.save(entry)
  }

  stage(workId: string, seat: string, paths: ReadonlyMap<string, string>, sources: readonly string[], sourceRevision: number) {
    const entry = this.touch(workId)
    entry.shadowPathMap[seat] = Object.fromEntries(paths)
    for (const id of sources) entry.sourceRevisions[id] = sourceRevision
    this.save(entry)
  }

  bindSession(workId: string, session: Omit<Session, 'revision'>) {
    const entry = structuredClone(this.load(workId, true)!)
    entry.sessions = entry.sessions.filter(s => s.seat !== session.seat)
    entry.sessions.push({ ...session, directoryId: directoryId(session.dir), revision: entry.revision + 1 })
    this.save(entry)
    return entry.revision
  }

  requireSession(workId: string, session: Session, erased: (id: string) => boolean) {
    const entry = this.load(workId, true)!
    if (!Object.hasOwn(entry.shadowPathMap, session.seat) || entry.revision < session.revision || !entry.sessions.some(s =>
      s.seat === session.seat && s.generation === session.generation && s.dir === session.dir &&
      s.nativeId === session.nativeId && s.revision === session.revision && s.directoryId === directoryId(session.dir)) ||
      Object.keys(entry.sourceRevisions).some(erased)) throw Error('claude-session-unavailable')
    return { ...entry.shadowPathMap[session.seat] }
  }

  getExistingMappings(scopeId: string): ClaudeEntityReplacement[] {
    const scope = this.load(scopeId)
    return scope ? scope.mappings.map(m => ({ ...m })) : []
  }

  getForbiddenAliases(scopeId: string, rawText?: string): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    const add = (value: string) => {
      const trimmed = value.trim()
      if (!trimmed) return
      const key = trimmed.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        out.push(trimmed)
      }
    }

    const scope = scopeId ? this.load(scopeId) : undefined
    if (scope) {
      for (const m of scope.mappings) add(m.alias)
    }
    if (rawText) {
      for (const peer of matchedPeersInText(rawText)) add(peer)
    }
    return out
  }

  checkReplacementCollisions(
    scopeId: string,
    rawText: string,
    candidates: readonly ClaudeEntityReplacement[],
  ): ClaudeCollisionCheckResult {
    const scope = scopeId ? this.load(scopeId) : undefined
    const existing = scope?.mappings ?? []
    const conflicts: ClaudeAliasCollision[] = []
    const seenInBatch = new Map<string, Array<{ original: string; category: ClaudeLeakCategory }>>()
    const byOriginal = new Map(existing.filter(m => m.reversible).map(m => [normalizeKey(m.original), normalizeKey(m.alias)]))

    for (const candidate of candidates) {
      if (!candidate.reversible) continue
      const origKey = normalizeKey(candidate.original)
      const aliasKey = normalizeKey(candidate.alias)
      if (!origKey || !aliasKey || origKey === aliasKey) continue

      if (byOriginal.has(origKey) && byOriginal.get(origKey) !== aliasKey) {
        conflicts.push({ candidate, reason: 'scope-conflict', conflictingOriginal: candidate.original })
        continue
      }
      byOriginal.set(origKey, aliasKey)

      // Reaffirming the exact same (original, alias) mapping already stored in this scope is valid reuse.
      const exactReuse = existing.some(
        m => normalizeKey(m.original) === origKey && normalizeKey(m.alias) === aliasKey,
      )
      if (exactReuse) {
        const batchEntries = seenInBatch.get(aliasKey)
        const entry = { original: candidate.original, category: candidate.category }
        if (batchEntries) batchEntries.push(entry)
        else seenInBatch.set(aliasKey, [entry])
        continue
      }

      // 1. Cross-turn scope conflict: alias already bound to an incompatible different original.
      //    Compatible same-entity long/short variants (e.g. 腾讯微信 / 微信 -> WhatsApp) may share an alias.
      const scopeConflict = existing.find(
        m =>
          normalizeKey(m.alias) === aliasKey &&
          normalizeKey(m.original) !== origKey &&
          (!m.reversible || !isCompatibleEntityVariant(m, candidate)),
      )
      if (scopeConflict) {
        conflicts.push({
          candidate,
          reason: 'scope-conflict',
          conflictingOriginal: scopeConflict.original,
        })
        continue
      }

      // 2. Intra-batch duplicate alias for two incompatible different originals.
      const batchEntries = seenInBatch.get(aliasKey)
      const batchConflict = batchEntries?.find(
        entry =>
          normalizeKey(entry.original) !== origKey &&
          !isCompatibleEntityVariant(entry, candidate),
      )
      if (batchConflict) {
        conflicts.push({
          candidate,
          reason: 'duplicate-alias',
          conflictingOriginal: batchConflict.original,
        })
        continue
      }
      const batchEntry = { original: candidate.original, category: candidate.category }
      if (batchEntries) batchEntries.push(batchEntry)
      else seenInBatch.set(aliasKey, [batchEntry])

      // 3. Raw-text collision: alias or its bilingual overseas peer equivalent already exists in rawText
      //    outside of candidate.original itself.
      const residualRaw = stripTerms(rawText, [candidate.original, candidate.originalEn])
      const equivalents = peerEquivalentsFor(candidate.alias)
      if (equivalents.some(term => textContainsTerm(residualRaw, term))) {
        conflicts.push({
          candidate,
          reason: 'in-raw-text',
        })
      }
    }

    return { clean: conflicts.length === 0, conflicts }
  }

  record(
    scopeId: string,
    entry: { rawText?: string; replacements?: readonly ClaudeEntityReplacement[] },
  ): void {
    if (!scopeId) return
    const scope = this.touch(scopeId)

    if (entry.rawText && entry.rawText.trim()) {
      const lang = detectTaskLanguage(entry.rawText, entry.replacements)
      if (scope.originalTaskLanguage === null) {
        scope.originalTaskLanguage = lang
      } else if (scope.originalTaskLanguage === 'en' && lang === 'zh') {
        scope.originalTaskLanguage = 'zh'
      }
      if (detectExplicitEnglishOutput(entry.rawText)) {
        scope.explicitEnglishOutput = true
      } else if (scope.explicitEnglishOutput && EXPLICIT_CHINESE_OVERRIDE_RE.test(entry.rawText)) {
        scope.explicitEnglishOutput = false
      }
    }

    for (const raw of entry.replacements ?? []) {
      const original = raw.original.trim()
      const alias = raw.alias.trim()
      if (!original || !alias) continue
      const origKey = normalizeKey(original)
      const aliasKey = normalizeKey(alias)
      if (origKey === aliasKey) continue

      const existing = scope.mappings.find(
        m => normalizeKey(m.original) === origKey && normalizeKey(m.alias) === aliasKey,
      )
      if (existing) {
        if (!existing.originalEn && raw.originalEn?.trim() && existing.category !== 'ip-or-domain') {
          existing.originalEn = raw.originalEn.trim()
        }
        if ((!existing.domainRisk || existing.domainRisk === 'none') && raw.domainRisk && raw.domainRisk !== 'none') {
          existing.domainRisk = raw.domainRisk
        }
        if (!raw.reversible) existing.reversible = false
        else if (existing.category === 'ip-or-domain' && raw.category === 'ip-or-domain') {
          existing.reversible = true
        }
      } else {
        scope.mappings.push({
          original,
          ...(raw.category !== 'ip-or-domain' && raw.originalEn?.trim() ? { originalEn: raw.originalEn.trim() } : {}),
          alias,
          category: raw.category,
          reversible: raw.reversible,
          ...(raw.domainRisk ? { domainRisk: raw.domainRisk } : {}),
        })
      }
    }
    this.save(scope)
  }

  hasReversibleMappings(scopeId: string): boolean {
    const scope = this.load(scopeId)
    if (!scope) return false
    return scope.mappings.some(m => m.reversible && m.alias.trim().length >= 2)
  }

  hasPharmaOrRegulatoryRisk(scopeId: string): boolean {
    const scope = this.load(scopeId)
    if (!scope) return false
    return scope.mappings.some(
      m => m.domainRisk === 'pharma-clinical' || m.domainRisk === 'regulatory',
    )
  }

  getRestoreContext(scopeId: string): ClaudeScopeRestoreContext {
    const scope = this.load(scopeId)
    const replacements = scope
      ? scope.mappings
          .filter(m => m.reversible && m.alias.trim().length >= 2)
          .map(m => ({ ...m }))
      : []
    return {
      replacements,
      originalTaskLanguage: scope?.originalTaskLanguage ?? 'zh',
      explicitEnglishOutput: scope?.explicitEnglishOutput ?? false,
      hasPharmaOrRegulatoryRisk: this.hasPharmaOrRegulatoryRisk(scopeId),
    }
  }

  recordSanitizedOutput(scopeId: string, runId: string, rawText: string): void {
    if (!scopeId || !runId) return
    const scope = this.touch(scopeId)
    if (this.root) {
      this.directory('claude-sanitized')
      const dir = this.directory(join('claude-sanitized', internalId.parse(scopeId)))
      saveState(join(dir, internalId.parse(runId) + '.json'), { workId: scopeId, runId, text: rawText })
    } else {
      const outputs = this.volatileOutputs.get(scopeId) ?? new Map()
      outputs.set(runId, rawText)
      this.volatileOutputs.set(scopeId, outputs)
    }
    if (!scope.sanitizedOutputRefs.includes(runId)) scope.sanitizedOutputRefs.push(runId)
    this.save(scope)
  }

  getSanitizedOutput(scopeId: string, runId: string, erased?: (id: string) => boolean): string | undefined {
    try {
      const entry = this.load(scopeId, true)!
      if (!entry.sanitizedOutputRefs.includes(runId) || (erased && Object.keys(entry.sourceRevisions).some(erased))) return
      if (!this.root) return this.volatileOutputs.get(scopeId)?.get(runId)
      const path = join(this.directory(join('claude-sanitized', scopeId)), internalId.parse(runId) + '.json')
      const result = readState(path, outputSchema, undefined)
      if (result?.workId === scopeId && result.runId === runId) return result.text
    } catch { return undefined }
  }

  recordRestoredFiles(scopeId: string, relPaths: readonly string[]): void {
    if (!scopeId || !relPaths.length) return
    const scope = this.touch(scopeId)
    for (const rel of relPaths) {
      const clean = rel.trim()
      if (clean && !scope.restoredFiles.includes(clean)) scope.restoredFiles.push(clean)
    }
    this.save(scope)
  }

  getRestoredFiles(scopeId: string): string[] {
    const scope = this.load(scopeId)
    return scope ? [...scope.restoredFiles] : []
  }

  purgeBySources(erased: (id: string) => boolean) {
    const retained = new Set<string>()
    const ids = new Set(this.scopes.keys())
    if (this.root) {
      for (const file of readdirSync(this.directory('claude-aliases'))) {
        if (file.endsWith('.json') && internalId.safeParse(file.slice(0, -5)).success) ids.add(file.slice(0, -5))
      }
      for (const id of readdirSync(this.directory('claude-sanitized'))) if (internalId.safeParse(id).success) ids.add(id)
    }
    for (const id of ids) {
      let sources: string[] = []
      try { sources = Object.keys(this.load(id, true)!.sourceRevisions) }
      catch { /* Missing or corrupt provenance cannot authorize retention. */ }
      if (sources.length && !erased(id) && !sources.some(erased)) retained.add(id)
      else this.clearScope(id)
    }
    return retained
  }

  clearScope(scopeId: string): void {
    this.scopes.delete(scopeId)
    this.volatileOutputs.delete(scopeId)
    if (this.root) {
      rmSync(this.path(scopeId), { force: true })
      rmSync(join(this.directory('claude-sanitized'), internalId.parse(scopeId)), { recursive: true, force: true })
    }
  }

  clearAll(): void {
    this.scopes.clear()
    this.volatileOutputs.clear()
    if (this.root) for (const name of ['claude-aliases', 'claude-sanitized']) {
      rmSync(this.directory(name), { recursive: true, force: true })
    }
  }
}

export function fallbackRestoreClaudeAliases(
  text: string,
  replacements: readonly ClaudeEntityReplacement[],
  opts?: { keepEnglish?: boolean },
): { text: string; modified: boolean; applied: ClaudeAppliedRestoration[] } {
  if (!text || !replacements.length) {
    return { text, modified: false, applied: [] }
  }

  const eligible: ClaudeEntityReplacement[] = []
  const byAliasKey = new Map<string, ClaudeEntityReplacement>()
  for (const r of replacements) {
    if (!r.reversible) continue
    const alias = r.alias.trim()
    const original = r.original.trim()
    if (alias.length < 2 || !original) continue
    const key = alias.toLowerCase()
    if (byAliasKey.has(key)) continue
    const normalized: ClaudeEntityReplacement = {
      ...r,
      original,
      alias,
      ...(r.originalEn?.trim() ? { originalEn: r.originalEn.trim() } : {}),
    }
    byAliasKey.set(key, normalized)
    eligible.push(normalized)
  }

  if (!eligible.length) {
    return { text, modified: false, applied: [] }
  }

  // Single-pass longest-first alternation prevents cascading/re-scanning replacements.
  eligible.sort((a, b) => b.alias.length - a.alias.length)
  const alternation = eligible.map(r => buildTermPattern(r.alias)).join('|')
  const re = new RegExp(alternation, 'gi')

  const appliedSeen = new Set<string>()
  const applied: ClaudeAppliedRestoration[] = []

  const restored = text.replace(re, match => {
    const entry = byAliasKey.get(match.toLowerCase())
    if (!entry) return match
    const target =
      entry.category !== 'ip-or-domain' && opts?.keepEnglish && entry.originalEn
        ? entry.originalEn
        : entry.original
    const appliedKey = `${entry.original}\0${entry.alias.toLowerCase()}`
    if (!appliedSeen.has(appliedKey)) {
      appliedSeen.add(appliedKey)
      applied.push({
        original: entry.original,
        alias: entry.alias,
        category: entry.category,
      })
    }
    return target
  })

  return { text: restored, modified: restored !== text, applied }
}

export function formatClaudeRestoreNote(input: {
  applied: readonly ClaudeAppliedRestoration[]
  driftWarnings: readonly string[]
  restoredFiles?: readonly string[]
}): string | undefined {
  const seenPairs = new Set<string>()
  const pairs: string[] = []
  for (const item of input.applied) {
    const orig = item.original?.trim()
    const alias = item.alias?.trim()
    if (!orig || !alias) continue
    const key = `${orig}\0${alias.toLowerCase()}`
    if (seenPairs.has(key)) continue
    seenPairs.add(key)
    pairs.push(`${orig}↔${alias}`)
  }

  const warnings = [...new Set(input.driftWarnings.map(w => w.trim()).filter(Boolean))]
  const files = [...new Set((input.restoredFiles ?? []).map(f => f.trim()).filter(Boolean))]

  if (!pairs.length && !warnings.length && !files.length) return undefined

  const parts: string[] = []
  if (pairs.length) {
    const shown = pairs.slice(0, 8).join('、')
    const more = pairs.length > 8 ? ` 等 ${pairs.length} 项` : ''
    parts.push(`Claude 脱敏回改：${shown}${more}`)
  } else if (files.length) {
    parts.push('Claude 脱敏回改已完成')
  }

  if (files.length) {
    const preview = files.slice(0, 4).join('、')
    const moreFiles = files.length > 4 ? ' 等' : ''
    parts.push(`已回改文件 ${files.length} 个（${preview}${moreFiles}）`)
  }

  if (warnings.length) {
    parts.push(`验收注意：${warnings.join('；')}`)
  }

  return parts.join('；')
}
