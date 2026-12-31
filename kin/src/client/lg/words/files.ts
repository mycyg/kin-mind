export type FileKind = 'patch' | 'doc' | 'sheet' | 'data' | 'image' | 'page' | 'slides' | 'code' | 'audio' | 'video' | 'archive' | 'log' | 'file'

const ENDINGS: Readonly<Record<FileKind, string>> = {
  patch: 'patch diff', doc: 'md markdown txt rtf doc docx pages pdf epub', sheet: 'csv tsv xls xlsx numbers', data: 'json jsonl yaml yml toml xml sqlite sqlite3 db parquet',
  image: 'png jpg jpeg webp gif svg heic avif bmp tiff', page: 'html htm', slides: 'ppt pptx key',
  code: 'py ts tsx js jsx mjs cjs css sh zsh rs go java kt swift cpp hpp rb php sql ipynb', audio: 'mp3 wav m4a aac ogg opus flac',
  video: 'mp4 mov webm mkv avi', archive: 'zip tar gz tgz 7z rar', log: 'log', file: '',
}
const KINDS: ReadonlyMap<string, FileKind> = new Map(
  (Object.entries(ENDINGS) as [FileKind, string][]).flatMap(([kind, endings]) => endings.split(' ').filter(Boolean).map((ending) => [ending, kind] as const)),
)

const NAMES: Readonly<Record<FileKind, readonly [word: string, inASentence: string]>> = {
  patch: ['补丁', '这个补丁'], doc: ['文档', '这份文档'], sheet: ['表格', '这张表'], data: ['数据', '这份数据'], image: ['图片', '这张图'], page: ['网页', '这个网页'],
  slides: ['幻灯片', '这份幻灯片'], code: ['代码', '这段代码'], audio: ['录音', '这段录音'], video: ['视频', '这段视频'], archive: ['压缩包', '这个压缩包'],
  log: ['记录', '这份记录'], file: ['文件', '这个文件'],
}

const ENDING = `\\.(?:${[...KINDS.keys()].join('|')})(?![\\p{L}\\p{N}_-])`
/** A file's name in the middle of a sentence: Latin anywhere, Chinese only where nothing runs into it. */
export const FILE_NAME = new RegExp(`(?:(?<=^|[\\s「『《“"'(（])[\\p{Script=Han}\\p{N}_-]+|[A-Za-z0-9_@+-][\\w@+.-]*)${ENDING}`, 'giu')

/** patch, doc, sheet, data, image, page …: which picture stands for it. */
export function fileKind(name: string | null | undefined): FileKind {
  return KINDS.get(/\.([a-z0-9]+)$/i.exec(name?.trim() ?? '')?.[1]?.toLowerCase() ?? '') ?? 'file'
}

/** 补丁, 文档, 数据, 图片, 网页 …: the title of a file; its name is the small print. */
export function fileWord(name: string | null | undefined): string {
  return NAMES[fileKind(name)][0]
}

/** 这个补丁, 这份文档: a file in the middle of a sentence. */
export function thisFile(name: string | null | undefined): string {
  return NAMES[fileKind(name)][1]
}
