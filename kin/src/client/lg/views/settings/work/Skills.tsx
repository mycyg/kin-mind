/* Ways of doing things that she has kept, each by what it is good for. */
import { useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { More as Dots, useHeld, type MenuList } from '../../../ui/Menu.js'
import { asWritten, sayDay, sayError } from '../../../words.js'
import { deleteSkill, getSkills, invalidateApi, type KinSkillEntry } from '../../lg-fetch.js'
import { useRead } from '../kit.js'
import { useLater } from './doing.js'
import { Reading, Spot } from './parts.js'
import { sendAway, useRows } from './rows.js'

export function Skills() {
  const library = useRead(getSkills)
  const list = useRef<HTMLUListElement>(null)
  useRows(list, 'li')
  const { later, never } = useLater()
  const [away, setAway] = useState<readonly string[]>([])
  const forget = async (skill: KinSkillEntry) => {
    await sendAway(list.current, skill.name)
    const back = () => setAway((all) => all.filter((name) => name !== skill.name))
    setAway((all) => [...all, skill.name])
    const undoUntil = later(skill.name, () => {
      deleteSkill(skill.name).then(() => { invalidateApi('api/kin/skills'); return library.reload() }, (error: unknown) => { back(); pushToast({ message: sayError(error), tone: 'bad' }) })
    })
    pushToast({ message: '技能已删除', action: { label: '撤销', run: () => { if (never(skill.name)) back() } }, undoUntil })
  }
  const menuOf = (skill: KinSkillEntry): MenuList => [{ label: '删除技能', danger: true, run: () => void forget(skill) }]
  const skills = (library.data?.skills ?? []).filter(({ name }) => !away.includes(name))
  useHeld(list, 'li', (row) => { const skill = skills.find(({ name }) => name === row.dataset.key); return skill ? menuOf(skill) : [] })
  if (library.data && skills.length === 0) return null
  return <Spot id="skills" title="已保存技能">
    <Reading read={library} lines={2}>{() => <ul className="skills" ref={list}>
      {skills.map((skill) => <li key={skill.name} data-key={skill.name}>
        <div><p>{asWritten(skill.description) || '未命名技能'}</p><small>{asWritten(skill.whenToUse) || `${sayDay(skill.updatedAt)}保存`}</small></div>
        <Dots label="技能操作" items={() => menuOf(skill)}/>
      </li>)}
    </ul>}</Reading>
  </Spot>
}
