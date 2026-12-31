import { useRef } from 'react'
import type { CSSProperties } from 'react'
import type { LgWork } from '../../lg-fetch.js'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { measureOf, taskGist, taskName, taskSays, taskTime, taskTone } from '../../../words.js'
import type { Profiles } from '../../../words.js'
import { Rename, useBackFromRename } from './Rename.js'
import { keepTogether } from './text.js'

interface TaskRowProps {
  item: LgWork
  now: number
  chosen: boolean
  editing: boolean
  profiles: Profiles
  open: () => void
  menu: () => MenuList
  rename: (name: string) => void
  endRename: () => void
}

/** A finished task says what came of it: that it is finished is already said by where it stands. */
const saysOf = (item: LgWork, profiles: Profiles) => item.state === 'done' && taskTone(item) === 'ok' ? taskGist(item) || taskSays(item, profiles) : taskSays(item, profiles)

export function TaskRow({ item, now, chosen, editing, profiles, open, menu, rename, endRename }: TaskRowProps) {
  const name = taskName(item), measure = measureOf(item)
  const door = useRef<HTMLButtonElement>(null)
  useBackFromRename(editing, () => door.current)
  const words = <>
    {editing ? <Rename name={name} keep={rename} close={endRename} /> : <strong>{keepTogether(name)}</strong>}
    <time>{taskTime(item, now)}</time>
    <span className="state" data-s={taskTone(item)}><span>{saysOf(item, profiles)}</span></span>
    {measure !== null && measure < 1 && <i className="task-trace" style={{ '--p': measure } as CSSProperties} />}
  </>
  return <div className="task" data-id={item.id} data-key={(item.archivedAt ? 'away-' : '') + item.id} data-state={item.state} data-current={chosen ? '' : undefined}>
    {editing ? <div className="task-open">{words}</div>
      : <button ref={door} type="button" className="task-open" aria-current={chosen ? 'true' : undefined} onClick={open}>{words}</button>}
    {!editing && <More className="task-more" label={`「${name}」能做什么`} title={name} items={menu} width={236} size={18} />}
  </div>
}
