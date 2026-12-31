/* How often she goes out, where to, and which folders she may look at. Everything counts at once; there is nothing to save. */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { saveExploreControls, saveExploreWorkspace, useApi } from '../../lg-fetch.js'
import type { ExploreControls, ExploreData, WorkspaceData } from '../../lg-fetch.js'
import { GlassIcon, Input, Switch } from '../../../ui/Controls.js'
import { PathPickerGlass } from '../../../ui/PathPickerGlass.js'
import { Again, Fold, Note, Waiting } from '../../../ui/Quiet.js'
import { asWritten, cadenceSays, fileWord, howMany, inARow, known, sayAgo, saySpan, WORDS } from '../../../words.js'
import { complain } from './acts.js'
import type { Desk } from './acts.js'

const HOUR = 60
const APART: readonly (readonly [minutes: number, words: string])[] = [[0, '不用等'], [30, '半小时'], [HOUR, '1 小时'], [2 * HOUR, '2 小时'], [4 * HOUR, '4 小时'], [8 * HOUR, '8 小时'], [24 * HOUR, '一天'], [72 * HOUR, '三天'], [168 * HOUR, '一周']]
const BACK: readonly (readonly [hours: number, words: string])[] = [[12, '半天'], [24, '一天'], [48, '两天'], [72, '三天'], [168, '一周'], [336, '两周']]
const OFTEN = ['emotion-driven', 'low', 'normal', 'high'] as const

/** What stands there now is among the choices, also if somebody chose it elsewhere. */
function choicesWith(value: number, choices: readonly (readonly [number, string])[], minutes: number): readonly (readonly [number, string])[] {
  if (choices.some(([one]) => one === value)) return choices
  return [...choices, [value, saySpan(value * minutes * 60_000)] as const].sort((a, b) => a[0] - b[0])
}

function Row({ label, hint, children }: { readonly label: string; readonly hint?: string; readonly children: ReactNode }) {
  return <div className="how-row"><span>{label}{hint ? <small>{hint}</small> : null}</span>{children}</div>
}

export function HowSheWanders({ explore, desk }: { readonly explore: ExploreData; readonly desk: Desk }) {
  return <>
    <h2 className="how-title">自主探索</h2>
    <Going explore={explore} desk={desk} />
    <Folders desk={desk} pane={desk.pane} />
  </>
}

function Going({ explore, desk }: { readonly explore: ExploreData; readonly desk: Desk }) {
  const [draft, setDraft] = useState<Partial<ExploreControls>>({})
  const [way, setWay] = useState('')
  const now = { ...explore.controls, ...draft }
  const change = async (patch: Partial<Omit<ExploreControls, 'interests'>>): Promise<void> => {
    setDraft((before) => ({ ...before, ...patch }))
    try {
      await saveExploreControls(patch)
      await desk.again(['outing'])
    } catch (error) {
      complain(error, 'save')
    }
    setDraft((after) => Object.fromEntries(Object.entries(after).filter(([key, value]) => !(key in patch) || patch[key as keyof typeof patch] !== value)))
  }
  const frequency = known(now.frequency, WORDS.frequency) === WORDS.frequency.normal ? 'normal' : now.frequency
  const add = (): void => {
    const wanted = way.trim()
    setWay('')
    if (wanted && !now.directions.includes(wanted)) void change({ directions: [...now.directions, wanted] })
  }
  const next = now.paused ? '' : cadenceSays(explore.cadence, desk.now, desk.zone)
  const minds = explore.controls.interests.map((one) => asWritten(one.tag)).filter(Boolean).slice(0, 4)
  return <>
    {next && <p className="reader-line">{next}</p>}
    <Row label="启用自主探索"><Switch label="启用自主探索" checked={!now.paused} onChange={(on) => void change({ paused: !on })} /></Row>
    {!now.paused && <>
      <Row label="探索频率">
        <select className="select" aria-label="探索频率" value={frequency} onChange={(event) => void change({ frequency: event.target.value })}>
          {OFTEN.map((value) => <option key={value} value={value}>{WORDS.frequency[value]}</option>)}
        </select>
      </Row>
      <Row label="最小间隔">
        <select className="select" aria-label="最小间隔" value={now.minIntervalMinutes} onChange={(event) => void change({ minIntervalMinutes: Number(event.target.value) })}>
          {choicesWith(now.minIntervalMinutes, APART, 1).map(([value, words]) => <option key={value} value={value}>{words}</option>)}
        </select>
      </Row>
    </>}
    <section className="how-ways" aria-label="探索方向">
      <h3>探索方向</h3>
      <ul>
        {now.directions.map((one) => (
          <li key={one}>
            <button type="button" className="how-way" aria-label={`不再看「${one}」`} onClick={() => void change({ directions: now.directions.filter((other) => other !== one) })}>{one}<GlassIcon name="close" size={12} /></button>
          </li>
        ))}
        <li>
          <form onSubmit={(event) => { event.preventDefault(); add() }}>
            <Input label="添加方向" placeholder="添加方向" value={way} onChange={setWay} onBlur={add} enterKeyHint="done" />
          </form>
        </li>
      </ul>
      {minds.length > 0 && <p className="reader-line">她自己最近在意{inARow(minds)}。</p>}
    </section>
  </>
}

/** A path one writes by hand counts when one is done with it; one that is picked counts at once. */
function Folder({ pane, path, onKeep }: { readonly pane: RefObject<HTMLElement | null>; readonly path: string; readonly onKeep: (path: string) => void }) {
  const [value, setValue] = useState(path)
  const writing = useRef(false)
  useEffect(() => setValue(path), [path])
  const keep = (next: string): void => {
    if (next.trim() !== path) onKeep(next.trim())
  }
  return (
    <PathPickerGlass
      paneRef={pane} kind="directory" purpose="project-folder" value={value} allowClear
      onChange={(next) => { setValue(next); if (next === '' && !writing.current) keep('') }}
      onPicked={(result) => { if (result.path) keep(result.path) }}
      inputProps={{ onFocus: () => { writing.current = true }, onBlur: () => { writing.current = false; keep(value) }, onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() } }}
    />
  )
}

type Watch = Pick<WorkspaceData, 'enabled' | 'roots' | 'windowHours'> & { readonly allowWrite: boolean }

function Folders({ desk, pane }: { readonly desk: Desk; readonly pane: RefObject<HTMLElement | null> }) {
  const { data, error, reload } = useApi<WorkspaceData>('api/kin/explore/workspace?includeActivity=1')
  const [draft, setDraft] = useState<Partial<Watch>>({})
  if (!data) return error ? <Again onClick={() => void reload()} /> : <Waiting lines={3} />
  const now: Watch = { enabled: data.enabled, roots: data.roots, windowHours: data.windowHours, allowWrite: data.allowWrite === true, ...draft }
  const change = async (patch: Partial<Watch>): Promise<void> => {
    const next = { ...now, ...patch }
    setDraft((before) => ({ ...before, ...patch }))
    try {
      await saveExploreWorkspace({ enabled: next.enabled, roots: next.roots.filter((root) => root.trim()), windowHours: next.windowHours, allowWrite: next.allowWrite })
      await reload()
    } catch (reason) {
      complain(reason, 'save')
    }
    setDraft({})
  }
  const { activity } = data
  const changed = (activity?.recent_files.length ?? 0) + (activity?.recent_commits.length ?? 0)
  return (
    <section className="how-folders" aria-label="监听目录">
      <Row label="监听目录变动"><Switch label="监听目录变动" checked={now.enabled} onChange={(enabled) => void change({ enabled })} /></Row>
      {now.enabled && <>
        <Fold label="目录列表" end={now.roots.length > 0 ? howMany(now.roots.length, '个文件夹') : '还没选'} defaultOpen={now.roots.length === 0}>
          <ul>
            {now.roots.map((root, index) => (
              <li key={index}>
                <Folder pane={pane} path={root} onKeep={(value) => void change({ roots: now.roots.flatMap((other, i) => (i !== index ? [other] : value ? [value] : [])) })} />
                {data.rootStatus?.some((one) => one.path === root && !one.readable) && <Note tone="warn">这个文件夹现在读不到</Note>}
              </li>
            ))}
            <li><PathPickerGlass paneRef={pane} kind="directory" purpose="project-folder" inputMode="pill" buttonLabel="添加文件夹" value="" onChange={(value) => { if (value.trim() && !now.roots.includes(value)) void change({ roots: [...now.roots, value] }) }} /></li>
          </ul>
          <Row label="允许写入笔记与副本"><Switch label="允许写入笔记与副本" checked={now.allowWrite} onChange={(allowWrite) => void change({ allowWrite })} /></Row>
          <Row label="变动回溯窗口">
            <select className="select" aria-label="变动回溯窗口" value={now.windowHours} onChange={(event) => void change({ windowHours: Number(event.target.value) })}>
              {choicesWith(now.windowHours, BACK, HOUR).map(([value, words]) => <option key={value} value={value}>{words}</option>)}
            </select>
          </Row>
        </Fold>
        {activity && changed > 0 && (
          <Fold label="她最近看到的" count={changed} end={sayAgo(activity.scanned_at, desk.now, desk.zone)}>
            <ul className="how-seen">
              {activity.recent_files.map((file) => <li key={file.path}><span>{fileWord(file.rel)} {file.rel.split('/').at(-1)}</span><small>{sayAgo(file.mtime, desk.now, desk.zone)}</small></li>)}
              {activity.recent_commits.map((commit) => <li key={commit.hash}><span>{commit.subject}</span><small>{sayAgo(commit.at, desk.now, desk.zone)}</small></li>)}
            </ul>
          </Fold>
        )}
      </>}
    </section>
  )
}
