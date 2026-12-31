import { useState } from 'react'
import type { OwnerAxisBand, OwnerStateAction, OwnerStateData } from '../../../api.js'
import { pushToast } from '../../store.js'
import { GlassButton, Input, Segmented, Switch } from '../../ui/Controls.js'
import { Fold } from '../../ui/Quiet.js'
import { ownerBasis, ownerLine, sayAgo, sayError, WORDS } from '../../words.js'
import { Clauses } from '../../ui/Phrases.js'
import { CARD_NAMES } from './Instrument.js'
import { wavesOf } from './waves.js'
import type { WaveOfYou } from './waves.js'
import { Meter } from './YouCard.js'

const BANDS = (Object.keys(WORDS.band) as OwnerAxisBand[]).map((value) => ({ value, label: WORDS.band[value] }))

export interface YouDetailsProps {
  readonly owner: OwnerStateData | undefined
  readonly onAction: (action: OwnerStateAction) => Promise<void>
  /** Opened from 不太对？ in the menu of the card. */
  readonly correcting: boolean
}

export function YouDetails({ owner, onAction, correcting }: YouDetailsProps) {
  const [busy, setBusy] = useState(false)
  const act = async (action: OwnerStateAction): Promise<boolean> => {
    setBusy(true)
    try {
      await onAction(action)
      return true
    } catch (error) {
      pushToast({ message: sayError(error, 'save'), tone: 'warn' })
      return false
    } finally {
      setBusy(false)
    }
  }
  const away = !!owner && (owner.doNotReadToday || owner.status === 'opted-out')
  const waves = wavesOf(owner)
  const line = ownerLine(owner)
  const basis = ownerBasis(owner)
  return (
    <>
      <h2 className="micro">{CARD_NAMES.you}</h2>
      <p className="pres-sub pres-first">
        <Clauses text={away ? '今天没猜你，明天再说。' : line} />
      </p>
      {!away && owner && <details className="pres-sub"><summary>手机上次同步</summary>
        {owner.telemetryAgeSec == null ? '还没收到手机的数据' : sayAgo(Date.now() - owner.telemetryAgeSec * 1000) + (owner.telemetryFresh ? '' : '，已经有一阵没更新了')}
      </details>}
      <ul className="pres-waves"  data-travels="">
        {waves.map((wave, index) => (
          <li key={wave.key}>
            <Meter wave={wave} phase={index} usual />
            {wave.why ? (
              <p className="pres-why">
                {wave.why}
                {wave.yours ? (
                  <button type="button" className="pres-word" disabled={busy} onClick={() => void act({ action: 'clear-correction', axis: wave.key })}>
                    撤回
                  </button>
                ) : null}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      {away || !owner ? null : (
        <Fold label="不太对？" defaultOpen={correcting} className="pres-more">
          {basis ? <p className="pres-sub pres-basis"><Clauses text={basis} /></p> : null}
          <div className="pres-corrections">
            {waves.map((wave) => (
              <Correction key={wave.key} wave={wave} onAct={act} />
            ))}
          </div>
        </Fold>
      )}
      {owner ? (
        <div className="pres-switch">
          <span>今天别猜我</span>
          <Switch checked={away} label="今天别猜我" onChange={(enabled) => void act({ action: 'opt-out-today', enabled })} />
        </div>
      ) : null}
    </>
  )
}

/** Three words for one of the waves. The word counts at once; what one wants to add to it can follow. */
function Correction({ wave: { key, word, yours, band }, onAct }: { readonly wave: WaveOfYou; readonly onAct: (action: OwnerStateAction) => Promise<boolean> }) {
  const [note, setNote] = useState('')
  const said = yours && band ? band : null
  const tell = async (): Promise<void> => {
    const text = note.trim()
    if (!said || !text || !(await onAct({ action: 'correct', axis: key, band: said, note: text }))) return
    setNote('')
    pushToast('已保存')
  }
  return (
    <div className="pres-correction">
      <span>{word}</span>
      <Segmented options={BANDS} value={said ?? ('' as OwnerAxisBand)} label={`${word}其实是`} onChange={(next) => void onAct({ action: 'correct', axis: key, band: next, note: note.trim() || undefined })} />
      {said ? (
        <form
          className="pres-note"
          onSubmit={(event) => {
            event.preventDefault()
            void tell()
          }}
        >
          <Input value={note} onChange={setNote} label={`${word}，补充说明`} placeholder="补充说明（可选）" maxLength={300} enterKeyHint="done" />
          {note.trim() ? (
            <GlassButton tone="glass" type="submit">
              保存
            </GlassButton>
          ) : null}
        </form>
      ) : null}
    </div>
  )
}
