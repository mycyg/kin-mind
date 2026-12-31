/* What one typed, answered while one types: the rows themselves, by name. The lens lies on the one Enter would open. */
import { Fragment, useEffect } from 'react'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { useLens } from '../../../ui/useLens.js'
import { nameOf } from './sections.js'
import type { Find, Found, Section } from './sections.js'

export interface ResultsProps {
  readonly id: string
  readonly found: readonly Found[]
  readonly query: string
  /** Which one the lens lies on, counted through all sections. */
  readonly aim: number
  readonly onAim: (index: number) => void
  readonly onPick: (section: Section, find: Find) => void
  readonly onAsk: (query: string) => void
}

export const optionId = (list: string, index: number): string => `${list}-${index}`
const OTHERS = ['天气', '玻璃材质', '字体', '精力消耗']

export function Results({ id, found, query, aim, onAim, onPick, onAsk }: ResultsProps) {
  const { groupRef, lensRef } = useLens<HTMLDivElement>(':scope > [aria-selected="true"]')
  useEffect(() => {
    groupRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [aim, groupRef])
  if (found.length === 0) {
    return (
      <div className="set-none" role="status">
        <p>未找到匹配设置</p>
        <div>
          {OTHERS.map((word) => (
            <GlassButton key={word} onClick={() => onAsk(word)}>
              {word}
            </GlassButton>
          ))}
        </div>
      </div>
    )
  }
  let index = -1
  return (
    <div className="set-index found" id={id} role="listbox" aria-label="搜索结果" ref={groupRef}>
      <i className="set-lens" ref={lensRef} aria-hidden="true" />
      {found.map(({ section, finds }) => (
        <Fragment key={section}>
          <h3>{nameOf(section)}</h3>
          {finds.map((find) => {
            const at = ++index
            return (
              <button
                key={find.id}
                type="button"
                role="option"
                id={optionId(id, at)}
                tabIndex={-1}
                aria-selected={at === aim}
                onPointerMove={() => {
                  if (at !== aim) onAim(at)
                }}
                onClick={() => onPick(section, find)}
              >
                <span className="set-name">
                  <Lit text={find.label} query={query} />
                </span>
                <GlassIcon name="chev-right" size={15} />
              </button>
            )
          })}
        </Fragment>
      ))}
    </div>
  )
}

/** The letters one typed, lit in the name. */
function Lit({ text, query }: { readonly text: string; readonly query: string }) {
  const word = query.trim().toLowerCase().split(/\s+/)[0] ?? ''
  const at = word === '' ? -1 : text.toLowerCase().indexOf(word)
  if (at < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + word.length)}</mark>
      {text.slice(at + word.length)}
    </>
  )
}
