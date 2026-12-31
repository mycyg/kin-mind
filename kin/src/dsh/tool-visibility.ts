export const EXPERIMENTAL_TERMINAL_TOOLS = [
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'user_terminal_list', 'user_terminal_read',
] as const
export const EXPERIMENTAL_WORKTREE_TOOLS = ['enter_worktree', 'exit_worktree'] as const
export const EXPERIMENTAL_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  ...EXPERIMENTAL_TERMINAL_TOOLS, ...EXPERIMENTAL_WORKTREE_TOOLS,
])
export const EXPERIMENTAL_BLOCKED_PROMPT_SECTIONS: ReadonlySet<string> = new Set(['tool:pty', 'tool:pty-panel'])

export function isExperimentalBlockedTool(name: string): boolean {
  return EXPERIMENTAL_BLOCKED_TOOLS.has(name)
}

export function filterVisibleTools<T extends { name: string }>(
  tools: readonly T[], blocked: ReadonlySet<string> = EXPERIMENTAL_BLOCKED_TOOLS,
): T[] {
  return tools.filter(tool => !blocked.has(tool.name))
}
