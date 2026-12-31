/* Where they came to the same thought is worth seeing once. A room that has such a place opens there the first time, and afterwards at the newest. */
const PLACE = 'kin.studio.woven'
const MOST = 60
/** Where less than this can be seen of the story, one would only meet the line above it. */
const ENOUGH = 240

function kept(): string[] {
  try {
    const found: unknown = JSON.parse(localStorage.getItem(PLACE) ?? '[]')
    return Array.isArray(found) ? found.map(String) : []
  } catch { return [] }
}
const seen = new Set(kept())

function haveSeen(key: string): void {
  if (seen.has(key)) return
  seen.add(key)
  try { localStorage.setItem(PLACE, JSON.stringify([...seen].slice(-MOST))) } catch { /* then it is shown once more another day */ }
}

/** Air below the last line. */
const FOOT = 24
/** Answers that can be opened, where at the end of the story their beginning would be out of sight, and with it the key that opens them. */
export function whereTheyWait(story: HTMLElement): HTMLElement | null {
  const last = [...story.querySelectorAll<HTMLElement>('.apart')].at(-1)
  if (!last?.querySelector('.answers[data-round="ready"]')) return null
  return story.getBoundingClientRect().bottom - last.getBoundingClientRect().top + FOOT > (story.parentElement?.clientHeight ?? 0) ? last : null
}

/** The last such place in a story, the first time one comes to it. */
export function whereTheyMeet(story: HTMLElement): HTMLElement | null {
  const place = [...story.querySelectorAll<HTMLElement>('.apart')].filter((part) => part.querySelector('.loom')).at(-1), key = place?.dataset.key
  if (!place || !key || seen.has(key) || (story.parentElement?.clientHeight ?? 0) < ENOUGH) return null
  haveSeen(key)
  return place
}
