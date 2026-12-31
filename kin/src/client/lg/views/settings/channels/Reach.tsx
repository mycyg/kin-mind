/* The places where one can talk to her: how each is, and the way in and out. */
import { useEffect, useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import type { MenuList } from '../../../ui/Menu.js'
import { QrModal } from '../../../ui/QrModal.js'
import { human, known, msOf, paceWord, sayWhen, testSays, WORDS } from '../../../words.js'
import {
  getElsewhere, getChannels, hasWeChatAddresses, loginWeChat, removeChannel, testChannel,
  type ChannelId, type ChannelsData, type ChannelStatus, type ElsewhereTurn,
} from '../../lg-fetch.js'
import { useRead, type SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Thing, useLast, useQuestion, type Tone } from '../work/parts.js'
import { Overheard } from './Overheard.js'
import { FeishuTalk, type FeishuCall } from './FeishuTalk.js'

const TONES: Readonly<Record<ChannelStatus['state'], Tone>> = { connected: 'ok', connecting: 'live', 'login-required': 'warn', stopped: 'off', failed: 'bad' }
const LOST: Readonly<Record<ChannelId, string>> = {
  wechat: '重新连接需扫码，聊天记录将保留。',
  feishu: '重新连接需填写 App Secret，聊天记录将保留。',
}

/** The name people find her under there. A number is not one. */
const handleOf = (data: ChannelsData, id: ChannelId): string => {
  const handle = id === 'wechat' ? data.wechat?.userId ?? '' : ''
  return handle.startsWith('@') ? handle : ''
}
const lastWord = (turns: readonly ElsewhereTurn[] | undefined, id: ChannelId): string => {
  const [last] = (turns ?? []).filter((turn) => turn.channel === id).map((turn) => turn.at).sort((a, b) => (msOf(b) ?? 0) - (msOf(a) ?? 0))
  const when = sayWhen(last)
  return when && `${when} 有消息`
}

export function Reach({ data, accept, paneRef }: Pick<SectionProps, 'paneRef'> & { data: ChannelsData; accept: (next: ChannelsData) => void }) {
  const { data: elsewhere } = useRead(getElsewhere)
  const { doing, run } = useDoing()
  const [told, tell] = useState<Partial<Record<ChannelId, string>>>({})
  const [heard, hear] = useState<{ readonly id: ChannelId; readonly from: HTMLElement } | null>(null)
  const about = useLast(heard)
  const [feishu, setFeishu] = useState<FeishuCall | null>(null)
  const [code, setCode] = useState<{ readonly from: HTMLElement } | null>(null)
  const scanned = useLast(code)
  const [ask, question] = useQuestion(paneRef)

  const wechat = data.wechat?.status
  const scan = async (from: HTMLElement) => {
    await run('code', async () => {
      const { wechat } = await getChannels()
      if (!hasWeChatAddresses(wechat)) {
        pushToast({ message: '请先在专家设置中填写微信接口地址', tone: 'warn' })
        return
      }
      setCode({ from })
      accept(await loginWeChat())
    })
  }
  // it was scanned: the code goes back to where it came from
  const waited = useRef(false)
  useEffect(() => {
    if (!code) { waited.current = false; return }
    if (wechat?.state !== 'connected') { waited.current = true; return }
    if (!waited.current) return
    setCode(null)
    pushToast({ message: '微信已连接', tone: 'ok' })
  }, [code, wechat?.state])

  const attempt = (id: ChannelId) => run(id, async () => {
    const result = await testChannel(id)
    const success = result.id === 'feishu' ? '凭据验证通过' : '接口可用'
    tell((all) => ({ ...all, [id]: result.ok ? `${success}，${paceWord(result.ms)}` : testSays(result) }))
  })
  const cut = (id: ChannelId) => run(id, async () => {
    accept(await removeChannel(id))
    tell((all) => ({ ...all, [id]: undefined }))
    pushToast(`${WORDS.transport[id]} 已断开`)
  })
  const menuOf = (id: ChannelId): MenuList => [
    { label: '测试连接', run: () => void attempt(id) },
    { label: '查看聊天记录', run: (from) => hear({ id, from }) },
    id === 'wechat' ? { label: '重新扫码', run: (from) => void scan(from) } : { label: '更换密钥', run: (from) => setFeishu({ step: 'secret', from }) },
    '-',
    { label: '断开连接', danger: true, run: (anchor) => ask({ anchor, text: LOST[id], act: '断开连接', run: () => void cut(id) }) },
  ]

  const place = (id: ChannelId, icon: 'plane' | 'hash') => {
    const name = WORDS.transport[id], status = data[id]?.status
    if (!status) return <Thing key={id} id={id} icon={icon} name={name} note="未连接"
      end={<GlassButton busy={doing === id} onClick={(event) => id === 'wechat' ? void scan(event.currentTarget) : setFeishu({ step: 'app', from: event.currentTarget })}>连接</GlassButton>}/>
    const usual = lastWord(elsewhere?.turns, id) || handleOf(data, id)
    return <Thing key={id} id={id} icon={icon} name={name} note={told[id] ?? (human(status.reason) || usual)} told={!!told[id]} state={known(status.state, WORDS.channel)} tone={TONES[status.state]}
      end={<>
        {status.state === 'login-required' && id === 'wechat' && <GlassButton onClick={(event) => void scan(event.currentTarget)}>扫码</GlassButton>}
        {status.state === 'failed' && <GlassButton busy={doing === id} onClick={() => void attempt(id)}>测试连接</GlassButton>}
      </>} menu={() => menuOf(id)}/>
  }

  return <>
    {place('wechat', 'plane')}
    {place('feishu', 'hash')}
    {question}
    <QrModal paneRef={paneRef} sourceEl={scanned?.from.closest<HTMLElement>('.bridge') ?? null} open={code !== null} text={wechat?.qr ?? ''} busy={doing === 'code'} title="使用微信扫码"
      status={wechat?.state === 'connecting' ? '已扫码，连接中' : undefined} onClose={() => setCode(null)} onRefresh={() => void scan(code?.from ?? document.body)}/>
    <FeishuTalk paneRef={paneRef} call={feishu} known={data.feishu} accept={accept} onClose={() => setFeishu(null)}/>
    {about && <Overheard paneRef={paneRef} open={heard !== null} place={about.id} from={about.from} turns={elsewhere?.turns} handle={handleOf(data, about.id)} onClose={() => hear(null)}/>}
  </>
}
