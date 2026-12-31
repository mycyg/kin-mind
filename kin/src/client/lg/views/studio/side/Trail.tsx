/* The way they have come. One can go back to any point of it, and forward again. */
import { useEffect, useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import { Again, Note, Waiting } from '../../../ui/Quiet.js'
import { changeSays, pointSays, sayError, sayWhen } from '../../../words.js'
import { getCheckpoints, restoreCheckpoint } from '../../lg-fetch.js'
import type { Checkpoint, CheckpointChanges, LgWork } from '../../lg-fetch.js'
import { useText } from '../TaskRail.js'
import { useRead } from './crew.js'
import { Changes } from './Preview.js'

const keyOf = (point: Checkpoint) => `${point.tree}:${point.at}`

/** `asked`: one has come for it, so its newest step lies open; another object for every time. */
export function Trail({ item, refresh, title, asked }: { item: LgWork; refresh: () => void; title: string; asked?: object }) {
  const running = item.state === 'running'
  const list = useRead(() => getCheckpoints(item.id), item.id, running ? 15_000 : undefined)
  const [open, setOpen] = useState<string>()
  const seen = useRef(new Set<string>()) // what has been looked at stays there while it folds up
  const [here, setHere] = useState<string>()
  const [changes, setChanges] = useState(new Map<string, CheckpointChanges | null>())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const points = list.data?.checkpoints.slice().reverse() ?? []
  const resolve = useText([...points.map(point => point.label), ...[...changes.values()].flatMap(change => [change?.patch, ...change?.paths ?? []])])

  const look = async (point: Checkpoint) => {
    const key = keyOf(point)
    setError('')
    seen.current.add(key)
    setOpen(open === key ? undefined : key)
    if (open === key) return
    try {
      const { diff } = await getCheckpoints(item.id, point.tree)
      setChanges(was => new Map(was).set(key, diff ?? null))
    } catch (e) { setError(sayError(e, 'read')) }
  }
  const goTo = async (tree: string, name: string, back?: boolean) => {
    if (running || busy || item.tainted) return
    setBusy(true)
    setError('')
    try {
      const { before } = await restoreCheckpoint(item.id, tree)
      if (!before?.tree) throw Error()
      setHere(back ? undefined : tree)
      setChanges(new Map())
      setOpen(undefined)
      list.reload()
      pushToast(back ? '已撤销恢复' : { message: `已恢复到${name}`, tone: 'ok', duration: 6000, action: { label: '撤销', run: () => void goTo(before.tree, '', true) } })
    } catch (e) { setError(sayError(e, 'act')) }
    finally { setBusy(false); refresh() }
  }

  const newest = points[0], heard = useRef<object>()
  useEffect(() => {
    if (!asked || !newest || heard.current === asked) return
    heard.current = asked
    if (open !== keyOf(newest)) void look(newest)
  }, [asked, newest])

  const standing = points.find(point => point.tree === here)
  if (list.error && !points.length) return <section><h3>{title}</h3><Again onClick={list.reload} /></section>
  if (!list.data) return <section><h3>{title}</h3><Waiting lines={2} height={34} /></section>
  if (!points.length) return null
  return <section>
    <h3>{title}</h3>
    <ol className="points">{points.map(point => {
      const key = keyOf(point), shown = open === key, change = changes.get(key), name = pointSays({ label: resolve(point.label) })
      const since = change && change.files ? changeSays(change) : ''
      return <li key={key} data-open={shown ? '' : undefined} data-here={point === standing ? '' : undefined}>
        <button type="button" className="point" aria-expanded={shown} onClick={() => void look(point)}>
          <span><b>{name}</b><small>{point === standing ? '当前快照' : sayWhen(point.at)}</small></span><GlassIcon name="chev-right" size={15} />
        </button>
        <div className="fold" data-open={shown ? '' : undefined}><div>{seen.current.has(key) && <div className="point-open">
          {change === undefined ? !error && <Waiting lines={2} /> : <>
            <p>{since ? `恢复将撤销此快照之后的改动：${since}。` : '此后无改动。'}</p>
            {change?.patch && <Changes patch={resolve(change.patch)} />}
            {since && <div className="point-act">
              <GlassButton icon="undo" busy={busy} disabled={running} onClick={() => void goTo(point.tree, name)}>恢复到此快照</GlassButton>
              {running && <small>请先停止任务再恢复快照</small>}
            </div>}
          </>}
        </div>}</div></div>
      </li>
    })}</ol>
    {error && <Note tone="bad">{error}</Note>}
  </section>
}
