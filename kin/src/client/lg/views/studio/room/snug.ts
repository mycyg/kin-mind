/* One's own words, when they take several lines, are as wide as the longest of them and not as wide as they could have been. */
const BESIDE = '.tile, pre, table, ul, ol, blockquote, img, video, .kin-rt-code-block'

/** Reads all of them at once and then writes all of them, so that the page is laid out twice and not twice for each. */
export function snug(story: HTMLElement): void {
  const bubbles = [...story.querySelectorAll<HTMLElement>('.msg > .said')].filter((bubble) => !bubble.querySelector(BESIDE))
  for (const bubble of bubbles) if (bubble.style.width) bubble.style.width = ''
  const wanted = bubbles.map((bubble) => {
    const range = document.createRange()
    if (bubble.offsetHeight < 56) return 0
    range.selectNodeContents(bubble)
    const { left } = bubble.getBoundingClientRect(), { paddingRight } = getComputedStyle(bubble)
    const right = Math.max(...[...range.getClientRects()].map((line) => line.right))
    const width = Math.ceil(right - left + Number.parseFloat(paddingRight)) + 1
    return width < bubble.offsetWidth - 3 ? width : 0
  })
  bubbles.forEach((bubble, index) => { if (wanted[index]) bubble.style.width = `${wanted[index]}px` })
}
