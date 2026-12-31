/* Kin 人设 and 作息: who she is, and how her days go. */
import { draftStore, stageDraft, useStore } from '../../store.js'
import { Area } from '../../ui/Controls.js'
import { getSettings, invalidateApi, saveFeatures, savePersona, type Feature } from '../lg-fetch.js'
import { Rhythm } from './home/Rhythm.js'
import { Traits } from './home/Traits.js'
import { draftValue, More, settle, Toggle, useRead, type SectionProps } from './kit.js'

const TEXT_KEY = 'persona.text'
const readSettings = () => getSettings()

/** What belongs to her every day, by the names one would use. A hint only where the name alone could mislead. */
const HABITS: readonly { readonly id: Feature; readonly label: string; readonly hint?: string; readonly deep?: boolean }[] = [
  { id: 'dreams', label: '梦境' },
  { id: 'diary_replies', label: '允许在日记下留言' },
  { id: 'sealed_entries', label: '时光信' },
  { id: 'anniversaries', label: '纪念日提醒' },
  { id: 'window_notes', label: '对话后生成便签' },
  { id: 'person_impressions', label: '人物印象卡' },
  { id: 'recall_admission', label: '记忆相关性重排', deep: true },
]
/** What a page may show differently once a habit has changed. */
const TOUCHED = ['settings', 'dreams', 'letters', 'diary', 'impressions', 'world/summary']

// Several habits that are kept together are written down together.
let pending: { readonly patch: Partial<Record<Feature, boolean>>; readonly done: Promise<void> } | undefined
function writeHabits(change: Partial<Record<Feature, boolean>>, reload: () => Promise<void>): Promise<void> {
  if (!pending) {
    const patch: Partial<Record<Feature, boolean>> = {}
    const done = Promise.resolve().then(async () => {
      pending = undefined
      await saveFeatures(patch)
      for (const path of TOUCHED) invalidateApi('api/kin/' + path)
      await reload()
    })
    pending = { patch, done }
  }
  Object.assign(pending.patch, change)
  return pending.done
}

function Persona({ depth }: SectionProps) {
  const settings = useRead(readSettings)
  const drafts = useStore(draftStore, (state) => state)
  const { data } = settings
  if (!data) return settings.notice
  const habit = ({ id, label, hint }: (typeof HABITS)[number]) => {
    const kept = data.features[id] ?? id === 'person_impressions'
    const key = 'persona.' + id
    const now = draftValue(drafts, key, kept)
    return (
      <Toggle
        key={id}
        id={id}
        label={label}
        hint={hint}
        value={now}
        dirty={now !== kept}
        change={(on) => stageDraft({ key, label, before: kept, after: on, onCommit: () => settle(key, on, () => writeHabits({ [id]: on }, settings.reload)) })}
      />
    )
  }
  const text = draftValue(drafts, TEXT_KEY, data.persona)
  return (
    <>
      <div className="paper-of" data-id={TEXT_KEY}>
        <Area
          className="paper"
          label="Kin 人设"
          placeholder="描述 Kin 的性格、背景与说话风格"
          rows={6}
          value={text}
          onChange={(value) =>
            stageDraft({
              key: TEXT_KEY, label: 'Kin 人设', before: data.persona, after: value,
              say: () => undefined,
              onCommit: () => settle(TEXT_KEY, value, async () => {
                await savePersona(value)
                invalidateApi('api/kin/settings')
                await settings.reload()
              }),
            })
          }
        />
      </div>
      <Traits />
      <div className="set-part">
        <h3 className="micro">功能开关</h3>
        {HABITS.filter(({ deep }) => !deep).map(habit)}
        <More depth={depth}>{HABITS.filter(({ deep }) => deep).map(habit)}</More>
      </div>
    </>
  )
}


export function IdentitySection({ part, ...props }: SectionProps & { readonly part: 'persona' | 'rhythm' }) {
  return part === 'persona' ? <Persona {...props} /> : <Rhythm {...props} />
}
