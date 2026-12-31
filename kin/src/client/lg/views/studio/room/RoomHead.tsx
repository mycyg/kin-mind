import { useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { clearWorkAllowRules, getRecipes } from '../../lg-fetch.js'
import type { LgWork } from '../../lg-fetch.js'
import { pushToast } from '../../../store.js'
import { GlassIcon, IconButton } from '../../../ui/Controls.js'
import { More, tidyMenu } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { allowSays, measureOf, sayError, taskName } from '../../../words.js'
import type { Inspection } from '../InspectorPanel.js'
import { useRead } from '../side/crew.js'
import type { Orchestration } from '../side/crew.js'
import { Crew, CrewKey } from './Crew.js'
import type { CrewProps } from './Crew.js'
import { Rename, useBackFromRename } from './Rename.js'
import { identity } from './text.js'
import type { Deeds } from './useDeeds.js'
import { useNewLines } from './useNewLines.js'

/** The places of the panel beside the room. */
export type Where = Inspection['tab'] | 'goal'

/** What you allowed for the whole of this round. */
export const rulesOf = (item: LgWork) => item.tainted ? [] : (item.allowRules ?? []).filter((rule) => rule.generation === undefined || rule.generation === (item.generation ?? 1))

export async function forgetRules(item: LgWork, refresh: () => void): Promise<void> {
  try {
    if (!(await clearWorkAllowRules(identity(item))).ok) throw Error()
    pushToast('已撤销全部规则')
  } catch (error) { pushToast({ message: sayError(error, 'act'), tone: 'warn' }) }
  finally { refresh() }
}

interface RoomHeadProps extends Omit<CrewProps, 'item' | 'orchestration'> {
  item: LgWork
  orchestration: Orchestration
  deeds: Deeds
  back: () => void
  inspecting: boolean
  inspect: (where?: Where) => void
}

export function RoomHead({ item, orchestration, deeds, back, inspecting, inspect, ...crew }: RoomHeadProps) {
  const [editing, setEditing] = useState(false)
  const results = useRef<HTMLButtonElement>(null), head = useRef<HTMLElement>(null)
  useBackFromRename(editing, () => head.current?.querySelector<HTMLElement>('.room-more'))
  useNewLines(head, 'h2:not(:has(.rename))', '.room-name')
  const name = taskName(item), whole = measureOf(item), measure = whole === 1 ? null : whole, made = item.files?.length ?? 0, rules = rulesOf(item)
  const sealed = !!item.blind
  const { data: found } = useRead(() => getRecipes(item.id), item.state === 'done' && !item.tainted ? `${item.id}-${item.recipeRevision}` : undefined)
  const ways = found?.readyRecipes.length ?? 0
  const menu = (): MenuList => deeds.menu(item, { rename: () => setEditing(true), more: sealed ? [] : [
    !results.current?.offsetWidth && { label: made ? '结果' : '经过', end: made ? String(made) : undefined, icon: made ? 'file' : 'panel', run: () => inspect('results') },
    !item.tainted && { label: '历史快照', icon: 'earlier', run: () => inspect('checkpoints') },
    !item.tainted && { label: '目标模式', icon: 'refresh', run: () => inspect('goal') },
    ways > 0 && { label: '保存为技能', icon: 'studio', run: () => inspect('results') },
    rules.length > 0 && { label: '已放行规则', end: String(rules.length), icon: 'key', items: tidyMenu([
      ...rules.map((rule) => ({ label: allowSays(rule), disabled: true })),
      '-',
      { label: '全部撤销', danger: true, run: () => void forgetRules(item, crew.refresh) },
    ]) },
  ] })
  return <header className="room-head" ref={head}>
    <div className="room-top">
      <IconButton className="only-narrow" name="chev-left" label="返回列表" size={20} onClick={back} />
      <div className="room-name">
        <h2 onDoubleClick={() => setEditing(true)}>{editing ? <Rename name={name} keep={(next) => void deeds.rename(item, next)} close={() => setEditing(false)} /> : name}</h2>
      </div>
      {!sealed && <>
        {made > 0 && <button ref={results} type="button" id="room-inspect" className="btn" aria-expanded={inspecting} onClick={() => inspect()}><GlassIcon name="file" size={16} />结果<span className="tally-n">{made}</span></button>}
        <CrewKey item={item} orchestration={orchestration} {...crew} />
      </>}
      <More className="room-more" label={`「${name}」能做什么`} title={name} items={menu} width={252} size={19} />
    </div>
    {item.tainted ? <p className="room-private"><GlassIcon name="lock" size={14} />私密的事，只在这台电脑里做</p>
      : !sealed && <Crew item={item} orchestration={orchestration} {...crew} />}
    <i className="room-light" data-none={measure === null ? '' : undefined} style={{ '--p': measure ?? 0 } as CSSProperties} aria-hidden="true" />
  </header>
}
