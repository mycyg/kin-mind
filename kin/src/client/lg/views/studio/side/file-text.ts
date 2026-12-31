/* What is in a file, taken apart so that it can be shown as what it is: a patch as changes, a table as a table. */
import { fileKind } from '../../../words.js'
import type { FileKind } from '../../../words.js'

export interface Line { readonly sign: '+' | '-' | ' '; readonly text: string }
export interface Change { readonly name: string; readonly more: number; readonly less: number; readonly parts: readonly { readonly where: string; readonly lines: readonly Line[] }[] }

export const isPatch = (text: string) => /^(?:diff --git |--- \S)/m.test(text) && /^@@ .* @@/m.test(text)

/** A patch, file by file. Its own signs (---, +++, @@) are taken as what they mean and never shown. */
export function changesOf(patch: string): Change[] {
  const changes: { name: string; more: number; less: number; parts: { where: string; lines: Line[] }[] }[] = []
  let old = ''
  for (const line of patch.replace(/\r\n?/g, '\n').split('\n')) {
    const change = changes.at(-1), part = change?.parts.at(-1)
    if (/^(?:diff --git|index|new file|deleted file|similarity|rename|old mode|new mode|\\ No newline)/.test(line)) continue
    if (/^--- /.test(line) && !(part && /^--- (?!a\/|\/dev\/null|\S+\t)/.test(line) && part.lines.length)) { old = line.slice(4); continue }
    if (/^\+\+\+ /.test(line)) {
      const path = /\/dev\/null/.test(line) ? old : line.slice(4)
      changes.push({ name: path.split('\t')[0]!.split('/').at(-1) ?? '', more: 0, less: 0, parts: [] })
      continue
    }
    const hunk = /^@@ .*? @@\s?(.*)$/.exec(line)
    if (hunk) { change?.parts.push({ where: hunk[1] ?? '', lines: [] }); continue }
    if (!change || !part) continue
    const sign = line[0] === '+' || line[0] === '-' ? line[0] : ' '
    if (sign === '+') change.more++
    if (sign === '-') change.less++
    part.lines.push({ sign, text: line.slice(1) })
  }
  for (const { parts } of changes) for (const part of parts) {
    while (part.lines.at(-1)?.sign === ' ' && !part.lines.at(-1)?.text) part.lines.pop()
    // what all lines are set in by says nothing here and costs width
    const inset = Math.min(...part.lines.filter(line => line.text.trim()).map(line => /^\s*/.exec(line.text)![0].length))
    if (inset > 0 && Number.isFinite(inset)) part.lines = part.lines.map(line => ({ ...line, text: line.text.slice(inset) }))
  }
  return changes.filter(change => change.parts.length > 0)
}

export interface Table { readonly head: readonly string[]; readonly rows: readonly (readonly string[])[]; readonly left: number }
/** More rows than this nobody reads beside a room. */
const MOST = 60

function cellsOf(line: string, mark: string): string[] {
  const cells: string[] = []
  let cell = '', quoted = false
  for (let i = 0; i < line.length; i++) {
    const sign = line[i]!
    if (sign === '"') { if (quoted && line[i + 1] === '"') { cell += '"'; i++ } else quoted = !quoted }
    else if (sign === mark && !quoted) { cells.push(cell); cell = '' }
    else cell += sign
  }
  return [...cells, cell].map(text => text.trim())
}

const wordOf = (value: unknown): string => value === null || value === undefined ? '' : value === true ? '是' : value === false ? '不是'
  : typeof value === 'object' ? Array.isArray(value) ? value.map(wordOf).join('、') : '' : String(value)
const isFlat = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** A comma list, or data that is a list of alike things or a handful of named values. null: it is neither. */
export function tableOf(name: string, text: string): Table | null {
  const cut = (head: readonly string[], rows: readonly (readonly string[])[]): Table | null =>
    rows.length ? { head, rows: rows.slice(0, MOST), left: Math.max(0, rows.length - MOST) } : null
  if (/\.(?:csv|tsv)$/i.test(name)) {
    const [head = '', ...lines] = text.replace(/\r\n?/g, '\n').split('\n').filter(line => line.trim()), mark = /\.tsv$/i.test(name) || !head.includes(',') && head.includes('\t') ? '\t' : ','
    return cut(cellsOf(head, mark), lines.map(line => cellsOf(line, mark)))
  }
  if (!/\.jsonl?$/i.test(name)) return null
  try {
    const data: unknown = /\.jsonl$/i.test(name) ? text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as unknown) : JSON.parse(text)
    if (Array.isArray(data) && data.length && data.every(isFlat)) {
      const head = [...new Set(data.flatMap(Object.keys))].slice(0, 8)
      return cut(head, data.map(row => head.map(key => wordOf(row[key]))))
    }
    if (isFlat(data) && Object.values(data).every(value => !isFlat(value))) return cut([], Object.entries(data).map(([key, value]) => [key, wordOf(value)]))
  } catch { /* then it is shown as it was written */ }
  return null
}

export type View = 'patch' | 'table' | 'words' | 'page' | 'image' | 'text' | 'none'
const VIEWS: Readonly<Record<FileKind, View>> = {
  patch: 'patch', doc: 'words', sheet: 'table', data: 'table', image: 'image', page: 'page', slides: 'none', code: 'text', audio: 'none', video: 'none', archive: 'none', log: 'text', file: 'none',
}
/** How a file can be shown here. Some documents only open elsewhere. */
export function viewOf(name: string): View {
  if (/\.(?:pdf|docx?|pages|rtf|epub|xlsx?|numbers|sqlite3?|db|parquet)$/i.test(name)) return 'none'
  return VIEWS[fileKind(name)]
}
