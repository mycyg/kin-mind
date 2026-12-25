/**
 * 她的小世界: a collection of tiles, each a little object of her life (a night sky for her dreams, an
 * envelope for letters, a framed diary, her wishes, where she wandered, her memories, the week on her
 * calendar). A tile opens into its place; the title glides along, and a round glass button brings you back.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  activeWish, api, invalidateApi, useApi, useDebouncedQuery, useDiary,
  type MainMemoryEvent, type MainMemoryEventDetail,
  type CreationArtifact, type CreationItem, type Diary, type DiaryEntry, type Dreams, type Explore, type ExploreControls, type Home, type Letters, type Memory, type MemoryTopic, type WindowNotes, type Wish, type WorldSummary,
} from './api.js'
import { CalendarView, dayKey, useWeek } from './Calendar.js'
import { Back, Bubble, Craft, Mail, Moon, Search, Sparkle } from './icons.js'
import { MemesView } from './Memes.js'
import { ImpressionsView } from './PersonImpressions.js'
import { RichText } from './RichText.js'
import { Outing } from './steward/Outing.js'
import { StaleBanner } from './StaleBanner.js'
import { stamp } from '../render.js'
import { ago, calendarDay, clock, day, isoDay, night } from './time.js'

export type Place = 'dreams' | 'letters' | 'diary' | 'wishes' | 'wander' | 'memories' | 'calendar' | 'window-notes' | 'memes' | 'impressions'

const PLACES: Record<Place, { title: string; sub: string }> = {
  calendar: { title: 'Calendar', sub: '等在前面的，还没做的，和过去的日子留下的' },
  dreams: { title: 'Dreams', sub: '她做过的梦' },
  letters: { title: 'Letters', sub: '到了日子才能拆的信' },
  diary: { title: 'Diary', sub: '她写下的这些天' },
  wishes: { title: 'Wishes', sub: '她想做的事，和在做的计划' },
  wander: { title: 'Wander', sub: '她想弄明白的，和出门找到的' },
  memories: { title: 'Memories', sub: '问问她记不记得，也可以帮她整理记忆' },
  'window-notes': { title: 'Moments', sub: '这一段的我们，聊完留下的片段小记' },
  memes: { title: 'Stickers', sub: '她的表情包，收藏、搜索和整理' },
  impressions: { title: 'Impressions', sub: '人物印象 · 她心里对每个人的大致印象' },
}

export const CONCERN_KINDS: Record<string, string> = { care: '牵挂', anticipation: '期待', curiosity: '好奇', distress: '难受', shared_plan: '约好的' }
const WISH_KINDS: Record<string, string> = { contact: '想找你', explore: '想弄明白', create: '想做点东西' }
const EXPLORE_STATES: Record<string, string> = { complete: '带回了结果', failed: '没做成', interrupted: '中途停下', partial: '还没查完', running: '正在查' }
const WISH_STATES: Record<string, string> = { wanted: '想', waiting: '等时机', in_progress: '在做了' }
// Memories that are not things that happened say so.
const BASIS: Record<string, string> = { imagined: '梦里', internal_thought: '她想的' }
const STEP_STATES: Record<string, string> = { pending: '还没开始', ready: '准备做', running: '正在做', waiting: '等时机', completed: '已完成', abandoned: '已放下' }
const CONTACT_HOLDS: Record<string, string> = { 'enough-today': '今天主动联系已达上限', 'quiet-hours': '正在安静时段', 'waiting-for-reply': '等对方回复', 'asked-to-wait': '对方请她稍等', 'just-talked': '刚聊过，稍后再联系', off: '主动联系已关闭', 'proactive-off': '此对象未开启主动联系', paused: '模型暂时不可用，稍后重试', 'not-acquainted': '还未建立对话' }
const PLAN_STATES: Record<string, string> = { active: '进行中', waiting: '等着', done: '做完了', completed: '做完了', paused: '先放着' }

export function World({ home, place, go, openSettings, talk }: {
  home: Home | undefined; place: Place | undefined; go: (place: Place | undefined) => void; openSettings: () => void
  /** Takes a line into her chat, the composer started with it (the calendar's 和她说说). */
  talk: (text: string) => void
}) {
  // The day her calendar opens on when a timed step of a plan leads there; from her collection it opens on today.
  const [day, setDay] = useState<string>()
  if (!place) return <Collection home={home} open={(next) => { setDay(undefined); go(next) }} />
  return (
    <div className="kin-scroll">
      <header className="kin-detail-head">
        <button type="button" className="kin-round kin-glass" onClick={() => go(undefined)} aria-label="回到小世界"><Back size={20} /></button>
        <div>
          <h2 className="kin-script" style={named(place)}>{PLACES[place].title}</h2>
          <p>{PLACES[place].sub}</p>
        </div>
      </header>
      {place === 'dreams' ? <DreamsView openSettings={openSettings} /> : null}
      {place === 'letters' ? <LettersView openSettings={openSettings} /> : null}
      {place === 'diary' ? <DiaryView openSettings={openSettings} /> : null}
      {place === 'wishes' ? <WishesView home={home} toDay={(at) => { setDay(dayKey(new Date(at))); go('calendar') }} talk={talk} /> : null}
      {place === 'wander' ? <Wander talk={talk} /> : null}
      {place === 'memories' ? <Recall /> : null}
      {place === 'calendar' ? <CalendarView go={go} day={day} talk={talk} /> : null}
      {place === 'window-notes' ? <WindowNotesView openSettings={openSettings} /> : null}
      {place === 'memes' ? <MemesView /> : null}
      {place === 'impressions' ? <ImpressionsView openSettings={openSettings} /> : null}
    </div>
  )
}

/** A tile's title and its place's title share a name, so one glides into the other. */
const named = (place: Place) => ({ viewTransitionName: 'kin-' + place }) as CSSProperties

const isFresh = (iso?: string | null) => Boolean(iso && Date.now() - Date.parse(iso) < 86_400_000)

function Collection({ home, open }: { home: Home | undefined; open: (place: Place) => void }) {
  // Single summary poll replaces 5-6 full-payload polls; gracefully falls back to diary route if summary is absent.
  const summary = useApi<WorldSummary>('api/kin/world/summary', 30_000)
  const hasSummaryDiary = Boolean(summary.data && 'diary' in summary.data)
  const fallbackDiary = useApi<Diary>(!hasSummaryDiary && (summary.error || summary.data !== undefined) ? 'api/kin/diary' : undefined, 30_000)
  const week = useWeek()
  const wishes = home?.state.desires.filter(activeWish) ?? []

  const sum = summary.data
  const diaryCount = hasSummaryDiary ? (sum?.diary?.count ?? 0) : (fallbackDiary.data?.total ?? fallbackDiary.data?.entries.length ?? 0)
  const diaryNote = hasSummaryDiary
    ? (diaryCount ? `${diaryCount} 页` : '还没写')
    : !fallbackDiary.data
      ? (fallbackDiary.error ? '日记暂时没读出来，点开重试' : '正在翻日记…')
      : diaryCount ? `${diaryCount} 页` : '还没写'
  const diaryFresh = hasSummaryDiary ? isFresh(sum?.diary?.latest) : isFresh(fallbackDiary.data?.entries[0]?.at)

  const dreamCount = sum?.dreams?.count ?? 0
  const letterReady = sum?.letters?.ready ?? 0
  const letterPending = sum?.letters?.pending ?? 0
  const creationsCount = sum?.creations?.count ?? 0
  const wanderCount = sum?.wander?.count ?? 0
  const notesCount = sum?.windowNotes?.count ?? 0
  const notesEnabled = sum?.windowNotes?.enabled
  const memesCount = sum?.memes?.count ?? 0
  const imp = sum?.impressions
  const impressionsNote = imp?.enabled === false
    ? '人物印象 · 在设置里开启'
    : imp?.count
      ? `人物印象 · ${imp.peopleCount ? `${imp.peopleCount} 人 ` : ''}${imp.count} 条`
      : '人物印象 · 她心里对大家的印象'

  const tile = (place: Place, note: ReactNode, art?: ReactNode, fresh?: boolean) => (
    <button type="button" className="kin-tile" data-tile={place} onClick={() => open(place)} aria-label={PLACES[place].sub}>
      {art}
      {fresh ? <span className="kin-tile-fresh" title="最近 24 小时有新动静"><Sparkle size={11} />新</span> : null}
      <span className="kin-script kin-tile-title" style={named(place)}>{PLACES[place].title}</span>
      <span className="kin-tile-note">{note}</span>
    </button>
  )

  return (
    <div className="kin-scroll">
      <header className="kin-collection-head">
        <h2 className="kin-script">Her World</h2>
        <span>她的小世界</span>
      </header>
      <div className="kin-bento">
        {tile('dreams',
          dreamCount ? `${dreamCount} 个梦` : '还没有梦',
          <><i className="kin-art-moon" /><i className="kin-art-stars" /></>, isFresh(sum?.dreams?.latest))}
        {tile('letters',
          letterReady ? `${letterReady} 封可以拆了` : letterPending ? `${letterPending} 封还封着` : '写一封以后才能拆的信',
          <><i className="kin-art-flap" /><i className="kin-art-seal" /></>, letterReady > 0)}
        {tile('diary', diaryNote, <i className="kin-art-frame" />, diaryFresh)}
        {tile('wishes', creationsCount ? `心愿 · ${creationsCount} 件手作` : '心愿', <strong className="kin-numeral kin-tile-count">{wishes.length}</strong>, Boolean(sum?.creations?.fresh))}
        {tile('wander', wanderCount ? `出门探索过 ${wanderCount} 次` : '还没出门探索过', <i className="kin-art-horizon" />, isFresh(sum?.wander?.latest))}
        {tile('memories', '她记得你们聊过的事', <Constellation />)}
        {tile('calendar', week.note, week.art)}
        {tile('window-notes', notesEnabled === false ? '在设置里开启' : notesCount ? `${notesCount} 段小记` : '这一段的我们')}
        {tile('memes', memesCount ? `${memesCount} 张表情` : '收集和整理表情包')}
        {tile('impressions', impressionsNote, <i className="kin-art-impressions" />)}
      </div>
    </div>
  )
}

const clip = (text: string, length: number) => (text.length > length ? text.slice(0, length) + '…' : text)

/** A few stars and the lines between them: her memories, joined up. */
function Constellation() {
  const stars: [number, number][] = [[14, 66], [30, 36], [48, 54], [64, 22], [82, 44], [96, 16]]
  return (
    <svg className="kin-art-constellation" viewBox="0 0 110 80" aria-hidden="true">
      <polyline points={stars.map(([x, y]) => `${x},${y}`).join(' ')} />
      {stars.map(([x, y]) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2.2" />)}
    </svg>
  )
}

function Quiet({ children }: { children: ReactNode }) {
  return <p className="kin-quiet">{children}</p>
}

function Failed({ error, retry }: { error: string; retry: () => void }) {
  return <p className="kin-quiet">没读出来：{error} <button type="button" className="kin-link" onClick={retry}>再试一次</button></p>
}

export function Wishes({ wishes, talk }: { wishes: Wish[]; talk?: (text: string) => void }) {
  return (
    <ul className="kin-list kin-list-scroll" tabIndex={0}>
      {wishes.map((wish) => (
        <li key={wish.id} className="kin-list-item">
          <span className="kin-list-body">
            {wish.kind && WISH_KINDS[wish.kind] ? <span className="kin-tag">{WISH_KINDS[wish.kind]}</span> : null}
            {wish.content ?? wish.topic}
            <span className="kin-dim"> · {WISH_STATES[wish.status] ?? wish.status}</span>
          </span>
          {talk ? (
            <button type="button" className="kin-say-btn" onClick={() => talk(`看到你的心愿「${wish.content ?? wish.topic}」，想和你聊聊这个`)}>
              <Bubble size={13} /> 和她说说
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

function WishesView({ home, toDay, talk }: { home: Home | undefined; toDay: (at: string) => void; talk?: (text: string) => void }) {
  const wishes = home?.state.desires.filter(activeWish) ?? []
  const plans = home?.plans.filter((plan) => !['done', 'completed', 'abandoned', 'cancelled'].includes(plan.status)) ?? []
  return (
    <>
      <Outing kind="creation" />
      <section className="kin-card">
        {wishes.length ? <Wishes wishes={wishes} talk={talk} /> : <Quiet>还没有特别想做的事。想做什么，是她自己在心里慢慢长出来的。</Quiet>}
      </section>
      <Creations talk={talk} />
      {plans.length ? (
        <section className="kin-card">
          <h3 className="kin-card-title">在做的计划</h3>
          <ul className="kin-list kin-list-scroll" tabIndex={0}>
            {plans.map((plan) => (
              <li key={plan.id}>
                {plan.title ?? plan.goal}<span className="kin-dim"> · {PLAN_STATES[plan.status] ?? plan.status}{plan.steps?.some((step) => step.state === 'completed') ? ` · 已完成 ${plan.steps.filter((step) => step.state === 'completed').length}/${plan.steps.length} 步` : ''}</span>
                {plan.steps?.filter((step) => !['completed', 'abandoned'].includes(step.state)).map((step) => <p key={step.id} className="kin-plan-step">
                  <span className="kin-tag">{STEP_STATES[step.state] ?? step.state}</span>{step.goal}
                  {step.execution?.host_gate?.state === 'blocked' ? <span className="kin-dim"> · {CONTACT_HOLDS[step.execution.host_gate.reason ?? ''] ?? '暂时无法主动联系'}</span> : null}
                  {step.not_before && !['completed', 'abandoned'].includes(step.state) ? (
                    <> · <button type="button" className="kin-link" aria-label={`在日程上看 ${calendarDay(step.not_before)}`} onClick={() => toDay(step.not_before!)}>{calendarDay(step.not_before)} {clock(step.not_before)}</button></>
                  ) : null}
                </p>)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}

function artifactKind(name: string): 'image' | 'frame' | 'text' | 'link' {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : ''
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image'
  if (['.html', '.htm', '.svg'].includes(ext)) return 'frame'
  if (['.md', '.txt', '.json', '.csv', '.py', '.js'].includes(ext)) return 'text'
  return 'link'
}

const formatBytes = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`)

function Creations({ talk }: { talk?: (text: string) => void }) {
  const { data, error, reload } = useApi<{ creations: CreationItem[] }>('api/kin/creations', 60_000)
  const [preview, setPreview] = useState<{ itemId: string; artifact: CreationArtifact }>()
  const [entry, setEntry] = useState<{ text?: string; error?: string; loading?: boolean }>()
  const textRequest = useRef(0)
  const [rawMd, setRawMd] = useState<Record<string, boolean>>({})

  if (!data) return error ? <Failed error={error} retry={() => void reload()} /> : null
  if (!data.creations.length) return error ? <Failed error={error} retry={() => void reload()} /> : null

  const loadText = (path: string) => {
    const request = ++textRequest.current
    setEntry({ loading: true })
    void fetch('api/kin/creations/file?path=' + encodeURIComponent(path), { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status}`)
        return res.text()
      })
      .then((text) => { if (request === textRequest.current) setEntry({ text }) })
      .catch(() => { if (request === textRequest.current) setEntry({ error: '没能打开这件文件' }) })
  }

  const openArtifact = (itemId: string, artifact: CreationArtifact) => {
    if (preview?.itemId === itemId && preview.artifact.path === artifact.path) return setPreview(undefined)
    setPreview({ itemId, artifact })
    if (artifactKind(artifact.name) === 'text') loadText(artifact.path)
  }

  return (
    <section className="kin-card">
      <h3 className="kin-card-title"><Craft size={15} /> 她的手作匣</h3>
      {error ? <StaleBanner error={error} retry={reload} label="手作暂时没刷新出来" /> : null}
      <div className="kin-creations">
        {data.creations.map((item) => (
          <article key={item.id} className="kin-creation">
            <div className="kin-creation-head">
              <strong>{item.title}</strong>
              {item.finished_at ? <span className="kin-dim">{ago(item.finished_at)}</span> : null}
            </div>
            {item.summary ? <p className="kin-creation-summary">{item.summary}</p> : null}
            {item.artifacts.length ? (
              <div className="kin-creation-files">
                {item.artifacts.map((art) => {
                  const active = preview?.itemId === item.id && preview.artifact.path === art.path
                  return (
                    <button key={art.path} type="button" className="kin-chip" data-active={active ? '' : undefined} onClick={() => openArtifact(item.id, art)}>
                      {art.name}{art.bytes ? ` · ${formatBytes(art.bytes)}` : ''}
                    </button>
                  )
                })}
              </div>
            ) : null}
            {preview?.itemId === item.id ? (() => {
              const art = preview.artifact
              const src = 'api/kin/creations/file?path=' + encodeURIComponent(art.path)
              const kind = artifactKind(art.name)
              if (kind === 'image') return <div className="kin-creation-preview"><img src={src} alt={art.name} /></div>
              if (kind === 'frame') return <div className="kin-creation-preview"><iframe className="kin-creation-frame" sandbox="allow-scripts" src={src} title={art.name} /></div>
              if (kind === 'text') {
                const isMd = art.name.toLowerCase().endsWith('.md')
                const showRaw = Boolean(rawMd[art.path])
                return (
                  <div className="kin-paper kin-creation-preview">
                    {entry?.loading ? <span className="kin-dim">正在翻开…</span>
                      : entry?.error ? (
                        <span className="kin-error">
                          {entry.error}{' '}
                          <button type="button" className="kin-link" onClick={() => loadText(art.path)}>重试</button>
                        </span>
                      ) : isMd ? (
                        <>
                          <div className="kin-creation-md-bar">
                            <button type="button" className="kin-link" onClick={() => setRawMd((now) => ({ ...now, [art.path]: !now[art.path] }))}>
                              {showRaw ? '查看排版' : '查看源码'}
                            </button>
                          </div>
                          {showRaw ? <pre className="kin-creation-text">{entry?.text ?? ''}</pre> : <RichText text={entry?.text ?? ''} />}
                        </>
                      ) : <pre className="kin-creation-text">{entry?.text ?? ''}</pre>}
                  </div>
                )
              }
              return <div className="kin-creation-preview"><a className="kin-link" href={src} target="_blank" rel="noopener noreferrer">在新窗口打开 {art.name}</a></div>
            })() : null}
            {talk ? (
              <div className="kin-creation-foot">
                <button type="button" className="kin-say-btn" onClick={() => talk(`刚看了你做的「${item.title}」，好喜欢！和我讲讲你是怎么做的吧`)}>
                  <Bubble size={13} /> 和她聊聊这件作品
                </button>
              </div>
            ) : null}
          </article>
        ))}
      </div>
    </section>
  )
}

function Wander({ talk }: { talk?: (text: string) => void }) {
  const { data, error, reload } = useApi<Explore>('api/kin/explore', 30_000)
  if (!data) return error ? <Failed error={error} retry={() => void reload()} /> : <Quiet>正在翻她的探索笔记…</Quiet>
  const curious = data.wishes.filter(activeWish)
  const findings = data.findings.filter((item) => item.result?.summary)
  const controlsCard = data.controls ? <ExploreControlsCard controls={data.controls} onSaved={reload} /> : null
  if (!curious.length && !data.explorations.length && !findings.length) {
    return (
      <>
        {error ? <StaleBanner error={error} retry={reload} label="探索笔记暂时没刷新出来" /> : null}
        <Outing kind="exploration" />
        {controlsCard}
        <Quiet>她还没出门探索过。有想弄明白的事时，她会自己去查，回来讲给你听。</Quiet>
      </>
    )
  }
  return (
    <>
      {error ? <StaleBanner error={error} retry={reload} label="探索笔记暂时没刷新出来" /> : null}
      <Outing kind="exploration" />
      {controlsCard}
      {curious.length ? <section className="kin-card"><h3 className="kin-card-title">想弄明白的</h3><Wishes wishes={curious} talk={talk} /></section> : null}
      {data.explorations.length ? (
        <section className="kin-card">
          <h3 className="kin-card-title">探索过的</h3>
          <ul className="kin-list kin-list-scroll" tabIndex={0}>
            {data.explorations.map((item) => <li key={item.source_id}>{item.title ?? item.text}<span className="kin-dim"> · {ago(item.at)}{item.state ? ` · ${EXPLORE_STATES[item.state] ?? item.state}` : ''}</span></li>)}
          </ul>
        </section>
      ) : null}
      {findings.length ? (
        <section className="kin-card">
          <h3 className="kin-card-title">带回来的发现</h3>
          <ul className="kin-list kin-list-scroll" tabIndex={0}>
            {findings.map((item, i) => (
              <li key={item.id ?? i} className="kin-list-item">
                <span className="kin-list-body">{item.result!.summary}</span>
                {talk ? (
                  <button type="button" className="kin-say-btn" onClick={() => talk(`看到你出门带回来的发现「${clip(item.result!.summary!, 28)}」，想听你多说说`)}>
                    <Bubble size={13} /> 和她聊聊
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}

function DiaryView({ openSettings }: { openSettings: () => void }) {
  const { data, error, loading, reload, more, retry } = useDiary()
  if (!data) return error ? <Failed error={error} retry={retry} /> : <Quiet>正在翻她的日记本…</Quiet>
  const replying = data.replies === 'enabled'
  return (
    <>
      {data.entries.length ? data.entries.map((entry) => (
        <DiaryPage key={entry.source_id} entry={entry} replying={replying} onReplied={reload} />
      )) : <Quiet>她还没写日记。安静下来的时候，她会写下这一天。</Quiet>}
      {error ? <Failed error={error} retry={retry} /> : null}
      {data.cursor != null ? <p className="kin-footnote"><button type="button" className="kin-btn" disabled={loading} onClick={more}>{loading ? '正在翻下一页…' : '看更早的日记'}</button></p> : null}
      {!replying && data.entries.length ? (
        <p className="kin-footnote">想回她的日记？<button type="button" className="kin-link" onClick={openSettings}>在设置里打开「日记可以回复」</button></p>
      ) : null}
    </>
  )
}

function DiaryPage({ entry, replying, onReplied }: { entry: DiaryEntry; replying: boolean; onReplied: () => void }) {
  const [text, setText] = useState('')
  const [error, setError] = useState<string>()
  const [sending, setSending] = useState(false)
  const reply = () => {
    if (sending || !text.trim()) return
    setSending(true)
    api('api/kin/diary/reply', { reflection_id: entry.source_id, text: text.trim() })
      // Words typed while it was on its way stay.
      .then(() => { setText((now) => (now === text ? '' : now)); setError(undefined); onReplied() })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setSending(false))
  }
  return (
    <article className="kin-paper">
      <header className="kin-page-head">
        <span>{day(entry.at)} {clock(entry.at)}</span>
        {entry.topic ? <span className="kin-tag">{entry.topic}</span> : null}
      </header>
      <p className="kin-voice">{entry.text}</p>
      {entry.replies.map((answer) => (
        <p key={answer.source_id} className="kin-reply"><span>你回她</span>{answer.text}</p>
      ))}
      {replying ? (
        <div className="kin-inline-form">
          <input value={text} placeholder="回她一句…" aria-label="回复这篇日记" onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) reply() }} />
          <button type="button" className="kin-btn" onClick={reply} disabled={sending}>回她</button>
        </div>
      ) : null}
      {error ? <p className="kin-error">{error}</p> : null}
    </article>
  )
}

function DreamsView({ openSettings }: { openSettings: () => void }) {
  const { data, error, reload } = useApi<Dreams>('api/kin/dreams', 30_000)
  if (!data) return error ? <Failed error={error} retry={() => void reload()} /> : <Quiet>正在想她梦见过什么…</Quiet>
  return (
    <>
      {error ? <StaleBanner error={error} retry={reload} label="梦境暂时没刷新出来" /> : null}
      {data.dreams.map((dream) => (
        <article key={dream.source_id} className="kin-dream">
          <header className="kin-page-head"><Moon size={13} /><span>{night(dream.at)}</span></header>
          <p className="kin-voice">{dream.text}</p>
        </article>
      ))}
      {!data.dreams.length ? (
        data.generation_enabled ? <Quiet>还没有梦。安静的夜里，她也许会梦到点什么。</Quiet>
          : <Quiet>她还不会做梦。<button type="button" className="kin-link" onClick={openSettings}>在设置里打开「会做梦」</button></Quiet>
      ) : null}
    </>
  )
}

function LettersView({ openSettings }: { openSettings: () => void }) {
  const { data, error, reload } = useApi<Letters>('api/kin/letters', 30_000)
  const [text, setText] = useState('')
  const [unlock, setUnlock] = useState(isoDay(30))
  const [problem, setProblem] = useState<string>()
  const [sealing, setSealing] = useState(false)
  const [bodies, setBodies] = useState<Record<string, { loading?: boolean; text?: string; error?: string }>>({})
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({})
  if (!data) return error ? <Failed error={error} retry={() => void reload()} /> : <Quiet>正在看信箱…</Quiet>
  const toggleLetter = (id: string) => {
    const next = !openIds[id]
    setOpenIds((now) => ({ ...now, [id]: next }))
    if (next && !bodies[id]?.text && !bodies[id]?.loading) {
      setBodies((now) => ({ ...now, [id]: { loading: true } }))
      void api<{ text: string }>('api/kin/letters/read', { id })
        .then((res) => setBodies((now) => ({ ...now, [id]: { text: res.text } })))
        .catch((err: Error) => setBodies((now) => ({ ...now, [id]: { error: err.message } })))
    }
  }
  const seal = () => {
    if (sealing) return
    if (!text.trim()) return setProblem('先写点什么吧')
    setSealing(true)
    api('api/kin/letters', { text: text.trim(), unlock_at: unlock })
      // Words written while it was on its way stay.
      .then(() => { setText((now) => (now === text ? '' : now)); setProblem(undefined); invalidateApi('api/kin/letters'); void reload() })
      .catch((reason: Error) => setProblem(reason.message || '没封上。拆信的日子要在明天到一年之内'))
      .finally(() => setSealing(false))
  }
  return (
    <>
      {error ? <StaleBanner error={error} retry={reload} label="信箱暂时没刷新出来" /> : null}
      {data.enabled ? (
        <section className="kin-paper kin-writing">
          <textarea className="kin-letter" value={text} rows={5} placeholder="写给那一天的她…"
            onChange={(event) => { setText(event.target.value); setProblem(undefined) }} />
          <div className="kin-inline-form">
            <label className="kin-date">那天才能拆
              <input type="date" value={unlock} min={isoDay(1)} max={isoDay(365)} onChange={(event) => setUnlock(event.target.value)} />
            </label>
            <button type="button" className="kin-seal-btn" onClick={seal} disabled={sealing} aria-label="封好这封信">封</button>
          </div>
          {problem ? <p className="kin-error">{problem}</p> : null}
        </section>
      ) : (
        <Quiet>时光信还没打开。<button type="button" className="kin-link" onClick={openSettings}>在设置里打开「时光信与暗房」</button></Quiet>
      )}
      {data.items.map((item) => {
        const opened = item.state === 'opened'
        const expanded = Boolean(openIds[item.id])
        const body = bodies[item.id]
        return (
          <div key={item.id} className="kin-envelope" data-state={item.state}>
            <Mail size={18} />
            <div className="kin-envelope-body">
              <div className="kin-envelope-head">
                <div>
                  <p>{item.kind === 'letter'
                    ? (item.state === 'sealed' ? `一封 ${calendarDay(item.unlock_at)} 才能拆的信` : `${day(item.created_at)}写的信，已经拆开了`)
                    : (item.state === 'sealed' ? `她锁起来的一篇日记，${calendarDay(item.unlock_at)} 才打开` : '她锁起来的日记打开了')}</p>
                  <span className="kin-dim">{item.kind === 'letter' ? '你' : '她'}写于 {day(item.created_at)}</span>
                </div>
                {opened ? (
                  <button type="button" className="kin-btn" onClick={() => toggleLetter(item.id)}>
                    {expanded ? '收起' : '拆开重读'}
                  </button>
                ) : null}
              </div>
              {opened && expanded ? (
                <div className="kin-paper kin-letter-body">
                  {body?.loading ? <p className="kin-dim">正在拆开这页信纸…</p>
                    : body?.error ? <p className="kin-error">{body.error}</p>
                    : <p className="kin-voice">{body?.text ?? ''}</p>}
                </div>
              ) : null}
            </div>
          </div>
        )
      })}
    </>
  )
}

const FREQUENCIES: { id: string; label: string }[] = [
  { id: 'emotion-driven', label: '随心情' },
  { id: 'low', label: '偶尔出门' },
  { id: 'normal', label: '随兴致走走' },
  { id: 'high', label: '多出去逛逛' },
]

function ExploreControlsCard({ controls, onSaved }: { controls: ExploreControls; onSaved: () => void }) {
  const [paused, setPaused] = useState(controls.paused)
  const [directions, setDirections] = useState(controls.directions)
  const [frequency, setFrequency] = useState(controls.frequency)
  const [minInterval, setMinInterval] = useState(controls.minIntervalMinutes)
  const [newDir, setNewDir] = useState('')
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string>()

  useEffect(() => {
    setPaused(controls.paused)
    setDirections(controls.directions)
    setFrequency(controls.frequency)
    setMinInterval(controls.minIntervalMinutes)
  }, [controls])

  const patch = (body: Partial<Pick<ExploreControls, 'paused' | 'directions' | 'frequency' | 'minIntervalMinutes'>>) => {
    setSaving(true)
    setProblem(undefined)
    void api('api/kin/explore/controls', body)
      .then(() => { invalidateApi('api/kin/explore'); onSaved() })
      .catch((reason: Error) => {
        setPaused(controls.paused)
        setDirections(controls.directions)
        setFrequency(controls.frequency)
        setMinInterval(controls.minIntervalMinutes)
        setProblem(reason.message)
      })
      .finally(() => setSaving(false))
  }

  const addDirection = () => {
    const trimmed = newDir.trim()
    if (!trimmed || directions.includes(trimmed)) { setNewDir(''); return }
    const next = [...directions, trimmed]
    setDirections(next)
    setNewDir('')
    patch({ directions: next })
  }

  const removeDirection = (tag: string) => {
    const next = directions.filter((d) => d !== tag)
    setDirections(next)
    patch({ directions: next })
  }

  return (
    <section className="kin-card kin-explore-controls">
      <div className="kin-card-bar">
        <h3 className="kin-card-title">好奇心与出门节奏</h3>
        <button type="button" role="switch" aria-checked={!paused} aria-label="允许自主出门探索" className="kin-switch" disabled={saving}
          onClick={() => { const next = !paused; setPaused(next); patch({ paused: next }) }} />
      </div>
      <p className="kin-hint">{paused ? '已先暂停自主出门；想让她再出去逛逛时打开开关就行。' : '闲下来或对某件事好奇时，她会自己挑时机出门看看。'}</p>
      {controls.interests.length ? (
        <div className="kin-explore-interests" aria-label="最近感兴趣的方向">
          <span className="kin-dim">最近在意：</span>
          {controls.interests.slice(0, 10).map((it) => (
            <span key={`${it.kind}:${it.tag}`} className="kin-tag" title={`${it.kind} · ${Math.round(it.strength * 100)}%`}>{it.tag}</span>
          ))}
        </div>
      ) : null}
      <div className="kin-switch-row">
        <div><p>出门频率</p><span className="kin-dim">控制两次探索的节奏与最短间隔</span></div>
        <span className="kin-hours">
          <select className="kin-effort" value={frequency} aria-label="探索频率" disabled={saving}
            onChange={(e) => { setFrequency(e.target.value); patch({ frequency: e.target.value }) }}>
            {FREQUENCIES.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            {!FREQUENCIES.some((f) => f.id === frequency) ? <option value={frequency}>{frequency}</option> : null}
          </select>
          <select className="kin-effort" value={minInterval} aria-label="最短间隔" disabled={saving}
            onChange={(e) => { const v = Number(e.target.value); setMinInterval(v); patch({ minIntervalMinutes: v }) }}>
            {[30, 60, 120, 240, 480, 720].map((m) => <option key={m} value={m}>{m < 60 ? `${m} 分钟` : `${m / 60} 小时`}</option>)}
            {![30, 60, 120, 240, 480, 720].includes(minInterval) ? <option value={minInterval}>{minInterval} 分钟</option> : null}
          </select>
        </span>
      </div>
      <div className="kin-explore-dirs">
        <span className="kin-dim">给她的探索方向：</span>
        <div className="kin-meme-tags">
          {directions.map((tag) => (
            <span key={tag} className="kin-chip kin-dir-chip">
              {tag}
              <button type="button" className="kin-dir-del" aria-label={`移除方向「${tag}」`} disabled={saving} onClick={() => removeDirection(tag)}>×</button>
            </span>
          ))}
        </div>
        <div className="kin-inline-form">
          <input value={newDir} placeholder="加一个想让她多看看的方向…" aria-label="新增探索方向"
            onChange={(e) => setNewDir(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) addDirection() }} />
          <button type="button" className="kin-btn" disabled={saving || !newDir.trim()} onClick={addDirection}>加上</button>
        </div>
      </div>
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

const WINDOW_NOTE_PREFIX_RE = /^(?:上一段对话留给自己的小便签|这是我(?:在)?上一段对话(?:里)?写给自己的便签[^：\n]*)[：:]\s*/

export function cleanWindowNoteSummary(summary: string): string {
  return summary.replace(WINDOW_NOTE_PREFIX_RE, '').replace(/^\n+/, '')
}

function WindowNotesView({ openSettings }: { openSettings: () => void }) {
  const { data, error, reload } = useApi<WindowNotes>('api/kin/window-notes', 60_000)
  if (!data) return error ? <Failed error={error} retry={() => void reload()} /> : <Quiet>正在翻这一段的记录…</Quiet>
  return (
    <>
      {error ? <StaleBanner error={error} retry={reload} label="小记暂时没刷新出来" /> : null}
      {!data.enabled ? (
        <Quiet>「这一段的我们」还没打开。<button type="button" className="kin-link" onClick={openSettings}>在设置里打开「这一段的我们」</button></Quiet>
      ) : data.notes.length ? (
        data.notes.map((note) => (
          <article key={note.id} className="kin-paper">
            <header className="kin-page-head">
              <span>{day(note.created_at)} {clock(note.created_at)}</span>
              {note.exchanges ? <span className="kin-tag">{note.exchanges} 轮对话</span> : null}
            </header>
            <p className="kin-voice">{cleanWindowNoteSummary(note.summary)}</p>
          </article>
        ))
      ) : (
        <Quiet>一段聊天过去后，她会悄悄给这一段写个小记。</Quiet>
      )}
    </>
  )
}

/** One memory: what, who said it to whom, when; owner can correct, quiet, mark memorable, or permanently erase it. */
interface CleanupReceipt {
  ok?: boolean
  deleted?: boolean
  cleanup?: 'pending' | 'complete'
  cleanup_error?: string
  job_ids?: string[]
  jobIds?: string[]
  record_ids?: string[]
  source_ids?: string[]
}

// The list outlives a deleted row. Reconcile the whole queue on entry and after the last known job.
function useCleanupProgress() {
  const [progress, setProgress] = useState<CleanupReceipt>()
  const [error, setError] = useState<string>()
  const latest = useRef(0)
  async function check(jobs?: string[]) {
    const seq = ++latest.current
    try {
      const result = await api<CleanupReceipt>('api/kin/memories/action', { action: 'cleanup-status',
        ...(jobs?.length && { job_ids: jobs }) })
      if (seq !== latest.current) return
      if (jobs?.length && result.cleanup === 'complete') return void check()
      setProgress(result.cleanup === 'pending' || result.cleanup_error ? result : undefined)
      setError(undefined)
    } catch (e) {
      if (seq === latest.current) setError((e as Error).message)
    }
  }
  useEffect(() => {
    const refresh = () => void check()
    refresh()
    window.addEventListener('focus', refresh)
    return () => { latest.current++; window.removeEventListener('focus', refresh) }
  }, [])
  useEffect(() => {
    if (!progress && !error) return
    const timer = setInterval(() => void check(progress?.job_ids ?? progress?.jobIds), 5000)
    return () => clearInterval(timer)
  }, [progress, error])
  const track = (receipt: CleanupReceipt) => {
    if (receipt.cleanup !== 'pending' && !receipt.cleanup_error) return
    latest.current++
    setProgress(previous => previous ? {
      cleanup: 'pending', cleanup_error: receipt.cleanup_error || previous.cleanup_error,
      job_ids: [...new Set([...(previous.job_ids ?? previous.jobIds ?? []), ...(receipt.job_ids ?? receipt.jobIds ?? [])])],
    } : receipt)
    setError(undefined)
  }
  const notice = progress || error ? <div className="kin-card" role="status">
    {progress?.cleanup_error ? <span className="kin-error">关联内容清理失败，{progress.cleanup_error}</span>
      : progress ? '正在清理关联内容' : null}
    {error && <span className="kin-error"> 暂时无法核对清理进度，{error}</span>}
    {' '}<button type="button" className="kin-link" onClick={() => void check()}>刷新进度</button>
  </div> : null
  return { track, notice }
}

function Remembered({ memory, onCorrected, onDeleted }: {
  memory: Memory; onCorrected: () => void; onDeleted: (id: string, receipt: CleanupReceipt) => void
}) {
  const [text, setText] = useState<string>()
  const [error, setError] = useState<string>()
  const [statusNote, setStatusNote] = useState<string>()
  const [sending, setSending] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [quiet, setQuiet] = useState(Boolean(memory.quiet))
  const [memorable, setMemorable] = useState(Boolean(memory.memorable))

  const correct = () => {
    if (sending || !text?.trim()) return
    setSending(true)
    setError(undefined)
    api('api/kin/correct', { id: memory.id, text: text.trim(), memory: memory.text })
      // Words typed while it was on its way keep the form open.
      .then(() => { setText((now) => (now === text ? undefined : now)); setError(undefined); onCorrected() })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setSending(false))
  }

  const runAction = (action: 'quiet' | 'unquiet' | 'memorable' | 'delete') => {
    if (sending || !memory.id) return
    setSending(true)
    setError(undefined)
    setStatusNote(undefined)
    const id = memory.id
    void api<CleanupReceipt>('api/kin/memories/action', { action, id, ...(memory.kind ? { kind: memory.kind } : {}) })
      .then(receipt => {
        if (action === 'quiet') { setQuiet(true); setStatusNote('已记下不再主动提起') }
        else if (action === 'unquiet') { setQuiet(false); setStatusNote('已恢复可主动提起') }
        else if (action === 'memorable') { setMemorable(true); setStatusNote('已记在心上') }
        else if (action === 'delete') {
          setConfirmDelete(false)
          onDeleted(id, receipt)
          if (receipt.ok === false || receipt.deleted === false) setError('这条记忆未能完全删除，请重试。')
        }
      })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setSending(false))
  }

  return (
    <li className="kin-card">
      <p>{memory.basis && BASIS[memory.basis] ? <span className="kin-tag">{BASIS[memory.basis]}</span> : null}{memory.text}</p>
      <div className="kin-memory-foot">
        <span className="kin-dim">{[memory.at ? stamp(memory.at) : '', memory.who].filter(Boolean).join(' · ')}</span>
        {memory.id ? (
          <span className="kin-memory-acts">
            {text === undefined ? <button type="button" className="kin-link" disabled={sending} onClick={() => setText('')}>记错了</button> : null}
            <button type="button" className="kin-link" disabled={sending} onClick={() => runAction(quiet ? 'unquiet' : 'quiet')}>
              {quiet ? '恢复可提' : '不再主动提'}
            </button>
            <button type="button" className="kin-link" disabled={sending || memorable} onClick={() => runAction('memorable')}>
              {memorable ? '已记在心上' : '记在心上'}
            </button>
            <button type="button" className="kin-link kin-channel-danger" disabled={sending} onClick={() => setConfirmDelete((v) => !v)}>
              彻底删除
            </button>
          </span>
        ) : null}
      </div>
      {confirmDelete ? (
        <div className="kin-memory-confirm" role="alert">
          <span>确认后会同步抹除这条记忆，无法恢复。关联的归档和向量副本可能还需在后台清理。</span>
          <span className="kin-memory-acts">
            <button type="button" className="kin-link kin-channel-danger" disabled={sending} onClick={() => runAction('delete')}>{sending ? '删除中…' : '确认彻底删除'}</button>
            <button type="button" className="kin-link" disabled={sending} onClick={() => setConfirmDelete(false)}>取消</button>
          </span>
        </div>
      ) : null}
      {text !== undefined ? (
        <div className="kin-inline-form">
          <input autoFocus value={text} placeholder="哪里不对？对的是…" aria-label="更正这条记忆" onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) correct()
              if (event.key === 'Escape') setText(undefined)
            }} />
          <button type="button" className="kin-btn" onClick={correct} disabled={sending}>告诉她</button>
        </div>
      ) : null}
      {statusNote ? <p className="kin-dim">{statusNote}</p> : null}
      {error ? <p className="kin-error">{error}</p> : null}
    </li>
  )
}

function MemorySleep({ onRun }: { onRun: () => void }) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [canRun, setCanRun] = useState(false)
  const [error, setError] = useState<string>()
  const organize = async (run: boolean) => {
    setBusy(true)
    setError(undefined)
    try {
      if (run) {
        const result = await api<{ archived: number; synthesized: number }>('api/kin/memory/sleep/run', {})
        setNotice(`已归档 ${result.archived} 条，合成 ${result.synthesized} 条`)
        setCanRun(false)
        onRun()
      } else {
        const plan = await api<{
          examined: number; archive_proposed: unknown[]; synthesis_proposed: unknown[]; kept_ids: string[]
        }>('api/kin/memory/sleep/preview')
        const archive = plan.archive_proposed.length
        const synthesize = plan.synthesis_proposed.length
        setNotice(`共检查 ${plan.examined} 条 · 保留 ${plan.kept_ids.length} 条 · 拟归档 ${archive} 条 · 拟合成 ${synthesize} 条`)
        setCanRun(archive + synthesize > 0)
      }
    } catch (reason) {
      setNotice('')
      setCanRun(false)
      setError((reason as Error).message)
    } finally { setBusy(false) }
  }
  return (
    <div className="kin-topic-pills">
      <button type="button" className="kin-link" disabled={busy} onClick={() => organize(false)}>整理预览</button>
      <span role="status" className="kin-dim">{busy ? '处理中…' : notice}</span>
      {canRun && <button type="button" className="kin-btn" disabled={busy} onClick={() => organize(true)}>执行整理</button>}
      {error && <span className="kin-error">{error}</span>}
    </div>
  )
}

function Recall() {
  const [showEvents, setShowEvents] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ query: string; memories: Memory[] }>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const cleanup = useCleanupProgress()
  const topicList = useApi<{ topics: MemoryTopic[] }>('api/kin/memories/topics', 60_000)
  const topics = topicList.data?.topics ?? []
  const deleted = useRef(new Set<string>())
  const retained = (memory: Memory) => !memory.id || !deleted.current.has(memory.id)
  function onDeleted(id: string, receipt: CleanupReceipt) {
    cleanup.track(receipt)
    if (receipt.ok !== false && receipt.deleted !== false) deleted.current.add(id)
    for (const key of [...receipt.record_ids ?? [], ...receipt.source_ids ?? []]) deleted.current.add(key)
    setFound(last => last && { ...last, memories: last.memories.filter(retained) })
    invalidateApi('api/kin/memories/topics')
    void topicList.reload()
  }
  const reqSeq = useRef(0)
  const ask = (value = query) => {
    const trimmed = value.trim()
    if (!trimmed) return
    const seq = ++reqSeq.current
    setQuery(value)
    setError(undefined)
    setBusy(true)
    void api<{ memories: Memory[] }>('api/kin/recall', { query: trimmed })
      .then(({ memories }) => { if (seq === reqSeq.current) setFound({ query: trimmed, memories: memories.filter(retained) }) })
      .catch((reason: Error) => {
        if (seq !== reqSeq.current) return
        setError(reason.message || '回忆读不出来')
        setFound(undefined)
      })
      .finally(() => { if (seq === reqSeq.current) setBusy(false) })
  }
  const modes = (
    <div className="kin-cal-modes" role="group" aria-label="记忆视图">
      <button type="button" aria-pressed={!showEvents} onClick={() => setShowEvents(false)}>回忆检索</button>
      <button type="button" aria-pressed={showEvents} onClick={() => setShowEvents(true)}>事件脉络</button>
    </div>
  )
  if (showEvents) return <>{modes}{cleanup.notice}<MemoryEvents /></>
  return (
    <>
      {modes}
      {cleanup.notice}
      <MemorySleep onRun={() => {
        invalidateApi('api/kin/memories/')
        void topicList.reload()
        if (found) ask(found.query)
      }} />
      <div className="kin-search kin-glass">
        <Search size={16} />
        <input value={query} placeholder="问问她记不记得…" aria-label="回忆"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) ask() }} />
      </div>
      {topics.length ? (
        <div className="kin-topic-pills" aria-label="聊过的话题">
          {topics.slice(0, 14).map((topic) => (
            <button key={topic.id} type="button" className="kin-chip" data-active={found?.query === topic.title ? '' : undefined}
              onClick={() => ask(topic.title)}>
              {topic.title}{topic.count ? ` · ${topic.count}` : ''}
            </button>
          ))}
        </div>
      ) : null}
      {busy ? <Quiet>她在想…</Quiet> : null}
      {!busy && error ? <Failed error={error} retry={() => ask()} /> : null}
      {!busy && !error && found ? (
        found.memories.length ? (
          <ul className="kin-memories">
            {found.memories.map((memory, i) => <Remembered key={memory.id ?? i} memory={memory} onDeleted={onDeleted} onCorrected={() => ask(found.query)} />)}
          </ul>
        ) : <Quiet>关于「{found.query}」，她没想起什么。</Quiet>
      ) : null}
      {!found && !busy && !error ? <Quiet>她记得你们聊过的事。输入一个词、一个人或一段时间试试。</Quiet> : null}
    </>
  )
}

function MemoryEvents() {
  const [search, setSearch] = useState('')
  const query = useDebouncedQuery(search)
  const { data, error, reload } = useApi<{ events: MainMemoryEvent[] }>(
    `api/kin/memories/events?query=${encodeURIComponent(query)}&limit=30`,
  )
  const reloadEvents = useRef(reload)
  useEffect(() => { reloadEvents.current = reload }, [reload])
  const refresh = () => {
    invalidateApi('api/kin/memories/events')
    invalidateApi('api/kin/memories/event?')
    return reloadEvents.current()
  }
  return (
    <>
      <div className="kin-search kin-glass">
        <Search size={16} />
        <input type="search" value={search} placeholder="搜索 Kin 记下的事件…" aria-label="搜索 Kin 记下的事件"
          onChange={(e) => setSearch(e.target.value)} />
      </div>
      {error ? <StaleBanner label="事件没读出来" error={error} retry={reload} /> : null}
      {data?.events.length ? (
        <ul className="kin-memories" style={{ overflowWrap: 'anywhere' }}>
          {data.events.map((event) => (
            <MemoryEventRow key={`${event.id}:${event.revision}`} event={event} events={data.events} refresh={refresh} />
          ))}
        </ul>
      ) : !error ? <Quiet>{!data ? '正在翻她记下的事件…' : query ? '没找到匹配的事件。' : '她还没记下事件。'}</Quiet> : null}
    </>
  )
}

function MemoryEventRow({ event, events, refresh }: {
  event: MainMemoryEvent; events: MainMemoryEvent[]; refresh: () => Promise<void>
}) {
  const [view, setView] = useState<'detail' | 'edit' | 'merge'>()
  const detail = useApi<{ event: MainMemoryEventDetail }>(
    view === 'detail' ? `api/kin/memories/event?id=${encodeURIComponent(event.id)}` : undefined,
  )
  const expanded = view === 'detail'
  return (
    <li className="kin-card">
      <p className="kin-lane-title">{event.title}</p>
      <div className="kin-memory-foot">
        <span className="kin-dim">{day(event.occurred_at)} {clock(event.occurred_at)} · 第 {event.revision} 版</span>
        {!view || expanded ? (
          <span className="kin-memory-acts">
            <button type="button" className="kin-link" aria-expanded={expanded}
              onClick={() => setView(expanded ? undefined : 'detail')}>{expanded ? '收起' : '展开详情'}</button>
            <button type="button" className="kin-link" onClick={() => setView('edit')}>编辑</button>
            {events.length > 1 ? <button type="button" className="kin-link" onClick={() => setView('merge')}>合并到…</button> : null}
          </span>
        ) : null}
      </div>
      {expanded ? (
        <>
          {detail.error ? <StaleBanner label="事件详情没读出来" error={detail.error} retry={detail.reload} /> : null}
          {detail.data ? <MemoryEventProgress event={detail.data.event} /> : !detail.error ? <Quiet>正在读取事件详情…</Quiet> : null}
        </>
      ) : null}
      {view === 'edit' || view === 'merge' ? (
        <MemoryEventForm event={event} merge={view === 'merge'} targets={events.filter((item) => item.id !== event.id)}
          close={() => setView(undefined)} refresh={refresh} />
      ) : null}
    </li>
  )
}

function MemoryEventProgress({ event }: { event: MainMemoryEventDetail }) {
  const sections = [
    ['结论', event.conclusions.map((item) => item.text)],
    ['待处理', event.pending.map((item) => item.text)],
    ['更正', event.corrections.map((item) => item.text)],
    ['尚未厘清', event.unresolved],
  ] as const
  return (
    <div style={{ marginTop: 10 }}>
      {event.narrative.length ? (
        <>
          <p className="kin-dim">时间进展</p>
          <ol className="kin-list" aria-label="时间进展">
            {event.narrative.map(({ text, basis }, i) => (
              <li key={i}>{basis ? <span className="kin-tag">{BASIS[basis] ?? basis}</span> : null}{text}</li>
            ))}
          </ol>
        </>
      ) : <p>{event.summaryText || event.text || '还没有记录进展。'}</p>}
      {sections.map(([label, items]) => items.length ? (
        <div key={label} style={{ marginTop: 8 }}>
          <p className="kin-dim">{label}</p>
          {items.map((text, i) => <p key={i}>{text}</p>)}
        </div>
      ) : null)}
    </div>
  )
}

function MemoryEventForm({ event, merge, targets, close, refresh }: {
  event: MainMemoryEvent; merge: boolean; targets: MainMemoryEvent[]; close: () => void; refresh: () => Promise<void>
}) {
  const [title, setTitle] = useState(event.title)
  const [text, setText] = useState(event.text)
  const [reason, setReason] = useState('')
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const target = targets.find((item) => item.id === targetId)
  useEffect(() => {
    if (merge && !target) {
      setTargetId(targets[0]?.id ?? '')
      setConfirming(false)
    }
  }, [merge, target, targets])
  const revise = async () => {
    if (busy) return
    const base = { id: event.id, expectedRevision: event.revision, reason: reason.trim() }
    const change = merge
      ? { action: 'merge', ...base, targetId: target?.id, targetRevision: target?.revision }
      : { action: 'correct', ...base, title: title.trim(), ...(text !== undefined ? { text } : {}) }
    setBusy(true)
    setError(undefined)
    try {
      await api('api/kin/memories/event/revise', change)
      await refresh()
      close()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="kin-channel-form" onSubmit={(e) => {
      e.preventDefault()
      if (merge) setConfirming(!!target)
      else if (title.trim()) void revise()
    }}>
      {merge ? (
        <label className="kin-inline-form"><span>合并到</span>
          <select value={targetId} disabled={busy} onChange={(e) => { setTargetId(e.target.value); setConfirming(false) }}>
            {targets.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>
      ) : (
        <>
          <label className="kin-inline-form"><span>标题</span>
            <input required value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="kin-inline-form"><span>内容</span>
            <textarea className="kin-imp-textarea" rows={3} value={text ?? ''} disabled={busy}
              onChange={(e) => setText(e.target.value)} />
          </label>
        </>
      )}
      <label className="kin-inline-form"><span>{merge ? '合并原因' : '修改原因'}</span>
        <input type="text" placeholder="可选" value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      </label>
      {confirming && target ? (
        <div className="kin-memory-confirm">
          <span>将「{event.title}」合并到「{target.title}」？</span>
          <span className="kin-memory-acts">
            <button type="button" className="kin-link kin-channel-danger" disabled={busy} onClick={() => void revise()}>确认合并</button>
            <button type="button" className="kin-link" disabled={busy} onClick={() => setConfirming(false)}>取消</button>
          </span>
        </div>
      ) : (
        <div className="kin-row-end">
          <button type="button" className="kin-link" disabled={busy} onClick={close}>取消</button>
          <button type="submit" className="kin-btn" data-primary="" disabled={busy || (merge ? !target : !title.trim())}>
            {merge ? '合并' : busy ? '保存中…' : '保存'}
          </button>
        </div>
      )}
      {error ? <p role="alert" className="kin-error">{error} <button type="button" className="kin-link" onClick={refresh}>刷新事件</button></p> : null}
    </form>
  )
}
