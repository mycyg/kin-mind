/* One thing she remembers: a sentence, its day, and where it was said. Everything one can do with it lies in its menu. */
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { pushToast } from '../../../store.js'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { WORDS } from '../../../words.js'
import { correctMemory, memoryAction } from '../../lg-fetch.js'
import type { RecalledMemory } from '../../lg-fetch.js'
import { Ask } from './Ask.js'
import { untilGone } from './clearing.js'
import { Lit } from './lit.js'
import { glow, rollUp } from './moves.js'
import { Rewrite } from './Rewrite.js'
import { memories, sorry } from './room.js'
import { aboutThis, whence } from './say.js'
import type { Secrets } from './useSecrets.js'

/** ask: is it to go? clearing: its sentence is gone, the traces are not. gone: nothing is left. */
type Stage = 'still' | 'write' | 'ask' | 'clearing' | 'gone'
const MELTS = 440
const STANDS = 1500

interface MemoryRowProps {
  readonly memory: RecalledMemory
  /** How strongly it came up, 1 to 0. */
  readonly weight: number
  readonly query: string
  readonly secrets: Secrets
  readonly onTalk: (text: string) => void
  /** Hands its menu to the list, for right click and press-and-hold. */
  readonly menuRef: (id: string, menu: (() => MenuList) | null) => void
}

export function MemoryRow({ memory, weight, query, secrets, onTalk, menuRef }: MemoryRowProps) {
  const [stage, setStage] = useState<Stage>('still')
  const [busy, setBusy] = useState(false)
  const row = useRef<HTMLLIElement>(null)
  const here = useRef(true)
  useEffect(() => { here.current = true; return () => { here.current = false } }, [])
  const { id } = memory
  const base = Number(memory.revision) || 0
  const text = secrets.show(memory.text)

  const mark = async (fields: Partial<RecalledMemory>, action: 'quiet' | 'unquiet' | 'memorable'): Promise<void> => {
    if (!id) return
    memories.set(id, base, fields)
    glow(row.current)
    try {
      await memoryAction({ action, id, kind: memory.kind })
    } catch (error) {
      memories.set(id, base, { quiet: memory.quiet, memorable: memory.memorable })
      sorry(error)
    }
  }
  const hush = (quiet: boolean): void => {
    void mark({ quiet }, quiet ? 'quiet' : 'unquiet')
    if (quiet) pushToast({ message: WORDS.memoryDone.quiet, action: { label: '撤销', run: () => void mark({ quiet: false }, 'unquiet') } })
  }
  const correct = async (next: string | null): Promise<void> => {
    setStage('still')
    if (!id || next === null) return
    memories.set(id, base, { text: secrets.hide(next) })
    glow(row.current)
    try {
      await correctMemory({ id, memory: memory.text, text: secrets.hide(next) })
    } catch (error) {
      memories.set(id, base, { text: memory.text })
      sorry(error)
    }
  }
  const forget = async (): Promise<void> => {
    if (!id) return
    setBusy(true)
    try {
      const receipt = await memoryAction({ action: 'delete', id, kind: memory.kind })
      if (!receipt.ok || !receipt.deleted) throw new Error('')
      await rollUp(row.current?.querySelector<HTMLElement>('.mem-ask'))
      setStage('clearing')
      setTimeout(() => {
        void untilGone(receipt, () => here.current).then(() => {
          if (!here.current) return memories.drop(id)
          setStage('gone')
          setTimeout(() => memories.drop(id), STANDS)
        }, () => memories.drop(id))
      }, MELTS)
    } catch (error) { sorry(error, 'act') } finally { setBusy(false) }
  }

  const known = id !== null
  const menu = (): MenuList => [
    known && { icon: 'pencil', label: '记错了', run: () => setStage('write') },
    known && !memory.memorable && { icon: 'keep', label: '很重要', run: () => void mark({ memorable: true }, 'memorable') },
    known && { icon: memory.quiet ? 'eye' : 'mist', label: memory.quiet ? '可以再提' : '别再提', run: () => hush(!memory.quiet) },
    { icon: 'presence', label: '和她聊聊', run: () => onTalk(aboutThis(text)) },
    '-',
    known && { icon: 'trash', label: '忘掉', danger: true, run: () => setStage('ask') },
  ]
  const key = id ?? memory.text
  useEffect(() => {
    menuRef(key, stage === 'still' ? menu : null)
    return () => menuRef(key, null)
  })

  if (stage === 'clearing' || stage === 'gone') {
    return (
      <li ref={row} className="mem-row" data-key={key} data-stage={stage}>
        <i className="mem-light" aria-hidden="true" />
        <div>
          <p className="mem-said" aria-hidden="true">{text}</p>
          <small role="status">{stage === 'gone' ? '忘干净了' : WORDS.clearing.pending}</small>
        </div>
      </li>
    )
  }
  return (
    <li ref={row} className="mem-row" data-key={key} data-stage={stage} data-dear={memory.memorable ? '' : undefined} data-hush={memory.quiet ? '' : undefined} style={{ '--w': weight.toFixed(2) } as CSSProperties}>
      <i className="mem-light" role={memory.memorable ? 'img' : undefined} aria-label={memory.memorable ? '很重要' : undefined} aria-hidden={memory.memorable ? undefined : true} />
      <div>
        {stage === 'write'
          ? <Rewrite className="mem-said" text={text} label="改正这句" onDone={(next) => void correct(next)} />
          : <p className="mem-said"><Lit text={text} query={query} /></p>}
        <small>{[whence(memory, secrets.show), memory.truncated && '只是其中一段', memory.quiet && '不再提了'].filter(Boolean).join('，')}</small>
        {stage === 'ask' ? <Ask text="相关记忆和归档版本也会一并删除，无法恢复。" yes="忘掉" no="保留" danger busy={busy} onYes={() => void forget()} onNo={() => setStage('still')} /> : null}
      </div>
      {stage === 'still' ? <More label="这条记忆" items={menu} width={208} className="mem-dots" /> : <span />}
    </li>
  )
}
