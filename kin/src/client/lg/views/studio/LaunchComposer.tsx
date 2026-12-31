/* A new task: one sentence, and whoever is lit takes part. Writing it and pressing the round key is enough. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import { apiErrorStatus, getWeChatArchiveStatus, launchWork, listPaths } from '../lg-fetch.js'
import type { ApprovalMode, WorkLaunchResult } from '../lg-fetch.js'
import { pushToast } from '../../store.js'
import { GlassIcon, IconButton, Input } from '../../ui/Controls.js'
import type { IconName } from '../../ui/Controls.js'
import { useMenu } from '../../ui/Menu.js'
import type { MenuList } from '../../ui/Menu.js'
import { drag, enter, isReducedMotion, leave, morph, release } from '../../ui/motion.js'
import type { ReleaseHandle } from '../../ui/motion.js'
import { isThumb } from '../../ui/pane.js'
import { useEscape } from '../../ui/useEscape.js'
import { takeUp } from '../../ui/take-up.js'
import { beside, inARow, known, sayError, thisFile, tierWord, WORDS } from '../../words.js'
import { Beads } from './side/Beads.js'
import { nameOf, useRead } from './side/crew.js'
import type { Orchestration } from './side/crew.js'
import { emptyPlan, MOST_FILES, payloadOf } from './side/plan.js'
import type { Extra, LaunchDraft, Plan } from './side/plan.js'
import { usePlace } from './side/usePlace.js'
import { placeWord, Where } from './side/Where.js'
import { draftField } from './TaskRail.js'

export { nameOf, useOrchestration, useRead, Who } from './side/crew.js'
export type { Orchestration, Profile } from './side/crew.js'
export { useLaunchDraft } from './side/plan.js'

/** What stood where when it was sent, so that it can go on from there in the room: the faces, and the words. */
export interface Leaving { readonly task: string; readonly faces: ReadonlyMap<string, DOMRect>; readonly field: DOMRect | undefined }

const TIERS: readonly ApprovalMode[] = ['human-approve', 'kin-approve', 'auto', 'yolo']
const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms) })

/** Whether the folder has a history of its own, so that they can work on a copy of it. */
async function hasHistory(path: string): Promise<boolean> {
  const { entries } = await listPaths({ path: path.slice(0, path.lastIndexOf('/')) || '/', kind: 'directory', purpose: 'project-folder' })
  return entries.some(entry => entry.path === path && entry.isGit)
}

export function LaunchComposer({ draft, orchestration, recent, onLaunch, close, settings }: {
  draft: LaunchDraft; orchestration: Orchestration; recent: string[]
  onLaunch: (result: WorkLaunchResult, leaving: Leaving) => void; close: () => void; settings: () => void
}) {
  const { form: [plan, setPlan], attempt, busy: [busy, setBusy], error: [error, setError] } = draft
  const { config, quotas, profiles } = orchestration
  const archive = useRead(getWeChatArchiveStatus, 'wechat')
  const root = useRef<HTMLElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const menu = useMenu()
  const place = usePlace(setError)
  /** Whom Kin has picked, for the moment before everybody goes into the room. */
  const [picked, setPicked] = useState<readonly string[]>()

  const enabled = profiles.filter(profile => profile.enabled)
  const lit = picked ?? enabled.filter(profile => plan.crew?.includes(profile.id)).map(profile => profile.id)
  const guarded = [plan.task, plan.title, plan.wechat].some(text => text.includes('@kin-ref:')) || (!!plan.wechat.trim() && !!config && config.wechatBrokerMode !== 'brokered')
  const canCopy = !!plan.folder && plan.git && !!config?.enableGitWorktrees && !guarded
  const canWeChat = !!(archive.data?.status.ready || archive.data?.status.enabled || config?.wechatBrokerMode === 'brokered')
  const written = plan.task.trim() !== ''

  /* What is still missing is said above the field, together with the way to it. */
  const missing: { readonly say: string; readonly act?: { readonly label: string; readonly run: () => void } } | null =
    config && !config.swarmEnabled ? { say: '工作室未启用', act: { label: '前往设置', run: settings } }
      : plan.files.length > MOST_FILES ? { say: `最多带 ${MOST_FILES} 个文件` }
        : plan.files.length > 0 && config?.kinHostReadAccess === 'off' ? { say: '本机文件读取权限未开启', act: { label: '前往设置', run: settings } }
          : !config && orchestration.error ? { say: orchestration.error, act: { label: '再试', run: orchestration.reload } } : null
  const ready = written && !busy && !missing && !!config
  const names = lit.map(id => nameOf(id, profiles))
  const who = guarded ? '含私密内容，仅在本机执行' : picked ? beside('Kin 已选择', inARow(names))
    : !lit.length ? '' : lit.length === 1 ? beside(names[0]!, '已激活') : `${lit.length} 位专家已激活`

  const change = useCallback((patch: Partial<Plan>) => {
    attempt.current = undefined
    setError('')
    setPlan(was => ({ ...was, ...patch }))
  }, [attempt, setError, setPlan])
  const takeFolder = async (path: string) => {
    change({ folder: path, git: false })
    const git = await hasHistory(path).catch(() => false)
    setPlan(was => was.folder === path ? { ...was, git } : was)
  }
  const chooseFolder = () => place.ask({ kind: 'directory', take: result => { if (result.path) change({ folder: result.path, git: !!result.isGitRepo }) } })
  const chooseFile = () => place.ask({ kind: 'file', take: ({ path }) => {
    if (path) setPlan(was => ({ ...was, files: was.files.includes(path) ? was.files : [...was.files, path], extras: withExtra(was, 'files') }))
  } })

  const launch = async () => {
    if (!written) { field.current?.focus(); return }
    if (!ready || !config) return
    const payload = payloadOf(plan, { guarded, canCopy, lit, expectedConfigVersion: config.configVersion }), body = JSON.stringify(payload)
    if (attempt.current?.payload !== body) attempt.current = { payload: body, requestId: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      const result = await launchWork({ ...payload, requestId: attempt.current.requestId })
      if (!result.ok || !result.work?.id?.trim()) throw Error()
      attempt.current = undefined
      const leaving = await go(result)
      setPlan(emptyPlan)
      onLaunch(result, leaving)
    } catch (e) {
      if (apiErrorStatus(e) === 409) { attempt.current = undefined; orchestration.reload() }
      setError(sayError(e, 'send'))
    } finally { setBusy(false) }
  }

  /** Where nobody was lit one sees whom Kin picks. Then what is not needed any more goes, and the rest stays for the room to take over. */
  const go = async (result: WorkLaunchResult): Promise<Leaving> => {
    const hers = 'allowedSpecialists' in result.work ? result.work.allowedSpecialists?.filter(id => enabled.some(profile => profile.id === id)) : undefined
    if (!guarded && !lit.length && hers?.length && hers.length < enabled.length) {
      for (let count = 1; count <= hers.length; count++) { setPicked(hers.slice(0, count)); await pause(isReducedMotion() ? 0 : 230) }
      await pause(420)
    }
    const node = root.current, faces = new Map<string, DOMRect>()
    for (const orb of node?.querySelectorAll<HTMLElement>('.orb[data-on]') ?? []) {
      const ball = orb.querySelector('.orb-ball')
      if (ball) faces.set(orb.dataset.id ?? '', ball.getBoundingClientRect())
    }
    if (node) {
      node.dataset.going = ''
      await pause(isReducedMotion() ? 0 : 150)
    }
    return { task: plan.task.trim(), faces, field: field.current?.getBoundingClientRect() }
  }

  /* Coming and going */
  useLayoutEffect(() => {
    const node = root.current, key = keyOf(node)
    if (!node) return
    if (key && isNarrow(node)) void morph(key, node)
    // from Kin outwards, like rings in water
    const orbs = [...node.querySelectorAll<HTMLElement>('.orb')], middle = orbs.findIndex(orb => orb.dataset.id === 'kin')
    const after = isNarrow(node) ? 0 : 60 // beside the list the words of the room go first
    orbs.forEach((orb, index) => enter(orb, { distance: 22, scale: .86, delay: after + 90 + Math.abs(index - middle) * 60 }))
    for (const [index, part] of [...node.querySelectorAll<HTMLElement>('.launch-in > h2, .launch-foot')].entries()) enter(part, { distance: 14, delay: after + 40 + index * 120 })
    // on a phone the keyboard comes once the glass has arrived; elsewhere one writes at once
    if (!isThumb()) { takeUp(field.current); return }
    const timer = setTimeout(() => takeUp(field.current), 380)
    return () => clearTimeout(timer)
  }, [])
  /** The studio is drawn anew every other second. A thumb that lies on the glass meanwhile looks up how to close it when it comes to that. */
  const closing = useRef(close)
  useLayoutEffect(() => { closing.current = close })
  const goBack = useCallback(() => {
    const node = root.current, key = keyOf(node)
    if (!node || busy) return
    node.dataset.leaving = '' // the list is back before this has quite gone
    field.current?.blur()
    // beside the list only the words go: the glass stays for the room
    const gone = key && isNarrow(node) ? morph(key, node, { back: true }) : isNarrow(node) || isReducedMotion() ? leave(node, { to: 'here' })
      : Promise.all([...node.children].map(part => part.animate?.({ opacity: 0 }, { duration: 120, easing: 'ease-in', fill: 'forwards' })?.finished.catch(() => undefined)))
    void gone.then(() => { closing.current(); key?.focus({ preventScroll: true }) })
  }, [busy])
  useEscape('question', true, goBack)
  useEffect(() => {
    const node = root.current
    if (!node) return
    let x = 0, from = 0, gliding: ReleaseHandle | null = null
    const move = (to: number) => { x = to; node.style.translate = to ? `${to.toFixed(1)}px` : '' } // not in transform: it may still be growing out of its key
    const stopDragging = drag(node, {
      axis: 'x',
      onStart: (event, way) => {
        if (!isNarrow(node) || !x && (way < 0 || !!(event.target as Element).closest('textarea, input'))) return false
        gliding?.stop() // caught on its way, it goes on from there
        from = x
        return true
      },
      onMove: way => move(Math.max(0, from + way)),
      onEnd: (_way, velocity) => {
        const far = node.offsetWidth + 24, away = x > far * .34 || velocity > 420
        node.toggleAttribute('data-leaving', away)
        gliding = release({ from: x, to: away ? far : 0, velocity, k: 210, c: 27, onUpdate: move, onRest: () => { if (away) closing.current() } })
      },
    })
    return () => { stopDragging(); gliding?.stop() }
  }, [])

  const extraItems = (): MenuList => [
    { label: '添加文件', icon: 'attach', disabled: plan.files.length >= MOST_FILES, run: chooseFile },
    canWeChat && !plan.extras.includes('wechat') && { label: '搜索微信', hint: '仅分享搜索结论', icon: 'chats', run: () => add('wechat') },
    !plan.extras.includes('title') && { label: '任务名称', icon: 'pencil', run: () => add('title') },
    !guarded && '-',
    !guarded && { label: '独立作答', checked: plan.round === 'apart', run: () => change({ round: plan.round === 'apart' ? undefined : 'apart' }) },
  ]
  const ruleItems: MenuList = [
    { value: '', label: '默认权限' },
    '-',
    ...TIERS.map(mode => ({ value: mode, label: tierWord(mode), hint: known(mode, WORDS.tierNote) })),
  ]
  const add = (extra: Extra) => {
    change({ extras: withExtra(plan, extra) })
    requestAnimationFrame(() => {
      const line = root.current?.querySelector<HTMLElement>(`.with[data-extra="${extra}"]`)
      if (line) enter(line, { distance: 10 })
      line?.querySelector('input')?.focus({ preventScroll: true })
    })
  }
  const without = (extra: Extra) => plan.extras.filter(one => one !== extra)

  const submit = (event: FormEvent) => { event.preventDefault(); void launch() }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (isThumb() && !event.metaKey && !event.ctrlKey) return // on a phone it is the only way to a new line
    event.preventDefault()
    void launch()
  }

  return <section className="launch plane" ref={root} aria-label="新任务">
    <IconButton className="launch-back" name="close" label="关闭" disabled={busy} onClick={goBack} />
    <form className="launch-in" onSubmit={submit} aria-busy={busy}>
      <h2>描述任务</h2>
      <Beads profiles={enabled} quotas={quotas} lit={guarded ? [] : lit} shut={guarded || busy} onLit={ids => change({ crew: ids.length ? ids : undefined })} />
      <div className="launch-foot">
        <div className="launch-strip">
          <Where plan={plan} change={change} recent={recent} disabled={busy || place.busy} canCopy={canCopy} onFolder={path => void takeFolder(path)} onChooseFolder={chooseFolder} />
          <span className="launch-who" role="status" data-tone={error ? 'bad' : undefined}>
            {error || (missing ? missing.say : who)}
            {!error && missing?.act && <button type="button" className="link" onClick={missing.act.run}>{missing.act.label}</button>}
          </span>
        </div>
        <div className="launch-say">
          <textarea ref={field} aria-label="任务内容" placeholder="描述任务" rows={1} readOnly={busy} {...draftField(plan.task, task => change({ task }))} onKeyDown={onKeyDown} />
          {plan.extras.includes('title') && <With extra="title" icon="pencil" onRemove={() => change({ title: '', extras: without('title') })} label="移除任务名称">
            <Input label="任务名称" placeholder="输入任务名称" maxLength={80} {...plain(plan.title, title => change({ title }))} />
          </With>}
          {plan.extras.includes('wechat') && <With extra="wechat" icon="chats" onRemove={() => change({ wechat: '', extras: without('wechat') })} label="取消搜索微信">
            <Input label="微信搜索关键词" placeholder="微信搜索关键词" {...plain(plan.wechat, wechat => change({ wechat }))} />
          </With>}
          {plan.round === 'apart' && !guarded && <With extra="round" icon="apart" onRemove={() => change({ round: undefined })} label="取消独立作答">
            <span className="with-name">独立作答</span>
          </With>}
          {plan.files.map(path => <With key={path} extra="files" icon="file" onRemove={() => change({ files: plan.files.filter(one => one !== path) })} label={`移除${thisFile(path)}`}>
            <span className="with-name">{placeWord(path)}</span>
          </With>)}
          <div className="launch-row">
            <button type="button" className="launch-more" aria-label="更多选项" aria-haspopup="menu" disabled={busy || place.busy} onClick={event => menu.open(event.currentTarget, { title: '更多选项', items: extraItems(), width: 292 })}>
              <GlassIcon name="plus" size={19} />
            </button>
            {!guarded && <button type="button" className="launch-rule" aria-label={`执行权限：${plan.tier ? tierWord(plan.tier) : '默认权限'}`} aria-haspopup="menu" disabled={busy}
              onClick={event => menu.open(event.currentTarget, { title: '执行权限', items: ruleItems, value: plan.tier ?? '', width: 272, onPick: value => change({ tier: (value || undefined) as ApprovalMode | undefined }) })}>
              {plan.tier ? tierWord(plan.tier) : '默认权限'}<GlassIcon name="chev-down" size={13} />
            </button>}
            <button type="submit" className="send launch-go" aria-label="开始任务" title="开始任务" data-empty={ready || busy ? undefined : ''} data-busy={busy ? '' : undefined} aria-disabled={!ready}>
              <GlassIcon name="up" size={19} />
            </button>
          </div>
        </div>
      </div>
    </form>
    {place.browser}
  </section>
}

/** The key it grew out of and goes back into. */
const keyOf = (node: HTMLElement | null) => node?.closest('.studio')?.querySelector<HTMLElement>('#new-task') ?? null
const isNarrow = (node: HTMLElement) => (node.closest<HTMLElement>('.studio')?.clientWidth ?? 1000) < 860
const withExtra = (plan: Plan, extra: Extra) => plan.extras.includes(extra) ? plan.extras : [...plan.extras, extra]
/** A private reference stays behind its name in a field, here as in the large one. */
function plain(raw: string, edit: (text: string) => void) {
  const { value, onChange } = draftField(raw, edit)
  return { value, onChange: (text: string) => onChange({ currentTarget: { value: text, selectionStart: text.length } as HTMLInputElement }) }
}

/** One thing that goes along, with the way to leave it here after all. */
function With({ extra, icon, label, onRemove, children }: { extra: Extra | 'round'; icon: IconName; label: string; onRemove: () => void; children: ReactNode }) {
  const line = useRef<HTMLDivElement>(null)
  const remove = () => {
    if (line.current && !isReducedMotion()) void leave(line.current, { to: 'right', distance: 30 }).then(onRemove)
    else onRemove()
  }
  return <div className="with" ref={line} data-extra={extra}><GlassIcon name={icon} size={16} />{children}<IconButton name="close" size={15} label={label} onClick={remove} /></div>
}
