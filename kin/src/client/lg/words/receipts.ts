import { human } from './guard.js'
import { beside, howMany, inARow } from './names.js'
import { known, WORDS } from './tables.js'

/** 连接正常, 连接正常，延迟较高, 连接失败，需重新扫码: what trying a connection or a model found. */
export function testSays(result: {
  ok?: boolean; ms?: number; state?: string; socketState?: string; error?: string; reason?: string; detail?: string
} | null | undefined): string {
  if (!result) return ''
  if (result.ok) return (result.ms ?? 0) >= 10_000 ? '连接正常，延迟较高' : '连接正常'
  const why = [result.state, result.socketState].map((state) => state === 'failed' ? '' : known(state, WORDS.channel)).find(Boolean)
    || [result.error, result.reason, result.detail].map((text) => human(text)).find(Boolean)
  return why ? `连接失败，${why}` : '连接失败，请检查配置'
}

const together = (parts: readonly (string | false | 0)[]) => parts.filter(Boolean).join('，')

/** 已整理，合并 1 条，淡化 2 条: after going through her traits. */
export function tidySays(result: { state?: string; merged?: number; faded_stale?: number; faded_merged?: number } | null | undefined): string {
  if (result?.state !== 'complete') return known(result?.state, WORDS.traitTidy) ?? ''
  const merged = result.merged ?? 0, faded = (result.faded_stale ?? 0) + (result.faded_merged ?? 0)
  return merged || faded ? together(['已整理', merged && `合并 ${merged} 条`, faded && `淡化 ${faded} 条`]) : '已检查，暂无需要调整的内容'
}

type Listed = readonly unknown[]
/** 归档 3 条，合并 2 条: what the night did with her memories, or 将…… for what it would do. */
export function nightSays(result: { archived?: number; synthesized?: number; archive_total?: number; synthesis_total?: number; archive_proposed?: Listed; synthesis_proposed?: Listed } | null | undefined): string {
  if (!result) return ''
  const done = result.archived !== undefined
  const away = result.archived ?? result.archive_total ?? result.archive_proposed?.length ?? 0, joined = result.synthesized ?? result.synthesis_total ?? result.synthesis_proposed?.length ?? 0
  if (!away && !joined) return done ? '整理完成，暂无需要归档的记忆' : '暂无需要整理的记忆'
  return (done ? '' : '预计') + together([away && `归档 ${away} 条`, joined && `合并 ${joined} 条`])
}

/** 新增 12 条消息，整理出 1 个新事件: after looking into the chats once more. */
export function syncSays(report: {
  messages_added?: number; eventize_skipped?: boolean; events_created?: number; events_updated?: number; events_merged?: number; events_closed?: number
} | null | undefined): string {
  if (!report) return ''
  const { messages_added: said = 0, events_created: found = 0, events_updated: more = 0, events_closed: over = 0 } = report
  return together([
    said && `新增 ${said} 条消息`, found && `新建 ${found} 个事件`, more && `更新 ${more} 个事件`, over && `结束 ${over} 个事件`,
  ]) || '已是最新，暂无新增内容'
}

/** Alex 和 Maya 已更新, 还有待整理内容，请继续: after going through what she knows of people. */
export function refreshSays(
  result: { refreshed?: readonly string[]; failed?: readonly string[]; hasMore?: boolean; ok?: boolean } | null | undefined,
  people: readonly { personId: string; name?: string }[] = [],
): string {
  if (!result) return ''
  const named = (ids: readonly string[] = []) => {
    const names = ids.map((id) => people.find((person) => person.personId === id)?.name?.trim() ?? '').filter(Boolean)
    return names.length && names.length <= 3 ? inARow(names) : ids.length ? `${ids.length} 位联系人` : ''
  }
  const missed = named(result.failed)
  if (missed || result.ok === false) return beside(missed || '本次', '整理失败，请重试')
  if (result.hasMore) return '还有未整理完的内容，请继续'
  const done = named(result.refreshed)
  return done ? beside(done, '已更新') : '均已是最新'
}
