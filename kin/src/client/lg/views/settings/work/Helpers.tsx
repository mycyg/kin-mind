/* The helpers: who there is, how far each may go, what they must never hear, and what she has learned from working with them. */
import { useEffect, useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, Stepper } from '../../../ui/Controls.js'
import { More as Dots, useMenu } from '../../../ui/Menu.js'
import { Note } from '../../../ui/Quiet.js'
import { human, known, WORDS } from '../../../words.js'
import { getOrchestratorModels, getOrchestratorQuota, getOrchestratorStatus, getPermission, refreshOrchestratorModels, refreshOrchestratorQuota, savePermission, type PermissionPreset } from '../../lg-fetch.js'
import { draftValue, More, Row, Toggle, useRead, type SectionProps } from '../kit.js'
import { useCrew, type Backend, type CrewState } from './useCrew.js'
import { useDoing } from './doing.js'
import { Explore, Folders } from './Explore.js'
import { BACKENDS, Helper } from './Helper.js'
import { Chips, Choose, optionsOf, Reading, Spot } from './parts.js'
import { sendAway, useRows } from './rows.js'
import { Leading, Limits, Places, Say, Together, Yes } from './Rules.js'
import { Skills } from './Skills.js'
import { put, useDrafts } from './tray.js'

const SOON = 2_000, NOW_AND_THEN = 60_000

export function Helpers({ depth, paneRef }: SectionProps) {
  const models = useRead(getOrchestratorModels)
  const crew = useCrew(models.data)
  const live = useRead(getOrchestratorStatus, 10_000)
  const [counting, count] = useState(false)
  const quota = useRead(getOrchestratorQuota, counting ? SOON : NOW_AND_THEN)
  useEffect(() => { if (quota.data) count(quota.data.refreshing) }, [quota.data])
  const { doing, run } = useDoing()
  const menu = useMenu()
  const list = useRef<HTMLDivElement>(null)
  useRows(list, '.crew-row')
  const [invited, setInvited] = useState<string | null>(null)

  const countAgain = (id?: string) => run('count', async () => { count((await refreshOrchestratorQuota(id)).refreshing); await quota.reload() }, 'read')
  const lookForModels = () => run('models', async () => {
    const next = await refreshOrchestratorModels()
    models.accept({ ...models.data, ...next, models: { ...models.data?.models, ...next.models }, cliCandidates: { ...models.data?.cliCandidates, ...next.cliCandidates } })
    pushToast('模型列表已刷新')
  }, 'read')
  const home = async (id: string) => {
    await sendAway(list.current, id)
    crew.sendHome(id)
  }
  const status = live.data
  return <Reading read={crew.config} lines={8}>{() => <>
    {status && (status.activeProcs > 0 || status.activeWorktrees > 0 || !!models.data?.warnings?.length) && <details><summary>工作室近况</summary>
      {status.activeProcs > 0 && <p>还有 {status.activeProcs} 个程序在运行</p>}
      {status.activeWorktrees > 0 && <p>正在用 {status.activeWorktrees} 份代码副本</p>}
      {models.data?.warnings?.map(line => <p key={line}>{human(line) || line}</p>)}
    </details>}
    {status?.externalExecDisabled && <Note tone="warn">主机已禁用外部程序，无法调用命令行帮手。</Note>}
    {status && status.recoveryState !== 'ready' && <Note tone="warn">{known(status.recoveryState, WORDS.recovery)}{human(status.recoveryError) && `，${human(status.recoveryError)}`}</Note>}
    <Spot id="swarm">
      <Toggle id="swarm.swarmEnabled" label="启用多代理协作" value={crew.value('swarmEnabled')} change={(on) => crew.set('swarmEnabled', '启用多代理协作', on)}/>
      <Yes crew={crew} field="swarmSentinel" label="任务状态提醒"/>
    </Spot>
    <Spot id="crew" title="帮手列表" end={<Dots label="帮手列表" items={[
      { label: '刷新配额', disabled: counting || doing === 'count', run: () => void countAgain() }, { label: '刷新模型列表', run: () => void lookForModels() },
    ]}/>}>
      <div className="crew" ref={list}>
        {crew.helpers.map((helper) => <Helper key={helper.id} helper={helper} crew={crew} directory={models.data} quota={quota.data?.quotas.find(({ specialistId }) => specialistId === helper.id)} showsLeft={crew.value('showSpecialistQuota') ?? true}
          expert={depth === 'expert'} offline={!!status?.externalExecDisabled} startsOpen={helper.id === invited} paneRef={paneRef} onHome={() => void home(helper.id)} onCount={() => void countAgain(helper.id)}/>)}
      </div>
      <div className="spot-foot"><GlassButton icon="plus" onClick={(event) => menu.open(event.currentTarget, {
        title: '添加帮手', width: 292, items: BACKENDS.map(({ value, label, hint }) => ({ label, hint, run: () => setInvited(crew.invite(value as Backend)) })),
      })}>添加帮手</GlassButton></div>
      <Row id="swarm.maxGlobalSlots" label="全局并发上限"><Stepper label="全局并发上限" unit="个" min={1} max={99} value={crew.value('maxGlobalSlots')} onChange={(n) => crew.set('maxGlobalSlots', '全局并发上限', n, (many) => `${many} 个`)}/></Row>
    </Spot>
    <Hands/>
    <Privacy crew={crew}/>
    <Skills/>
    <Explore/>
    <More depth={depth}><Say crew={crew}/><Together crew={crew}/><Places crew={crew} paneRef={paneRef}/><Folders paneRef={paneRef}/></More>
    <More depth={depth} expert><Limits crew={crew}/><Leading crew={crew} directory={models.data}/></More>
  </>}</Reading>
}

/** How far her own hands may go when she does something herself. */
const HANDS = optionsOf<PermissionPreset>(WORDS.permission, {
  'workspace-write': '仅允许修改任务目录，越界需确认', auto: '低风险自动执行，高风险需确认', 'danger-full-access': '允许任意路径操作，无需确认',
})
function Hands() {
  const permission = useRead(getPermission)
  const drafts = useDrafts()
  const data = permission.data
  if (!data) return null
  const now = draftValue<PermissionPreset | null>(drafts, 'swarm.permission', data.current)
  return <div className="spot" data-id="permission"><Row id="swarm.permission" label="Kin 自主操作权限" hint={HANDS.find(({ value }) => value === now)?.hint}>
    <Choose label="Kin 自主操作权限" value={now ?? 'workspace-write'} options={HANDS.filter(({ value }) => data.offered.includes(value))} change={(after) => put<PermissionPreset | null>({
      key: 'swarm.permission', label: 'Kin 自主操作权限', before: data.current, after, say: (value) => known(value, WORDS.permission) ?? '未设置',
      commit: async (value) => { if (!value) return; permission.accept({ ...data, current: value }); await savePermission(value); await permission.reload() },
    })}/>
  </Row></div>
}

function Privacy({ crew }: { crew: CrewState }) {
  const terms = crew.value('claudeSensitiveTerms') ?? []
  return <Spot id="claude">
    {crew.value('claudeCnDesensitize') === false ? <Note tone="warn">脱敏已关闭，已暂停向 Claude 派发任务。</Note>
      : <Note>Claude 隐私保护已开启，发送前自动脱敏。</Note>}
    <Row id="swarm.claudeSensitiveTerms"  label="敏感词列表" wide><Chips label="敏感词列表" items={terms} adding="添加敏感词" onChange={(next) => crew.set('claudeSensitiveTerms', '敏感词列表', next, (words) => words?.length ? words.join('、') : '未设置')}/></Row>
  </Spot>
}
