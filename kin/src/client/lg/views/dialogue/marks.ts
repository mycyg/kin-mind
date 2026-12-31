/* What was decided about single sentences here: kept, better not mentioned, forgotten. The log does not say so (see the wiring notes), so this browser remembers it. */
import { api } from '../../../api.js'
import { createStore, pushToast, deferChange, dismissToast } from '../../store.js'
import type { IconName } from '../../ui/icons.js'
import { sayError } from '../../words.js'

interface Marks { readonly kept: readonly string[]; readonly quiet: readonly string[]; readonly gone: readonly string[] }
export type Mark = keyof Marks

const PLACE = 'kin.talk.marks'
/** Older ones have scrolled far out of sight. */
const MOST = 400

function remembered(): Marks {
  const none: Marks = { kept: [], quiet: [], gone: [] }
  try {
    const found = JSON.parse(localStorage.getItem(PLACE) ?? '{}') as Partial<Record<Mark, unknown>>
    const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
    return { kept: ids(found.kept), quiet: ids(found.quiet), gone: ids(found.gone) }
  } catch {
    return none
  }
}

export const marks = createStore<Marks>(remembered())
export function mark(kind: Mark, messageId: string, on: boolean): void {
  const rest = marks.getSnapshot()[kind].filter((id) => id !== messageId)
  marks.setState({ [kind]: on ? [...rest, messageId].slice(-MOST) : rest })
  try {
    localStorage.setItem(PLACE, JSON.stringify(marks.getSnapshot()))
  } catch {
    // a private window: it holds until the page is left
  }
}

/* Taking back */

export interface HeldBack {
  readonly message: string
  readonly icon?: IconName | undefined
  readonly route: string
  readonly body: { readonly action: string } & Readonly<Record<string, unknown>>
  /** The page shows it as done already; this puts it back. */
  readonly undo: () => void
  readonly done?: ((answer: unknown) => void) | undefined
}

export function holdBack(deed: HeldBack): void {
  const change = deferChange(() => {
    dismissToast(change.requestId)
    void settle()
  })
  let sending = false
  const settle = async (): Promise<void> => {
    if (sending) return
    sending = true
    try {
      const answer = await api<{ ok?: boolean; deleted?: boolean }>(deed.route, deed.body)
      if (deed.body.action === 'delete' ? !answer.deleted : !answer.ok) throw new Error()
      deed.done?.(answer)
    } catch (error) {
      const status = (error as { status?: number }).status
      if (error instanceof TypeError || (status && status >= 500)) {
        sending = false
        pushToast({ message: '还没确认这次改动', tone: 'warn', action: { label: '再试', run: () => void settle() } })
        return
      }
      deed.undo()
      pushToast({ message: sayError(error, 'act'), tone: 'warn' })
    }
  }
  pushToast({
    id: change.requestId, undoUntil: change.undoUntil, message: deed.message, icon: deed.icon,
    action: { label: '撤销', run: () => { if (change.cancel()) deed.undo() } },
  })
}

/** Does it now, and says how to take it back. */
export async function doWithWayBack({ message, icon, run, back, undo }: { readonly message: string; readonly icon?: IconName; readonly run: () => Promise<unknown>; readonly back: () => Promise<unknown>; readonly undo: () => void }): Promise<void> {
  const wrong = (error: unknown): void => { pushToast({ message: sayError(error, 'act'), tone: 'warn' }) }
  try {
    await run()
    pushToast({ message, icon, action: { label: '撤销', run: () => { undo(); back().catch(wrong) } } })
  } catch (error) {
    undo()
    wrong(error)
  }
}
