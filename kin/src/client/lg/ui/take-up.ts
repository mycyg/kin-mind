/** Gives something the keyboard. What was begun in a field goes on behind its last letter, unless the caret has been put somewhere else. */
export function takeUp(node: HTMLElement | null | undefined): void {
  node?.focus({ preventScroll: true })
  // a field for numbers has no caret to ask for
  if (!(node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) || !node.value || node.selectionEnd !== 0) return
  node.setSelectionRange(node.value.length, node.value.length)
  node.scrollTop = node.scrollHeight
}
