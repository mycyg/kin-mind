/* What can be done with a page, on the shelf and in the reader. */
import type { RefObject } from 'react'
import { apiErrorStatus, archiveDesires, creationFileUrl, deleteMeme, outingFileUrl, revokeTrait } from '../../lg-fetch.js'
import type { CreationArtifact, TraitItem } from '../../lg-fetch.js'
import { pushToast } from '../../../store.js'
import type { MenuList } from '../../../ui/Menu.js'
import { known, sayDate, sayDay, sayError, WORDS } from '../../../words.js'
import type { Zone } from '../../../words.js'
import type { Later } from './later.js'
import type { Place } from './place.js'
import type { Kind, Page } from './shelf.js'

/** What every page may need from the room it lies in. */
export interface Desk {
  readonly pane: RefObject<HTMLElement | null>
  readonly place: Place
  readonly zone: Zone
  readonly now: number
  readonly later: Later
  readonly again: (kinds: readonly Kind[]) => Promise<void>
  /** Puts the page away and says this to her. */
  readonly talk: (text: string) => void
  readonly settings: () => void
  /** Folds the open page back into its place. */
  readonly fold: () => void
  /** The trait somebody is about to take back, while its page asks what is wrong with it. */
  readonly doubted: string
  readonly doubt: (id: string) => void
  /** Goes to that day of the almanac, where the room can do it. */
  readonly toDay?: ((day: string) => void) | undefined
}

export const urlOf = (file: CreationArtifact, folder: string | undefined): string => (folder ? outingFileUrl(file.path, folder) : creationFileUrl(file.path))

/** What one says to begin with. */
export function talkAbout(page: Page, zone: Zone): string {
  switch (page.paper) {
    case 'made': return `讲讲「${page.title}」是怎么做出来的吧。`
    case 'wander': return `想听你多说说「${page.title}」。`
    case 'wish': return `你想要的「${page.title}」，说来听听。`
    case 'find': case 'note': return `你记着的这句「${page.title}」，多说一点。`
    case 'sticker': return `这张「${page.title}」，你一般什么时候用？`
    case 'diary': return `我看了你写的「${page.title}」。`
    case 'letter': return `我拆开了${sayDate(page.letter.created_at, zone)}写的那封信。`
    case 'dream': return `你${page.when}梦见「${page.title.replace(/^我?又?梦[见到]了?/, '')}」，后来呢？`
    case 'trait': return `你说自己「${page.title}」，是怎么想到的？`
    case 'guess': return `你猜「${page.title}」，为什么这么猜？`
    case 'self': return '说说你眼里的自己吧。'
    case 'sheet': return '最近你最喜欢用哪张表情？'
  }
}

export function letGo(trait: TraitItem, desk: Desk, reason = ''): void {
  desk.later.do(trait.id, '收回了这一句', async () => {
    try {
      await revokeTrait({ id: trait.id, revision: trait.revision, text: trait.text, reason })
    } catch (error) {
      if (apiErrorStatus(error) !== 409) throw error
      await desk.again(['traits'])
      throw new Error('这一句她刚刚改过，看一眼再说')
    }
    await desk.again(['traits'])
  })
}

/** Everything but talking about it, which has a key of its own in the reader. open: it lies open, and may ask before it acts. */
export function menuOf(page: Page, desk: Desk, open = false): MenuList {
  const { fold } = desk
  const day = page.day
  const goThere = desk.toDay !== undefined && day !== undefined && { label: `去${sayDay(day, desk.now, desk.zone)}`, icon: 'earlier' as const, run: () => { fold(); desk.toDay?.(day) } }
  switch (page.paper) {
    case 'made':
    case 'wander': {
      const first = page.files[0]
      return [first && { label: '在新窗口打开', icon: 'link', run: () => void window.open(urlOf(first, page.folder), '_blank', 'noopener') }, goThere]
    }
    case 'wish':
      return ['-', { label: '放下', icon: 'leaf', danger: true, run: () => {
        fold()
        desk.later.do(page.id, '放下了这个心愿', async () => {
          const { state } = await archiveDesires({ id: page.id })
          if (state === 'deferred') pushToast(known('deferred', WORDS.wishMove) ?? '')
          await desk.again(['outing'])
        })
      } }]
    case 'sticker':
      return ['-', { label: '删除', icon: 'trash', danger: true, run: () => {
        fold()
        desk.later.do(page.id, `「${page.title}」已删除`, async () => {
          await deleteMeme(page.id)
          await desk.again(['memes'])
        })
      } }]
    case 'trait':
      return ['-', { label: '不像她', icon: 'undo', danger: true, run: () => { if (open) desk.doubt(page.id); else letGo(page.trait, desk) } }]
    default:
      return [goThere]
  }
}

/** Says what went wrong, where nothing else on the page can. */
export const complain = (error: unknown, doing: 'read' | 'save' | 'send' | 'act' = 'act'): void => {
  const message = sayError(error, doing)
  if (message) pushToast({ message, tone: 'warn' })
}
