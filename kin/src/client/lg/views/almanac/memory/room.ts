/* Where one is on this page, what is being looked for, and what has been done here. It outlives a look at another page. */
import { createStore, pushToast } from '../../../store.js'
import { sayError } from '../../../words.js'
import type { MainMemoryEvent, RecalledMemory, WeChatArchiveEvent, WeChatEventsQuery } from '../../lg-fetch.js'
import { createOverlay } from './overlay.js'

export type Place = 'kept' | 'wechat' | 'elsewhere'
export type EventFilter = NonNullable<WeChatEventsQuery['status']>

interface Room {
  readonly place: Place
  /** What stands in the field. */
  readonly words: string
  /** What is being looked for: the words once one has stopped writing. */
  readonly asked: string
  readonly filter: EventFilter
}

export const roomStore = createStore<Room>({ place: 'kept', words: '', asked: '', filter: 'all' })

export const memories = createOverlay<RecalledMemory>((memory) => memory.id, (memory) => Number(memory.revision) || 0)
export const stories = createOverlay<MainMemoryEvent>((story) => story.id, (story) => story.revision)
export const events = createOverlay<WeChatArchiveEvent>((event) => event.event_id, (event) => event.revision)

/** Something did not work: what happened and what to do about it. */
export function sorry(error: unknown, doing: 'save' | 'act' | 'read' = 'save'): void {
  const message = sayError(error, doing)
  if (message) pushToast({ message, tone: 'warn' })
}
