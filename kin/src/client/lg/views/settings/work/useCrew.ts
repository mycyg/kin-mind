/* Who helps her, and by which rules. Every change is written into the newest version of the whole, so that two windows do not undo each other. */
import { useRef } from 'react'
import { hasEmbeddedAgyEffort } from '../../../../steward/work-helpers.js'
import { beside, helperName, modelWord, tierWord } from '../../../words.js'
import {
  getOrchestratorConfig, invalidateApi, saveOrchestratorConfig,
  type LgOrchestratorConfig, type OrchestratorModelsData, type SpecialistModelOption,
} from '../../lg-fetch.js'
import { draftValue, useRead } from '../kit.js'
import { effortWord } from './Lane.js'
import { put, useDrafts, useGathered } from './tray.js'

export type Config = LgOrchestratorConfig
export type Helper = Config['specialists'][number]
export type Backend = Helper['backend']
export type Directory = OrchestratorModelsData
type Edit = (config: Config) => Config
/** What it thinks with: these change together. */
type Mind = Pick<Helper, 'backend' | 'model' | 'reasoningEffort' | 'binaryPath'>

const LABELS: Readonly<Partial<Record<keyof Helper, string>>> = {
  enabled: '', approvalMode: '审批权限', displayName: '显示名称', strengths: '擅长领域', weaknesses: '注意事项', notes: '备注',
}
const FIRST_NAMES: Readonly<Record<Backend, string>> = { 'claude-cli': 'claude', 'codex-cli': 'codex', 'agy-cli': 'agy', 'dsh-route': 'model', 'kin-ephemeral': 'helper' }
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const

export function modelsFor(backend: Backend, directory: Directory | undefined): SpecialistModelOption[] {
  const list = [...directory?.models[backend] ?? []]
  if (backend === 'claude-cli') for (const model of directory?.claudeReference ?? []) {
    const id = model.provider && model.id.startsWith(`${model.provider}/`) ? model.id.slice(model.provider.length + 1) : model.id
    if (!list.some((one) => one.id === id)) list.push({ ...model, id })
  }
  return list
}
/** The model decides by itself how hard it thinks. */
export const thinksItsOwnWay = ({ backend, model }: Mind, option: SpecialistModelOption | undefined): boolean =>
  backend === 'kin-ephemeral' || (backend === 'dsh-route' && model.startsWith('kin/')) ||
  (backend === 'agy-cli' && (hasEmbeddedAgyEffort(model) || !!option?.embeddedEffort || option?.effortCapability === 'embedded'))
export const effortsOf = (option: SpecialistModelOption | undefined): readonly string[] =>
  option?.effortCapability === 'unsupported' ? [] : option?.efforts ?? EFFORTS

/** The same mind with another model: what does not go with it is let go. */
export function rethink(mind: Mind, change: Partial<Mind>, directory: Directory | undefined): Mind {
  const next = { ...mind, ...change }
  if (next.backend !== mind.backend) {
    next.binaryPath = undefined
    const models = modelsFor(next.backend, directory)
    if (!models.some(({ id }) => id === next.model)) next.model = models[0]?.id ?? ''
  }
  const option = modelsFor(next.backend, directory).find(({ id }) => id === next.model)
  const fits = !thinksItsOwnWay(next, option) && (!next.reasoningEffort || effortsOf(option).includes(next.reasoningEffort))
  return fits ? next : { ...next, reasoningEffort: undefined }
}

/** As the host wants it: no empty lines, no measure where the model has none. */
function tidy(config: Config, directory: Directory | undefined): Config {
  return {
    ...config, claudeSensitiveTerms: (config.claudeSensitiveTerms ?? []).map((term) => term.trim()).filter(Boolean), claudeDesensitizeModel: config.claudeDesensitizeModel?.trim() || undefined,
    specialists: config.specialists.map((helper) => {
      const model = helper.model.trim()
      return thinksItsOwnWay(helper, modelsFor(helper.backend, directory).find(({ id }) => id === model)) ? { ...helper, model, reasoningEffort: undefined } : { ...helper, model }
    }),
  }
}

const mindOf = ({ backend, model, reasoningEffort, binaryPath }: Helper): Mind => ({ backend, model, reasoningEffort, binaryPath })
const JOINING = 'swarm.join.'

export function useCrew(directory: Directory | undefined) {
  const config = useRead(getOrchestratorConfig)
  const drafts = useDrafts()
  const latest = useRef({ config: config.data, directory })
  latest.current = { config: config.data, directory }
  const keep = useGathered<Edit>(async (edits) => {
    try {
      invalidateApi('api/kin/orchestrator/')
      const changed = edits.reduce((all, edit) => edit(all), await getOrchestratorConfig())
      config.accept(await saveOrchestratorConfig(tidy(changed, latest.current.directory)))
    } catch (error) {
      await config.reload()
      throw error
    }
  })
  /** What is kept stands there at once, before the answer is back. */
  const commit = (edit: Edit) => {
    if (latest.current.config) config.accept(edit(latest.current.config))
    return keep(edit)
  }

  const value = <K extends keyof Config>(field: K): Config[K] => draftValue(drafts, `swarm.${field}`, config.data![field])
  const set = <K extends keyof Config>(field: K, label: string, after: Config[K], say?: (value: Config[K]) => string) => put({
    key: `swarm.${field}`, label, before: config.data![field], after, say, commit: (one) => commit((all) => ({ ...all, [field]: one })),
  })

  const joining = Object.values(drafts).filter(({ key }) => key.startsWith(JOINING)).map(({ after }) => after as Helper)
  const known = config.data?.specialists ?? []
  const helpers = [
    ...known.filter(({ id }) => !draftValue(drafts, `swarm.crew.${id}.gone`, false)).map((helper) => {
      const own = (Object.keys(LABELS) as (keyof Helper)[]).map((field) => [field, draftValue(drafts, `swarm.crew.${helper.id}.${field}`, helper[field])] as const)
      return { ...helper, ...draftValue<Mind>(drafts, `swarm.crew.${helper.id}.mind`, mindOf(helper)), ...Object.fromEntries(own) } as Helper
    }),
    ...joining.filter(({ id }) => !known.some((helper) => helper.id === id)),
  ]
  const nameOf = (id: string): string => helperName(id, helpers)
  const isNew = (id: string): boolean => !known.some((helper) => helper.id === id)

  const join = (helper: Helper) => put<Helper | null>({
    key: JOINING + helper.id, label: helper.displayName || nameOf(helper.id), before: null, after: helper, say: (one) => one ? '新增' : '未添加',
    commit: (one) => commit((all) => one ? { ...all, specialists: [...all.specialists, one] } : all),
  })
  const edit = (id: string, change: Partial<Helper>) => (all: Config): Config => ({ ...all, specialists: all.specialists.map((helper) => helper.id === id ? { ...helper, ...change } : helper) })
  const change = (helper: Helper, field: keyof Helper, after: Helper[keyof Helper]) => {
    if (isNew(helper.id)) return join({ ...helper, [field]: after })
    const before = known.find(({ id }) => id === helper.id)![field]
    const words: Partial<Record<keyof Helper, (one: unknown) => string>> = { enabled: (on) => on ? '启用' : '停用', approvalMode: (mode) => tierWord(String(mode)), displayName: (name) => String(name || '未命名') }
    put<Helper[keyof Helper]>({
      key: `swarm.crew.${helper.id}.${field}`, label: beside(nameOf(helper.id), LABELS[field] ?? ''), before, after, say: words[field] ?? (() => '已修改'), commit: (one) => commit(edit(helper.id, { [field]: one })),
    })
  }
  const think = (helper: Helper, patch: Partial<Mind>) => {
    const after = rethink(mindOf(helper), patch, directory)
    if (isNew(helper.id)) return join({ ...helper, ...after })
    put<Mind>({
      key: `swarm.crew.${helper.id}.mind`, label: beside(nameOf(helper.id), '模型'), before: mindOf(known.find(({ id }) => id === helper.id)!), after,
      say: (mind) => [modelWord(mind.model, [{ models: modelsFor(mind.backend, directory) }]), effortWord(mind.reasoningEffort)].filter(Boolean).join('，') || '未选择',
      commit: (mind) => commit(edit(helper.id, mind)),
    })
  }
  const sendHome = (id: string) => {
    if (isNew(id)) return put<Helper | null>({ key: JOINING + id, label: nameOf(id), before: null, after: null, commit: async () => undefined })
    put({ key: `swarm.crew.${id}.gone`, label: nameOf(id), before: false, after: true, say: (gone) => gone ? '移除' : '保留', commit: () => commit((all) => ({ ...all, specialists: all.specialists.filter((helper) => helper.id !== id) })) })
  }
  /** Somebody new, with a name of its own and a model that is there. */
  const invite = (backend: Backend): string => {
    const taken = new Set([...known, ...helpers].map(({ id }) => id.toLowerCase())), first = FIRST_NAMES[backend]
    let id: string = first
    for (let n = 2; taken.has(id); n++) id = `${first}-${n}`
    join({ id, displayName: beside(helperName(first), id.slice(first.length + 1)), enabled: true, backend, model: modelsFor(backend, directory)[0]?.id ?? '', strengths: '', weaknesses: '', notes: '', approvalMode: 'human-approve' })
    return id
  }
  const changeId = (helper: Helper, id: string) => {
    if (!isNew(helper.id) || helper.id === id) return
    sendHome(helper.id)
    join({ ...helper, id })
  }
  return { config, value, set, helpers, nameOf, isNew, change, think, sendHome, invite, changeId }
}
export type CrewState = ReturnType<typeof useCrew>
