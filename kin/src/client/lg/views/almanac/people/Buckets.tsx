/* Four short groups: what she knows, what they like, the days, and lately. A group with nothing in it is not there. */
import { useCallback, useRef, useState } from 'react'
import { GlassButton, IconButton } from '../../../ui/Controls.js'
import { useHeld, useMenu } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { useFlip } from '../../../ui/useFlip.js'
import { beside } from '../../../words.js'
import type { ImpressionBucket, ImpressionItem } from '../../lg-fetch.js'
import { useCascade } from '../memory/moves.js'
import { aboutThis } from '../memory/say.js'
import { arrowsAmong } from '../memory/useArrows.js'
import { useSecrets } from '../memory/useSecrets.js'
import { bucketName, Fact, FactEditor } from './Fact.js'
import { BUCKETS } from './facts.js'
import type { Facts, Words } from './facts.js'

const arrows = arrowsAmong('.mem-dots')
const LEFT: ReadonlySet<ImpressionBucket> = new Set(['fact', 'dated_cue'])
/** The nearest day first, and what is over after everything that still comes. */
function inOrder(bucket: ImpressionBucket, items: readonly ImpressionItem[]): ImpressionItem[] {
  if (bucket !== 'dated_cue') return [...items]
  const today = new Date().toLocaleDateString('sv')
  const past = (item: ImpressionItem): number => (item.asOf && item.asOf < today ? 1 : 0)
  return [...items].sort((a, b) => past(a) - past(b) || (a.asOf ?? '9').localeCompare(b.asOf ?? '9'))
}

/** What was begun about somebody and not put down yet. It waits with them while one looks at somebody else. */
const begun = new Map<string, Words>()

export function Buckets({ id, name, facts, onTalk }: { readonly id: string; readonly name: string; readonly facts: Facts; readonly onTalk: (text: string) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const menu = useMenu()
  const [adding, setAdding] = useState(begun.get(id)?.bucket)
  const secrets = useSecrets(facts.items.map((item) => item.text))
  const menus = useRef(new Map<string, () => MenuList>())
  const menuRef = useCallback((key: string, of: (() => MenuList) | null) => { if (of) menus.current.set(key, of); else menus.current.delete(key) }, [])
  useCascade(box, '.person-fact', id, 'above', true)
  useFlip(box, '.person-bucket, .person-more')
  useHeld(box, '.person-fact', (row) => menus.current.get(row.dataset.key ?? '')?.() ?? [], (row) => row.querySelector('.person-fact-text')?.textContent ?? undefined, { width: 196 })
  const groups = BUCKETS.map((bucket) => ({ bucket, items: inOrder(bucket, facts.items.filter((item) => item.bucket === bucket)) })).filter(({ bucket, items }) => items.length || adding === bucket)
  const choose = (key: HTMLElement): void => {
    menu.open(key, { title: '哪一类', width: 170, items: BUCKETS.map((bucket) => ({ label: bucketName(bucket), run: () => setAdding(bucket) })) })
  }
  const group = ({ bucket, items }: typeof groups[number]) => (
    <section key={bucket} className="person-bucket" data-key={bucket} data-bucket={bucket} aria-label={bucketName(bucket)}>
      <header><h3>{bucketName(bucket)}</h3><IconButton name="plus" size={16} label={`再记一句：${bucketName(bucket)}`} onClick={() => setAdding(bucket)} /></header>
      <ul>
        {items.map((item) => <Fact key={item.id} item={item} facts={facts} secrets={secrets} menuRef={menuRef} onTalk={() => onTalk(aboutThis(`${name}：${secrets.show(item.text)}`))} />)}
        {adding === bucket ? (
          <li className="person-fact" data-key="writing" data-writing="">
            <FactEditor start={begun.get(id)?.bucket === bucket ? begun.get(id)! : { text: '', bucket }} onWrite={(words) => begun.set(id, words)} onDone={(words) => {
              setAdding(undefined)
              begun.delete(id)
              if (words) void facts.keep(words)
              requestAnimationFrame(() => { if (document.activeElement === document.body) box.current?.querySelector<HTMLElement>(`[data-bucket="${bucket}"] > header > button`)?.focus({ preventScroll: true }) })
            }} />
          </li>
        ) : null}
      </ul>
    </section>
  )
  const more = groups.length < BUCKETS.length ? <div className="person-more" data-key="more"><GlassButton tone="bare" icon="plus" onClick={(event) => choose(event.currentTarget)}>告诉她一句</GlassButton></div> : null
  /* two stacks beside each other, so that a long group leaves no hole beside it; on a narrow pane they are one, in the order of BUCKETS */
  const [left, right] = groups.length > 1 ? [groups.filter(({ bucket }) => LEFT.has(bucket)), groups.filter(({ bucket }) => !LEFT.has(bucket))] : [groups, []]
  return (
    <div ref={box} className="person-buckets" onKeyDown={arrows}>
      {groups.length ? null : <p className="person-blank">{beside('她还不太认识', name)}。</p>}
      {left.length ? <div>{left.map(group)}</div> : null}
      {right.length || more ? <div>{right.map(group)}{more}</div> : null}
    </div>
  )
}
