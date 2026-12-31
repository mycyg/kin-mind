/* What one sets once: what Kin may decide for you, where things are done, and how much of everything there may be. */
import { Area, Input, Stepper } from '../../../ui/Controls.js'
import { PathPickerGlass } from '../../../ui/PathPickerGlass.js'
import { beside, inARow, modelWord, WORDS } from '../../../words.js'
import type { Route } from '../../lg-fetch.js'
import { Row, Toggle, type SectionProps } from '../kit.js'
import type { Backend, Config, CrewState, Directory } from './useCrew.js'
import { Lane, type Catalog } from './Lane.js'
import { Choose, optionsOf, Spot } from './parts.js'

interface RulesProps { readonly crew: CrewState }
type YesField = 'swarmSentinel' | 'applyToCreation' | 'quotaAwareDispatch' | 'showSpecialistQuota' | 'kinMasterMemoryRecall' | 'specialistMcp' | 'enableGitWorktrees' | 'autoCleanupWorktrees'

export function Yes({ crew, field, label, hint, usual = false }: RulesProps & { field: YesField; label: string; hint?: string; usual?: boolean }) {
  return <Toggle id={`swarm.${field}`} label={label} hint={hint} value={crew.value(field) ?? usual} change={(on) => crew.set(field, label, on)}/>
}

const APPROVES = optionsOf<NonNullable<Config['kinApprovalPolicy']>>(WORDS.kinApproval, { 'safe-auto': '删除、付费和对外发送仍需确认', 'commander-full': '权限范围内由 Kin 决定，高风险操作也可能直接批准或拒绝' })
const READS = optionsOf<NonNullable<Config['kinHostReadAccess']>>(WORDS.hostRead, { 'full-home': '只读访问，跳过密码和密钥' })
const RETELLS = optionsOf<NonNullable<Config['wechatBrokerMode']>>(WORDS.wechatTo, { strict: '涉及微信原文时限制外部帮手参与', brokered: '帮手可收到 Kin 转述的内容' })

/** What Kin may decide by herself. */
export function Say({ crew }: RulesProps) {
  return <Spot id="policy" title="Kin 自主权限">
    <Row id="swarm.kinApprovalPolicy" label="审批策略"><Choose label="审批策略" value={crew.value('kinApprovalPolicy') ?? 'off'} options={APPROVES} change={(one) => crew.set('kinApprovalPolicy', '审批策略', one, (value) => WORDS.kinApproval[value ?? 'off'])}/></Row>
    <Row id="swarm.kinHostReadAccess" label="本机文件读取范围"><Choose label="本机文件读取范围" value={crew.value('kinHostReadAccess') ?? 'off'} options={READS} change={(one) => crew.set('kinHostReadAccess', '本机文件读取范围', one, (value) => WORDS.hostRead[value ?? 'off'])}/></Row>
    <Row id="swarm.wechatBrokerMode" label="微信上下文共享"><Choose label="微信上下文共享" value={crew.value('wechatBrokerMode') ?? 'strict'} options={RETELLS} change={(one) => crew.set('wechatBrokerMode', '微信上下文共享', one, (value) => WORDS.wechatTo[value ?? 'strict'])}/></Row>
  </Spot>
}

/** How they get on with each other. */
export function Together({ crew }: RulesProps) {
  return <Spot id="together" title="协作机制">
    <Yes crew={crew} field="kinMasterMemoryRecall" label="调度时检索主记忆"/>
    <Yes crew={crew} field="specialistMcp" label="允许帮手回调 Kin"/>
    <Toggle id="swarm.specialistPeerAsk" label="允许帮手互相询问" hint={crew.value('specialistMcp') ? undefined : '请先允许帮手回调 Kin'} disabled={!crew.value('specialistMcp')} value={!!crew.value('specialistMcp') && crew.value('specialistPeerAsk') === 'via-kin'}
      change={(on) => crew.set('specialistPeerAsk', '允许帮手互相询问', on ? 'via-kin' : 'off', (value) => value === 'via-kin' ? '允许' : '禁止')}/>
    <Yes crew={crew} field="applyToCreation" label="创作时调用帮手"/>
    <Yes crew={crew} field="quotaAwareDispatch" label="按剩余配额优先调度" usual/>
    <Yes crew={crew} field="showSpecialistQuota" label="显示帮手剩余配额" usual/>
  </Spot>
}

/** Where they work. */
export function Places({ crew, paneRef }: RulesProps & Pick<SectionProps, 'paneRef'>) {
  return <Spot id="trees" title="工作目录与隔离">
    <Row id="swarm.externalWorkRoot" label="外部工作根目录" wide><PathPickerGlass paneRef={paneRef} kind="directory" value={crew.value('externalWorkRoot')} onChange={(path) => crew.set('externalWorkRoot', '外部工作根目录', path, () => '已修改')}/></Row>
    <Yes crew={crew} field="enableGitWorktrees" label="启用 Git Worktree 隔离"/>
    {crew.value('enableGitWorktrees') && <>
      <Row id="swarm.maxWorktreesPerWork" label="单任务 Worktree 上限"><Count crew={crew} field="maxWorktreesPerWork" label="单任务 Worktree 上限" unit="份" min={1} max={6}/></Row>
      <Yes crew={crew} field="autoCleanupWorktrees" label="自动清理已完成的 Worktree" hint="保留含未提交改动的 Worktree。"/>
    </>}
  </Spot>
}

type CountField = 'maxWorktreesPerWork' | 'maxSlotsPerWork' | 'maxBackendLaunchesPerWork' | 'roomRelayLimit' | 'maxRelayDepth'
function Count({ crew, field, label, unit, min, max }: RulesProps & { field: CountField; label: string; unit: string; min: number; max?: number }) {
  return <Stepper label={label} unit={unit} min={min} max={max} value={crew.value(field)} onChange={(n) => crew.set(field, label, n, (many) => `${many} ${unit}`)}/>
}

const MINUTE = 60
const COUNTS: readonly (readonly [CountField, string, string, number])[] = [
  ['maxSlotsPerWork', '单任务并发上限', '个', 1], ['maxBackendLaunchesPerWork', '单任务调用上限', '次', 1], ['roomRelayLimit', '协作消息上限', '句', 0], ['maxRelayDepth', '最大转发层数', '层', 0],
]

/** The numbers, each by what it does. */
export function Limits({ crew }: RulesProps) {
  const slots = crew.value('backendSlots')
  return <Spot id="limits" title="并发与限制">
    <Row id="swarm.workTotalBudgetSec" label="单任务超时"><Stepper label="单任务超时" unit="分钟" min={1} max={1_440} value={Math.max(1, Math.round(crew.value('workTotalBudgetSec') / MINUTE))}
      onChange={(minutes) => crew.set('workTotalBudgetSec', '单任务超时', minutes * MINUTE, (seconds) => `${Math.round(seconds / MINUTE)} 分钟`)}/></Row>
    {COUNTS.map(([field, label, unit, min]) => <Row key={field} id={`swarm.${field}`} label={label}><Count {...{ crew, field, label, unit, min }}/></Row>)}
    {(Object.keys(WORDS.backend) as Backend[]).map((backend) => {
      const label = beside(WORDS.backend[backend], '并发上限')
      return <Row key={backend} label={label}><Stepper label={label} unit="个" min={1} value={slots[backend]} onChange={(n) => crew.set('backendSlots', '各后端并发上限', { ...slots, [backend]: n }, () => '已修改')}/></Row>
    })}
    <Row id="swarm.claudeDesensitizeModel" label="脱敏改写模型"><Input label="脱敏改写模型" value={crew.value('claudeDesensitizeModel') ?? ''} placeholder="默认模型" onChange={(name) => crew.set('claudeDesensitizeModel', '脱敏改写模型', name, (value) => modelWord(value) || '默认模型')}/></Row>
    <Row id="swarm.orchestrationPrinciple" label="调度原则" wide><Area label="调度原则" rows={3} value={crew.value('orchestrationPrinciple')} onChange={(text) => crew.set('orchestrationPrinciple', '调度原则', text, () => '已修改')}/></Row>
  </Spot>
}

/** Which models she leads with. An empty list means those she works with. */
export function Leading({ crew, directory }: RulesProps & { directory: Directory | undefined }) {
  const catalog: Catalog = (directory?.dshProviders ?? []).filter(({ id }) => id !== 'kin')
    .map(({ id, name, models }) => ({ id, name, models: models.map((model) => ({ id: model.id, name: model.name, reasoning: { efforts: model.efforts.map((effort) => ({ id: effort, name: effort })) } })) }))
  return <Lane id="master" draft="swarm.masterRoute" label="总指挥模型" routes={crew.value('masterRoute')} catalog={catalog} deep empty="沿用后台任务模型"
    change={(routes: Route[]) => crew.set('masterRoute', '总指挥模型', routes, (value) => inARow(value.map((route) => modelWord(route.model, catalog))) || '沿用后台任务模型')}/>
}
