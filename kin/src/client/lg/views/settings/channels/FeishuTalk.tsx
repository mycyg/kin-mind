/* Bringing 飞书 in: she asks for one thing at a time. */
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, Input } from '../../../ui/Controls.js'
import { enter, isDomElement } from '../../../ui/motion.js'
import { Note } from '../../../ui/Quiet.js'
import { Unfold } from '../../../ui/Unfold.js'
import { sayError, testSays } from '../../../words.js'
import { saveFeishu, testChannel, type ChannelsData } from '../../lg-fetch.js'
import type { SectionProps } from '../kit.js'
import { useLast, type Option } from '../work/parts.js'

export type FeishuStep = 'app' | 'secret'
const ASKS: Readonly<Record<FeishuStep, { readonly says: string; readonly label: string; readonly next: string }>> = {
  app: { says: '在飞书开放平台的「凭证与基础信息」中获取 App ID。', label: 'App ID', next: '下一步' },
  secret: { says: '保存后不再显示 App Secret。', label: 'App Secret', next: '连接' },
}
const FEISHU_HOME = 'https://open.feishu.cn'
export const HOMES: readonly Option<string>[] = [
  { value: FEISHU_HOME, label: '飞书' }, { value: 'https://open.larksuite.com', label: '国际版 Lark' }, { value: '', label: '自定义域名' },
]

export interface FeishuCall { readonly step: FeishuStep; readonly from: HTMLElement }
interface TalkProps { readonly known: ChannelsData['feishu']; readonly accept: (next: ChannelsData) => void; readonly onClose: () => void }

export function FeishuTalk({ paneRef, call, ...talk }: Pick<SectionProps, 'paneRef'> & TalkProps & { call: FeishuCall | null }) {
  const about = useLast(call)
  return <Unfold kinRef={paneRef} open={call !== null} sourceEl={about?.from.closest<HTMLElement>('.bridge') ?? null} label="配置飞书" width={440} onClose={talk.onClose}>
    {about && <Talk start={about.step} {...talk}/>}
  </Unfold>
}

function Talk({ start, known, accept, onClose }: TalkProps & { start: FeishuStep }) {
  const [step, setStep] = useState<FeishuStep>(start)
  const [domain, setDomain] = useState(known?.domain || FEISHU_HOME)
  const [app, setApp] = useState(known?.appId ?? '')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [trouble, setTrouble] = useState('')
  const part = useRef<HTMLDivElement>(null)
  const turned = useRef(start)
  useLayoutEffect(() => {
    if (turned.current === step || !isDomElement(part.current)) return
    turned.current = step
    enter(part.current, { from: step === 'secret' ? 'right' : 'left', distance: 24, spring: 'menu' })
    part.current.querySelector('input')?.focus({ preventScroll: true })
  }, [step])

  const go = async (event: FormEvent) => {
    event.preventDefault()
    if (step === 'app') {
      if (!/^https?:\/\/\S+$/.test(domain.trim())) return setTrouble('请填写完整的 HTTP 或 HTTPS 地址')
      setTrouble('')
      return setStep('secret')
    }
    setBusy(true)
    setTrouble('')
    try {
      accept(await saveFeishu({ appId: app.trim(), domain, replyInThread: known?.replyInThread ?? false, appSecret: secret.trim() }))
      const result = await testChannel('feishu')
      if (!result.ok) return setTrouble(testSays(result))
      pushToast({ message: result.id === 'feishu' && result.socketState === 'connected' ? '飞书已连接' : '飞书凭据验证通过', tone: 'ok' })
      onClose()
    } catch (error) {
      setTrouble(sayError(error, 'save'))
    } finally {
      setBusy(false)
    }
  }
  const region = HOMES.find(home => home.value === domain)?.value ?? ''
  const changeDomain = (value: string) => { setSecret(''); setDomain(value) }
  const { says, label, next } = ASKS[step]
  const [value, change] = step === 'app' ? [app, setApp] : [secret, setSecret]
  return <>
    <h2 className="u-title">{start === 'secret' ? '更换 App Secret' : '配置飞书'}</h2>
    <form className="asking" onSubmit={(event) => void go(event)}>
      <div ref={part} key={step}>
        <p className="says">{says}</p>
        {step === 'app' && <>
          <select className="input" aria-label="服务区域" value={region} onChange={event => changeDomain(event.target.value)}>
            {HOMES.map(home => <option key={home.value} value={home.value}>{home.label}</option>)}
          </select>
          {!region && <Input label="自定义域名" inputMode="url" placeholder="https://" value={domain} onChange={changeDomain}/>}
        </>}
        <Input data-autofocus="" type={step === 'app' ? 'text' : 'password'} label={label} placeholder={label} value={value} onChange={change} autoComplete="new-password"/>
      </div>
      {trouble && <Note tone="bad">{trouble}</Note>}
      <div className="u-acts">
        <GlassButton type="submit" tone="solid" busy={busy} disabled={!value.trim()}>{next}</GlassButton>
        {step === 'secret' && start === 'app' && <GlassButton tone="bare" onClick={() => { setTrouble(''); setStep('app') }}>上一步</GlassButton>}
      </div>
    </form>
  </>
}
