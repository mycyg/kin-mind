/** Append the previous step's mood notes once; never rewrite the model's existing prefix. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type {} from './preset.js'
import type { SensitiveRefStore } from './sensitive-refs.js'

export interface PrivateNote {
  id: string; at: string; text: string; evidence_ids?: string[]; source_ids?: string[]; rests_on?: string[]
}

export function noteSources(note: PrivateNote) {
  return [...new Set([...(note.source_ids ?? []), ...(note.rests_on ?? []), ...(note.evidence_ids ?? [])])]
}

export function noteText(note: PrivateNote, store?: SensitiveRefStore) {
  const deps = noteSources(note)
  return store && deps.length ? store.put(note.text, deps, 'note', {
    sensitiveSourceIds: deps.filter(id => store.isSensitive([id])),
  }) : note.text
}
export const toolNoteId = (stepId: string, call: string) => `${stepId}:tool:${call}`

export async function replyNoteContext(
  session: Session,
  read: (id: string) => Promise<{ notes: PrivateNote[] }>,
  knownStepNote?: (stepId: string) => boolean | undefined,
  store?: SensitiveRefStore,
) {
  const seen = new Set<string>()
  const toolIds: string[] = []
  let start = -1
  let turn = 0, step = 0
  // Scan backwards from the tail to the latest step/start: O(1) on long sessions.
  // Any noteIds acknowledging that step's notes must appear after its step/start in the append-only log.
  for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (!event) continue
    if (event.type === 'user/message' && event.data.source.kind === 'kin-context') {
      for (const id of event.data.source.noteIds ?? []) seen.add(id)
    } else if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call' && block.name === 'kin_note') {
          toolIds.push(`${event.data.turn}:${event.data.step}:${block.id}`)
        }
      }
    } else if (event.type === 'step/start') {
      start = seq
      turn = event.data.turn
      step = event.data.step
      break
    }
  }
  if (start < 0) return undefined
  const stepId = `note:${session.id}:${turn}:${step}`
  const ids = new Set<string>()
  // Stay fail-closed on cold/restarted sessions (undefined) or when a note was written (true);
  // skip the Core IPC only when this live process positively observed an empty private_note for this step.
  if (knownStepNote?.(stepId) !== false) ids.add(stepId)
  const prefix = `${turn}:${step}:`
  for (let i = toolIds.length - 1; i >= 0; i--) {
    if (toolIds[i]!.startsWith(prefix)) ids.add(toolNoteId(stepId, toolIds[i]!.slice(prefix.length)))
  }
  const missing = [...ids].filter(id => !seen.has(id))
  if (!missing.length) return undefined
  // Exact ids bound startup work to one preceding step, even in a very old session.
  // A failed read propagates before the new step starts, so pending notes cannot be skipped.
  const notes = (await Promise.all(missing.map(read))).flatMap(answer => answer.notes)
  if (!notes.length) return undefined
  const rests = new Set(notes.flatMap(noteSources))
  const text = '刚才心里记的（自己的心绪）：\n'
    + notes.map(note => `[${note.at}] ${noteText(note, store)}`).join('\n')
  return createUserMessage({ content: [{ type: 'text', text }], source: {
    kind: 'kin-context', form: 'snapshot', sections: [{ name: 'private-notes', text }], noteIds: notes.map(note => note.id),
    ...(rests.size ? { rests: [...rests] } : {}),
  } })
}
