/* What was said in one of the other places lately. */
import { Unfold } from '../../../ui/Unfold.js'
import { known, msOf, sayWhen, WORDS } from '../../../words.js'
import type { ChannelId, ElsewhereTurn } from '../../lg-fetch.js'
import type { SectionProps } from '../kit.js'

const AT_ONCE = 14

export function Overheard({ paneRef, open, place, from, turns, handle, onClose }: Pick<SectionProps, 'paneRef'> & {
  open: boolean; place: ChannelId; from: HTMLElement; turns: readonly ElsewhereTurn[] | undefined; onClose: () => void
  /** The name one finds her under. */
  handle: string
}) {
  const said = (turns ?? []).filter((turn) => turn.channel === place && turn.text.trim()).sort((a, b) => (msOf(b.at) ?? 0) - (msOf(a.at) ?? 0)).slice(0, AT_ONCE)
  return <Unfold kinRef={paneRef} open={open} sourceEl={from.closest<HTMLElement>('.bridge') ?? from} label={`${WORDS.transport[place]} 聊天记录`} width={520} onClose={onClose}>
    <h2 className="u-title">{WORDS.transport[place]} 聊天记录</h2>
    {handle && <p className="u-sub">账号 {handle}</p>}
    {said.length === 0 && <p className="u-sub">暂无近期消息</p>}
    <ul className="overheard">
      {said.map((turn) => <li key={turn.id} data-by={turn.role}>
        <small>{known(turn.role, WORDS.speaker) ?? '对方'}，{sayWhen(turn.at)}</small>
        <p>{turn.text}</p>
      </li>)}
    </ul>
  </Unfold>
}
