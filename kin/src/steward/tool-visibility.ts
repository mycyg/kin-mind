import type { Agent } from '@deepseek-ai/dsh-agent'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

export {
  EXPERIMENTAL_TERMINAL_TOOLS,
  EXPERIMENTAL_WORKTREE_TOOLS,
  EXPERIMENTAL_BLOCKED_TOOLS,
  EXPERIMENTAL_BLOCKED_PROMPT_SECTIONS,
  isExperimentalBlockedTool,
  filterVisibleTools,
} from '../dsh/tool-visibility.js'

// RC2 restrict() only masks inherited entries. A local plugin may register later.
export function filterToolRoot(tools: Agent['ctx']['tools'], admits: (name: string) => boolean, onError?: (error: unknown) => void) {
  if (typeof tools.setRoot !== 'function') return
  const root = new NativeToolRegistry()
  try {
    return tools.setRoot({
      register: root.register.bind(root),
      include: root.include.bind(root),
      get: (name, scope) => admits(name) ? root.get(name, scope) : undefined,
      getAll: scope => root.getAll(scope).filter(tool => admits(tool.name)),
    })
  } catch (error) {
    onError?.(error)
    return undefined
  }
}
