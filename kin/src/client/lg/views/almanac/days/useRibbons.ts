/* Several days with one name, as the month shows them: those that are kept, the one that is being pulled, and the one that is being named. */
import { useMemo, useState } from 'react'
import { pushToast } from '../../../store.js'
import { beside, itemName, sayRange } from '../../../words.js'
import { daysBetween, type Day } from './dates.js'
import { DRAFT } from './DayLight.js'
import type { Draft } from './Editor.js'
import { kindOf, type Entry } from './entries.js'
import type { Stretch } from './MonthSheet.js'
import type { Deeds } from './useDeeds.js'

export function useRibbons({ entries, draft, onDraft, edit, onDay }: {
  readonly entries: readonly Entry[]
  readonly draft: Draft | null
  readonly onDraft: (change: Partial<Draft>) => void
  readonly edit: Deeds['edit']
  readonly onDay: (day: Day) => void
}) {
  const [pulled, setPulled] = useState<{ readonly key: string; readonly from: Day; readonly last: Day } | null>(null)
  const writing = draft?.kind === 'mark' ? draft : null
  const own = writing?.entry?.key ?? DRAFT

  const stretches = useMemo((): Stretch[] => {
    const drawn = entries.filter((entry) => entry.family === 'span' && !(writing && entry.key === own)).map((entry): Stretch => {
      const held = pulled?.key === entry.key ? pulled : null
      return { key: entry.key, title: itemName(entry.item), from: held?.from ?? entry.day, last: held?.last ?? entry.last, loose: kindOf(entry.item) === 'mark' }
    })
    return writing ? [...drawn, { key: own, title: writing.title, from: writing.day, last: writing.last ?? writing.day, draft: true, loose: true }] : drawn
  }, [entries, pulled, writing, own])

  const stretch = (key: string, from: Day, last: Day, done: boolean): void => {
    if (writing && key === own) {
      onDraft({ day: from, last })
      return
    }
    setPulled({ key, from, last })
    if (!done) return
    const entry = entries.find((one) => one.key === key)
    const same = !entry || (entry.day === from && entry.last === last)
    void (same ? Promise.resolve(false) : edit(entry, { day: from, last })).then((kept) => {
      setPulled(null)
      if (entry && kept) pushToast({ message: beside('改成', sayRange(from, last, undefined, { tz: 'UTC' }), '了'), tone: 'ok', action: { label: '撤销', run: () => void edit({ ...entry, day: from, last }, { day: entry.day, last: entry.last, until: entry.item.until }) } })
    })
  }

  /** While several days are being named, a press on another day moves the nearer end of their ribbon there. */
  const press = (day: Day): void => {
    if (!writing) {
      onDay(day)
      return
    }
    const last = writing.last ?? writing.day
    const start = day < writing.day || (day <= last && daysBetween(writing.day, day) < daysBetween(day, last))
    onDraft(start ? { day } : { last: day })
  }

  return { stretches, stretch, press }
}
