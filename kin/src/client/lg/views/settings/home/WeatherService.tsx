/* Where the weather comes from, what it may cost, and the key to it. The key is never shown again once it is kept. */
import { useState } from 'react'
import { draftStore, stageDraft, useStore } from '../../../store.js'
import { GlassButton, Stepper } from '../../../ui/Controls.js'
import { Note } from '../../../ui/Quiet.js'
import { human, sayError, saySky, testSays, WORDS, weatherUseSays } from '../../../words.js'
import { getWeatherConfig, saveWeatherConfig, testWeather } from '../../lg-fetch.js'
import type { WeatherConfig, WeatherConfigPatch } from '../../lg-fetch.js'
import { Action, Field, More, Row, Select, settle, useRead, draftValue } from '../kit.js'
import type { SectionProps } from '../kit.js'

const PROVIDER = 'place.weather.provider'
const BUDGET = 'place.weather.budget'
type Login = NonNullable<WeatherConfigPatch['qweather']>

export function WeatherService(props: SectionProps) {
  const config = useRead(getWeatherConfig)
  const { data } = config
  if (!data) return <div className="set-part">{config.notice}</div>
  const kept = async (patch: WeatherConfigPatch): Promise<void> => {
    config.accept(await saveWeatherConfig(patch))
    await props.onRefreshAmbient(true)
  }
  return (
    <>
      <Source data={data} keep={kept} />
      <More depth={props.depth} expert>
        <Key data={data} keep={kept} />
      </More>
    </>
  )
}

interface PartProps {
  readonly data: WeatherConfig
  readonly keep: (patch: WeatherConfigPatch) => Promise<void>
}

function Source({ data, keep }: PartProps) {
  const drafts = useStore(draftStore, (state) => state)
  const provider = draftValue(drafts, PROVIDER, data.provider)
  const budget = draftValue(drafts, BUDGET, data.dailyBudget)
  const trouble = human(data.usageToday.lastError)
  return (
    <div className="set-part">
      <h3 className="micro">天气</h3>
      <Row id="weather" label="天气数据源" hint={weatherUseSays(data.usageToday) || undefined} dirty={provider !== data.provider}>
        <Select
          label="天气数据源"
          value={provider}
          choices={{ auto: WORDS.weather.auto, qweather: WORDS.weather.qweather, 'open-meteo': WORDS.weather['open-meteo'] }}
          change={(next) =>
            stageDraft({
              key: PROVIDER, label: '天气数据源', before: data.provider, after: next,
              say: (value) => WORDS.weather[value as WeatherConfig['provider']],
              onCommit: () => settle(PROVIDER, next, () => keep({ provider: next })),
            })
          }
        />
      </Row>
      {trouble ? <Note tone="warn">{trouble}</Note> : null}
      <Row label="每日请求上限" dirty={budget !== data.dailyBudget}>
        <Stepper
          label="每日请求上限"
          unit="次"
          min={50}
          max={2000}
          step={10}
          value={budget}
          onChange={(next) =>
            stageDraft({
              key: BUDGET, label: '每日请求上限', before: data.dailyBudget, after: next,
              say: (value) => `${String(value)} 次`,
              onCommit: () => settle(BUDGET, next, () => keep({ dailyBudget: next })),
            })
          }
        />
      </Row>
      <Row label="连接测试">
        <Try input={() => ({ provider, dailyBudget: budget })} />
      </Row>
    </div>
  )
}

/** Tries the connection and says beside the key what came of it. */
function Try({ input }: { readonly input: () => WeatherConfigPatch }) {
  const [said, setSaid] = useState<{ readonly text: string; readonly ok: boolean } | null>(null)
  return (
    <span className="set-try">
      {said ? <Note tone={said.ok ? 'ok' : 'bad'}>{said.text}</Note> : null}
      <Action
        run={async () => {
          setSaid(null)
          try {
            const result = await testWeather(input())
            setSaid({ ok: result.ok, text: [testSays(result), result.ok ? [WORDS.weather[result.provider], result.provider === 'open-meteo' && input().provider === 'qweather' ? '已切换至备用服务' : '', saySky(result)].filter(Boolean).join('，') : ''].filter(Boolean).join('，') })
          } catch (error) {
            setSaid({ ok: false, text: sayError(error, 'act') })
          }
        }}
      >
        测试连接
      </Action>
    </span>
  )
}

function Key({ data, keep }: PartProps) {
  const [draft, setDraft] = useState<Login>({})
  const now = { ...data.qweather, ...draft }
  const { authMode } = now
  const change = (patch: Login): void => setDraft((was) => ({ ...was, ...patch }))
  const changed = Object.keys(draft).length > 0
  const has = data.qweather.hasApiKey || data.qweather.hasPrivateKey
  const written = now.apiHost === data.qweather.apiHost && (authMode === 'jwt' ? data.qweather.hasPrivateKey : data.qweather.hasApiKey)
  const input = (): WeatherConfigPatch => ({
    provider: data.provider,
    dailyBudget: data.dailyBudget,
    qweather: {
      apiHost: now.apiHost,
      authMode,
      ...(authMode === 'jwt'
        ? { iss: now.iss?.trim(), kid: now.kid, sub: now.sub, privateKeyPem: draft.privateKeyPem?.trim() || undefined }
        : { apiKey: draft.apiKey?.trim() || undefined }),
    },
  })
  const secret = written ? '留空保持不变' : '粘贴凭据'
  return (
    <Row id="qweather" wide label="和风天气凭据" hint={written ? WORDS.weatherKey[data.qweather.keySource] : '未配置'}>
      <div className="set-fields">
        <Field label="API Host" value={now.apiHost} change={(apiHost) => change({ apiHost, apiKey: undefined, privateKeyPem: undefined })} />
        <label className="set-field">
          <span>认证方式</span>
          <Select label="认证方式" value={authMode} choices={WORDS.weatherLogin} change={(next) => change({ authMode: next })} />
        </label>
        {authMode === 'jwt' ? (
          <>
            <Field label="开发者 ID" value={now.iss} change={(iss) => change({ iss })} />
            <Field label="凭据 ID" value={now.kid} change={(kid) => change({ kid })} />
            <Field label="项目 ID" value={now.sub} change={(sub) => change({ sub })} />
            <label className="set-field" data-whole="">
              <span>Ed25519 私钥</span>
              <textarea className="area secret" autoComplete="off" spellCheck={false} placeholder={secret} value={draft.privateKeyPem ?? ''} onChange={(event) => change({ privateKeyPem: event.target.value })} />
            </label>
          </>
        ) : (
          <Field secret label="API Key" placeholder={secret} value={draft.apiKey} change={(apiKey) => change({ apiKey })} />
        )}
        {draft.apiHost !== undefined && draft.apiHost !== data.qweather.apiHost ? <Note>更换 API Host 后需重新填写凭据</Note> : null}
        <div className="set-keys">
          <Action
            primary
            disabled={!changed}
            run={async () => {
              await keep(input())
              setDraft({})
              return '已保存'
            }}
          >
            保存凭据
          </Action>
          <Try input={() => ({ ...input(), provider: 'qweather' })} />
          {changed ? <GlassButton tone="bare" onClick={() => setDraft({})}>取消</GlassButton> : null}
          {has && !changed ? (
            <Action danger confirm="清除后需重新填写凭据" run={async () => {
              await keep({ qweather: { clearSecret: true } })
              return '已清除'
            }}>
              清除
            </Action>
          ) : null}
        </div>
      </div>
    </Row>
  )
}
