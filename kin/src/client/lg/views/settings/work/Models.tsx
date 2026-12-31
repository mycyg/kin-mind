/* Which model speaks when one talks to her, and which works when she does something. */
import { useRef } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { inARow, modelWord } from '../../../words.js'
import { getSettings, invalidateApi, saveModels, type Route, type Settings } from '../../lg-fetch.js'
import { draftValue, More, Row, useRead, type SectionProps } from '../kit.js'
import { useDoing } from './doing.js'
import { Lane } from './Lane.js'
import { Reading } from './parts.js'
import { put, useDrafts } from './tray.js'

type LaneName = 'chat' | 'task'
const LANES: Readonly<Record<LaneName, { readonly label: string }>> = {
  chat: { label: '对话模型' },
  task: { label: '后台任务模型' },
}
const many = (tokens: number): string => tokens.toLocaleString('zh-CN')

export function Models({ depth }: SectionProps) {
  const settings = useRead(getSettings)
  const drafts = useDrafts()
  const { doing, run } = useDoing()
  const latest = useRef<Settings>()
  latest.current = settings.data
  const show = (lane: LaneName, routes: Route[]) => {
    const now = latest.current
    if (now) settings.accept({ ...now, models: { ...now.models, lanes: { ...now.models.lanes, [lane]: { ...now.models.lanes[lane], routes } } } })
  }
  const change = (lane: LaneName, after: Route[]) => {
    const { catalog, lanes } = settings.data!.models
    put<Route[]>({
      key: `models.${lane}`, label: LANES[lane].label, before: lanes[lane].routes, after, say: (routes) => inARow(routes.map((route) => modelWord(route.model, catalog))) || '默认模型',
      commit: async (routes) => { show(lane, routes); await saveModels(lane, routes); invalidateApi('api/kin/settings'); await settings.reload() },
    })
  }
  return <Reading read={settings} lines={6}>{({ models }) => <>
    {(['chat', 'task'] as const).map((lane) => {
      const { routes, fallback, last } = models.lanes[lane]
      return <Lane key={lane} id={lane} draft={`models.${lane}`} {...LANES[lane]} routes={draftValue(drafts, `models.${lane}`, routes)} catalog={models.catalog} last={last} deep={depth === 'expert'}
        empty={fallback ? `默认模型 ${modelWord(fallback.model, models.catalog)}。` : '默认模型。'} change={(next) => change(lane, next)}/>
    })}
    <More depth={depth}>
      <Row label="模型列表"><GlassButton busy={doing === 'new'} onClick={() => void run('new', async () => { settings.accept(await getSettings(true)); pushToast('模型列表已刷新') }, 'read')}>刷新模型列表</GlassButton></Row>
    </More>
    {models.budget && <More depth={depth} expert>
      <Row id="budget" label="上下文预算" wide>
        <dl className="measures">
          <dt>最大输入窗口</dt><dd>{many(models.budget.inputWindow)} 词元</dd>
          <dt>自动压缩阈值</dt><dd>{many(models.budget.compactAt)} 词元</dd>
          {models.budget.idleCompactAt !== undefined && <><dt>空闲压缩阈值（{Math.round((models.budget.idleCompactMs ?? 3_600_000) / 60_000)} 分钟后）</dt><dd>{many(models.budget.idleCompactAt)} 词元</dd></>}
          <dt>最大输出上限</dt><dd>{many(models.budget.outputBudget)} 词元</dd>
          <dt>预留缓冲</dt><dd>{many(models.budget.headroom)} 词元</dd>
        </dl>
      </Row>
    </More>}
  </>}</Reading>
}
