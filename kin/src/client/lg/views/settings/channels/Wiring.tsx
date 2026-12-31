/* The addresses and numbers behind the two places. Only whoever knows what they are for comes here. */
import { Input, Switch } from '../../../ui/Controls.js'
import { getChannels, hasWeChatAddresses, saveFeishu, saveWeChat, type ChannelsData, type FeishuSettings, type WeChatSettings } from '../../lg-fetch.js'
import { draftValue, More, Row, type Depth } from '../kit.js'
import { Choose, Named, Secret } from '../work/parts.js'
import { put, useDrafts, useGathered } from '../work/tray.js'
import { HOMES } from './FeishuTalk.js'

const changed = () => '已修改'

interface WiringProps { readonly data: ChannelsData; readonly accept: (next: ChannelsData) => void; readonly depth: Depth }

export function Wiring({ data, accept, depth }: WiringProps) {
  const drafts = useDrafts()
  const { wechat, feishu } = data
  const keepWeChat = useGathered<Partial<WeChatSettings>>(async (patches) => {
    const now = (await getChannels()).wechat
    const next = Object.assign({ baseUrl: now?.baseUrl, cdnBaseUrl: now?.cdnBaseUrl }, ...patches)
    if (!hasWeChatAddresses(next)) throw Error('请填好两个 HTTP 或 HTTPS 地址')
    accept(await saveWeChat(next))
  })
  const keepFeishu = useGathered<Partial<FeishuSettings>>(async (patches) => {
    const now = (await getChannels()).feishu
    const next: FeishuSettings = Object.assign({ appId: now?.appId ?? '', domain: now?.domain ?? '', replyInThread: now?.replyInThread ?? false }, ...patches)
    if ((next.domain !== now?.domain || next.appId !== now.appId) && !next.appSecret?.trim()) throw Error('更换域名或应用后需重新填写 App Secret')
    accept(await saveFeishu(next))
  })
  /** One line of the two; what is kept stands there at once. */
  const wechatField = (field: keyof WeChatSettings, label: string) => {
    const key = `channels.wechat.${field}`, before = wechat?.[field] ?? ''
    return <Named label={label} wide><Input label={label} inputMode="url" placeholder="https://" value={draftValue(drafts, key, before)} onChange={(after) => put({
      key, label, before, after, say: changed,
      commit: (value) => { if (wechat) accept({ ...data, wechat: { ...wechat, [field]: value } }); return keepWeChat({ [field]: value }) },
    })}/></Named>
  }
  const feishuValue = <K extends 'appId' | 'domain' | 'replyInThread'>(field: K) => draftValue(drafts, `channels.feishu.${field}`, feishu![field])
  const putFeishu = <K extends 'appId' | 'domain' | 'replyInThread'>(field: K, label: string, after: NonNullable<ChannelsData['feishu']>[K]) => put({
    key: `channels.feishu.${field}`, label, before: feishu![field], after, say: typeof after === 'boolean' ? undefined : changed,
    commit: (value) => { accept({ ...data, feishu: { ...feishu!, [field]: value } }); return keepFeishu({ [field]: value }) },
  })
  const domain = feishu ? feishuValue('domain') : ''
  return <>
    {feishu && <More depth={depth}>
      <Row id="channels.feishu.replyInThread" label="飞书群聊话题回复">
        <Switch label="飞书群聊话题回复" checked={feishuValue('replyInThread')} onChange={(on) => putFeishu('replyInThread', '飞书群聊话题回复', on)}/>
      </Row>
    </More>}
    <More depth={depth} expert>
      <Row id="channels.wechat" label="微信接口地址" wide>
        <div className="fields">{wechatField('baseUrl', '消息接口地址')}{wechatField('cdnBaseUrl', '媒体 CDN 地址')}</div>
      </Row>
      {feishu && <Row id="channels.feishu" label="飞书应用配置" wide>
        <div className="fields">
          <Named label="App ID"><Input label="App ID" value={feishuValue('appId')} onChange={(value) => putFeishu('appId', 'App ID', value)}/></Named>
          <Secret label="App Secret" kept={domain === feishu.domain && feishuValue('appId') === feishu.appId} onReplace={(secret) => put<string>({ key: 'channels.feishu.secret', label: 'App Secret', before: '', after: secret, say: (value) => value ? '新密钥' : '原密钥', commit: (appSecret) => keepFeishu({ appSecret }) })}/>
          <Named label="服务区域"><Choose label="服务区域" value={HOMES.some(({ value }) => value === domain) ? domain : ''} options={HOMES} change={(value) => putFeishu('domain', '飞书域名', value)}/></Named>
          {!HOMES.some(({ value }) => value && value === domain) && <Named label="自定义域名"><Input label="自定义域名" inputMode="url" value={domain} onChange={(value) => putFeishu('domain', '飞书域名', value)}/></Named>}
        </div>
      </Row>}
    </More>
  </>
}
