/* What is said on 微信: whether she may look, where, and what she keeps of it. */
import { useCallback, useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, Stepper } from '../../../ui/Controls.js'
import { More as Dots } from '../../../ui/Menu.js'
import { Note } from '../../../ui/Quiet.js'
import { archiveSays, beside, howMany, human, syncSays } from '../../../words.js'
import {
  eventizeWeChatArchive, getPeople, getWeChatArchiveConfig, getWeChatArchiveStatus, getWeChatConversations, invalidateApi, purgeWeChatArchive,
  reloadWeChatArchive, saveWeChatArchiveConfig, syncWeChatArchive, type LgWeChatArchiveStatus, type WeChatConfigData, type WeChatConfigPatch,
} from '../../lg-fetch.js'
import { draftValue, More, Row, Toggle, useRead, type SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Reading, Running, Spot, Turning, useQuestion } from '../work/parts.js'
import { put, useDrafts, useGathered } from '../work/tray.js'
import { Chats } from './Chats.js'
import { Kept } from './Kept.js'
import { Source } from './Source.js'

export type ArchiveConfig = WeChatConfigData['config']
/** Lays one line of what is set about 微信 on the save bar. */
export type PutConfig = <K extends keyof ArchiveConfig>(field: K, label: string, after: ArchiveConfig[K], say?: (value: ArchiveConfig[K]) => string) => void

/** 两个会话写入记忆，四个按需查询。 */
function reachOf({ stats }: LgWeChatArchiveStatus): string {
  const { conversations_memory: heart, conversations_query: asked } = stats
  const parts = [heart > 0 && `${howMany(heart, '个会话')}写入记忆`, asked > 0 && (heart > 0 ? `${howMany(asked, '个')}按需查询` : `${howMany(asked, '个会话')}按需查询`)].filter(Boolean)
  return parts.length ? parts.join('，') : '暂无授权会话'
}

export function Archive({ depth, paneRef }: SectionProps) {
  const config = useRead(getWeChatArchiveConfig)
  const status = useRead(getWeChatArchiveStatus, 30_000)
  const chats = useRead(getWeChatConversations)
  const people = useRead(getPeople)
  const drafts = useDrafts()
  const { doing, run } = useDoing()
  const [told, tell] = useState('')
  const [round, turn] = useState(0)
  const [ask, question] = useQuestion(paneRef)
  const latest = useRef(config.data)
  latest.current = config.data

  const again = useCallback(() => {
    invalidateApi('api/kin/wechat-archive/')
    turn((n) => n + 1)
    return Promise.all([status.reload(), chats.reload()])
  }, [status.reload, chats.reload])
  const keep = useGathered<WeChatConfigPatch>(async (patches) => {
    config.accept(await saveWeChatArchiveConfig(Object.assign({}, ...patches)))
    await again()
  })
  const set: PutConfig = (field, label, after, say) => {
    const before = config.data!.config[field]
    put({
      key: `wechat-archive.${field}`, label, before, after, say,
      commit: (value) => {
        if (latest.current) config.accept({ config: { ...latest.current.config, [field]: value } })
        return keep({ [field]: value } as WeChatConfigPatch)
      },
    })
  }
  const value = <K extends keyof ArchiveConfig>(field: K): ArchiveConfig[K] => draftValue(drafts, `wechat-archive.${field}`, config.data!.config[field])

  const look = () => run('look', async () => { tell(syncSays((await syncWeChatArchive()).report)); await again() })
  const sort = () => run('sort', async () => { const { report } = await eventizeWeChatArchive(true); tell(report.eventize_skipped ? '暂无待整理事件' : syncSays(report)); await again() })
  const reopen = () => run('reopen', async () => { config.accept(await reloadWeChatArchive()); await again(); pushToast('已重新连接') })

  const now = status.data?.status
  const busy = doing === 'look' || !!now?.syncing
  return <>
    <Reading read={config} lines={4}>{() => <>
      <Spot id="archive">
        <Toggle id="wechat-archive.enabled" label="启用微信归档" value={value('enabled')} change={(on) => set('enabled', '微信归档', on, (yes) => yes ? '启用' : '停用')}/>
        {now && value('enabled') && <div className="ctl">
          <div className="ctl-text"><span>{busy ? '同步中' : now.last_error ? '上次同步失败' : archiveSays(now)}</span>
            {doing === 'sort' || busy ? <Running text={doing === 'sort' ? '正在整理事件' : '正在同步消息'}/> : <Turning text={told || (now.last_error && human(now.last_error)) || reachOf(now)} live={!!told}/>}</div>
          <div className="ctl-in">
            <GlassButton busy={busy} disabled={!now.ready} onClick={() => void look()}>立即同步</GlassButton>
            <Dots label="微信归档" items={[{ label: '整理事件', run: () => void sort() }, { label: '重新连接', run: () => void reopen() }]}/>
          </div>
        </div>}
        {(now?.warnings ?? []).map((warning) => human(warning)).filter(Boolean).map((warning) => <Note key={warning} tone="warn">{warning}</Note>)}
        <Source config={config.data!.config} value={value} set={set} keep={keep} paneRef={paneRef} ready={!!now?.ready}/>
      </Spot>
      <Chats chats={chats} people={people.data?.people ?? []} again={again} paneRef={paneRef}/>
      <Kept round={round} again={again} paneRef={paneRef}/>
      <More depth={depth}>
        <Spot id="interval" title="同步频率">
          {MINUTES.map(([field, label, min, max, step]) => <Row key={field} id={`wechat-archive.${field}`} label={label}>
            <Stepper label={label} min={min} max={max} step={step} unit={field === 'backfillDays' ? '天' : '分钟'} value={value(field)} onChange={(n) => set(field, label, n, (many) => `${many} ${field === 'backfillDays' ? '天' : '分钟'}`)}/>
          </Row>)}
          <Toggle id="wechat-archive.eventizeEnabled" label="自动整理事件" value={value('eventizeEnabled')} change={(on) => set('eventizeEnabled', '自动整理事件', on)}/>
        </Spot>
        <Spot id="media" title="多媒体解析">
          {MEDIA.map(([field, label, hint]) => <Toggle key={field} label={label} hint={hint} value={value('multimodal')[field]} change={(on) => set('multimodal', '多媒体解析', { ...value('multimodal'), [field]: on }, () => '已修改')}/>)}
          {value('multimodal').imageVision && <Row label="每日识图上限"><Stepper label="每日识图上限" min={0} max={200} step={5} unit="张" value={value('multimodal').imageDailyLimit}
            onChange={(imageDailyLimit) => set('multimodal', '多媒体解析', { ...value('multimodal'), imageDailyLimit }, () => '已修改')}/></Row>}
        </Spot>
      </More>
      <More depth={depth} expert>
        <Row id="purge" label="清空全部归档" hint="仅清除 Kin 归档数据，不影响微信原始聊天记录。">
          <GlassButton danger busy={doing === 'purge'} onClick={(event) => ask({
            anchor: event.currentTarget, act: '清空全部归档', text: lossOf(now), run: () => void run('purge', async () => { await purgeWeChatArchive({ all: true }); await again(); pushToast('归档已清空') }),
          })}>清空全部归档</GlassButton>
        </Row>
      </More>
    </>}</Reading>
    {question}
  </>
}

const MINUTES = [['pollMinutes', '同步间隔', 2, 60, 1], ['eventizeMinutes', '事件整理间隔', 10, 240, 5], ['backfillDays', '首次回溯天数', 1, 365, 1]] as const
const MEDIA = [['voiceAsr', '语音转写', '发送到云端识别'], ['imageVision', '图片识别', '调用视觉模型解析'], ['fileExcerpt', '提取文件摘要', undefined]] as const

/** What goes, by name and number. */
function lossOf(status: LgWeChatArchiveStatus | undefined): string {
  const { messages_indexed: lines = 0, events_total: events = 0 } = status?.stats ?? {}
  const what = [lines > 0 && `${lines.toLocaleString('zh-CN')} 条消息`, events > 0 && beside('已整理的', howMany(events, '个事件'))].filter(Boolean).join('和')
  return what ? `将永久清除微信归档中的${what}，此操作无法撤销。` : '将清空全部微信归档，此操作无法撤销。'
}
