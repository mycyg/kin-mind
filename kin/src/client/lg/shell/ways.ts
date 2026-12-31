/* What the menus of the dock and the finder offer. Everything in here leads somewhere that works. */
import type { ViewName } from '../store.js'
import type { FinderItem } from '../ui/CommandFinder.js'
import { PAGES } from '../ui/Dock.js'
import type { MenuList } from '../ui/Menu.js'
import { ROOMS, SETTINGS, STATE_WORDS } from './places.js'
import type { TaskPlace } from './places.js'
import type { AlmanacTabId } from '../views/types.js'

export interface Ways {
  readonly page: (view: ViewName) => void
  readonly room: (tab: AlmanacTabId) => void
  readonly task: (id: string) => void
  readonly setting: (section: string) => void
  readonly write: () => void
  readonly speak: () => void
  readonly whisper: () => void
  readonly lookOutside: () => void
  readonly newTask: () => void
  readonly newLetter: () => void
  readonly find: () => void
  readonly refreshSky: () => void
  /** Only while the background work rests. */
  readonly wake?: (() => void) | undefined
  readonly classic: () => void
}

export const isMac = (): boolean => typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform)
const hasKeys = (): boolean => typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches

/** How many tasks a menu can hold before it becomes a list. */
const FEW = 5

export function dockMenu(view: ViewName, ways: Ways, tasks: readonly TaskPlace[]): MenuList {
  switch (view) {
    case 'presence':
      return [
        { label: '写给她', icon: 'presence', run: ways.write },
        { label: '说出来', icon: 'speak', run: ways.speak },
        { label: '看看外面', icon: 'outside', run: ways.lookOutside },
        '-',
        { label: '全局搜索', icon: 'search', end: hasKeys() ? (isMac() ? '⌘K' : 'Ctrl K') : undefined, run: ways.find },
      ]
    case 'almanac':
      return [...ROOMS.map(({ id, label }) => ({ label, run: () => ways.room(id) })), '-', { label: '写时光信', icon: 'letter', run: ways.newLetter }]
    case 'studio':
      return [
        ...tasks.filter((task) => task.state !== 'away').slice(0, FEW).map(({ id, label, state }) => ({ label, lead: () => mark(state), run: () => ways.task(id) })),
        '-',
        { label: '新任务', icon: 'plus', run: ways.newTask },
      ]
    case 'settings':
      return SETTINGS.flatMap(({ id, label, group }, index) => [...(SETTINGS[index - 1]?.group === group ? [] : [{ group }]), { label, run: () => ways.setting(id) }])
  }
}

function mark(state: TaskPlace['state']): HTMLElement {
  const dot = document.createElement('i')
  dot.className = 'menu-state'
  dot.dataset.s = state
  return dot
}

const PAGE_WORDS: Readonly<Record<ViewName, string>> = {
  presence: '首页 现在 cike home',
  almanac: '日历 rilice almanac',
  studio: '任务 帮手 gongzuoshi studio',
  settings: '选项 偏好 shezhi settings',
}

export function finderItems(ways: Ways, tasks: readonly TaskPlace[], waiting: number): FinderItem[] {
  const keys = hasKeys() ? (isMac() ? '⌥' : 'Alt ') : null
  return [
    ...PAGES.map(({ id, label }, index): FinderItem => ({
      id: 'page/' + id,
      group: '去哪里',
      label,
      icon: id,
      keywords: PAGE_WORDS[id],
      end: id === 'studio' && waiting > 0 ? `${waiting} 项待审批` : keys === null ? undefined : keys + (index + 1),
      run: () => ways.page(id),
    })),
    { id: 'do/write', group: '做什么', label: '写给她', icon: 'presence', keywords: '说话 聊天 对话 talk chat', run: ways.write },
    { id: 'do/speak', group: '做什么', label: '说出来', icon: 'speak', keywords: '语音 voice yuyin', run: ways.speak },
    { id: 'do/whisper', group: '做什么', label: '说悄悄话', icon: 'mist', keywords: '不留痕 qiaoqiaohua', run: ways.whisper },
    { id: 'do/task', group: '做什么', label: '新任务', icon: 'plus', keywords: '工作室 帮手 xinrenwu', run: ways.newTask },
    { id: 'do/letter', group: '做什么', label: '写时光信', icon: 'letter', keywords: '以后 封存 时光信 xiexin', run: ways.newLetter },
    { id: 'do/outside', group: '做什么', label: '看看外面', icon: 'outside', keywords: '景 窗外 waimian', run: ways.lookOutside },
    ...(ways.wake ? [{ id: 'do/wake', group: '做什么', label: '恢复运行', icon: 'sun' as const, keywords: '歇着 恢复 jiaoxing', run: ways.wake }] : []),
    { id: 'do/sky', group: '做什么', label: '刷新天气', icon: 'refresh', keywords: '刷新 天气 tianqi', only: 1, run: ways.refreshSky },
    { id: 'do/classic', group: '做什么', label: '切换为经典版', icon: 'undo', keywords: '旧版 classic jingdian', only: 1, run: ways.classic },
    ...tasks.map(({ id, label, state }): FinderItem => ({ id: 'task/' + id, group: '工作室任务', label, hint: STATE_WORDS[state], state, only: 1, run: () => ways.task(id) })),
    ...ROOMS.map(({ id, label, also }): FinderItem => ({ id: 'room/' + id, group: '日历册里', label, icon: 'almanac', keywords: also, only: 1, run: () => ways.room(id) })),
    ...SETTINGS.map(({ id, label, also, group }): FinderItem => ({ id: 'setting/' + id, group: '设置里', label, hint: group, icon: 'settings', keywords: also, only: 1, run: () => ways.setting(id) })),
  ]
}
