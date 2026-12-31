/* One thing on the shelf, on its own paper. */
import { memo, useState } from 'react'
import type { ReactNode } from 'react'
import { memeImageUrl } from '../../lg-fetch.js'
import { fileKind } from '../../../words.js'
import { urlOf } from './acts.js'
import { Phrases } from '../../../ui/Phrases.js'
import { DreamSky, MadeThing, WanderScene } from './pictures.js'
import type { Place } from './place.js'
import { plain } from './shelf.js'
import type { Page, PageOf } from './shelf.js'

interface LeafProps {
  readonly page: Page
  readonly place: Place
  /** Its place is kept free: it is still on its way there. */
  readonly awaited?: boolean | undefined
  readonly onOpen: (page: Page, leaf: HTMLElement) => void
}

/** The words of the wax: hers bears her letter. */
export const sealOf = (kind: 'letter' | 'diary'): string => (kind === 'letter' ? '✉' : 'K')

/** What a page is called for one who cannot see it: a short one is simply read out. */
function nameOf(page: Page): string {
  if (page.paper === 'sheet') return `${page.stickers.length} 张表情`
  return page.paper === 'find' || page.paper === 'note' ? plain(page.text).slice(0, 120) : page.title
}

export const Leaf = memo(function Leaf({ page, place, awaited = false, onOpen }: LeafProps) {
  return (
    <button
      type="button"
      className="leaf"
      data-key={page.id}
      data-paper={page.paper}
      data-awaited={awaited ? '' : undefined}
      data-opened={page.paper === 'letter' && page.letter.state === 'opened' ? '' : undefined}
      aria-label={[page.when, nameOf(page)].filter(Boolean).join('，')}
      onClick={(event) => onOpen(page, event.currentTarget)}
    >
      <Face page={page} place={place} />
    </button>
  )
})

const Words = ({ page, children }: { readonly page: Page; readonly children?: ReactNode }) => (
  <>
    <small>{page.when}</small>
    <strong><Phrases text={page.title} /></strong>
    {children}
  </>
)
/** `room` is how many letters the leaf holds; what is longer fades in its last line. */
const Lines = ({ text, room = 120 }: { readonly text: string; readonly room?: number }) => (text ? <p data-whole={text.length <= room / 4 ? '' : undefined}>{plain(text).slice(0, room)}</p> : null)

function Face({ page, place }: { readonly page: Page; readonly place: Place }) {
  switch (page.paper) {
    case 'made':
      return <><MadeFace page={page} /><Words page={page}><Lines text={page.text} /></Words></>
    case 'wander':
      return <><WanderScene id={page.id} at={page.at} place={place} /><Words page={page}><Lines text={page.text} /></Words></>
    case 'find':
      return <><small>{page.when}</small><p>{plain(page.text).slice(0, 120)}</p></>
    case 'wish':
      return <><i className="thread-hole" aria-hidden="true" /><strong><Phrases text={page.title} /></strong><small>{page.when}</small></>
    case 'sheet':
      return <>
        <span className="sticker-row" aria-hidden="true">{page.stickers.slice(0, 6).map((sticker) => <img key={sticker.id} src={memeImageUrl(sticker.url)} alt="" loading="lazy" draggable={false} />)}</span>
        <strong>{page.title}</strong>
      </>
    case 'sticker':
      return <><img className="sticker-art" src={memeImageUrl(page.sticker.url)} alt="" loading="lazy" draggable={false} /><strong>{page.title}</strong>{page.when && <small>{page.when}</small>}</>
    case 'diary':
      return <Words page={page}><Lines text={page.entry.text} room={400} /></Words>
    case 'letter':
      return <><span className="flap" aria-hidden="true" /><span className="wax" aria-hidden="true">{page.letter.state === 'opened' ? null : sealOf(page.letter.kind)}</span><Words page={page} /></>
    case 'dream':
      return <><DreamSky id={page.id} at={page.at} text={page.text} place={place} /><Words page={page} /></>
    case 'note':
      return <><i className="said-mark" aria-hidden="true">“</i><p>{plain(page.text).slice(0, 120)}</p><small>{page.when}</small></>
    case 'self':
    case 'trait':
    case 'guess':
      return <><p><Phrases text={page.title} /></p><small>{page.when}</small></>
  }
}

/** A picture is shown as the picture; everything else as the kind of thing it is. */
function MadeFace({ page }: { readonly page: PageOf<'made'> }) {
  const [broken, setBroken] = useState(false)
  const picture = page.files.find((file) => fileKind(file.name) === 'image')
  if (picture && !broken) return <img className="made-picture" src={urlOf(picture, page.folder)} alt="" loading="lazy" draggable={false} onError={() => setBroken(true)} />
  const first = page.files[0]
  return first ? <MadeThing kind={fileKind(first.name)} id={page.id} /> : null
}
