/* Everything a helper wrote on the way, word for word, a stretch at a time. */
import { useEffect, useRef, useState } from 'react'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { Again, Waiting } from '../../../ui/Quiet.js'
import { sayError } from '../../../words.js'
import { apiErrorStatus, getWorkOutput } from '../../lg-fetch.js'
import type { LgWork, WorkOutput } from '../../lg-fetch.js'
import { identity, useText } from '../TaskRail.js'
import { Who } from './crew.js'
import type { Profile } from './crew.js'

export interface Run { readonly runId: string; readonly who: string; readonly name: string; readonly when: string }

/** Colours and cursor moves of a terminal. */
const ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

function Whole({ item, runId }: { item: LgWork; runId: string }) {
  const [output, setOutput] = useState<WorkOutput>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const reading = useRef(false)
  const resolve = useText([output?.text])
  const read = async () => {
    if (reading.current) return
    reading.current = true
    setBusy(true); setError('')
    const offset = output?.nextOffset ?? 0
    try {
      const page = await getWorkOutput({ ...identity(item), runId, offset })
      if (page?.runId !== runId || typeof page.text !== 'string' || !Number.isSafeInteger(page.codePoints)) throw Error()
      const end = offset + Array.from(page.text).length
      // a stretch that leads nowhere would be asked for again and again
      if (page.nextOffset !== undefined && page.nextOffset <= offset) throw Error()
      if (output && page.codePoints !== output.codePoints && end > page.codePoints) throw Error()
      setOutput({ ...page, text: (output?.text ?? '') + page.text })
    } catch (e) {
      if ((apiErrorStatus(e) ?? 500) < 500) setOutput(undefined)
      setError(e instanceof Error && e.message === 'output-unavailable' ? '还没有写下什么' : sayError(e, 'read'))
    } finally { reading.current = false; setBusy(false) }
  }
  useEffect(() => { void read() }, [])
  return <div className="whole">
    {output ? <pre className="code">{resolve(output.text).replace(ESCAPES, '')}</pre> : !error && <Waiting lines={4} />}
    {error && <Again text={error} onClick={() => void read()} />}
    {output?.nextOffset !== undefined && !error && <GlassButton tone="bare" busy={busy} onClick={() => void read()}>加载更多</GlassButton>}
  </div>
}

export function HelperWords({ item, runs, open, onOpen, profiles }: {
  item: LgWork; runs: readonly Run[]; open: string | undefined; onOpen: (runId: string | undefined) => void; profiles: readonly Profile[]
}) {
  const seen = useRef(new Set<string>())
  if (open) seen.current.add(open)
  return <ul className="runs">{runs.map(run => {
    const shown = open === run.runId
    return <li key={run.runId} data-run={run.runId}>
      <button type="button" className="run" aria-expanded={shown} onClick={() => onOpen(shown ? undefined : run.runId)}>
        <Who id={run.who} profiles={profiles} /><span><b>{run.name}</b>{run.when && <small>{run.when}</small>}</span><GlassIcon name="chev-right" size={15} />
      </button>
      <div className="fold" data-open={shown ? '' : undefined}><div>{seen.current.has(run.runId) && <Whole item={item} runId={run.runId} />}</div></div>
    </li>
  })}</ul>
}
