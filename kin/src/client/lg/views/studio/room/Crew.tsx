/* Who works on this task, and how far each of them may go. Every choice about a helper is made where the helper stands. */
import { KinWordmark } from '../../../art/index.js'
import { useRef, useState } from 'react'
import type { ApprovalMode, LgWork } from '../../lg-fetch.js'
import { apiErrorStatus, cancelWorkRun, setWorkSeat } from '../../lg-fetch.js'
import { activeWorkersOf, seatOf } from '../../../../steward/work-helpers.js'
import { pushToast } from '../../../store.js'
import { tidyMenu, useHeld, useMenu } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { beside, helperName, helperSays, leftLines, leftOf, sayError, tierWord, WORDS } from '../../../words.js'
import type { Orchestration } from '../LaunchComposer.js'
import { faceNode, FaceOf } from './faces.js'
import { concealed, identity } from './text.js'
import { useTries } from './tries.js'

const TIERS = ['human-approve', 'kin-approve', 'auto', 'yolo'] as const satisfies readonly ApprovalMode[]

export function allowedProfiles(item: LgWork, orchestration: Orchestration) {
  if (!item.swarm || item.tainted || concealed(item)) return []
  return orchestration.profiles.filter((profile) => profile.enabled && (item.seatStates ? !!seatOf(item, profile.id)
    : !item.allowedSpecialists || item.allowedSpecialists.includes(profile.id)))
}

export interface CrewProps {
  item: LgWork
  orchestration: Orchestration
  refresh: (config?: boolean) => void
  /** The next words are for this one. */
  address?: (id: string | undefined, words?: string) => void
  /** A conversation between the two of them, outside of the task. */
  talk?: () => void
}

function useCrew({ item, orchestration, refresh, address, talk }: CrewProps) {
  const { profiles, quotas, config } = orchestration
  const [wanted, setWanted] = useState<ReadonlyMap<string, ApprovalMode>>(new Map())
  const tries = useTries()
  const helpers = allowedProfiles(item, orchestration)
  const busy = new Set(activeWorkersOf(item).map((worker) => worker.specialistId))
  const configVersion = item.configVersion ?? config?.configVersion
  const modeOf = (id: string): ApprovalMode => wanted.get(id) ?? seatOf(item, id)?.mode ?? helpers.find((helper) => helper.id === id)?.approvalMode ?? 'auto'
  const want = (id: string, mode: ApprovalMode | null) => setWanted((all) => {
    const next = new Map(all)
    if (mode) next.set(id, mode)
    else next.delete(id)
    return next
  })

  const setTier = async (id: string, mode: ApprovalMode, before: ApprovalMode, revision: number) => {
    if (!configVersion || mode === before) return
    want(id, mode)
    try {
      const seat = await tries([item.id, id, mode, revision].join(), (requestId) => setWorkSeat({ ...identity(item), specialistId: id, mode, expectedSeatRev: revision, configVersion, requestId }))
      if (seat.specialistId !== id || seat.mode !== mode) throw Error()
      pushToast({ message: beside(helperName(id, profiles), '已切换为', tierWord(mode)), action: { label: '撤销', run: () => void setTier(id, before, mode, seat.seatRev) } })
    } catch (error) {
      want(id, null)
      pushToast({ message: sayError(error, 'save'), tone: 'warn' })
      if (apiErrorStatus(error) !== 409) return
    } finally { refresh(true) }
    setTimeout(() => want(id, null), 2600) // by then the task itself says so
  }
  const halt = async (id: string) => {
    const run = activeWorkersOf(item).find((worker) => worker.specialistId === id)
    if (!run) return
    try {
      const receipt = await cancelWorkRun({ ...identity(item), runId: run.runId })
      if (receipt.cancelled !== true || receipt.runId !== run.runId) throw Error()
      pushToast(beside(helperName(id, profiles), '已停止当前任务'))
    } catch (error) { pushToast({ message: sayError(error, 'act'), tone: 'warn' }) }
    finally { refresh() }
  }

  const menuOf = (id: string): MenuList => {
    const name = helperName(id, profiles), running = item.state === 'running'
    const left = leftLines(quotas.get(id)).join('，')
    return [
      left ? { group: left } : null,
      ...(running ? TIERS.map((mode) => ({ value: mode, label: tierWord(mode), hint: WORDS.tierNote[mode], on: mode === modeOf(id), run: () => void setTier(id, mode, modeOf(id), seatOf(item, id)?.seatRev ?? 0) })) : []),
      '-',
      address && { label: beside('联系', name), run: () => address(id) },
      profiles.some(profile => profile.id === id && profile.backend === 'claude-cli') && { label: config?.claudeCnDesensitize === false ? 'Claude 已暂停接收任务，脱敏已关闭' : 'Claude 隐私保护 · 始终开启', disabled: true },
      '-',
      busy.has(id) && { label: '停止当前任务', danger: true, run: () => void halt(id) },
      address && running && { label: beside('请', name, '退出'), danger: true, run: () => address(undefined, beside('这件事先不用', name, '了。')) },
    ]
  }
  const kinMenu: MenuList = [
    address && { label: '联系 Kin', run: () => address(undefined) },
    talk && { label: '和她聊聊', run: talk },
  ]
  return { helpers, busy, modeOf, menuOf, kinMenu, quotas, profiles }
}

/** 先问你, 在这儿放手做，还剩 18%: what stands under the name. */
function useWordUnder({ modeOf, quotas, profiles }: ReturnType<typeof useCrew>) {
  return (id: string) => helperSays({ specialistId: id, mode: modeOf(id) }, quotas.get(id), undefined, undefined, profiles).slice(helperName(id, profiles).length).trim()
}

export function Crew(props: CrewProps) {
  const crew = useCrew(props), menu = useMenu(), under = useWordUnder(crew), row = useRef<HTMLDivElement>(null)
  useHeld(row, '.seat', ({ dataset: { helper } }) => !helper || helper === 'kin' ? crew.kinMenu : crew.menuOf(helper), (seat) => seat.querySelector('b')?.textContent ?? undefined, { at: 'thing', width: 288 })
  if (!crew.helpers.length) return null
  const { helpers, busy, profiles, quotas } = crew
  return <div className="lineup" ref={row} role="group" aria-label="任务成员">
    <button type="button" className="seat" data-helper="kin" aria-haspopup="menu" onClick={(event) => menu.open(event.currentTarget, { title: 'Kin', width: 250, items: crew.kinMenu })}>
      <FaceOf profiles={profiles} /><span><b><KinWordmark /></b><small>总指挥</small></span>
    </button>
    {helpers.map(({ id }) => {
      const left = leftOf(quotas.get(id)), [rule, ...rest] = under(id).split('，')
      return <button type="button" key={id} className="seat" data-helper={id} aria-haspopup="menu"
        onClick={(event) => menu.open(event.currentTarget, { title: helperName(id, profiles), width: 288, items: crew.menuOf(id) })}>
        <FaceOf id={id} profiles={profiles} quota={quotas.get(id)} busy={busy.has(id)} />
        <span><b>{helperName(id, profiles)}</b><small data-low={left !== null && left < 0.3 ? '' : undefined}>{rule}{rest.length > 0 && <span>，{rest.join('，')}</span>}</small></span>
      </button>
    })}
  </div>
}

/** On a phone they stand close together, and one key opens them all. */
export function CrewKey(props: CrewProps) {
  const crew = useCrew(props), menu = useMenu(), under = useWordUnder(crew)
  if (!crew.helpers.length) return null
  const { helpers, busy, profiles, quotas } = crew
  return <button type="button" className="room-crew" aria-label="任务成员" aria-haspopup="menu" onClick={(event) => menu.open(event.currentTarget, {
    title: '任务成员', align: 'end', width: 288,
    items: [
      { label: 'Kin', end: '总指挥', lead: faceNode({ profiles }), items: tidyMenu(crew.kinMenu) },
      ...helpers.map(({ id }) => ({
        label: helperName(id, profiles), end: under(id), lead: faceNode({ id, profiles, quota: quotas.get(id), busy: busy.has(id) }), items: tidyMenu(crew.menuOf(id)),
      })),
    ],
  })}>
    <FaceOf profiles={profiles} />
    {helpers.map(({ id }) => <FaceOf key={id} id={id} profiles={profiles} quota={quotas.get(id)} busy={busy.has(id)} />)}
  </button>
}
