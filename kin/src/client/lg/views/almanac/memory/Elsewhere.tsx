/* What was said in other places, hers and theirs. Only to read, and to go on talking about. */
import { useCallback, useEffect, useRef } from 'react'
import { pushToast, useStore } from '../../../store.js'
import { More, useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import type { Direction } from '../../../ui/motion.js'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { known, sayError, WORDS } from '../../../words.js'
import { getElsewhere } from '../../lg-fetch.js'
import { Bead } from './Bead.js'
import { Lit, litRanges } from './lit.js'
import { useCascade } from './moves.js'
import { roomStore } from './room.js'
import { aboutThis, saidWhere } from './say.js'
import { arrowsAmong } from './useArrows.js'
import { useLive } from './useLive.js'
import { useSecrets } from './useSecrets.js'

const arrows = arrowsAmong('.mem-dots')

export function Elsewhere({ from, onTalk, onBusy }: { readonly from: Direction; readonly onTalk: (text: string) => void; readonly onBusy: (busy: boolean) => void }) {
  const asked = useStore(roomStore, (room) => room.asked)
  const live = useLive('elsewhere', getElsewhere, 30_000)
  const turns = (live.data?.turns ?? []).map((turn) => ({ ...turn, channel: turn.channel.split(':')[0] ?? '' })).filter((turn) => turn.channel !== 'app' && turn.text)
  const secrets = useSecrets(turns.map((turn) => turn.text))
  const found = turns.filter((turn) => !asked || litRanges(secrets.show(turn.text), asked).length > 0)
  const list = useRef<HTMLUListElement>(null)
  useEffect(() => onBusy(false), [onBusy])
  useCascade(list, '.mem-row', asked, from)
  const menu = useCallback((id: string | undefined): MenuList => {
    const turn = turns.find((each) => each.id === id)
    if (!turn) return []
    const text = secrets.show(turn.text)
    return [
      { icon: 'presence', label: '和她聊聊', run: () => onTalk(aboutThis(text)) },
      { icon: 'copy', label: '复制', run: () => void navigator.clipboard?.writeText(text).then(() => pushToast('已复制'), () => undefined) },
    ]
  }, [turns, secrets, onTalk])
  useHeld(list, '.mem-row', (row) => menu(row.dataset.key), () => '这句话', { width: 180 })
  if (!live.data) return live.error !== undefined ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting />
  if (!found.length) return <Empty text={asked ? `别处没人说起「${asked}」。` : '她最近没在别处说过话。'} />
  return (
    <ul ref={list} className="mem-list" data-beads="" onKeyDown={arrows}>
      {found.map((turn) => (
        <li key={turn.id} className="mem-row" data-key={turn.id}>
          <Bead id={turn.channel} name={known(turn.channel, WORDS.transport) ?? '其他'} group />
          <div>
            <p className="mem-said"><Lit text={secrets.show(turn.text)} query={asked} /></p>
            <small>{[saidWhere(turn.at, turn.channel, turn.role === 'assistant'), turn.state && turn.state !== 'accepted' && known(turn.state, WORDS.delivery)].filter(Boolean).join('，')}</small>
          </div>
          <More label="这句话" items={() => menu(turn.id)} width={180} className="mem-dots" />
        </li>
      ))}
    </ul>
  )
}
