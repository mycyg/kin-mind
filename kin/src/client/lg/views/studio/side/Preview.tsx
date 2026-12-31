/* A result, shown as what it is. */
import { useEffect, useState } from 'react'
import { RichText } from '../../../../RichText.js'
import type { RichTextOptions } from '../../../../RichText.js'
import { Again, Waiting } from '../../../ui/Quiet.js'
import { changeSays, howMany } from '../../../words.js'
import { changesOf, isPatch, tableOf, viewOf } from './file-text.js'
import type { Change } from './file-text.js'

export function Changes({ patch }: { patch: string }) {
  const changes = changesOf(patch)
  return <>{changes.map((change, i) => <ChangedFile key={change.name + i} change={change} />)}</>
}

function ChangedFile({ change: { name, more, less, parts } }: { change: Change }) {
  const says = changeSays({ files: 1, insertions: more, deletions: less }).replace(/^改动 1 个文件，?/, '')
  return <figure className="changed">
    <figcaption><b>{name}</b>{says && <small>{says}</small>}</figcaption>
    <pre className="diff" tabIndex={0} aria-label={`${name} 改动详情`}>
      {parts.map(({ where, lines }, i) => <code key={i} data-where={where || undefined}>
        {lines.map(({ sign, text }, n) => sign === '+' ? <ins key={n}>{text || ' '}</ins> : sign === '-' ? <del key={n}>{text || ' '}</del> : <span key={n}>{text || ' '}</span>)}
      </code>)}
    </pre>
  </figure>
}

function Rows({ name, text }: { name: string; text: string }) {
  const table = tableOf(name, text)
  if (!table) return <pre className="code">{text}</pre>
  const { head, rows, left } = table
  return <>
    <div className="table-wrap"><table>
      {head.length > 0 && <thead><tr>{head.map((cell, i) => <th key={i}>{cell}</th>)}</tr></thead>}
      <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, n) => head.length ? <td key={n}>{cell}</td> : n === 0 ? <th key={n} scope="row">{cell}</th> : <td key={n}>{cell}</td>)}</tr>)}</tbody>
    </table></div>
    {left > 0 && <p className="quiet">后面还有{howMany(left, '行')}</p>}
  </>
}

/** onText: what it says, for whoever wants to copy it. */
export function Preview({ name, url, resolve, onText, ...rich }: RichTextOptions & { name: string; url: string; resolve: (text: string) => string; onText?: (text: string) => void }) {
  const view = viewOf(name), reads = view === 'patch' || view === 'table' || view === 'words' || view === 'text'
  const [text, setText] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    if (!reads) return
    const reading = new AbortController()
    setFailed(false)
    fetch(url, { signal: reading.signal }).then(response => { if (!response.ok) throw Error(); return response.text() })
      .then(words => { setText(words); onText?.(words) }, () => { if (!reading.signal.aborted) setFailed(true) })
    return () => reading.abort()
  }, [url, reads, turn])
  if (failed) return <Again onClick={() => setTurn(n => n + 1)} text={reads ? undefined : '打开失败，请重试'} />
  if (view === 'image') return <img className="shown-image" src={url} alt={name} onError={() => setFailed(true)} />
  if (view === 'page') return <iframe className="shown-page" title={name} src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" />
  if (view === 'none') return <p className="quiet">无法预览，请在新窗口打开</p>
  if (text === undefined) return <Waiting lines={4} />
  const words = resolve(text)
  if (!words.trim()) return <p className="quiet">暂无内容</p>
  if (view === 'patch' || isPatch(words)) return <Changes patch={words} />
  if (view === 'table') return <Rows name={name} text={words} />
  if (view === 'words') return <RichText text={words} {...rich} />
  return <pre className="code">{words}</pre>
}
