/* The bar under her words: the one place where the work of the studio shows here, and only while there is some. */
import { useSensitiveRefs } from '../../../api.js'
import type { Work, WorkSummary } from '../../../api.js'
import { WaveFill } from '../../art/index.js'
import { measureOf, needsYou, taskName, taskSays, taskLasts } from '../../words.js'
import type { PlaceClock } from './clock.js'

/** What is being done or waits for a word from you, what waits first. */
export function openTasks(summary: WorkSummary | undefined): Work[] {
  const first = summary?.summary?.priorityWorkId
  const rank = (work: Work): number => (needsYou(work) ? (work.id === first ? 0 : 1) : 2)
  return (summary?.work ?? []).filter((work) => !work.archivedAt && (work.state === 'running' || needsYou(work))).sort((a, b) => rank(a) - rank(b))
}

/** Words that may hold a private reference, with the reference opened. */
export function useOpened(tasks: readonly Work[]): Work[] {
  const { resolve } = useSensitiveRefs(tasks.flatMap((task) => [task.labelRef, task.label, task.progress]))
  return tasks.map((task) => ({ ...task, label: resolve(task.labelRef || task.label), progress: task.progress && resolve(task.progress) }))
}

export function WorkBar({ task, clock: { now, tz }, onOpen }: { readonly task: Work | undefined; readonly clock: PlaceClock; readonly onOpen: (id: string) => void }) {
  // without work the place shows, but nothing else moves up into it
  if (!task) return <div className="wave-bar wave-gone" aria-hidden="true" />
  const waits = needsYou(task)
  const part = waits ? null : measureOf(task)
  return (
    <button type="button" className="wave-bar glass" data-lg-card="bar" data-lg-dens="0.45" data-lg-blur="2.4" data-waits={waits ? '' : undefined} onClick={() => onOpen(task.id)}>
      <WaveFill value={part === null ? null : part * 100} state={waits ? 'waiting' : 'busy'} />
      <span className="wave-label">
        <b>{taskName(task)}</b>
        <small>{taskSays(task)}</small>
      </span>
      {part === null ? (
        <span className="wave-time">{taskLasts(task, now, { tz })}</span>
      ) : (
        <span className="wave-pct numeral">
          {Math.round(part * 100)}
          <sup>%</sup>
        </span>
      )}
    </button>
  )
}
