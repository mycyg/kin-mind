import { useId } from 'react'

const BODY = 'M244 159 253.5 159.1 262.2 159.6 270.3 160.4 278.5 161.5 286.4 163 294.4 165 301.9 167.2 309.4 169.8 316.1 172.5 322.7 175.5 329 178.9 335.1 182.5 339.4 185.3 343.7 188.2 361.8 201.6 367.2 205.7 367.4 206 365.8 206.6 364.2 205.6 372.2 212.7 376.1 216.3 380.3 220.4 384.4 224.8 383.2 224.9 380.7 224.6 379.4 224.3 378.2 223.7 381.2 228.4 383.9 232.8 386.4 237.4 388.8 242.1 391 246.9 393.1 251.8 395 256.8 396.6 261.6 400.1 273.3 405 288.2 407.4 296.1 406.8 296.2 404.8 295 403.7 292.3 408.3 312.5 409.5 318.9 410.4 324.6 409.6 324.4 408.5 323.6 406.8 321.9 405.1 319.8 404.4 318.3 404.2 323.4 403.9 328.7 403.4 333.5 402.7 338.5 401.9 343.1 400.8 347.9 399.6 352.3 398.2 356.8 396.9 360.5 395.3 364.3 393.7 367.8 391.8 371.5 389.4 375.9 378.4 394.3 375.1 399.3 371.5 404.2 371.2 403 371 401 372.7 398 365.3 406.8 359.9 412.6 354.2 418.1 347.3 424.1 347.2 423 347.4 421.8 348 419.7 348.6 418 351.7 413.9 340.7 422.2 336.8 425 332.1 428 332 427.3 332.5 425.3 333.1 423.9 333.9 422.8 328.8 424.9 324.2 426.6 319.2 428.4 314.1 430 308.8 431.5 303.4 432.8 297.9 434 292.6 435 286.8 436 281.3 436.7 275.2 437.4 269.4 438 257.2 438.6 244 438.9 233.1 438.7 222.9 438.3 213.2 437.5 203.5 436.3 194.3 434.8 185.3 433 176.7 430.8 168.1 428.2 162.5 426.2 157 424 151.7 421.7 146.5 419.2 141.6 416.5 136.8 413.7 132.2 410.8 127.8 407.7 128.3 408.9 128.6 411.1 128.7 413.2 128.1 412.9 124.1 408.8 120.9 405.2 112.5 394.8 114.6 400 114.8 401.8 114.7 403.8 114.6 404.9 114.2 405.9 111.3 401.8 109 398.2 104.9 391.3 101.1 383.9 96.8 374.2 97.6 377.1 96.5 379.8 96.2 380.3 95.8 380.1 93 371.5 90.9 363.6 86.2 343.4 84.9 335.7 84 327.7 83.7 322.1 83.6 316.6 83.7 310.7 84 302.9 84.4 297.6 84.9 292.4 85.5 287.5 86.3 282.4 85.8 283.1 84.8 284.2 82.4 286 80.1 287.3 79.5 287 81.9 280.2 84.7 273.4 87.1 267.9 92.4 256.9 90.5 259.5 89.1 259.9 87.8 260.1 89.1 257.8 92.9 251.3 100.4 239.1 105.9 229.7 110.6 222.7 114.4 217.5 118.4 212.4 122.6 207.6 127.3 202.6 126.3 202.9 124.5 202.9 122.8 202.7 121.8 202.5 125.3 199.8 130.6 196.2 143.8 188.1 141.9 188.7 140.7 188.1 140.5 187.8 146.2 184.9 166.2 175.1 171.9 172.5 176.7 170.5 181.7 168.6 186.8 166.9 191.9 165.4 197.9 163.9 204 162.5 210.2 161.4 216.6 160.5 223.2 159.8 229.7 159.4 236.5 159.1 244 159Z'
const EYES = 'M136.2 257.3a23.5 25.3 0 1 0 47 0a23.5 25.3 0 1 0 -47 0ZM274.8 242.7a23.5 25.3 0 1 0 47 0a23.5 25.3 0 1 0 -47 0Z'
const GLINTS = 'M143.8 248.6a8.7 7.8 0 1 0 17.5 0a8.7 7.8 0 1 0 -17.5 0ZM282.4 234a8.7 7.8 0 1 0 17.5 0a8.7 7.8 0 1 0 -17.5 0Z'
const BEAK = 'M230.5 264.5C238.7 264.6 247.3 271.9 248.2 278C246.5 283 239.5 296.8 234.3 300.6C228.5 297.9 218.8 285.9 216 281.3C215.7 275.2 222.6 266.3 230.5 264.5Z'
const LETTERS = 'M41 34C37 122 37 212 40 300M160 138C130 164 98 192 42 214M99.5 185.5C118 212 132 244 148 274C157 291 171 299 187 294M262 138C258 190 258 244 262 300M349 138C346 190 346 246 349 300M347 236C349 170 380 136 417 136C461 136 478 168 478 210C478 240 476 270 478 300'

export const KIN_MONO_PATH = BODY + 'M147.7 256.4a20.6 22.2 0 1 0 41.2 0a20.6 22.2 0 1 0 -41.2 0ZM154.7 248.4a7.1 6.2 0 1 0 14.2 0a7.1 6.2 0 1 0 -14.2 0ZM269.1 243.6a20.6 22.2 0 1 0 41.2 0a20.6 22.2 0 1 0 -41.2 0ZM276.1 235.6a7.1 6.2 0 1 0 14.2 0a7.1 6.2 0 1 0 -14.2 0ZM230.3 262.7C237.5 262.8 245 269.2 245.9 274.5C244.3 278.9 238.2 291 233.7 294.3C228.6 292 220 281.5 217.6 277.5C217.3 272.1 223.4 264.3 230.3 262.7Z'
export const KIN_MONO_TRANSFORM = 'translate(256 256) scale(1.38) translate(-244 -299)'

// The favicon is a separate SVG document, so its original gradients stay local to the icon.
export const KIN_FAVICON_DATA_URI = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><title>Kin</title><defs><linearGradient id="g" x1=".2" y1="0" x2=".8" y2="1"><stop offset="0" stop-color="#cfeafd"/><stop offset=".6" stop-color="#7fb7ee"/><stop offset="1" stop-color="#5d8fd6"/></linearGradient><linearGradient id="w" x1=".25" y1=".1" x2=".8" y2="1"><stop offset=".45" stop-color="#fff"/><stop offset="1" stop-color="#c6d2ee"/></linearGradient></defs><rect width="512" height="512" rx="116" fill="url(#g)"/><g transform="translate(256 268) scale(1.40) translate(-244 -299)"><path fill="url(#w)" d="${BODY}"/><g fill="#ff9a96" fill-opacity=".62"><ellipse cx="124.2" cy="306.6" rx="27.5" ry="17.8"/><ellipse cx="343.3" cy="283.6" rx="27.5" ry="17.8"/></g><path fill="#1c2850" d="${EYES}"/><path fill="#fff" d="${GLINTS}"/><path fill="#4c5574" d="${BEAK}"/></g></svg>`,
)

const icons = new WeakMap<HTMLHeadElement, { link: HTMLLinkElement; users: number; hostLinks: HTMLLinkElement[]; original?: HTMLLinkElement }>()

export function installKinFavicon(): () => void {
  if (typeof document === 'undefined' || !document.head?.append || typeof document.createElement !== 'function') return () => {}
  const head = document.head
  let entry = icons.get(head)
  if (!entry) {
    const hostLinks = Array.from(head.querySelectorAll?.<HTMLLinkElement>('link[rel~="icon"]:not([data-kin-favicon])') ?? [])
    for (const host of hostLinks) host.remove?.()
    const existing = head.querySelectorAll?.<HTMLLinkElement>('link[data-kin-favicon]')?.[0]
    const link = existing ?? document.createElement('link')
    entry = { link, hostLinks, users: 0, original: existing?.cloneNode?.(true) as HTMLLinkElement | undefined }
    icons.set(head, entry)
    link.rel = 'icon'
    link.type = 'image/svg+xml'
    link.setAttribute?.('sizes', 'any')
    link.setAttribute?.('data-kin-favicon', '')
    link.href = KIN_FAVICON_DATA_URI
    if (!existing) head.append(link)
  }
  entry.users++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--entry.users) return
    icons.delete(head)
    if (entry.original) entry.link.replaceWith?.(entry.original)
    else entry.link.remove?.()
    for (const host of entry.hostLinks) head.append(host)
  }
}

export function KinBirdMark({ className, size, active }: { className?: string; size?: number; active?: boolean }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 512 512" fillRule="evenodd"
    aria-hidden="true" focusable="false" data-active={active ? '' : undefined}>
    <path fill="currentColor" fillRule="evenodd" transform={KIN_MONO_TRANSFORM} d={KIN_MONO_PATH} />
  </svg>
}

interface WordmarkProps {
  className?: string
  height?: number | string
  label?: string
  decorative?: boolean
}

export function KinWordmark({ className, height, label = 'Kin', decorative = false }: WordmarkProps) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const letterId = 'kw-letters-' + id
  const birdId = 'kw-bird-' + id
  return <span className={className ? 'kin-wordmark ' + className : 'kin-wordmark'} style={height === undefined ? undefined : { height }}>
    <svg className="kin-wordmark-svg" viewBox="0 -16 520 352" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={letterId} gradientUnits="userSpaceOnUse" x1="20" y1="10" x2="120" y2="330">
          <stop offset="0" stopColor="var(--kw-letter-hi)" />
          <stop offset=".32" stopColor="var(--kw-letter-mid)" />
          <stop offset="1" stopColor="var(--kw-letter-lo)" />
        </linearGradient>
        <linearGradient id={birdId} x1=".25" y1=".1" x2=".8" y2="1">
          <stop offset=".45" stopColor="#ffffff" />
          <stop offset="1" stopColor="var(--kw-bird-lo)" />
        </linearGradient>
      </defs>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d={LETTERS} strokeWidth={58.4} stroke="var(--kw-letter-rim)" strokeOpacity={0.46} />
        <path d={LETTERS} strokeWidth={55} stroke={`url(#${letterId})`} />
        <path d={LETTERS} strokeWidth={19} stroke="#ffffff" strokeOpacity={0.18} transform="translate(-4 -5)" />
      </g>
      <ellipse cx="262" cy="122" rx="27" ry="7" fill="#1c2850" fillOpacity={0.24} />
      <g transform="translate(262 122) scale(0.47) translate(-244 -438.9)">
        <path d={BODY} fill={`url(#${birdId})`} stroke="var(--kw-bird-outline)" strokeWidth={5} strokeLinejoin="round" />
        <g fill="#ff9a96" fillOpacity={0.68}>
          <ellipse cx="124.2" cy="306.6" rx="27.5" ry="17.8" />
          <ellipse cx="343.3" cy="283.6" rx="27.5" ry="17.8" />
        </g>
        <path fill="#1c2850" d={EYES} />
        <path fill="#ffffff" d={GLINTS} />
        <path fill="#4c5574" d={BEAK} />
      </g>
    </svg>
    {decorative ? null : <span className="kin-sr">{label}</span>}
  </span>
}
