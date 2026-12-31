/* The phone: whether it finds its way home, and what she can see of it. */
import { Input, Switch } from '../../../ui/Controls.js'
import { inARow, known, WORDS } from '../../../words.js'
import { getPhoneRelayConfig, getPhoneRelayStatus, savePhoneRelayConfig, type McpBridgeStatus, type PhoneRelayConfig, type PhoneRelayInput, type PhoneRelayStatus } from '../../lg-fetch.js'
import { draftValue, useRead, type Depth } from '../kit.js'
import { Deep, Named, Reading, Secret, Thing, type Tone } from '../work/parts.js'
import { put, useDrafts, useGathered } from '../work/tray.js'
import { PhonePairing } from '../Phone.js'
import { PhoneWiring, type BridgeProps } from './Tools.js'

const TONES: Readonly<Record<PhoneRelayStatus['state'], Tone>> = { wss: 'ok', poll: 'ok', connecting: 'live', reconnecting: 'live', stopped: 'off', 'configuration-error': 'bad' }
const SEES: readonly (readonly [RegExp, string])[] = [[/location/, '位置'], [/battery/, '电量'], [/usage/, '使用时长'], [/health/, '健康'], [/sleep/, '睡眠'], [/heart/, '心率'], [/steps/, '步数'], [/network/, '网络']]

/** 可读取位置、电量和网络，可发送通知。 */
export function seesOf(bridge: McpBridgeStatus | undefined): string {
  if (!bridge?.enabled || !bridge.connected) return ''
  const sees = SEES.filter(([tool]) => bridge.toolNames.some((name) => tool.test(name))).map(([, what]) => what)
  const tells = bridge.toolNames.some((name) => /notify/.test(name))
  return [sees.length > 0 && `可读取${inARow(sees)}`, tells && (sees.length > 0 ? '可发送通知' : '可发送手机通知')].filter(Boolean).join('，')
}

export function Phone({ bridge, bridges, depth }: Pick<BridgeProps, 'bridges'> & { bridge: McpBridgeStatus | undefined; depth: Depth }) {
  const config = useRead(getPhoneRelayConfig)
  const status = useRead(getPhoneRelayStatus, 10_000)
  const drafts = useDrafts()
  const keep = useGathered<Partial<PhoneRelayInput>>(async (patches) => {
    const { enabled, baseUrl, tlsPinSha256 } = await getPhoneRelayConfig()
    config.accept(await savePhoneRelayConfig(Object.assign({ enabled, baseUrl, tlsPinSha256 }, ...patches)))
    await status.reload()
  })
  type Field = 'enabled' | 'baseUrl' | 'tlsPinSha256'
  const value = <K extends Field>(field: K): PhoneRelayConfig[K] => draftValue(drafts, `bridges.phone.${field}`, config.data![field])
  const set = <K extends Field>(field: K, label: string, after: PhoneRelayConfig[K]) => put({
    key: `bridges.phone.${field}`, label, before: config.data![field], after, say: (one) => typeof one === 'boolean' ? one ? '启用' : '停用' : '已修改',
    commit: (one) => { config.accept({ ...config.data!, [field]: one }); return keep({ [field]: one }) },
  })
  return <Reading read={config} lines={2}>{() => {
    const on = value('enabled'), state = status.data?.state
    return <Thing id="relay" icon="phone" name="手机中继" note={(on && seesOf(bridge)) || (on ? '中继已启用' : '中继未启用')}
      state={on ? known(state, WORDS.relay) : WORDS.relay.stopped} tone={on && state ? TONES[state] : 'off'} end={<Switch label="启用手机中继" checked={on} onChange={(yes) => set('enabled', '手机中继', yes)}/>}>
      {on && config.data!.baseUrl && config.data!.hasToken && <div className="fields"><PhonePairing/></div>}
      {(depth === 'expert' || !config.data!.baseUrl) && <Deep id="relay.wiring" label="连接配置">
        {bridge && <p>证书{bridge.pinnedTls ? '已固定' : '未固定'} · 后台感知{bridge.backgroundEnabled ? '已启用' : '已停用'}</p>}
        <div className="fields">
          <Named label="中转地址" wide><Input label="中转地址" inputMode="url" value={value('baseUrl')} placeholder="https://" onChange={(url) => set('baseUrl', '中转地址', url)}/></Named>
          <Named label="证书指纹"><Input label="证书指纹" value={value('tlsPinSha256')} placeholder="选填，自签名证书需填写 SHA-256 指纹" onChange={(pin) => set('tlsPinSha256', '证书指纹', pin)}/></Named>
          <Secret label="访问密钥" kept={config.data!.hasToken} onReplace={(token) => put<string>({
            key: 'bridges.phone.token', label: '中继访问密钥', before: '', after: token, say: (one) => one ? '新密钥' : '原密钥', commit: (one) => keep({ token: one }),
          })}/>
        </div>
        {bridge && <PhoneWiring bridge={bridge} bridges={bridges}/>}
      </Deep>}
    </Thing>
  }}</Reading>
}
