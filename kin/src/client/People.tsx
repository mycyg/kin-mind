/**
 * Settings: who she talks with and the rules for her reaching out. The owner says who is who (the owner first),
 * their account on each platform, whom she may reach on her own, and which groups she may chime into;
 * someone who wrote to her and is not placed yet can be added from here.
 */
import { useEffect, useRef, useState } from 'react'
import { api, invalidateApi, useApi, type ImpressionsResponse } from './api.js'
import { Close } from './icons.js'
import { PersonImpressionDrawer } from './PersonImpressions.js'
import { StaleBanner } from './StaleBanner.js'
import { ago } from './time.js'

export const OWNER = 'person:person_a'
export const MAX_OWNERS = 3
export const PLATFORMS: Record<string, string> = { wechat: '微信', feishu: '飞书' }

interface Person {
  id?: string
  name: string
  role?: 'owner' | 'contact'
  proactive: boolean
  accounts: Record<string, string>
  nicknames?: string[]
  calledAs?: Record<string, string>
}
interface Group { id?: string; name: string; chime: boolean; chats: Record<string, string> }
interface Stranger { transport: string; chat: string; kind: 'direct' | 'group'; sender: string; senderName?: string; at: string }
interface Directory {
  configVersion?: number
  people: Person[]
  groups: Group[]
  strangers: Stranger[]
}
export interface Rules {
  enabled: boolean; quietStart: number; quietEnd: number; maxPerDay: number; minGapMinutes: number; waitForReply: boolean; timeZone: string
}

type LocalRow = { rowKey?: string }
type PersonDraft = Person & LocalRow & { nicknameText?: string }
type DirectoryDraft = { configVersion?: number; people: PersonDraft[]; groups: (Group & LocalRow)[] }
const splitNicknames = (text: string) => text.split(/[、,，\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8)

export function People() {
  const { data, error, reload } = useApi<Directory>('api/kin/people')
  const impressions = useApi<ImpressionsResponse>('api/kin/impressions')
  const [draft, setDraft] = useState<DirectoryDraft | undefined>(data)
  const [saving, setSaving] = useState(false)
  const [state, setState] = useState<string>()
  const dirty = useRef(0)
  useEffect(() => {
    if (data && !dirty.current) {
      setDraft({ people: data.people, groups: data.groups, configVersion: data.configVersion })
    }
  }, [data])
  if (!data || !draft) {
    return error ? (
      <section className="kin-card">
        <h3 className="kin-card-title">她认识的人</h3>
        <p className="kin-quiet">
          没读出来：{error}{' '}
          <button type="button" className="kin-link" onClick={() => void reload()}>重试</button>
        </p>
      </section>
    ) : null
  }

  const platforms = Object.keys(PLATFORMS)
  const edit = (update: (now: DirectoryDraft) => DirectoryDraft) => {
    dirty.current++
    setState(undefined)
    setDraft((now) => now && update(now))
  }
  const person = (index: number, change: Partial<PersonDraft>) => {
    edit((now) => ({ ...now, people: now.people.map((p, i) => (i === index ? { ...p, ...change } : p)) }))
  }
  const group = (index: number, change: Partial<Group>) => {
    edit((now) => ({ ...now, groups: now.groups.map((g, i) => (i === index ? { ...g, ...change } : g)) }))
  }
  const isAdopted = (stranger: Stranger) => (stranger.kind === 'group'
    ? draft.groups.some((g) => g.chats[stranger.transport] === stranger.chat)
    : draft.people.some((p) => p.accounts[stranger.transport] === stranger.sender))
  const adopt = (stranger: Stranger) => {
    edit((now) => {
      if (stranger.kind === 'group') {
        if (now.groups.some((g) => g.chats[stranger.transport] === stranger.chat)) return now
        return { ...now, groups: [...now.groups, { rowKey: crypto.randomUUID(), name: '', chime: false, chats: { [stranger.transport]: stranger.chat } }] }
      }
      if (now.people.some((p) => p.accounts[stranger.transport] === stranger.sender)) return now
      return { ...now, people: [...now.people, { rowKey: crypto.randomUUID(), name: stranger.senderName ?? '', proactive: false, accounts: { [stranger.transport]: stranger.sender } }] }
    })
  }
  const save = () => {
    if (saving) return
    setSaving(true)
    setState(undefined)
    const submitted = dirty.current
    const people = draft.people.map(({ rowKey, nicknameText, ...entry }) => {
      if (nicknameText === undefined) return entry
      const nicknames = splitNicknames(nicknameText)
      return { ...entry, nicknames: nicknames.length ? nicknames : undefined }
    })
    const groups = draft.groups.map(({ rowKey, ...entry }) => entry)
    void api<Pick<Directory, 'people' | 'groups' | 'configVersion'>>('api/kin/people', { people, groups, expectedConfigVersion: draft.configVersion })
      .then(saved => {
        // Host preserves submission order. Match those positions only against the submitted snapshot.
        const ids = new Map<string, string>()
        for (const kind of ['people', 'groups'] as const) {
          draft[kind].forEach(({ id, rowKey }, i) => {
            if (!id && rowKey) ids.set(rowKey, saved[kind][i]!.id!)
          })
        }
        const assignId = <T extends LocalRow,>(entry: T) =>
          entry.rowKey && ids.has(entry.rowKey) ? { ...entry, id: ids.get(entry.rowKey) } : entry
        setDraft(now => now && { people: now.people.map(assignId), groups: now.groups.map(assignId), configVersion: saved.configVersion })
        if (dirty.current === submitted) {
          dirty.current = 0
          setState('saved')
        }
        invalidateApi('api/kin/people')
        invalidateApi('api/kin/contact')
        invalidateApi('api/kin/calendar')
        invalidateApi('api/kin/impressions')
        invalidateApi('api/kin/world/summary')
        void reload()
        void impressions.reload()
      })
      .catch((reason: Error) => setState((reason as { status?: number }).status === 409 ? '名单刚有变化，请刷新后再保存。' : reason.message))
      .finally(() => setSaving(false))
  }
  const isError = Boolean(state && state !== 'saved')
  const impressionByPerson = new Map((impressions.data?.people ?? []).map((item) => [item.personId, item]))
  const impressionsEnabled = impressions.data?.enabled !== false
  const impressionsBudget = impressions.data?.budget ?? 800
  const reloadImpressions = () => {
    invalidateApi('api/kin/impressions')
    invalidateApi('api/kin/world/summary')
    void impressions.reload()
  }

  const isOwnerRow = (entry: PersonDraft) => entry.id === OWNER || entry.role === 'owner'
  const indexedPeople = draft.people.map((entry, index) => ({ entry, index }))
  const ownerRows = indexedPeople.filter(({ entry }) => isOwnerRow(entry))
  const contactRows = indexedPeople.filter(({ entry }) => !isOwnerRow(entry))
  const ownersFull = ownerRows.length >= MAX_OWNERS

  const renderPerson = ({ entry, index }: { entry: PersonDraft; index: number }) => {
    const isPrimary = entry.id === OWNER
    const isCoOwner = !isPrimary && isOwnerRow(entry)
    return (
      <li key={entry.rowKey ?? entry.id} className="kin-person">
        <div className="kin-person-head">
          <input className="kin-field" value={entry.name} placeholder={isPrimary ? '你的名字（她这样叫你）' : isCoOwner ? '共同主人的名字' : '名字'}
            aria-label="名字" onChange={(event) => person(index, { name: event.target.value })} />
          {isPrimary ? <span className="kin-tag">你 · 主主人</span> : (
            <>
              {isCoOwner ? (
                <>
                  <span className="kin-tag">共同主人</span>
                  <button type="button" className="kin-link" onClick={() => person(index, { role: 'contact' })}>改为联系人</button>
                </>
              ) : (
                <button type="button" className="kin-link" disabled={ownersFull}
                  title={ownersFull ? `主人最多 ${MAX_OWNERS} 位` : '设为共同主人'}
                  onClick={() => person(index, { role: 'owner' })}>设为主人</button>
              )}
              <button type="button" className="kin-icon-btn" aria-label="不再认识这个人"
                onClick={() => edit((now) => ({ ...now, people: now.people.filter((_, i) => i !== index) }))}><Close size={14} /></button>
            </>
          )}
        </div>
        <div className="kin-accounts">
          {platforms.map((platform) => (
            <label key={platform}><span>{PLATFORMS[platform] ?? platform}</span>
              <input className="kin-field" value={entry.accounts[platform] ?? ''} placeholder="账号 id" spellCheck={false}
                onChange={(event) => person(index, { accounts: { ...entry.accounts, [platform]: event.target.value } })} /></label>
          ))}
        </div>
        <div className="kin-accounts">
          <label><span>外号/称号</span>
            <input className="kin-field" value={entry.nicknameText ?? entry.nicknames?.join('、') ?? ''} placeholder="顿号或逗号分隔，如：外号1、外号2"
              onChange={(event) => person(index, { nicknameText: event.target.value })}
              onBlur={() => {
                if (entry.nicknameText === undefined) return
                const normalized = splitNicknames(entry.nicknameText).join('、')
                if (normalized !== entry.nicknameText) person(index, { nicknameText: normalized })
              }} /></label>
          {draft.people
            .filter((other) => other.id && other.id !== entry.id)
            .map((other) => {
              const otherId = other.id!
              const otherLabel = other.name.trim() || (otherId === OWNER ? '用户' : otherId)
              return (
                <label key={otherId}><span>在{otherLabel}面前叫</span>
                  <input className="kin-field" value={entry.calledAs?.[otherId] ?? ''} placeholder={`提起${entry.name || 'TA'}时的称呼`}
                    onChange={(event) => {
                      const nextCalled = { ...(entry.calledAs ?? {}) }
                      const val = event.target.value.trim()
                      if (val) nextCalled[otherId] = val
                      else delete nextCalled[otherId]
                      person(index, { calledAs: Object.keys(nextCalled).length ? nextCalled : undefined })
                    }} /></label>
              )
            })}
        </div>
        <Toggle label="她可以主动找" checked={entry.proactive} onChange={(proactive) => person(index, { proactive })} />
        {entry.id ? (
          <PersonImpressionDrawer
            personId={entry.id}
            name={entry.name || entry.id}
            card={impressionByPerson.get(entry.id)}
            enabled={impressionsEnabled}
            budget={impressionsBudget}
            loading={!impressions.data && !impressions.error}
            error={impressions.error}
            onChanged={reloadImpressions}
          />
        ) : null}
      </li>
    )
  }

  return (
    <section className="kin-card kin-people">
      <h3 className="kin-card-title">她认识的人</h3>
      {error ? <StaleBanner error={error} retry={reload} label="联系人暂时没刷新出来" /> : null}
      <p className="kin-hint">填上每个人在各个平台上的账号，她就认得是谁在说话。主人最多可设 {MAX_OWNERS} 位：第一位是当前设备主主人（含本地文件、微信归档与专属亲密互动），其余共同主人可一起审批帮手、委派任务，并在画像与心跳中作为共同主人。群里只有 @ 她时她才回话，除非你让她可以插话。微信群暂时认不出 @ 她，只能靠插话。</p>
      <h4 className="kin-sub-title">主人（{ownerRows.length}/{MAX_OWNERS}）</h4>
      <ul className="kin-list">
        {ownerRows.map(renderPerson)}
      </ul>
      <h4 className="kin-sub-title">联系人（{contactRows.length}）</h4>
      <ul className="kin-list">
        {contactRows.map(renderPerson)}
      </ul>
      <h4 className="kin-sub-title">群聊（{draft.groups.length}）</h4>
      <ul className="kin-list">
        {draft.groups.map((entry, index) => (
          <li key={entry.rowKey ?? entry.id} className="kin-person">
            <div className="kin-person-head">
              <input className="kin-field" value={entry.name} placeholder="群名" aria-label="群名" onChange={(event) => group(index, { name: event.target.value })} />
              <span className="kin-tag">群</span>
              <button type="button" className="kin-icon-btn" aria-label="不再认识这个群"
                onClick={() => edit((now) => ({ ...now, groups: now.groups.filter((_, i) => i !== index) }))}><Close size={14} /></button>
            </div>
            <div className="kin-accounts">
              {platforms.map((platform) => (
                <label key={platform}><span>{PLATFORMS[platform] ?? platform}</span>
                  <input className="kin-field" value={entry.chats[platform] ?? ''} placeholder="群 id" spellCheck={false}
                    onChange={(event) => group(index, { chats: { ...entry.chats, [platform]: event.target.value } })} /></label>
              ))}
            </div>
            <Toggle label="没人 @ 她时也可以插话" checked={entry.chime} onChange={(chime) => group(index, { chime })} />
          </li>
        ))}
      </ul>
      {data.strangers.length ? (
        <div className="kin-strangers">
          <p className="kin-hint">有人找过她，她还不认识：</p>
          {data.strangers.map((stranger) => {
            const adopted = isAdopted(stranger)
            return (
              <div key={stranger.transport + stranger.chat + stranger.sender} className="kin-stranger">
                <span>{PLATFORMS[stranger.transport] ?? stranger.transport}{stranger.kind === 'group' ? '群' : ''} · {stranger.senderName ?? stranger.sender}
                  <span className="kin-dim"> {stranger.kind === 'group' ? stranger.chat : stranger.sender} · {ago(stranger.at)}</span></span>
                <button type="button" className="kin-link" disabled={adopted} onClick={() => adopt(stranger)}>
                  {adopted ? '已加入列表' : stranger.kind === 'group' ? '认识这个群' : '认识这个人'}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
      <div className="kin-row-end">
        <button type="button" className="kin-link" disabled={ownersFull}
          title={ownersFull ? `主人最多 ${MAX_OWNERS} 位` : '添加一位共同主人'}
          onClick={() => edit((now) => ({ ...now, people: [...now.people, { rowKey: crypto.randomUUID(), name: '', role: 'owner', proactive: true, accounts: {} }] }))}>加一位主人</button>
        <button type="button" className="kin-link" onClick={() => edit((now) => ({ ...now, people: [...now.people, { rowKey: crypto.randomUUID(), name: '', role: 'contact', proactive: false, accounts: {} }] }))}>加一个人</button>
        <button type="button" className="kin-link" onClick={() => edit((now) => ({ ...now, groups: [...now.groups, { rowKey: crypto.randomUUID(), name: '', chime: false, chats: {} }] }))}>加一个群</button>
        <span className={isError ? 'kin-error' : 'kin-dim'}>{saving ? '保存中…' : state === 'saved' ? '记住啦' : state ?? ''}</span>
        <button type="button" className="kin-btn" data-primary="" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>
      </div>
    </section>
  )
}

const TIME_ZONES = [
  'Asia/Shanghai', 'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Taipei', 'Asia/Tokyo',
  'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Australia/Sydney', 'UTC',
]

/** When she may reach out on her own: the switch, quiet hours, how often, and whether to wait for a reply. */
export function ContactRules() {
  const { data, reload } = useApi<{ rules: Rules }>('api/kin/contact')
  const [rules, setRules] = useState<Rules>()
  const [problem, setProblem] = useState<string>()
  const rulesRef = useRef<Rules>()
  rulesRef.current = rules
  useEffect(() => { if (data) setRules(data.rules) }, [data])
  if (!rules) return null
  const change = (next: Partial<Rules>) => {
    const prev = rulesRef.current
    if (!prev) return
    const revert: Partial<Rules> = {}
    for (const k of Object.keys(next) as (keyof Rules)[]) (revert as Record<string, unknown>)[k] = prev[k]
    setRules((now) => (now ? { ...now, ...next } : now))
    setProblem(undefined)
    void api('api/kin/contact', next)
      .then(() => { invalidateApi('api/kin/contact'); void reload() })
      .catch((reason: Error) => {
        setRules((now) => (now ? { ...now, ...revert } : now))
        setProblem(reason.message)
      })
  }
  const hours = Array.from({ length: 24 }, (_, hour) => hour)
  const localZone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return '' } })()
  const zones = [...new Set([rules.timeZone, localZone, ...TIME_ZONES].filter(Boolean))]
  return (
    <section className="kin-card">
      <h3 className="kin-card-title">主动联系</h3>
      <Toggle label="她可以主动找人" hint="想说什么、什么时候说由她自己定；下面这些是她要守的规矩" checked={rules.enabled} onChange={(enabled) => change({ enabled })} />
      <div className="kin-switch-row">
        <div><p>安静时段</p><span className="kin-dim">这段时间她不主动出声；到点的提醒和转告也等安静时段过了再发</span></div>
        <span className="kin-hours">
          <select className="kin-effort" value={rules.quietStart} aria-label="安静时段从" onChange={(event) => change({ quietStart: Number(event.target.value) })}>
            {hours.map((hour) => <option key={hour} value={hour}>{hour}:00</option>)}
          </select>
          到
          <select className="kin-effort" value={rules.quietEnd} aria-label="安静时段到" onChange={(event) => change({ quietEnd: Number(event.target.value) })}>
            {hours.map((hour) => <option key={hour} value={hour}>{hour}:00</option>)}
          </select>
        </span>
      </div>
      <div className="kin-switch-row">
        <div><p>所在时区</p><span className="kin-dim">安静时段和每日上限都按这个时区计算</span></div>
        <select className="kin-effort" value={rules.timeZone} aria-label="主动联系时区" onChange={(event) => change({ timeZone: event.target.value })}>
          {zones.map((tz) => <option key={tz} value={tz}>{tz}</option>)}
        </select>
      </div>
      <div className="kin-switch-row">
        <div><p>每个人一天最多</p><span className="kin-dim">两次之间至少隔多久</span></div>
        <span className="kin-hours">
          <select className="kin-effort" value={rules.maxPerDay} aria-label="一天最多几次" onChange={(event) => change({ maxPerDay: Number(event.target.value) })}>
            {[1, 2, 3, 4, 5, 6, 8, 10, 15, 20].map((n) => <option key={n} value={n}>{n} 次</option>)}
          </select>
          <select className="kin-effort" value={rules.minGapMinutes} aria-label="至少隔多久" onChange={(event) => change({ minGapMinutes: Number(event.target.value) })}>
            {[0, 15, 30, 60, 120, 180, 360].map((n) => <option key={n} value={n}>{n ? (n < 60 ? `${n} 分钟` : `${n / 60} 小时`) : '不限'}</option>)}
          </select>
        </span>
      </div>
      <Toggle label="等回了再找" hint="上一条没回之前，她不再主动找同一个人" checked={rules.waitForReply} onChange={(waitForReply) => change({ waitForReply })} />
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="kin-switch-row">
      <div><p>{label}</p>{hint ? <span className="kin-dim">{hint}</span> : null}</div>
      <button type="button" role="switch" aria-checked={checked} aria-label={label} className="kin-switch" onClick={() => onChange(!checked)} />
    </div>
  )
}
