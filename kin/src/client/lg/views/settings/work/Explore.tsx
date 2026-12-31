/* Where she goes by herself, and which folders she keeps an eye on. */
import { useRef } from 'react'
import { Stepper, Switch } from '../../../ui/Controls.js'
import { More as Dots, useHeld, type MenuList } from '../../../ui/Menu.js'
import { PathPickerGlass } from '../../../ui/PathPickerGlass.js'
import { folderWord, known, WORDS } from '../../../words.js'
import { getExplore, getExploreWorkspace, saveExploreControls, saveExploreWorkspace, type ExploreControlsPatch, type WorkspaceData, type WorkspaceWatchConfig } from '../../lg-fetch.js'
import { draftValue, Row, Toggle, useRead, type SectionProps } from '../kit.js'
import { Chips, Choose, Deep, Reading, Spot, type Option } from './parts.js'
import { sendAway, useRows } from './rows.js'
import { put, useDrafts, useGathered } from './tray.js'

type Controls = Required<Pick<ExploreControlsPatch, 'paused' | 'frequency' | 'minIntervalMinutes' | 'directions'>>
const HOUR = 60
const OFTEN: readonly Option<string>[] = (['emotion-driven', 'low', 'normal', 'high'] as const).map((value) => ({ value, label: WORDS.frequency[value] }))

export function Explore() {
  const explore = useRead(getExplore)
  const drafts = useDrafts()
  const keep = useGathered<Partial<Controls>>(async (patches) => {
    const { controls } = await saveExploreControls(Object.assign({}, ...patches))
    const now = await getExplore()
    explore.accept({ ...now, controls })
  })
  if (!explore.data) return null
  const kept = explore.data.controls
  const value = <K extends keyof Controls>(field: K): Controls[K] => draftValue(drafts, `swarm.explore.${field}`, kept[field] as Controls[K])
  const set = <K extends keyof Controls>(field: K, label: string, after: Controls[K], say?: (one: Controls[K]) => string) => put<Controls[K]>({
    key: `swarm.explore.${field}`, label, before: kept[field] as Controls[K], after, say,
    commit: (one) => { explore.accept({ ...explore.data!, controls: { ...explore.data!.controls, [field]: one } }); return keep({ [field]: one } as Partial<Controls>) },
  })
  // what the host calls balanced is one of the four, by another name
  const often = known(value('frequency'), WORDS.frequency)
  const chosen = OFTEN.find(({ label }) => label === often)?.value ?? 'normal'
  return <Deep id="explore" label="自主探索" end={value('paused') ? '已停用' : often}>
    <Row id="swarm.explore.paused" label="启用自主探索"><Switch label="启用自主探索" checked={!value('paused')} onChange={(on) => set('paused', '启用自主探索', !on, (paused) => paused ? '已停用' : '已启用')}/></Row>
    <Row id="swarm.explore.frequency" label="探索频率"><Choose label="探索频率" value={chosen} options={OFTEN} change={(one) => set('frequency', '探索频率', one, (word) => known(word, WORDS.frequency) ?? '')}/></Row>
    <Row id="swarm.explore.minIntervalMinutes" label="最小间隔"><Stepper label="最小间隔" unit="小时" min={0} max={168} step={.5} value={value('minIntervalMinutes') / HOUR} onChange={(hours) => set('minIntervalMinutes', '最小间隔', Math.round(hours * HOUR), (minutes) => `${minutes / HOUR} 小时`)}/></Row>
    <Row id="swarm.explore.directions" label="探索方向" wide><Chips label="探索方向" items={value('directions')} max={12} adding="添加方向" onChange={(next) => set('directions', '探索方向', next, (words) => words.join('、') || '自主选择')}/></Row>
  </Deep>
}

type Watch = Required<WorkspaceWatchConfig>
const namesOf = (paths: readonly string[]): string => paths.map((path) => folderWord(path)).join('、') || '未设置'

export function Folders({ paneRef }: Pick<SectionProps, 'paneRef'>) {
  const watch = useRead(getExploreWorkspace)
  return <Spot id="workspace" title="监听目录"><Reading read={watch}>{(data) => <Watched data={data} accept={watch.accept} paneRef={paneRef}/>}</Reading></Spot>
}

function Watched({ data, accept, paneRef }: Pick<SectionProps, 'paneRef'> & { data: WorkspaceData; accept: (next: WorkspaceData) => void }) {
  const drafts = useDrafts()
  const list = useRef<HTMLUListElement>(null)
  useRows(list, 'li')
  const keep = useGathered<Partial<Watch>>(async (patches) => accept(await saveExploreWorkspace(Object.assign({}, ...patches))))
  const value = <K extends keyof Watch>(field: K): Watch[K] => draftValue(drafts, `swarm.workspace.${field}`, (data[field] ?? false) as Watch[K])
  const set = <K extends keyof Watch>(field: K, label: string, after: Watch[K], say?: (one: Watch[K]) => string) => put<Watch[K]>({
    key: `swarm.workspace.${field}`, label, before: (data[field] ?? false) as Watch[K], after, say,
    commit: (one) => { accept({ ...data, [field]: one }); return keep({ [field]: one } as Partial<Watch>) },
  })
  const drop = async (path: string) => {
    await sendAway(list.current, path)
    set('roots', '监听目录', value('roots').filter((one) => one !== path), namesOf)
  }
  const menuOf = (path: string): MenuList => [{ label: '移除目录', danger: true, run: () => void drop(path) }]
  useHeld(list, 'li', (row) => menuOf(row.dataset.key ?? ''), (row) => row.querySelector('b')?.textContent ?? undefined)
  const how = (path: string): string => {
    const state = data.rootStatus?.find((one) => one.path === path)
    return !state ? '保存后生效' : state.readable ? '可读取' : state.exists ? '无法读取，请检查权限' : '目录不存在'
  }
  return <>
    <Toggle id="swarm.workspace.enabled" label="监听目录变动" value={value('enabled')} change={(on) => set('enabled', '监听目录变动', on)}/>
    {value('enabled') && <>
      <Row id="swarm.workspace.roots" label="目录列表" wide><div className="folders-of">
        <ul className="folders" ref={list}>{value('roots').map((path) => <li key={path} data-key={path}>
          <div><b>{folderWord(path) || '未命名目录'}</b><small>{how(path)}</small></div>
          <Dots label={folderWord(path) || '目录操作'} items={() => menuOf(path)}/>
        </li>)}</ul>
        <PathPickerGlass paneRef={paneRef} kind="directory" purpose="browse-dir" inputMode="pill" buttonLabel="添加目录" value="" onChange={(path) => { if (path) set('roots', '监听目录', [...new Set([...value('roots'), path])], namesOf) }}/>
      </div></Row>
      <Row id="swarm.workspace.windowHours" label="变动回溯窗口"><Stepper label="变动回溯窗口" unit="小时" min={1} max={336} value={value('windowHours')} onChange={(hours) => set('windowHours', '变动回溯窗口', hours, (many) => `${many} 小时`)}/></Row>
      <Toggle id="swarm.workspace.allowWrite" label="允许写入笔记与副本" value={value('allowWrite')} change={(on) => set('allowWrite', '允许写入笔记与副本', on)}/>
    </>}
  </>
}
