import { human } from './guard.js'
import { howMany, inARow } from './names.js'
import { known, WORDS } from './tables.js'
import { msOf, sayAgo, sayWhen, type At, type Zone } from './time.js'

interface Health {
  frozen?: { since?: string; until?: string } | null
  problems?: readonly { title?: string }[]
}
/** 运行正常, 有异常需要处理, 已暂停至明天 08:00. */
export function healthSays(health: Health | null | undefined, now?: At, zone?: Zone): string {
  if (!health) return ''
  if (health.frozen) {
    const until = sayWhen(health.frozen.until, now, zone)
    return until ? `已暂停，${until} 恢复` : '已暂停，等待手动恢复'
  }
  const [problem, ...others] = health.problems ?? []
  if (!problem) return '运行正常'
  return others.length ? '有多项异常需要检查' : human(problem.title, now, zone) || '有 1 项异常需要检查'
}

/** 3 分钟前检查过: when it was last looked after, whoever did it. */
export function checkedSays(checked: Readonly<Record<string, string | null | undefined>> | null | undefined, now?: At, zone?: Zone): string {
  const [latest] = Object.values(checked ?? {}).sort((a, b) => (msOf(b, zone) ?? 0) - (msOf(a, zone) ?? 0))
  const ago = sayAgo(latest, now, zone)
  return ago && `${ago}检查过`
}

/** 运行正常, or what went wrong, for one of the last days. */
export function healthDaySays(day: { ok?: boolean; problems?: readonly string[] } | null | undefined): string {
  if (!day) return ''
  return day.ok ? '运行正常' : (day.problems ?? []).map((problem) => human(problem)).filter(Boolean).join('，') || '存在异常'
}

/** 很快, 较快, 较慢, 很慢: how long she takes to answer. Never in seconds. */
export function paceWord(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  return ms < 3_000 ? '很快' : ms < 10_000 ? '较快' : ms < 30_000 ? '较慢' : '很慢'
}

const SPELT: Readonly<Record<string, string>> = { gpt: 'GPT', deepseek: 'DeepSeek', glm: 'GLM', local: '本机' }
const titled = (word: string) => SPELT[word.toLowerCase()] ?? (/^[a-z]/.test(word) ? word[0]!.toUpperCase() + word.slice(1) : word)

/** Claude Opus 4.6, GPT-5.4 Mini, Gemini 2.5 Pro: a model by the name on its box. The catalogue's own name wins. */
export function modelWord(id: string | null | undefined, catalogue?: readonly { models?: readonly { id: string; name?: string }[] }[] | null): string {
  const key = id?.trim() ?? ''
  const given = catalogue?.flatMap((provider) => provider.models ?? []).find((model) => model.id === key)?.name
  if (given || !/^[a-z](?:[\w.:-]|\/(?!\/)){1,59}$/i.test(key)) return given ?? ''
  const words = key.split('/').at(-1)!.replace(/-(?:latest|preview|\d{8})$/, '').split(/[-_\s]+/).filter(Boolean)
  return words.map(titled).join(' ').replace(/(?<=\d) (?=\d+(?: |$))/g, '.').replace(/^GPT (?=\d)/, 'GPT-')
}

/** 均已连接, 飞书 需重新扫码: how the chats are, in few words for the list of settings. Where one of two is well, only the other one is named. */
export function channelsSay(channels: Readonly<Record<string, unknown>> | null | undefined): string {
  const states = (['wechat', 'feishu'] as const).flatMap((id) => {
    const state = (channels?.[id] as { status?: { state?: string } } | null | undefined)?.status?.state
    const word = known(state, WORDS.channel)
    return word && state !== 'stopped' ? [{ name: WORDS.transport[id], word }] : []
  })
  const [first, second] = states
  if (!first) return '未连接'
  if (second?.word === first.word) return `均${first.word}`
  const unwell = states.filter(({ word }) => word !== WORDS.channel.connected)
  return (second && unwell.length === 1 ? unwell : states).map(({ name, word }) => `${name} ${word}`).join('，')
}

/** 18 分钟前同步, 同步中, 未启用: how it is with the old chats she may look into. */
export function archiveSays(
  status: { enabled?: boolean; ready?: boolean; syncing?: boolean; last_sync_at?: string | null } | null | undefined, now?: At, zone?: Zone,
): string {
  if (!status) return ''
  if (!status.enabled) return '未启用'
  if (status.syncing) return '同步中'
  if (!status.ready) return '未就绪'
  const ago = sayAgo(status.last_sync_at, now, zone)
  return ago ? `${ago}同步` : '尚未同步'
}

const NAMELESS = '外接工具'
/** 手机, Notion: a bridge to something outside, by what is on the other side. */
export function bridgeName(id: string | null | undefined): string {
  const key = id?.trim() ?? '', given = known(key, WORDS.bridge)
  if (given || !/^[a-z][a-z\d-]{0,39}$/i.test(key)) return given ?? NAMELESS
  return key.split('-').filter((word) => word && !/^(?:mcp|bridge|server)$/i.test(word)).map(titled).join(' ') || NAMELESS
}
/** 已连接，6 个工具, 未连接, 未启用. */
export function bridgeSays(bridge: { enabled?: boolean; connected?: boolean; toolCount?: number } | null | undefined): string {
  if (!bridge) return ''
  if (!bridge.enabled) return '未启用'
  if (!bridge.connected) return '未连接'
  return bridge.toolCount ? `已连接，${bridge.toolCount} 个工具` : '已连接'
}

/** 今日查询 96 次，当前使用备用源: how much the weather was asked for. */
export function weatherUseSays(usage: { qweatherCalls?: number; openMeteoCalls?: number; fallbackActive?: boolean } | null | undefined): string {
  const asked = (usage?.qweatherCalls ?? 0) + (usage?.openMeteoCalls ?? 0)
  return [asked > 0 && `今日查询 ${asked} 次`, usage?.fallbackActive && '当前使用备用源'].filter(Boolean).join('，')
}
