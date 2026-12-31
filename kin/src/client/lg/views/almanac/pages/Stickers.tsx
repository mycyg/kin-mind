/* A sticker, with its words and marks that can be changed where they stand, and a new one that still needs a word. */
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { memeImageUrl, updateMeme, uploadMeme } from '../../lg-fetch.js'
import type { MemeItem } from '../../lg-fetch.js'
import { pushToast } from '../../../store.js'
import { Area, GlassButton, GlassIcon, Input } from '../../../ui/Controls.js'
import { sayError } from '../../../words.js'
import type { Desk } from './acts.js'
import type { PageOf } from './shelf.js'

const wordsIn = (text: string): string[] => text.split(/[,，、\s]+/).filter(Boolean)
const same = (a: readonly string[], b: readonly string[]): boolean => a.join() === b.join()

function Tags({ tags, onChange }: { readonly tags: readonly string[]; readonly onChange: (tags: string[]) => void }) {
  const [text, setText] = useState('')
  const add = (): void => {
    const more = wordsIn(text)
    setText('')
    if (more.length > 0) onChange([...new Set([...tags, ...more])])
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && text.trim()) {
      event.preventDefault()
      add()
    } else if (event.key === 'Backspace' && !text) onChange(tags.slice(0, -1))
  }
  return (
    <div className="sticker-tags" role="group" aria-label="标签">
      {tags.map((tag) => (
        <button key={tag} type="button" className="sticker-tag" aria-label={`去掉「${tag}」`} onClick={() => onChange(tags.filter((other) => other !== tag))}>
          {tag}<GlassIcon name="close" size={12} />
        </button>
      ))}
      <input className="sticker-more" aria-label="加一个标签" placeholder={tags.length > 0 ? '再加一个' : '加个标签，好找'} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} onBlur={add} />
    </div>
  )
}

export function StickerPage({ page, desk }: { readonly page: PageOf<'sticker'>; readonly desk: Desk }) {
  const { sticker } = page
  const [words, setWords] = useState(sticker.description)
  const [tags, setTags] = useState<readonly string[]>(sticker.tags ?? [])
  const [trouble, setTrouble] = useState('')
  const kept = useRef({ description: sticker.description, tags: sticker.tags ?? [] as readonly string[] })

  /** Leaving the field is enough; what was there before is one press away. */
  const keep = async (description: string, next: readonly string[], back = true): Promise<void> => {
    const before = kept.current
    if (!description.trim()) return setWords(before.description)
    if (description.trim() === before.description && same(next, before.tags)) return
    kept.current = { description: description.trim(), tags: next }
    setTrouble('')
    try {
      await updateMeme({ id: sticker.id, description: description.trim(), tags: [...next] })
      await desk.again(['memes'])
      if (back) {
        pushToast({
          id: `sticker-${sticker.id}`, message: '已保存',
          action: { label: '撤销', run: () => { setWords(before.description); setTags(before.tags); void keep(before.description, before.tags, false) } },
        })
      }
    } catch (error) {
      kept.current = before
      setTrouble(sayError(error, 'save'))
    }
  }
  return <>
    <img className="sticker-large" src={memeImageUrl(sticker.url)} alt={sticker.description} />
    <Area
      className="sticker-words" label="这张是什么意思" rows={1} value={words} data-escape={words === kept.current.description ? undefined : 'own'}
      onChange={setWords} onBlur={() => void keep(words, tags)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() }
        if (event.key === 'Escape' && words !== kept.current.description) { event.preventDefault(); event.stopPropagation(); setWords(kept.current.description) }
      }}
    />
    <Tags tags={tags} onChange={(next) => { setTags(next); void keep(words, next) }} />
    {trouble ? <button type="button" className="again" onClick={() => void keep(words, tags)}><GlassIcon name="refresh" size={15} />{trouble}</button> : page.when && <p className="reader-line">{page.when === '常用' ? '她常用这张' : '她还没用过这张'}</p>}
  </>
}

export const PICTURES = 'image/png,image/jpeg,image/webp,image/gif'
export const pictureIn = (files: FileList | null | undefined): File | undefined => [...(files ?? [])].find((file) => PICTURES.split(',').includes(file.type))

function dataUrlOf(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('这张图打不开，换一张试试'))
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(file)
  })
}

export function NewSticker({ file, desk, onKept }: { readonly file: File; readonly desk: Desk; readonly onKept: (item: MemeItem) => void }) {
  const [url, setUrl] = useState('')
  const [words, setWords] = useState('')
  const [tags, setTags] = useState<readonly string[]>([])
  const [busy, setBusy] = useState(false)
  const [trouble, setTrouble] = useState('')
  const field = useRef<HTMLFormElement | null>(null)
  useEffect(() => {
    const made = URL.createObjectURL(file)
    setUrl(made)
    const timer = setTimeout(() => field.current?.querySelector('input')?.focus({ preventScroll: true }), 320)
    return () => {
      clearTimeout(timer)
      URL.revokeObjectURL(made)
    }
  }, [file])
  const keep = async (): Promise<void> => {
    if (!words.trim() || busy) return
    setBusy(true)
    setTrouble('')
    try {
      const { item, existed } = await uploadMeme({ dataUrl: await dataUrlOf(file), description: words.trim(), tags: [...tags], filename: file.name })
      await desk.again(['memes'])
      if (existed) pushToast('这张她早就有了')
      onKept(item)
    } catch (error) {
      setTrouble(sayError(error, 'save'))
      setBusy(false)
    }
  }
  return <>
    {url && <img className="sticker-large" src={url} alt="新的表情" />}
    <form ref={field} className="sticker-new" onSubmit={(event) => { event.preventDefault(); void keep() }}>
      <Input label="这张是什么意思" placeholder="这张是什么意思" value={words} onChange={setWords} enterKeyHint="done" />
      <Tags tags={tags} onChange={setTags} />
      <GlassButton tone="solid" type="submit" busy={busy} disabled={!words.trim()}>保存表情</GlassButton>
      {trouble && <p className="reader-trouble" role="alert">{trouble}</p>}
    </form>
  </>
}
