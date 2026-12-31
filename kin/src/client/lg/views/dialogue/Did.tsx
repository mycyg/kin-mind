/* What she did in between: one quiet line, and a short list for those who want to know. */
import { Fold } from '../../ui/Quiet.js'
import { summarizeToolSteps } from '../../words/tools.js'
import type { Did as DidRow } from './turns.js'

/** What she looked up may hold a reference in place of something private; it is put back before it is said. */
function filled(raw: string, resolve: (text: string) => string): unknown {
  try {
    const args: unknown = JSON.parse(raw)
    if (typeof args !== 'object' || args === null) return {}
    return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, typeof value === 'string' ? resolve(value) : value]))
  } catch {
    return {}
  }
}

export function Did({ row, resolve }: { readonly row: DidRow; readonly resolve: (text: string) => string }) {
  const { headline, items } = summarizeToolSteps(row.acts.map(call => ({
    ...call, arguments: filled(call.arguments, resolve),
    resultText: call.resultText == null ? undefined : resolve(call.resultText),
  })))
  if (!headline) return null
  return (
    <div className="deeds" data-key={row.key}>
      <Fold label={headline}><ul>{items.map((step, i) => (
        <li key={row.acts[i]!.key}>{step.summary}{step.durationMs != null && ' · ' + step.durationMs + ' ms'}
          {step.detail && step.detail !== '{}' && <p>{step.detail}</p>}
        </li>
      ))}</ul></Fold>
    </div>
  )
}
