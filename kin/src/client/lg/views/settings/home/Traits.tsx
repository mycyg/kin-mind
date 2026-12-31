/* What she has found out about herself, one sentence each. The one that is not like her can be taken back. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, Input } from '../../../ui/Controls.js'
import { Phrases } from '../../../ui/Phrases.js'
import { More as MenuDots } from '../../../ui/Menu.js'
import { enter, isDomElement, leave } from '../../../ui/motion.js'
import { useEscape } from '../../../ui/useEscape.js'
import { useFlip } from '../../../ui/useFlip.js'
import { beside, howMany, known, sayError, tidySays, WORDS } from '../../../words.js'
import { consolidateTraits, getTraits, invalidateApi, revokeTrait } from '../../lg-fetch.js'
import type { TraitItem } from '../../lg-fetch.js'
import { useRead } from '../kit.js'
import { useLater } from './later.js'

/** As many as one reads at once. */
const FIRST = 8

const sayKind = (trait: TraitItem): string =>
  [known(trait.category, WORDS.traitKind), trait.status === 'candidate' ? WORDS.trait.candidate : ''].filter(Boolean).join('，')

export function Traits() {
  const traits = useRead(getTraits, 60_000)
  const { later, cancel } = useLater()
  const [taken, setTaken] = useState<readonly string[]>([])
  const [asking, setAsking] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const [tidying, setTidying] = useState(false)
  const list = useRef<HTMLUListElement>(null)
  useFlip(list, 'li', { enters: false, spring: 'menu' })
  useEscape('question', asking !== null, () => setAsking(null))

  const shown = (traits.data?.traits ?? []).filter((trait) => (trait.status === 'candidate' || trait.status === 'established') && !taken.includes(trait.id))
  const renew = async (): Promise<void> => {
    invalidateApi('api/kin/traits')
    await traits.reload()
  }
  const giveBack = (id: string): void => setTaken((now) => now.filter((one) => one !== id))

  const take = async (trait: TraitItem, reason: string): Promise<void> => {
    const row = list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(trait.id)}"]`)
    if (isDomElement(row)) await leave(row, { to: 'right', distance: 30, scale: 1 })
    setAsking(null)
    setTaken((now) => [...now, trait.id])
    const undoUntil = later(trait.id, () => {
      void revokeTrait({ id: trait.id, text: trait.text, revision: trait.revision, reason: reason.trim() || undefined })
        .then(renew)
        .catch((error: unknown) => {
          giveBack(trait.id)
          pushToast({ message: sayError(error, 'act'), tone: 'bad' })
        })
    })
    pushToast({ message: '已撤销该特质', tone: 'ok', undoUntil, action: { label: '撤销', run: () => {
      if (cancel(trait.id)) giveBack(trait.id)
    } } })
  }
  const tidy = async (): Promise<void> => {
    setTidying(true)
    try {
      const result = await consolidateTraits()
      await renew()
      pushToast({ message: tidySays(result), tone: 'ok' })
    } catch (error) {
      pushToast({ message: sayError(error, 'act'), tone: 'bad' })
    } finally {
      setTidying(false)
    }
  }

  return (
    <div className="set-part" data-id="traits" aria-busy={tidying || undefined}>
      <div className="set-part-head">
        <h3 className="micro">性格特质</h3>
        {shown.length > 1 ? <MenuDots label="性格特质操作" title="性格特质" items={[{ label: '整理合并', icon: 'link', disabled: tidying, run: () => void tidy() }]} /> : null}
      </div>
      {traits.notice}
      {traits.data && shown.length === 0 ? <p className="set-quiet">暂无性格特质</p> : null}
      <ul className="traits" ref={list}>
        {(all ? shown : shown.slice(0, FIRST)).map((trait) => (
          <li key={trait.id} data-key={trait.id}>
            <div>
              <p><Phrases text={trait.text} /></p>
              <small>{sayKind(trait)}</small>
            </div>
            <GlassButton tone="bare" ariaExpanded={asking === trait.id} onClick={() => setAsking(asking === trait.id ? null : trait.id)}>
              {asking === trait.id ? '保留' : '不符合人设'}
            </GlassButton>
            {asking === trait.id ? <Why onDone={(reason) => void take(trait, reason)} /> : null}
          </li>
        ))}
      </ul>
      {shown.length > FIRST ? (
        <GlassButton tone="bare" onClick={() => setAll(!all)}>
          {all ? '收起' : beside('还有', howMany(shown.length - FIRST, '条'))}
        </GlassButton>
      ) : null}
    </div>
  )
}

function Why({ onDone }: { readonly onDone: (reason: string) => void }) {
  const [reason, setReason] = useState('')
  const form = useRef<HTMLFormElement>(null)
  useLayoutEffect(() => {
    if (!isDomElement(form.current)) return
    enter(form.current, { from: 'above', distance: 8, scale: 1, spring: 'menu' })
    form.current.querySelector('input')?.focus({ preventScroll: true })
  }, [])
  return (
    <form
      ref={form}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        onDone(reason)
      }}
    >
      <Input label="反馈原因" placeholder="原因（可选）" value={reason} onChange={setReason} />
      <GlassButton type="submit" danger>
        撤销
      </GlassButton>
    </form>
  )
}
