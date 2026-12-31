/* What one can do with a task: the same behind its three dots, on right click and on press and hold, in the list and in the room. */
import { archiveWork, renameWork, stopWork, resumeWork } from '../../lg-fetch.js'
import type { LgWork } from '../../lg-fetch.js'
import { pushToast } from '../../../store.js'
import type { MenuList } from '../../../ui/Menu.js'
import { sayError } from '../../../words.js'
import { identity, withdrawn } from './text.js'
import type { Tasks } from './useTasks.js'

const lost = (error: unknown) => { pushToast({ message: sayError(error, 'act'), tone: 'warn' }) }

interface DeedsOptions {
  tasks: Tasks
  /** Its name becomes a field where it stands. */
  startRename: (id: string) => void
  /** Told before it leaves the list; what it returns is waited for, so that the row can go first. */
  leaving: (item: LgWork, away: boolean) => Promise<void> | void
}

export function useDeeds({ tasks, startRename, leaving }: DeedsOptions) {
  const rename = async (item: LgWork, name: string) => {
    const label = name.trim().replace(/\s+/g, ' ')
    if (!label || label === item.label) return
    try {
      await tasks.wish(item.id, { label }, async () => {
        const receipt = await renameWork({ ...identity(item), label })
        if (!receipt.ok || receipt.work.id !== item.id) throw Error()
      })
    } catch (error) { lost(error) }
  }
  const canResume = (item: LgWork) => item.swarm && !item.tainted
  const goOn = async (item: LgWork) => {
    try {
      if ((await resumeWork({ ...identity(item), requestId: crypto.randomUUID() })).ok !== true) throw Error()
      await tasks.reload()
    } catch (error) { lost(error) }
  }
  const stop = async (item: LgWork) => {
    try {
      await tasks.wish(item.id, { state: 'stopped', ended: new Date().toISOString() }, async () => {
        if (!(await stopWork(identity(item))).stopping) throw Error()
      })
      pushToast({ message: '任务已停止', action: canResume(item) ? { label: '继续执行', run: () => void goOn(item) } : undefined })
    } catch (error) { lost(error) }
  }
  const put = async (item: LgWork, away: boolean) => {
    await leaving(item, away)
    try {
      await tasks.wish(item.id, { archivedAt: away ? new Date().toISOString() : undefined }, async () => {
        const receipt = await archiveWork({ ...identity(item), archived: away })
        if (!receipt.ok || receipt.work.id !== item.id) throw Error()
      })
    } catch (error) { lost(error) }
  }
  /** In the room its name is changed there, and there is more one can ask for. */
  const menu = (item: LgWork, here: { rename?: () => void; more?: MenuList } = {}): MenuList => item.label === withdrawn ? [
    item.state !== 'running' && { label: item.archivedAt ? '取消归档' : '归档', icon: item.archivedAt ? 'undo' : 'away', run: () => void put(item, !item.archivedAt) },
  ] : [
    ...here.more ?? [],
    here.more?.length ? '-' : null,
    canResume(item) && (item.state === 'stopped' || item.state === 'interrupted') && { label: '继续执行', icon: 'refresh', run: () => void goOn(item) },
    { label: '重命名', icon: 'pencil', run: () => here.rename ? here.rename() : startRename(item.id) },
    item.archivedAt ? { label: '取消归档', icon: 'undo', run: () => void put(item, false) }
      : item.state !== 'running' && { label: '归档', icon: 'away', run: () => void put(item, true) },
    item.state === 'running' && '-',
    item.state === 'running' && { label: '停止任务', icon: 'stop', danger: true, run: () => void stop(item) },
  ]
  return { menu, rename, put }
}
export type Deeds = ReturnType<typeof useDeeds>
