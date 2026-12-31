import { Clauses, isLongTitle } from '../../ui/Phrases.js'

/** The heading of an opened card. One with a longer clause is set smaller where the pane is narrow. */
export function Title({ text }: { readonly text: string }) {
  return (
    <p className="pres-title" role="heading" aria-level={2} data-long={isLongTitle(text) ? '' : undefined}>
      <Clauses text={text} />
    </p>
  )
}
