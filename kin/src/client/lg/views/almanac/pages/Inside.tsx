/* What stands on an open page, and the two keys below it. */
import { useState } from 'react'
import { RichText } from '../../../../RichText.js'
import { GlassButton, GlassIcon, Input } from '../../../ui/Controls.js'
import { More, tidyMenu } from '../../../ui/Menu.js'
import { sayAgo } from '../../../words.js'
import { letGo, menuOf, talkAbout } from './acts.js'
import type { Desk } from './acts.js'
import { DiaryPage } from './Diary.js'
import { Files } from './Files.js'
import { LetterPage } from './Letters.js'
import { Phrases } from '../../../ui/Phrases.js'
import { DreamSky, WanderScene } from './pictures.js'
import type { Shape } from './reader-body.js'
import { linksIn } from './shelf.js'
import type { Page, PageOf } from './shelf.js'
import { StickerPage } from './Stickers.js'

/** A line of about thirty-two characters, and room around it. A diary has a margin besides. */
const PAGE = 732
const RULED = 788
const STRIP = 520

export function shapeOf(page: Page): Shape {
  switch (page.paper) {
    case 'wish': return { width: STRIP, height: 680, drawn: true }
    case 'letter': return page.letter.state === 'opened' ? { width: PAGE, height: 760, drawn: false } : { width: STRIP, height: 680, drawn: true }
    case 'sticker': return { width: STRIP, height: 720, drawn: true }
    case 'dream': case 'wander': return { width: PAGE, height: 760, drawn: true }
    case 'diary': return { width: RULED, height: 760, drawn: false }
    default: return { width: PAGE, height: 760, drawn: false }
  }
}

export function Inside({ page, desk, replies }: { readonly page: Page; readonly desk: Desk; readonly replies: boolean }) {
  switch (page.paper) {
    case 'made':
      return <>
        <h2 className="reader-title"><Phrases text={page.title} /></h2>
        {page.text && <div className="reader-line"><RichText text={page.text} /></div>}
        <Files files={page.files} folder={page.folder} title={page.title} />
      </>
    case 'wander':
      return <>
        <div className="reader-cover"><WanderScene id={page.id} at={page.at} place={desk.place} wide /></div>
        <h2 className="reader-title"><Phrases text={page.title} /></h2>
        {page.text && <div className="reader-text"><RichText text={page.text} /></div>}
        <Links text={page.text} />
        <Files files={page.files} folder={page.folder} title={page.title} />
        {page.folder && <InFolder folder={page.folder} />}
      </>
    case 'dream':
      return <>
        <div className="reader-cover"><DreamSky id={page.id} at={page.at} text={page.text} place={desk.place} wide /></div>
        <div className="reader-text"><RichText text={page.text} /></div>
      </>
    case 'find':
      return <div className="reader-text reader-said"><RichText text={page.text} /></div>
    case 'note':
      return <><i className="said-mark" aria-hidden="true">“</i><div className="reader-text reader-said"><RichText text={page.text} /></div></>
    case 'wish':
      return <div className="reader-strip"><i className="thread-hole" aria-hidden="true" /><h2><Phrases text={page.title} /></h2>{page.when && <small>{page.when}</small>}</div>
    case 'diary':
      return <DiaryPage page={page} desk={desk} open={replies} />
    case 'letter':
      return <LetterPage page={page} desk={desk} />
    case 'sticker':
      return <StickerPage page={page} desk={desk} />
    case 'trait':
      return <TraitPage page={page} desk={desk} />
    case 'guess':
      return <p className="reader-sentence"><Phrases text={page.title} /></p>
    case 'sheet': case 'self':
      return null
  }
}

/** Where she has been, once more by name, so that one need not look for it in the story. */
function Links({ text }: { readonly text: string }) {
  const links = linksIn(text)
  if (links.length === 0) return null
  return (
    <nav className="reader-links" aria-label="她看过的地方">
      {links.map(({ url, name }) => <a key={url} href={url} target="_blank" rel="noopener noreferrer"><GlassIcon name="link" size={15} />{name}</a>)}
    </nav>
  )
}

/** A thing she mentions but did not lay beside it can still be asked for by its name. */
function InFolder({ folder }: { readonly folder: string }) {
  const [name, setName] = useState('')
  const [asked, setAsked] = useState('')
  const wanted = name.trim()
  return <>
    <form className="reader-reply" onSubmit={(event) => { event.preventDefault(); setAsked(wanted) }}>
      <Input label="她带回来的文件" placeholder="还想看哪份，写它的名字" value={name} onChange={setName} enterKeyHint="go" />
      <GlassButton type="submit" disabled={!wanted}>看看</GlassButton>
    </form>
    {asked && <Files key={asked} files={[{ path: asked, name: asked, bytes: 0 }]} folder={folder} title={asked} />}
  </>
}

function TraitPage({ page, desk }: { readonly page: PageOf<'trait'>; readonly desk: Desk }) {
  const { trait } = page
  const [reason, setReason] = useState('')
  const since = sayAgo(trait.updated_at, desk.now, desk.zone)
  return <>
    <p className="reader-sentence"><Phrases text={trait.text} /></p>
    {(trait.reason || since) && <p className="reader-line">{trait.reason || `${since}她又想过一遍`}</p>}
    {desk.doubted === page.id && (
      <form className="reader-reply" onSubmit={(event) => { event.preventDefault(); desk.fold(); letGo(trait, desk, reason.trim()) }}>
        <Input label="哪里不像" placeholder="哪里不像，不写也行" value={reason} onChange={setReason} enterKeyHint="done" autoFocus />
        <GlassButton type="submit">收回</GlassButton>
      </form>
    )}
  </>
}

export function Foot({ page, desk }: { readonly page: Page; readonly desk: Desk }) {
  const sealed = page.paper === 'letter' && page.letter.state !== 'opened'
  const more = tidyMenu(menuOf(page, desk, true))
  if (sealed && more.length === 0) return null
  return <>
    {!sealed && <GlassButton icon="chats" onClick={() => desk.talk(talkAbout(page, desk.zone))}>和她聊聊</GlassButton>}
    {more.length > 0 && <More label="这一页还能做什么" title={page.title} items={more} />}
  </>
}
