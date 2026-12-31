/* What came out, as things: a patch, a document, a picture. One press shows it where it lies. */
import { useEffect, useRef } from 'react'
import { copyText } from '../../../../RichText.js'
import type { RichTextOptions } from '../../../../RichText.js'
import { pushToast } from '../../../store.js'
import { GlassIcon } from '../../../ui/Controls.js'
import type { IconName } from '../../../ui/Controls.js'
import { More, useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { fileKind, fileWord } from '../../../words.js'
import type { FileKind } from '../../../words.js'
import { workFileUrl } from '../../../../steward/work-helpers.js'
import type { WorkFile } from '../../lg-fetch.js'
import { Preview } from './Preview.js'

const SIGNS: Readonly<Record<FileKind, IconName>> = {
  patch: 'branch', doc: 'diary', sheet: 'hash', data: 'hash', image: 'photo', page: 'outside', slides: 'tall', code: 'branch', audio: 'mic', video: 'play', archive: 'archive', log: 'earlier', file: 'file',
}

interface Props extends RichTextOptions {
  readonly workId: string
  readonly files: readonly WorkFile[]
  /** The path of the one that is unfolded. */
  readonly open: string | undefined
  readonly onOpen: (path: string | undefined) => void
  readonly resolve: (text: string) => string
}

export function Files({ workId, files, open, onOpen, resolve, ...rich }: Props) {
  const list = useRef<HTMLUListElement>(null)
  const texts = useRef(new Map<string, string>())
  const seen = useRef(new Set<string>())
  if (open) seen.current.add(open)

  // Whatever is opened, from here or from the room, comes into sight once it has room.
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => [...list.current?.children ?? []].find(node => (node as HTMLElement).dataset.path === open)?.scrollIntoView({ block: 'nearest', behavior: isReducedMotion() ? 'auto' : 'smooth' }), 320)
    return () => clearTimeout(timer)
  }, [open])

  const deeds = (file: WorkFile): MenuList => {
    const url = workFileUrl(workId, file), text = texts.current.get(file.path)
    return [
      { label: '在新窗口打开', icon: 'outside', run: () => { window.open(url, '_blank', 'noopener,noreferrer') } },
      { label: '下载', icon: 'archive', run: () => { const link = Object.assign(document.createElement('a'), { href: url, download: resolve(file.name) }); link.click() } },
      text !== undefined && { label: '复制文本', icon: 'copy', run: () => { void copyText(resolve(text)).then(ok => pushToast(ok ? '已复制' : { message: '复制失败，请重试', tone: 'bad' })) } },
    ]
  }
  const fileOf = (node: HTMLElement) => files.find(file => file.path === node.dataset.path)
  useHeld(list, '.result-row', node => { const file = fileOf(node); return file ? deeds(file) : [] }, node => fileWord(fileOf(node)?.name))

  return <ul className="results" ref={list}>{files.map(file => {
    const name = resolve(file.name), shown = open === file.path, word = fileWord(file.name)
    return <li key={file.path} className="result-row" data-path={file.path} data-open={shown ? '' : undefined}>
      <div className="result-head">
        <button type="button" className="result" aria-expanded={shown} onClick={() => onOpen(shown ? undefined : file.path)}>
          <span className="result-sign"><GlassIcon name={SIGNS[fileKind(file.name)]} /></span>
          <span><b>{word}</b><small>{name}</small></span>
          <GlassIcon name="chev-right" size={15} />
        </button>
        <More label={word} items={() => deeds(file)} />
      </div>
      <div className="fold" data-open={shown ? '' : undefined}><div>
        {seen.current.has(file.path) && <div className="shown-file">
          <Preview name={name} url={workFileUrl(workId, file)} resolve={resolve} onText={text => texts.current.set(file.path, text)} {...rich} />
        </div>}
      </div></div>
    </li>
  })}</ul>
}
