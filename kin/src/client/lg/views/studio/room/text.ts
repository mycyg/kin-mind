/* What a task may say. Private passages arrive as references and are only put back while they are on the screen. */
import { useMemo } from 'react'
import { apiErrorMessage, apiErrorStatus, useSensitiveRefs } from '../../lg-fetch.js'
import type { LgWork } from '../../lg-fetch.js'

export const withdrawn = '（内容已撤回）'
const REFERENCES = /@kin-ref:[\w-]*/g

export const identity = (item: LgWork) => ({ id: item.id, expectedGeneration: item.generation ?? 1 })
/** While they answer apart nothing of it may be seen, not even how far each of them is. */
export const concealed = (item: LgWork) => !!item.blind || item.label === withdrawn
export const clean = (text = '') => text.replace(REFERENCES, '（私密的内容）')

export const failure = (error: unknown) => apiErrorStatus(error) === 409 ? '刚刚有变动，看一眼再试' : clean(apiErrorMessage(error))

export function useText(values: (string | undefined)[]) {
  const { resolve } = useSensitiveRefs(values)
  return (text = '') => clean(resolve(text))
}

/** Keeps the original references in the draft and shows a word for them in the field. */
export function draftField(raw: string, edit: (text: string, caret: number) => void) {
  const refs = raw.match(REFERENCES)
  let index = 0
  return {
    autoComplete: 'off',
    value: refs ? raw.replace(REFERENCES, () => `〔私密的内容 ${++index}〕`) : raw,
    onChange({ currentTarget }: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) {
      const { value, selectionStart } = currentTarget
      edit(refs ? value.replace(/〔私密的内容 (\d+)〕/g, (label, n) => refs[Number(n) - 1] ?? label) : value, selectionStart ?? value.length)
    },
  }
}

const hasReference = (value: unknown) => JSON.stringify(value)?.includes('@kin-ref:') ?? false

function putBack<T>(value: T, resolve: (text: string) => string): T {
  if (typeof value === 'string') return clean(resolve(value)) as T
  if (Array.isArray(value)) return value.map((entry) => putBack(entry, resolve)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, putBack(entry, resolve)])) as T
  return value
}

const HOLD = '\u2060'
const UNIT = '欧元|美元|日元|人民币|块钱|小时|分钟|公里|厘米|毫米|公斤|周岁|[元块天周月年次个张条件份页位度岁克升米]'
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/
const hold = (text: string) => text
  .replace(new RegExp(`(\\d) ?(${UNIT})`, 'g'), (whole: string, digit: string, unit: string) => digit + (whole.includes(' ') ? '\u00a0' : HOLD) + [...unit].join(HOLD))
  .replace(/([\u3400-\u9fff])([\u3400-\u9fff])([\u3400-\u9fff])([\u3400-\u9fff])(?=[。！？）」”]*$)/gm, `$1${HOLD}$2${HOLD}$3${HOLD}$4`)
/** A number stays with what it counts, and the last words of a paragraph hold together, so that no line is left with one or two of them. Code is left alone. */
export const keepTogether = (text: string) => text.split(CODE).map((part, index) => index % 2 ? part : hold(part)).join('')
/** The same without what holds it together: that is nothing one wants to paste somewhere. */
export const letGo = (text: string) => text.replaceAll(HOLD, '').replaceAll('\u00a0', ' ')

/** Anything the backend sent, with its private passages in place. What has none comes back as the same object. */
export function useSpoken<T>(value: T): T {
  const secret = useMemo(() => hasReference(value) ? JSON.stringify(value) : undefined, [value])
  const { resolve } = useSensitiveRefs([secret])
  return useMemo(() => secret === undefined ? value : putBack(value, resolve), [value, secret, resolve])
}

/** A task as it may be shown: its name in full, and nothing else as long as the answers are sealed. */
export function asShown(item: LgWork): LgWork {
  const named = { ...item, label: item.labelRef ?? item.label, result: item.resultRef ?? item.result }
  if (!item.blind) return named
  return { ...named, progress: undefined, result: undefined, gateReason: undefined, failureReason: undefined, doing: undefined, activeRuns: undefined, crew: undefined }
}
