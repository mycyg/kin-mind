/* One helper: a letter in glass with what is left of it, how far it may go, and what one can know about it. */
import { useLayoutEffect, useRef, useState } from 'react'
import { Face } from '../../../art/index.js'
import { Area, Input, Switch } from '../../../ui/Controls.js'
import { More as Dots, useHeld, type MenuList } from '../../../ui/Menu.js'
import { isDomElement } from '../../../ui/motion.js'
import { PathPickerGlass } from '../../../ui/PathPickerGlass.js'
import { beside, human, leftLines, leftOf, leftWord, modelWord, WORDS } from '../../../words.js'
import { testSpecialist, type SpecialistQuota } from '../../lg-fetch.js'
import type { SectionProps } from '../kit.js'
import { effortsOf, modelsFor, thinksItsOwnWay, type Backend, type CrewState, type Directory, type Helper as HelperData } from './useCrew.js'
import { useDoing } from './doing.js'
import { effortWord } from './Lane.js'
import { Choose, Named, optionsOf, Turning } from './parts.js'

export const TIERS = optionsOf<NonNullable<HelperData['approvalMode']>>(WORDS.tier, WORDS.tierNote)
export const BACKENDS = optionsOf<Backend>(WORDS.backend)
/** Stands in the list for a model that is not in it. */
const OWN = '\u0000'

interface HelperProps extends Pick<SectionProps, 'paneRef'> {
  readonly helper: HelperData
  readonly crew: CrewState
  readonly directory: Directory | undefined
  readonly quota: SpecialistQuota | undefined
  readonly showsLeft: boolean
  readonly expert: boolean
  /** The programs on the computer cannot be called right now. */
  readonly offline: boolean
  readonly startsOpen: boolean
  readonly onHome: () => void
  readonly onCount: () => void
}

export function Helper({ helper, crew, directory, quota, showsLeft, expert, offline, startsOpen, onHome, onCount, paneRef }: HelperProps) {
  const [open, setOpen] = useState(startsOpen || crew.isNew(helper.id))
  const [told, tell] = useState('')
  const { doing, run } = useDoing()
  const fold = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (isDomElement(fold.current)) fold.current.inert = !open }, [open])
  const { id } = helper
  const name = crew.nameOf(id), fresh = crew.isNew(id)
  const models = modelsFor(helper.backend, directory)
  const left = showsLeft ? leftOf(quota) : null
  const model = modelWord(helper.model, [{ models }])
  const usual = [model.replace(`${name} `, '') || '未选择模型', showsLeft && leftWord(quota)].filter(Boolean).join('，')
  const attempt = () => run('try', async () => {
    tell('测试中')
    const result = await testSpecialist(id).catch((error: unknown) => { tell(''); throw error })
    tell(result.ok ? '连接成功' : ['连接失败', human(result.detail)].filter(Boolean).join('，'))
  })
  const items = (): MenuList => [
    { label: open ? '收起' : '详细设置', run: () => setOpen(!open) },
    { label: '测试连接', hint: fresh ? '请先保存配置' : undefined, disabled: fresh || (offline && /-cli$/.test(helper.backend)), run: () => void attempt() },
    { label: '刷新配额', disabled: fresh, run: onCount },
    '-', { label: '移除', danger: true, run: onHome },
  ]
  const row = useRef<HTMLDivElement>(null)
  useHeld(row, '.crew-line', items, () => name)
  return <div className="crew-row" ref={row} data-key={id} data-rest={!helper.enabled || undefined}>
    <div className="crew-line">
      <Face id={id} name={name} left={left === null ? null : left * 100} busy={doing === 'try'} size={30}/>
      <div><b>{name}</b><Turning text={told || usual} live={!!told}/></div>
      <Choose label={`${name}审批权限`} value={helper.approvalMode ?? 'auto'} options={TIERS} change={(mode) => crew.change(helper, 'approvalMode', mode)}/>
      <Switch label={beside('启用', name)} checked={helper.enabled} onChange={(on) => crew.change(helper, 'enabled', on)}/>
      <Dots label={name} items={items}/>
    </div>
    <div className="fold" ref={fold} data-open={open || undefined}><div>{open && <Details {...{ helper, crew, directory, models, expert: expert || fresh, paneRef }} lines={showsLeft ? leftLines(quota) : []}/>}</div></div>
  </div>
}

function Details({ helper, crew, directory, models, expert, paneRef, lines }: Pick<HelperProps, 'helper' | 'crew' | 'directory' | 'expert' | 'paneRef'> & { models: ReturnType<typeof modelsFor>; lines: readonly string[] }) {
  const [number, setNumber] = useState(helper.id)
  const id = number.trim()
  const valid = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id) && !/^(master|owner|kin|kin-approver|system|all)$/i.test(id)
    && !crew.helpers.some(other => other.id !== helper.id && other.id.toLowerCase() === id.toLowerCase())
  const option = models.find(({ id }) => id === helper.model)
  const [own, setOwn] = useState(!!helper.model && !option)
  const efforts = effortsOf(option), effort = helper.reasoningEffort ?? ''
  const program = helper.backend === 'claude-cli' || helper.backend === 'codex-cli' || helper.backend === 'agy-cli' ? helper.backend : null
  const text = (field: 'strengths' | 'weaknesses' | 'notes', label: string) => <Named label={label} wide><Area label={label} rows={1} value={helper[field]} onChange={(value) => crew.change(helper, field, value)}/></Named>
  return <div className="fields crew-more">
    {lines.length > 0 && <p className="whole quiet-line">{lines.join('，')}。</p>}
    <Named label="模型">
      <Choose label="模型" value={own ? OWN : helper.model} options={[...models.map((model) => ({ value: model.id, label: modelWord(model.id, [{ models }]) || model.name })), { value: OWN, label: '自定义模型' }]}
        change={(model) => { setOwn(model === OWN); if (model !== OWN) crew.think(helper, { model }) }}/>
      {own && <Input label="模型名称" placeholder="模型名称" value={helper.model} onChange={(model) => crew.think(helper, { model })}/>}
    </Named>
    <Named label="推理强度">
      {thinksItsOwnWay(helper, option) || efforts.length === 0 ? <p className="quiet-line">模型默认</p>
        : <Choose label="推理强度" value={effort} options={[{ value: '', label: '模型默认' }, ...[...new Set([...efforts, ...effort ? [effort] : []])].map((value) => ({ value, label: effortWord(value) || '当前设置' }))]}
          change={(value) => crew.think(helper, { reasoningEffort: value || undefined })}/>}
    </Named>
    <Named label="显示名称" wide><Input label="显示名称" value={helper.displayName ?? ''} placeholder={crew.nameOf(helper.id)} onChange={(value) => crew.change(helper, 'displayName', value)}/></Named>
    {text('strengths', '擅长领域')}{text('weaknesses', '注意事项')}{text('notes', '备注')}
    {expert && <>
      {crew.isNew(helper.id) && <details className="whole"><summary>专家编号</summary>
        <Input label="专家编号" value={number} onChange={setNumber} invalid={!valid} onBlur={() => { if (valid) crew.changeId(helper, id) }} />
        {!valid && <small role="alert">编号无效，请更换</small>}
      </details>}
      <Named label="运行方式"><Choose label="运行方式" value={helper.backend} options={BACKENDS} change={(backend) => crew.think(helper, { backend })}/></Named>
      {program && <PathPickerGlass paneRef={paneRef} label="可执行文件路径" kind="file" purpose="binary" inputMode="select" detectedOptions={directory?.cliCandidates?.[program]} value={helper.binaryPath ?? ''} onChange={(path) => crew.think(helper, { binaryPath: path || undefined })}/>}
    </>}
  </div>
}
