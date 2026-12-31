/* Tools that belong to somebody else: each by its name, with how it is. Bringing one in takes a name and an address. */
import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, Input, Switch } from '../../../ui/Controls.js'
import { Phrases } from '../../../ui/Phrases.js'
import { More as Dots } from '../../../ui/Menu.js'
import { Note } from '../../../ui/Quiet.js'
import { Unfold } from '../../../ui/Unfold.js'
import { beside, bridgeName, bridgeSays, human } from '../../../words.js'
import { refreshMcpBridges, saveMcpBridges, type McpBridgeEdit, type McpBridgesData, type McpBridgeStatus } from '../../lg-fetch.js'
import { draftValue, type SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Named, Secret, Spot, Thing, useLast, useQuestion, type Tone } from '../work/parts.js'
import { sendAway, useRows } from '../work/rows.js'
import { put, useDrafts, useGathered } from '../work/tray.js'

export interface BridgeProps extends Pick<SectionProps, 'paneRef'> {
  readonly bridges: { readonly data: McpBridgesData | undefined; readonly accept: (next: McpBridgesData) => void; readonly reload: () => Promise<void> }
}

const toneOf = (bridge: McpBridgeStatus): Tone => !bridge.enabled ? 'off' : bridge.connected ? 'ok' : bridge.lastError ? 'bad' : 'live'

/** What one can turn at a bridge. Everything kept in one moment goes out together, so there is one of these for each. */
function useBridge(bridge: McpBridgeStatus, bridges: BridgeProps['bridges']) {
  const key = `bridges.tool.${bridge.id}`, name = bridgeName(bridge.id)
  const keep = useGathered<Partial<McpBridgeEdit>>(async (patches) => {
    const edit: McpBridgeEdit = Object.assign({ id: bridge.id, enabled: bridge.enabled, urlAction: 'keep' as const }, ...patches)
    bridges.accept(await saveMcpBridges({ bridge: edit }))
  })
  const show = (patch: Partial<McpBridgeStatus>) => { if (bridges.data) bridges.accept({ bridges: bridges.data.bridges.map((one) => one.id === bridge.id ? { ...one, ...patch } : one) }) }
  return {
    on: draftValue(useDrafts(), `${key}.enabled`, bridge.enabled),
    turn: (on: boolean) => put({ key: `${key}.enabled`, label: name, before: bridge.enabled, after: on, say: (one) => one ? '已启用' : '已停用', commit: (enabled) => { show({ enabled }); return keep({ enabled }) } }),
    address: (url: string) => put<string>({ key: `${key}.url`, label: beside(name, '的地址'), before: '', after: url, say: (one) => one ? '新地址' : '原地址', commit: (one) => keep({ urlAction: 'replace', url: one }) }),
    headers: (headers: Record<string, string>) => put<Record<string, string>>({ key: `${key}.headers`, label: beside(name, '的访问密钥'), before: {}, after: headers, say: (one) => Object.keys(one).length ? '新密钥' : '原密钥', commit: (one) => keep({ headers: one }) }),
    unlock: () => put<boolean>({ key: `${key}.headers`, label: beside(name, '的访问密钥'), before: false, after: true, say: (one) => one ? '移除密钥' : '原密钥', commit: () => keep({ clearHeaders: true }) }),
  }
}

export function Tools({ bridges, paneRef }: BridgeProps) {
  const { doing, run } = useDoing()
  const [adding, add] = useState<HTMLElement | null>(null)
  const [ask, question] = useQuestion(paneRef)
  const list = useRef<HTMLDivElement>(null)
  useRows(list, '[data-key]')
  const others = (bridges.data?.bridges ?? []).filter(({ id }) => !isPhone(id))
  const again = () => run('again', async () => { bridges.accept(await refreshMcpBridges()); pushToast('已重新连接') })
  const drop = (bridge: McpBridgeStatus) => run(bridge.id, async () => {
    const next = await saveMcpBridges({ bridge: { id: bridge.id, enabled: false, urlAction: 'clear', clearHeaders: true } })
    if (!next.bridges.some(({ id }) => id === bridge.id)) await sendAway(list.current, bridge.id)
    bridges.accept(next)
    pushToast(beside(bridgeName(bridge.id), '已断开'))
  })
  return <Spot id="mcp" title="外接工具" end={(bridges.data?.bridges.length ?? 0) > 0 && <Dots label="外接工具" items={[{ label: '重新连接', run: () => void again() }]}/>}>
    <div ref={list}>{others.map((bridge) => <Tool key={bridge.id} bridge={bridge} bridges={bridges} busy={doing === bridge.id}
      onDrop={(anchor) => ask({ anchor, act: '断开连接', text: beside(bridgeName(bridge.id), '的地址和密钥将被清除，重新连接时需再次填写。'), run: () => void drop(bridge) })} onAgain={() => void again()}/>)}</div>
    <div className="spot-foot">
      {bridges.data && others.length === 0 && <p><Phrases text="暂无外接工具"/></p>}
      <GlassButton icon="plus" onClick={(event) => add(event.currentTarget)}>添加工具</GlassButton>
    </div>
    <NewTool paneRef={paneRef} from={adding} bridges={bridges} onClose={() => add(null)}/>
    {question}
  </Spot>
}

type Hand = ReturnType<typeof useBridge>

export const isPhone = (id: string): boolean => /^phone(?:-|$)/i.test(id)

function ScopeHint({ bridge }: { bridge: McpBridgeStatus }) {
  return bridge.needsScopeReview ? <p>请确认工具的会话访问范围。</p> : null
}

function Tool({ bridge, bridges, busy, onDrop, onAgain }: Pick<BridgeProps, 'bridges'> & { bridge: McpBridgeStatus; busy: boolean; onDrop: (anchor: HTMLElement) => void; onAgain: () => void }) {
  const hand = useBridge(bridge, bridges)
  const [deep, setDeep] = useState(false)
  const name = bridgeName(bridge.id)
  return <div data-key={bridge.id}><Thing icon="link" name={name} note={bridge.enabled && !bridge.connected ? human(bridge.lastError) || undefined : undefined} state={bridgeSays(bridge)} tone={toneOf(bridge)} end={<Switch label={beside('启用', name)} checked={hand.on} disabled={busy} onChange={hand.turn}/>} menu={() => [
    { label: deep ? '收起' : '连接设置', run: () => setDeep(!deep) }, { label: '重新连接', run: onAgain }, '-', { label: '断开连接', danger: true, run: onDrop },
  ]}>
    <ScopeHint bridge={bridge}/>
    <div className="fold" data-open={deep || undefined}><div>{deep && <ToolWiring bridge={bridge} hand={hand}/>}</div></div>
  </Thing></div>
}

/** Address and key of one bridge. What is kept is never shown again, it can only be replaced. */
function ToolWiring({ bridge, hand: { address, headers, unlock }, first }: { bridge: McpBridgeStatus; hand: Hand; first?: ReactNode }) {
  return <div className="fields">
    {first}
    <p>证书{bridge.pinnedTls ? '已固定' : '未固定'} · 后台感知{bridge.backgroundEnabled ? '已启用' : '已停用'}</p>
    <Secret label="服务地址" kept={bridge.hasUrl} onReplace={address}/>
    <HeaderPairs kept={bridge.hasHeaders} onReplace={headers} onNone={unlock}/>
  </div>
}

/** The bridge to the phone stands in the row of the phone. */
export function PhoneWiring({ bridge, bridges }: Pick<BridgeProps, 'bridges'> & { bridge: McpBridgeStatus }) {
  const hand = useBridge(bridge, bridges), label = '启用手机数据访问'
  return <ToolWiring bridge={bridge} hand={hand} first={<><ScopeHint bridge={bridge}/><div className="fields-line whole"><span>{label}</span><Switch label={label} checked={hand.on} onChange={hand.turn}/></div></>}/>
}

/** The key as the other side wants it: a name and a value. */
function HeaderPairs({ kept, onReplace, onNone }: { kept: boolean; onReplace: (headers: Record<string, string>) => void; onNone: () => void }) {
  const [name, setName] = useState('Authorization')
  return <div className="pairs">
    <Secret label="访问密钥" kept={kept} onReplace={(value) => onReplace({ [name.trim() || 'Authorization']: value })}/>
    <div className="pairs-more"><Named label="请求头名称"><Input label="请求头名称" value={name} onChange={setName}/></Named>
      {kept && <GlassButton tone="bare" onClick={onNone}>移除密钥</GlassButton>}</div>
  </div>
}

function NewTool({ paneRef, from, bridges, onClose }: BridgeProps & { from: HTMLElement | null; onClose: () => void }) {
  const source = useLast(from)
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [secret, setSecret] = useState('')
  const [trouble, setTrouble] = useState('')
  const { doing, run } = useDoing()
  const id = name.trim().toLowerCase().replace(/[^a-z\d]+/g, '-').replace(/^-|-$/g, '')
  const go = (event: FormEvent) => {
    event.preventDefault()
    void run('new', async () => {
      const next = await saveMcpBridges({ bridge: { id, enabled: true, urlAction: 'replace', url: url.trim(), ...(secret.trim() ? { headers: { Authorization: secret.trim() } } : {}) } })
      bridges.accept(next)
      if (!next.bridges.some((bridge) => bridge.id === id)) return setTrouble('请先在主机设置中添加此工具。')
      setName(''); setUrl(''); setSecret(''); setTrouble('')
      pushToast({ message: beside(bridgeName(id), '已连接'), tone: 'ok' })
      onClose()
    }, 'save')
  }
  return <Unfold kinRef={paneRef} open={from !== null} sourceEl={source} label="添加工具" width={440} onClose={onClose}>
    <h2 className="u-title">添加工具</h2>
    <form className="fields asking" onSubmit={go}>
      <Named label="名称" wide><Input data-autofocus="" label="名称" placeholder="英文名称，如 Notion" value={name} onChange={setName}/></Named>
      <Named label="服务地址" wide><Input label="服务地址" inputMode="url" placeholder="https://" value={url} onChange={setUrl}/></Named>
      <Named label="访问密钥" wide><Input label="访问密钥" type="password" placeholder="可选" autoComplete="new-password" value={secret} onChange={setSecret}/></Named>
      {trouble && <Note tone="warn" className="whole">{trouble}</Note>}
      <div className="u-acts whole"><GlassButton type="submit" tone="solid" busy={doing === 'new'} disabled={!id || !/^https?:\/\/\S+/.test(url.trim())}>连接</GlassButton></div>
    </form>
  </Unfold>
}
