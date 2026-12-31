/* What came out, the way they have come, and what is needed now and then. It slides in from the side, on a phone from
   below, and there the whole sheet is its handle. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GlassIcon, IconButton } from '../../ui/Controls.js'
import { drag, E, enter, isReducedMotion, pull, release, rubber } from '../../ui/motion.js'
import type { Curve, ReleaseHandle } from '../../ui/motion.js'
import { Fold, Note } from '../../ui/Quiet.js'
import { useEscape } from '../../ui/useEscape.js'
import { folderSays, gateSays, human, known, sayWhen, WORDS } from '../../words.js'
import type { LgWork } from '../lg-fetch.js'
import { visibleEvent } from './BlindStage.js'
import { likenessOf, stayPut } from './room/softly.js'
import { canReadOutput, fileOpener } from './RoomStream.js'
import type { RoomProps } from './RoomStream.js'
import { nameOf } from './side/crew.js'
import { Files } from './side/Files.js'
import { Goal } from './side/Goal.js'
import { HelperWords } from './side/HelperWords.js'
import type { Run } from './side/HelperWords.js'
import { Allowed, Recipes } from './side/Rare.js'
import { Trail } from './side/Trail.js'
import { concealed, useText, withdrawn } from './TaskRail.js'

type Tab = 'results' | 'checkpoints' | 'output' | 'meta' | 'goal'
export interface Inspection { tab: Tab; path?: string; runId?: string }
type Props = Pick<RoomProps, 'item' | 'history' | 'orchestration' | 'refresh' | 'onOpenFile'> & Partial<Pick<RoomProps, 'drafts'>> & {
  view: Inspection; change: (next?: Inspection) => void; settings: () => void
}

const isLow = (node: HTMLElement) => (node.closest<HTMLElement>('.studio')?.clientWidth ?? 1000) < 600
/** Where it goes when it goes: to the side, or down on a phone. */
const outside = (node: HTMLElement) => isLow(node) ? `translateY(${node.offsetHeight + 80}px)` : 'translateX(48px)'
/** The likeness of one that has been closed, until it is out of sight. */
const LEAVING = ':scope > .inspector[data-leaving]'

/** Whoever closes it, the panel leaves the way it came. By then its owner has let go of it, so a likeness of it goes. Where it stood beside the room, the edge of
    the room takes it along. */
function leaveBehind(node: HTMLElement): void {
  const home = node.parentElement
  if (!home?.isConnected || node.dataset.gone !== undefined || typeof node.animate !== 'function') return
  const { transform, opacity } = getComputedStyle(node), scrolled = node.querySelector('.inspector-body')?.scrollTop ?? 0, low = isLow(node), quiet = isReducedMotion()
  const likeness = likenessOf(node)
  likeness.querySelectorAll('iframe').forEach(frame => frame.removeAttribute('src'))
  likeness.dataset.leaving = ''
  if (quiet) stayPut(likeness, node)
  home.append(likeness)
  const body = likeness.querySelector('.inspector-body')
  if (body) body.scrollTop = scrolled
  const gone = () => likeness.remove()
  const [from, to, timing]: [Keyframe, Keyframe, Curve] = quiet ? [{ opacity }, { opacity: 0 }, E.leave]
    : low ? [{ transform }, { transform: outside(node) }, { duration: 260, easing: 'cubic-bezier(.4,0,.7,.2)' }]
      : [{ transform, opacity }, { transform: outside(node), opacity: 0 }, E.leave]
  likeness.animate([from, to], { ...timing, fill: 'forwards' }).finished.then(gone, gone)
}

/** What has to be known about how it went, a sentence each. */
function newsOf(item: LgWork, resolve: (text?: string) => string): { readonly tone: 'warn' | 'bad' | 'info'; readonly text: string }[] {
  const sentence = (...parts: string[]) => parts.map(part => part.replace(/。$/, '')).filter(Boolean).join('，')
  const passed = /^pass/.test(item.gateVerdict ?? '')
  const check = item.gateVerdict && !passed || item.gateRejections ? sentence(gateSays(item), human(resolve(item.gateReason))) : ''
  const failure = item.failureReason ? sentence(human(resolve(item.failureReason))) : ''
  return [
    ...check ? [{ tone: 'warn' as const, text: check }] : [],
    ...failure ? [{ tone: 'bad' as const, text: failure }] : [],
    ...item.deliveryError ? [{ tone: 'bad' as const, text: sentence('已完成，送达失败', human(resolve(item.deliveryError))) }] : [],
    ...item.cleanupPending ? [{ tone: 'info' as const, text: '正在清理工作区' }] : [],
  ]
}

export function InspectorPanel({ item, history, orchestration, refresh, onOpenFile, view, change, settings }: Props) {
  const { status, profiles } = orchestration
  const root = useRef<HTMLElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const files = item.files ?? []
  const artifacts = item.tainted ? [] : item.artifacts ?? []
  const sealed = !!item.blindBatches?.some(batch => batch.sealed)
  const events = history.messages.filter(m => m.generation === (item.generation ?? 1) && visibleEvent(item, m))
  const resolve = useText([item.labelRef, item.label, item.gateReason, item.failureReason, item.deliveryError, ...events.map(m => m.message),
    ...artifacts.map(file => file.path), ...files.flatMap(file => [file.path, file.name]), ...item.stagedInputs?.flatMap(input => [input.name, input.note]) ?? []])

  /* Everything they wrote on the way, the newest first */
  const runs = new Map<string, Run>()
  const add = (runId: string | undefined, who: string, at: string | undefined, name = nameOf(who, profiles)) => {
    if (runId && !runs.has(runId)) runs.set(runId, { runId, who, name, when: sayWhen(at) })
  }
  for (const run of item.doing ?? item.activeRuns ?? []) add(run.runId, run.specialistId, run.startedAt)
  for (const m of [...events].reverse()) if (canReadOutput(item, m, resolve)) add(m.runId, m.specialistId, m.timestamp)
  if (item.auditRunId) add(item.auditRunId, 'kin', item.ended, '最终检查')
  if (item.recent?.runId && !sealed && !history.messages.some(m => m.seq === item.recent?.seq)) add(item.recent.runId, 'kin', undefined, '最近写下的')

  const [words, setWords] = useState(view.tab === 'output')
  const [goal, setGoal] = useState(view.tab === 'goal')
  useEffect(() => {
    if (view.tab !== 'output' && view.tab !== 'goal' && view.tab !== 'checkpoints') return
    if (view.tab === 'output') setWords(true)
    if (view.tab === 'goal') setGoal(true)
    const timer = setTimeout(() => {
      const mark = view.tab === 'output' && view.runId ? `[data-run="${CSS.escape(view.runId)}"]` : `[data-part="${view.tab}"]`
      body.current?.querySelector(mark)?.scrollIntoView({ block: view.tab === 'output' ? 'start' : 'nearest', behavior: isReducedMotion() ? 'auto' : 'smooth' })
    }, 340)
    return () => clearTimeout(timer)
  }, [view.tab, view.runId, view.tab === 'checkpoints' && view])

  /* Coming and going */
  useLayoutEffect(() => {
    const node = root.current
    if (!node) return
    const before = node.ownerDocument.activeElement as HTMLElement | null
    if (before?.matches(':focus-visible')) node.focus({ preventScroll: true }) // whoever came by keyboard goes on in here
    const last = node.parentElement?.querySelector<HTMLElement>(LEAVING)
    if (last) { // it is called back before it has quite gone, and comes from where it is
      const { transform, opacity } = getComputedStyle(last)
      node.animate([{ transform, opacity, offset: 0 }], { ...E.sheet })
      last.remove()
    } else if (isLow(node)) enter(node, { from: 'below', distance: node.offsetHeight + 60, scale: 1, fade: false })
    else enter(node, { from: 'right', distance: 90, scale: 1 })
    return () => {
      if (node.contains(node.ownerDocument.activeElement) && before?.isConnected) before.focus({ preventScroll: true })
      leaveBehind(node)
    }
  }, [])
  const close = useRef(change)
  useLayoutEffect(() => { close.current = change })
  const shut = useCallback(() => close.current(), [])
  useEscape('results', true, shut)

  // What lies on the sheet is a handle too, as long as there is nothing above to scroll to.
  useEffect(() => {
    const node = root.current
    if (!node) return
    let y = 0, from = 0, gliding: ReleaseHandle | null = null
    const move = (to: number) => {
      const at = to > 0 ? to : -rubber(-to, 90)
      y = to
      node.style.transform = at ? `translateY(${at.toFixed(1)}px)` : ''
    }
    const stopPulling = pull(node, {
      may: (way, event) => {
        const inside = body.current?.contains(event.target as Node)
        return isLow(node) && (!!y || (!inside || way > 0 && (body.current?.scrollTop ?? 0) <= 0) && !(event.target as Element).closest('.diff, .code, textarea, input'))
      },
      start: () => { // caught on its way, up or down, it goes on from there
        from = y || new DOMMatrixReadOnly(getComputedStyle(node).transform).m42
        gliding?.stop()
        node.getAnimations().forEach(animation => animation.cancel())
        move(from)
      },
      move: way => move(from + way),
      end: (_way, velocity) => {
        const away = y > node.offsetHeight * .34 || velocity > 600
        gliding = release({ from: y, to: away ? node.offsetHeight + 90 : 0, velocity, k: 190, c: 27, onUpdate: at => { move(at); if (away && at > node.offsetHeight) gone() }, onRest: () => { if (away) gone() } })
      },
    })
    // once it is out of sight the room is there again
    let isGone = false
    const gone = () => { if (!isGone) { isGone = true; node.dataset.gone = ''; close.current() } }

    // Where it stands at the side a finger pushes it out to the side.
    const aside = (to: number) => { node.style.transform = to ? `translateX(${(to > 0 ? to : -rubber(-to, 50)).toFixed(1)}px)` : '' }
    let x = 0
    const stopPushing = drag(node, {
      axis: 'x',
      onStart: (event, way) => {
        if (isLow(node) || event.pointerType === 'mouse' || way < 0 || (event.target as Element).closest('.diff, .code, textarea, input')) return false
        x = x || new DOMMatrixReadOnly(getComputedStyle(node).transform).m41
        gliding?.stop()
        node.getAnimations().forEach(animation => animation.cancel())
        from = x
        return true
      },
      onMove: way => aside(x = from + way),
      onEnd: (_way, velocity) => {
        const away = x > node.offsetWidth * .34 || velocity > 500, out = node.offsetWidth + 60
        gliding = release({ from: x, to: away ? out : 0, velocity, k: 190, c: 27, onUpdate: at => { aside(x = at); if (away && at > node.offsetWidth) gone() }, onRest: () => { if (away) gone() } })
      },
    })
    return () => { stopPulling(); stopPushing(); gliding?.stop() }
  }, [])

  if (concealed(item) || resolve(item.labelRef ?? item.label) === withdrawn) return null
  const news = newsOf(item, resolve)
  const trouble = status && status.recoveryState !== 'ready' ? known(status.recoveryState, WORDS.recovery) : status?.externalExecDisabled ? '外部帮手已暂停，仅 Kin 可用' : ''
  const inputs = item.stagedInputs ?? [], where = item.tainted ? '' : folderSays(item.folder)
  return <aside className="inspector plane" ref={root} tabIndex={-1} aria-label="结果">
    <div className="inspector-grip" aria-hidden="true" />
    <header className="inspector-head"><h2>结果</h2><IconButton name="close" label="收起结果" onClick={shut} /></header>
    <div className="inspector-body" ref={body}>
      {news.map(({ tone, text }) => <Note key={text} tone={tone}>{text}</Note>)}
      {artifacts.length > 0 && <section><h3 className="micro">已交付成果</h3>
        {artifacts.map(file => <p key={file.path}>{resolve(file.path)}</p>)}</section>}
      {files.length > 0 && <h3 className="micro">留下的文件</h3>}
      {files.length > 0 ? <Files workId={item.id} files={files} open={view.path} onOpen={path => path ? onOpenFile(path) : change({ tab: 'results' })} resolve={resolve} openFile={fileOpener(item, onOpenFile)} />
        : !artifacts.length && <p className="nothing-yet">{item.state === 'running' ? '任务进行中。' : '暂无文件。'}</p>}
      {!item.tainted && <div data-part="checkpoints"><Trail key={item.id} item={item} refresh={refresh} title="历史快照" asked={view.tab === 'checkpoints' ? view : undefined} /></div>}
      <div className="rare">
        <Fold label="任务详情">
          <p>第 {item.generation ?? 1} 轮</p>
          {status && status.activeProcs > 0 && <p>还有 {status.activeProcs} 个程序在运行</p>}
          {status && status.activeWorktrees > 0 && <p>正在用 {status.activeWorktrees} 份代码副本</p>}
          {item.mergeStatus || item.gateVerdict === 'worktree_merge_conflict' ? <p>合并状态 · {item.gateVerdict === 'worktree_merge_conflict' ? '有冲突，需要确认' : mergeWords(item.mergeStatus)}</p> : null}
          {!item.tainted && item.mergeConflicts?.map(path => <p key={path}>{resolve(path)}</p>)}
        </Fold>
        {inputs.length > 0 && <Fold label="共享材料" count={inputs.length}>
          <ul className="allowed">{inputs.map((input, i) => <li key={i}>{resolve(input.name)}{input.note && <small>{human(resolve(input.note))}</small>}</li>)}</ul>
        </Fold>}
        {(runs.size > 0 || history.more) && <div data-part="output"><Fold label="帮手原文" count={runs.size} open={words} onToggle={setWords}>
          <HelperWords item={item} runs={[...runs.values()]} profiles={profiles} open={view.tab === 'output' ? view.runId : undefined} onOpen={runId => change(runId ? { tab: 'output', runId } : { tab: 'output' })} />
          {history.more && <button type="button" className="link" disabled={history.loading} onClick={history.earlier}>更早的</button>}
        </Fold></div>}
        {!item.tainted && <div data-part="goal"><Goal item={item} refresh={refresh} open={goal} onToggle={setGoal} /></div>}
        {!item.tainted && item.state === 'done' && <Recipes item={item} />}
        <Allowed item={item} refresh={refresh} />
        {trouble && <Note tone="warn">{trouble}</Note>}
        <button type="button" className="fold-head" onClick={settings}><GlassIcon name="settings" size={15} /><span>帮手设置</span></button>
        {where && <p className="rare-where">{where}</p>}
      </div>
    </div>
  </aside>
}

function mergeWords(status?: string) {
  switch (status) {
    case 'merged': case 'applied': case 'done': return '已合并'
    case 'conflict': case 'conflicted': return '有冲突，需要确认'
    case 'pending': case 'queued': return '等待合并'
    case 'running': case 'merging': return '正在合并'
    case 'failed': return '合并失败'
    case 'skipped': case 'none': return '未合并'
    default: return '尚未确定'
  }
}
