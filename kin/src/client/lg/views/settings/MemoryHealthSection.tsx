/* How she is, and what one can do for her. */
import { Health } from './health/Health.js'
import type { SectionProps } from './kit.js'

export function MemoryHealthSection(props: SectionProps) {
  return <Health {...props}/>
}
