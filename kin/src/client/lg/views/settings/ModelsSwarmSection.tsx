/* Which models speak and work, and who helps. */
import type { SectionProps } from './kit.js'
import { Helpers } from './work/Helpers.js'
import { Models } from './work/Models.js'

export function ModelsSwarmSection({ part, ...props }: SectionProps & { part: 'models' | 'swarm' }) {
  return part === 'models' ? <Models {...props}/> : <Helpers {...props}/>
}
