/* What she made, shown as what it is: a picture, a page, a written sheet, a table. Code and data stay folded until one asks for them. */
import { useCallback, useEffect, useState } from 'react'
import { RichText } from '../../../../RichText.js'
import type { CreationArtifact } from '../../lg-fetch.js'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import type { IconName } from '../../../ui/Controls.js'
import { Again, Waiting } from '../../../ui/Quiet.js'
import { fileKind, fileWord, thisFile } from '../../../words.js'
import type { FileKind } from '../../../words.js'
import { urlOf } from './acts.js'

const SIGNS: Readonly<Partial<Record<FileKind, IconName>>> = { image: 'photo', doc: 'diary', page: 'outside', audio: 'speak' }
const signOf = (name: string): IconName => SIGNS[fileKind(name)] ?? 'file'
/** More than this is nothing to lay on a small page. */
const LONG = 400_000

export function Files({ files, folder, title }: { readonly files: readonly CreationArtifact[]; readonly folder?: string | undefined; readonly title: string }) {
  const [picked, setPicked] = useState(files[0]?.path)
  const file = files.find((one) => one.path === picked) ?? files[0]
  if (!file) return null
  return (
    <section className="made" aria-label="她做的">
      {files.length > 1 && (
        <div className="made-files" role="group" aria-label="都有什么">
          {files.map((one) => (
            <button key={one.path} type="button" className="made-file" aria-pressed={one === file} onClick={() => setPicked(one.path)}>
              <GlassIcon name={signOf(one.name)} size={17} />
              <span><b>{fileWord(one.name)}</b><small>{one.name}</small></span>
            </button>
          ))}
        </div>
      )}
      <FileView key={file.path} file={file} url={urlOf(file, folder)} title={title} />
    </section>
  )
}

function FileView({ file, url, title }: { readonly file: CreationArtifact; readonly url: string; readonly title: string }) {
  const kind = fileKind(file.name)
  const [broken, setBroken] = useState(false)
  if (kind === 'image' && !broken) return <img className="made-image" src={url} alt={title} onError={() => setBroken(true)} />
  const readable = file.bytes < LONG && (kind === 'page' || /\.(?:md|markdown|txt|csv|tsv|json|jsonl|ya?ml|toml|xml|log|patch|diff|py|tsx?|jsx?|mjs|css|sh|sql)$/i.test(file.name))
  if (!readable) return <OpenOutside url={url} name={file.name} />
  return <Written kind={kind} name={file.name} url={url} title={title} />
}

function OpenOutside({ url, name }: { readonly url: string; readonly name: string }) {
  return <a className="btn made-open" href={url} target="_blank" rel="noopener noreferrer"><GlassIcon name="link" size={17} />{`打开${thisFile(name)}`}</a>
}

interface Text {
  readonly text: string
  readonly html: boolean
}
function useText(url: string, wanted: boolean): { readonly read: Text | undefined; readonly failed: boolean; readonly again: () => void } {
  const [read, setRead] = useState<Text>()
  const [failed, setFailed] = useState(false)
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    if (!wanted) return undefined
    const stop = new AbortController()
    setFailed(false)
    fetch(url, { cache: 'no-store', signal: stop.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status))
        setRead({ text: await response.text(), html: /html|svg/.test(response.headers.get('content-type') ?? '') })
      })
      .catch(() => {
        if (!stop.signal.aborted) setFailed(true)
      })
    return () => stop.abort()
  }, [url, wanted, turn])
  return { read, failed, again: useCallback(() => setTurn((n) => n + 1), []) }
}

function Written({ kind, name, url, title }: { readonly kind: FileKind; readonly name: string; readonly url: string; readonly title: string }) {
  const forPeople = kind === 'page' || kind === 'doc' || kind === 'sheet'
  const [asked, setAsked] = useState(false)
  const [source, setSource] = useState(false)
  const { read, failed, again } = useText(url, forPeople || asked)
  if (!forPeople && !asked) return <GlassButton icon="eye" onClick={() => setAsked(true)}>{`看看${thisFile(name)}`}</GlassButton>
  if (failed) return <Again onClick={again} />
  if (!read) return <Waiting lines={4} />
  if (!forPeople || source) return <><pre className="made-source" tabIndex={0}>{read.text}</pre>{forPeople && <Turn onClick={() => setSource(false)}>看排好的</Turn>}</>
  if (read.html) return <iframe className="made-frame" sandbox="allow-scripts" src={url} title={title} />
  if (kind === 'sheet') return <Table text={read.text} tab={/\.tsv$/i.test(name)} label={title} />
  return <><div className="reader-text"><RichText text={withoutTitle(read.text, title)} /></div>{/[*_#`|>]/.test(read.text) && <Turn onClick={() => setSource(true)}>查看原文</Turn>}</>
}
const Turn = ({ onClick, children }: { readonly onClick: () => void; readonly children: string }) => <GlassButton tone="bare" className="made-turn" onClick={onClick}>{children}</GlassButton>

/** The page has said its name already. */
function withoutTitle(text: string, title: string): string {
  const [first = '', ...rest] = text.trimStart().split('\n')
  return first.replace(/^#+\s*/, '').trim() === title.trim() ? rest.join('\n').trimStart() : text
}

const ROWS = 200
/** Commas inside quotes belong to the words. */
function cellsOf(line: string, mark: string): string[] {
  const cells: string[] = ['']
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const letter = line[i] ?? ''
    if (letter === '"') {
      if (quoted && line[i + 1] === '"') cells[cells.length - 1] += line[++i]
      else quoted = !quoted
    } else if (letter === mark && !quoted) cells.push('')
    else cells[cells.length - 1] += letter
  }
  return cells
}
function Table({ text, tab, label }: { readonly text: string; readonly tab: boolean; readonly label: string }) {
  const [head = [], ...rows] = text.trim().split(/\r?\n/).slice(0, ROWS + 1).map((line) => cellsOf(line, tab ? '\t' : ','))
  return (
    <div className="made-table" tabIndex={0} role="region" aria-label={label}>
      <table>
        <thead><tr>{head.map((cell, i) => <th key={i} scope="col">{cell}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}
