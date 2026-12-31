/* Where it is done: in a place of its own that touches nothing, or in a project. Two keys in one piece of glass. */
import { GlassIcon } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { useLens } from '../../../ui/useLens.js'
import { folderWord } from '../../../words.js'
import type { Plan } from './plan.js'

export const placeWord = (path: string) => folderWord(path) || path.split('/').filter(Boolean).at(-1) || '这个文件夹'
const aroundOf = (path: string) => { const above = path.split('/').filter(Boolean).at(-2); return above ? `在 ${above} 里` : undefined }

interface WhereProps {
  readonly plan: Plan
  readonly change: (patch: Partial<Plan>) => void
  readonly recent: readonly string[]
  readonly disabled: boolean
  /** The folder has a history, so they can work on a copy of it. */
  readonly canCopy: boolean
  readonly onFolder: (path: string) => void
  readonly onChooseFolder: () => void
}

export function Where({ plan, change, recent, disabled, canCopy, onFolder, onChooseFolder }: WhereProps) {
  const menu = useMenu()
  const { groupRef, lensRef } = useLens(':scope > [aria-pressed="true"]')
  const { folder } = plan
  const projects = (key: HTMLElement) => {
    if (!folder && !recent.length) { onChooseFolder(); return }
    menu.open(key, { title: '选择项目', value: folder, width: 272, items: [
      ...[...new Set(folder ? [folder, ...recent] : recent)].map((path) => ({ value: path, label: placeWord(path), hint: aroundOf(path), icon: 'folder' as const, run: () => onFolder(path) })),
      { label: '选择文件夹', icon: 'search', run: onChooseFolder },
      canCopy && '-',
      canCopy && { label: '创建工作副本', checked: plan.copy, run: () => change({ copy: !plan.copy }) },
    ] })
  }
  return <div className="seg workplace" ref={groupRef} role="group" aria-label="工作目录">
    <i className="seg-lens" ref={lensRef} aria-hidden="true" />
    <button type="button" aria-pressed={!folder} disabled={disabled} title="临时工作区" onClick={() => change({ folder: '', git: false })}>临时沙箱</button>
    <button type="button" aria-pressed={!!folder} aria-haspopup="menu" disabled={disabled} onClick={(event) => projects(event.currentTarget)}>
      <span>{folder ? placeWord(folder) : '选择项目'}</span><GlassIcon name="chev-down" size={13} />
    </button>
  </div>
}
