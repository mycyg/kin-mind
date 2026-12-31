import { GlassIcon } from '../../ui/Controls.js'
import type { SkyNews } from './sky.js'

export interface SkySignProps {
  readonly news: SkyNews | undefined
  /** 停在 18:30, '' when everything follows the real sky. */
  readonly held: string
  readonly onOpen: (from: HTMLElement) => void
  readonly onRelease: () => void
}

/** The small sign in the corner. It is there for a warning, or because something is held fast, and then one press lets go. */
export function SkySign({ news, held, onOpen, onRelease }: SkySignProps) {
  const says = news?.text ?? held
  if (!says) return null
  return (
    <div className="kept-sign glass" data-tone={news?.tone}>
      <button type="button" className="kept-words" aria-haspopup="dialog" aria-label={says} onClick={(event) => onOpen(event.currentTarget.parentElement ?? event.currentTarget)}>
        <GlassIcon name={news ? 'warn' : 'pin'} size={16} />
        <span>{says}</span>
      </button>
      {news ? null : (
        <button type="button" className="kept-let-go" onClick={onRelease}>
          恢复实时
        </button>
      )}
    </div>
  )
}
