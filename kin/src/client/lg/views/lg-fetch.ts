import { api, notifyVoiceConfigChanged } from '../../api.js'
import type {
  AppearanceData, ApprovalMode, Beat, CreationItem, DetectedToolsData, Diary, Dreams, ElsewhereTurn,
  Explore, ExploreControls, Feature, FsListData, FsPickResult, FsPurpose, Home, ImpressionItem,
  ImpressionRefreshResponse, ImpressionsResponse, Letter, Letters, MainMemoryEvent, MainMemoryEventDetail, McpBridgeEdit,
  McpBridgeStatus, MemeItem, Memory, MemoryCleanupStatus, MemoryTopic, OrchestratorConfigData,
  OrchestratorModelsData, OrchestratorStatusData, OwnerReply, PersonImpressionCard, QuotaResponse,
  Route, SeatState, Settings, SpecialistProfile, SpecialistTestResult, TraitItem, WeChatArchiveConversation,
  WeChatArchiveEvent, WeChatArchiveEventDetail, WeChatArchivePublicConfig, WeChatArchiveStatus,
  WorkLaunch, WaitingApproval, WeChatArchiveTimelineEntry, WindowNotes, Wish, Work, WorkOutput, WorkRoomMessage, WorkSummary,
  WorkspaceWatchStatus, WorldSummary,
} from '../../api.js'
import type { SceneId, WeatherSlug } from '../engine/types.js'

// Shared wire types only. The browser must never load the host's implementations.
import type { AmbientSnapshot, Weather35, SavedWeatherConfig } from '../../../ambient.js'
import type { AppearanceConfig } from '../../../appearance.js'
import type {
  CalendarReminder, CycleTracker, DailyPlan, Item as CalendarItem, Mark, RoutineView as CalendarRoutine,
} from '../../../calendar.js'
import type { Inbound, Transport } from '../../../channels/transport.js'
import type { VoiceConfig } from '../../../channels/voice.js'
import type { Delivery } from '../../../contact/deliveries.js'
import type { Group as ContactGroup, People, Person } from '../../../contact/people.js'
import type { Reach } from '../../../contact/proactive.js'
import type { Activity, Rules as ContactRules } from '../../../contact/rules.js'
import type { Finding } from '../../../health/checks.js'
import type { RearviewEntry, RearviewStats } from '../../../health/rearview.js'
import type { Mind } from '../../../mind.js'
import type { Checkpoint, CheckpointChanges } from '../../../steward/checkpoints.js'
import type { Outing as HostOuting } from '../../../steward/explore.js'
import type { GoalState } from '../../../steward/goal.js'
import type { RecipeMatch } from '../../../steward/recipes.js'
import type { RoomEvent } from '../../../steward/room.js'
import type { KinSkillEntry } from '../../../steward/skills.js'
import type { TaskAllowRule } from '../../../steward/work.js'
import type { WorkspaceActivity, WorkspaceWatchConfig } from '../../../steward/workspace-watch.js'
import type { Reply } from '../../../timeline.js'
import type { WeChatArchiveConfig } from '../../../wechat-archive/index.js'

export * from '../../api.js'
export type {
  AmbientSnapshot, CalendarItem, CalendarReminder, CalendarRoutine, Checkpoint, CheckpointChanges,
  ContactGroup, ContactRules, CycleTracker, DailyPlan, Delivery, GoalState, KinSkillEntry, Mark, People,
  Person, Reach, RearviewEntry, RearviewStats, RecipeMatch, SceneId, TaskAllowRule, VoiceConfig,
  Weather35, WeatherSlug, WorkspaceActivity, WorkspaceWatchConfig,
}

type Query = Record<string, string | number | boolean | undefined | null>
type Saved = { saved: true }
type Ok = { ok: true }

export function apiUrl(path: string): string {
  return path.replace(/^\/+/, '')
}

function queryUrl(path: string, params?: Query): string {
  const route = apiUrl(path)
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value != null) query.set(key, String(value))
  }
  return query.size ? route + (route.includes('?') ? '&' : '?') + query : route
}

export function get<T>(path: string, params?: Query): Promise<T> {
  return api<T>(queryUrl(path, params))
}

export function post<T>(path: string, body: unknown = {}): Promise<T> {
  return api<T>(apiUrl(path), body)
}

export function apiErrorStatus(err: unknown): number | undefined {
  return err && typeof err === 'object' && 'status' in err && typeof err.status === 'number' ? err.status : undefined
}

export function apiErrorMessage(err: unknown, fallback = '请求失败，请重试。'): string {
  if (typeof err === 'string') return err || fallback
  if (err && typeof err === 'object') {
    if ('message' in err && typeof err.message === 'string' && err.message) return err.message
    if ('error' in err && typeof err.error === 'string' && err.error) return err.error
  }
  return fallback
}

async function binaryError(response: Response, fallback: string): Promise<never> {
  const data: unknown = await response.json().catch(() => null)
  throw Object.assign(new Error(apiErrorMessage(data, fallback)), { status: response.status })
}

export async function postBinary<T>(path: string, blob: Blob | File): Promise<T> {
  const response = await fetch(apiUrl(path), { method: 'POST', headers: { 'content-type': blob.type }, body: blob })
  if (!response.ok) return binaryError(response, '壁纸上传失败，请重试。')
  try {
    return await response.json() as T
  } catch (cause) {
    throw new Error('上传未完成，请重试。', { cause })
  }
}

export const creationFileUrl = (path: string) => queryUrl('api/kin/creations/file', { path })
export const outingFileUrl = (file: string, folder?: string) => queryUrl('api/kin/outing/file', { file, folder })
export const workFileUrl = (id: string, file: string) => queryUrl('api/kin/work/file', { id, file })
export const wallpaperUrl = (version: string) => queryUrl('api/kin/appearance/wallpaper', { v: version })
export const sceneThumbUrl = (scene: SceneId) => 'api/kin/scene/thumb/' + encodeURIComponent(scene) + '.jpg'
export function memeImageUrl(url: string): string {
  // The library returns an already encoded media URL.
  const route = apiUrl(url)
  return route.startsWith('api/kin/media?') ? route : ''
}

// Appearance and weather
export type LivingGlassPreferences = NonNullable<AppearanceConfig['livingGlass']>
export interface LgAppearanceData extends AppearanceData {
  uiShell?: AppearanceConfig['uiShell']
  livingGlass?: LivingGlassPreferences | null
}
export function asLgAppearance(a: AppearanceData | null): LgAppearanceData | null {
  return a
}
export function placeFor(ambient: AmbientSnapshot | null | undefined, appearance: AppearanceData | null | undefined,
  source = appearance?.locationSource ?? ambient?.locationSource) {
  const location = ambient?.location
  if (source === 'phone') return location?.source === 'phone-bridge' ? location : null
  if (source === 'manual' && location?.source === 'phone-bridge') return appearance?.livingGlass?.manualLocation
  return location ?? appearance?.livingGlass?.manualLocation
}

export type AppearancePatch = Partial<Omit<AppearanceConfig, 'wallpaper' | 'livingGlass' | 'customColors'>> & {
  locationSource?: AppearanceData['locationSource']
  livingGlass?: LivingGlassPreferences | null
  customColors?: AppearanceData['customColors']
}

function scene(id: SceneId, title: string, season: '春' | '夏' | '秋' | '冬') {
  return { id, title, season, thumb: sceneThumbUrl(id) }
}
export const LG_SCENES = [
  scene('spring-1', '蒲公英小径', '春'), scene('spring-2', '春风花野', '春'),
  scene('summer-1', '林间清溪', '夏'), scene('summer-2', '白桦林道', '夏'),
  scene('autumn-1', '银杏长廊', '秋'), scene('winter-1', '雪湖灯火', '冬'),
] as const

export const WEATHER_ZH_TO_SLUG = {
  晴: 'clear', 多云: 'partly_cloudy', 阴: 'overcast', 阵雨: 'showers',
  雷阵雨: 'thunderstorm', 雷阵雨伴有冰雹: 'thunderstorm_hail',
  小雨: 'light_rain', 小到中雨: 'light_to_moderate_rain', 中雨: 'moderate_rain',
  中到大雨: 'moderate_to_heavy_rain', 大雨: 'heavy_rain', 大到暴雨: 'heavy_to_storm_rain',
  暴雨: 'storm_rain', 暴雨到大暴雨: 'storm_to_severe_rain', 大暴雨: 'severe_storm_rain',
  大暴雨到特大暴雨: 'severe_to_extreme_rain', 特大暴雨: 'extreme_storm_rain',
  冻雨: 'freezing_rain', 雨夹雪: 'sleet', 阵雪: 'snow_showers', 小雪: 'light_snow',
  小到中雪: 'light_to_moderate_snow', 中雪: 'moderate_snow', 中到大雪: 'moderate_to_heavy_snow',
  大雪: 'heavy_snow', 大到暴雪: 'heavy_to_blizzard', 暴雪: 'blizzard',
  雾: 'fog', 霾: 'haze', 浮尘: 'floating_dust', 扬沙: 'blowing_sand', 沙尘暴: 'sandstorm',
  强沙尘暴: 'severe_sandstorm', 雨: 'rain', 雪: 'snow',
} as const satisfies Record<Weather35, WeatherSlug>
export const WEATHER_SLUG_TO_ZH = Object.fromEntries(
  Object.entries(WEATHER_ZH_TO_SLUG).map(([zh, slug]) => [slug, zh]),
) as { [K in Weather35 as typeof WEATHER_ZH_TO_SLUG[K]]: K } satisfies Record<WeatherSlug, Weather35>

type WeatherSettings = Omit<SavedWeatherConfig, 'qweather'>
type QWeatherFields = Omit<NonNullable<SavedWeatherConfig['qweather']>, 'apiKeyRef' | 'privateKeyRef'>
export interface WeatherConfig extends WeatherSettings {
  qweather: QWeatherFields & { hasApiKey: boolean; hasPrivateKey: boolean; keySource: 'none' | 'keychain' | 'env' }
  usageToday: { qweatherCalls: number; openMeteoCalls: number; fallbackActive: boolean; lastError?: string }
}
export interface WeatherConfigPatch extends Partial<WeatherSettings> {
  qweather?: (Partial<QWeatherFields> & { apiKey?: string; privateKeyPem?: string; clearSecret?: boolean }) | null
}
export type WeatherTestResult = { ms: number } & (
  | { ok: true; provider: 'qweather' | 'open-meteo'; weather35: Weather35; rawText: string; tempC: number; alertApiSupported: boolean }
  | { ok: false; provider: WeatherConfig['provider']; weather35: null; rawText: ''; tempC: null; alertApiSupported: false; error: string }
)

export const getAppearance = () => get<LgAppearanceData>('api/kin/appearance')
export const saveAppearance = (patch: AppearancePatch) => post<LgAppearanceData>('api/kin/appearance', patch)
export const uploadWallpaper = (file: Blob) => postBinary<LgAppearanceData>('api/kin/appearance/wallpaper', file)
export const clearWallpaper = () => post<LgAppearanceData>('api/kin/appearance/wallpaper/clear')
export const getAmbient = (force = false) => get<AmbientSnapshot>('api/kin/ambient', { force: force ? 1 : undefined })
export const getWeatherConfig = () => get<WeatherConfig>('api/kin/weather/config')
export const saveWeatherConfig = (patch: WeatherConfigPatch) => post<WeatherConfig>('api/kin/weather/config', patch)
export const testWeather = (patch: WeatherConfigPatch = {}) => post<WeatherTestResult>('api/kin/weather/test', patch)

// Almanac · calendar
export interface RecipientOption { id: string; name: string; group?: boolean }
export interface CalendarData {
  items: CalendarItem[]
  partial: boolean
  recipients: RecipientOption[]
  routines: CalendarRoutine[]
  cycles: CycleTracker[]
}
interface CalendarAlert { recipient?: string; remindBeforeMinutes?: number | null }
interface DailyInput extends CalendarAlert { day?: string; text: string; time?: string }
interface RoutineFields { title: string; rule: string; active?: boolean; recipient?: string }
interface CycleFields {
  title: string
  recipient?: string
  priorDays?: number
  durationDays?: number | null
  leadDays?: number | null
  remindTime?: string
  note?: string
}
export type RoutineChange = { kind: 'routine' } & (
  | ({ action: 'create' } & RoutineFields)
  | ({ action: 'update'; id: string } & Partial<RoutineFields>)
  | { action: 'toggle'; id: string; active?: boolean }
  | { action: 'delete' | 'skip-next' | 'unskip-next'; id: string }
)
export type CycleChange = { kind: 'cycle' } & (
  | ({ action: 'create'; lastStart?: string; history?: string[] } & CycleFields)
  | ({ action: 'update'; id: string; paused?: boolean } & Partial<CycleFields>)
  | { action: 'log' | 'unlog'; id: string; date: string; recipient?: string }
  | { action: 'delete'; id: string }
)
export type CalendarEdit = CalendarAlert & { kind: 'edit'; id: string; title?: string; date?: string } & (
  | { entryKind: 'daily'; at?: string }
  | { entryKind: 'reminder'; at?: string; until?: string | null }
  | { entryKind: 'mark'; to?: string }
)
export type CalendarChange =
  | CycleChange | RoutineChange | CalendarEdit
  | { daily: DailyInput } | ({ daily: true } & DailyInput)
  | { toggleDaily: string; done?: boolean } | { removeDaily: string }
  | ({ from: string; to?: string; text: string } & CalendarAlert) | { unmark: string }
  | ({ at: string; until?: string | null; text: string } & CalendarAlert)
  | { removeReminder: string } | { remove: string }
export type CalendarResult =
  | { removed: boolean } | { updated: DailyPlan }
  | (Saved & ({ daily: DailyPlan } | { mark: Mark } | { reminder: CalendarReminder } | { routine: CalendarRoutine }
    | { cycle: CycleTracker; previousEstimatedDays?: number; previousNextPredicted?: string }))

export function calendarUrl(from: string, to: string, ahead = false): string {
  // The host tests for the presence of ahead, even if its value is "false".
  // The day editor uses these titles verbatim when changing the date or time.
  return queryUrl('api/kin/calendar', { from, to, ahead: ahead ? 1 : undefined, compact: ahead ? undefined : 0 })
}
export const getCalendar = (from: string, to: string, ahead = false) => get<CalendarData>(calendarUrl(from, to, ahead))
export const updateCalendar = (change: CalendarChange) => post<CalendarResult>('api/kin/calendar', change)

// Pages, wishes and outings
export type DesireArchiveInput = { id: string; reason?: string }
  | { mode: 'retention'; apply?: boolean; days?: number; keep?: number; limit?: number }
export interface DesireArchiveResult extends Ok {
  state: 'archived' | 'dry-run' | 'deferred'
  moved: string[]
  movedCount: number
  holding: Record<string, string[]>
  archivedTotal: number
}
export type DiaryReplyResult = { state: 'disabled' } | {
  state: 'recorded'; source_id: string; reply_to: string; appraisal: { id: string; state: string }
}
export interface LetterItem extends Letter { placeholder: string | null; source_id?: string; record_id?: string }
export interface LettersData extends Letters { items: LetterItem[]; cursor: string | null }
export interface LetterReadResult extends Omit<Letter, 'state'> { text: string; opened_at: string }
export type OutingKind = 'exploration' | 'creation'
export interface Outing {
  current: ReturnType<HostOuting['current']>
  last: ReturnType<HostOuting['last']>
  beat: (Beat & { failures?: number }) | null
}
export type OutingData = Record<OutingKind, Outing>
export interface ExploreData extends Explore {
  controls: ExploreControls
  cadence: { state: 'waiting'; reason: string; next_at?: string }
    | { state: 'ready'; desire: Wish; revision: number; origin?: 'owner' }
}
export interface WorkspaceData extends WorkspaceWatchStatus { activity?: WorkspaceActivity }
export type ExploreControlsPatch = Partial<Omit<ExploreControls, 'interests'>>

export const getHome = () => get<Home>('api/kin/home')
export const getWorldSummary = () => get<WorldSummary>('api/kin/world/summary')
export const archiveDesires = (input: DesireArchiveInput) => post<DesireArchiveResult>('api/kin/desires/archive', input)
export const getCreations = () => get<{ creations: CreationItem[] }>('api/kin/creations')
export const getDiary = (cursor?: number) => get<Diary>('api/kin/diary', { cursor })
export const replyDiary = (reflectionId: string, text: string) =>
  post<DiaryReplyResult>('api/kin/diary/reply', { reflection_id: reflectionId, text })
export const getLetters = () => get<LettersData>('api/kin/letters')
export const sealLetter = (text: string, unlockAt: string) => post<LetterItem>('api/kin/letters', { text, unlock_at: unlockAt })
export const readLetter = (id: string) => post<LetterReadResult>('api/kin/letters/read', { id })
export const getDreams = () => get<Dreams & { state: 'enabled'; cursor: number | null; instruction_authority: 'data' }>('api/kin/dreams')
export const getWindowNotes = () => get<WindowNotes>('api/kin/window-notes')
export const getElsewhere = () => get<{ turns: ElsewhereTurn[] }>('api/kin/elsewhere')
export const getOuting = () => get<OutingData>('api/kin/outing')
export const stopOuting = (kind: OutingKind) => post<{ stopping: true }>('api/kin/outing/stop', { kind })
export const getExplore = () => get<ExploreData>('api/kin/explore')
export const getExploreWorkspace = (includeActivity = false) =>
  get<WorkspaceData>('api/kin/explore/workspace', { includeActivity: includeActivity ? 1 : undefined })
export const saveExploreWorkspace = (patch: Partial<WorkspaceWatchConfig>) =>
  post<WorkspaceData & { activity: WorkspaceActivity }>('api/kin/explore/workspace', patch)
export const saveExploreControls = (patch: ExploreControlsPatch) =>
  post<Saved & { controls: ExploreControls }>('api/kin/explore/controls', patch)

export interface TraitsData {
  traits: TraitItem[]
  enabled?: boolean
  state?: 'empty'
  corrections: {
    trait_id: string; key: string; category: string; text: string; revision: number
    at: string; reason: string; basis: string; quote: string | null; actor: string; source_ids: string[]; owner_statement: boolean
  }[]
  open_predictions: {
    id: string; statement: string; claim_id: string | null; made_at: string; test_window_hours: number | null
    window_ends_at: string | null; expired: boolean; compat: 'stale' | 'current'; stale_reason: string | null
  }[]
}
export interface TraitConsolidation {
  state: 'empty' | 'waiting' | 'withheld' | 'complete'
  reason?: string
  faded_stale: number
  merged: number
  faded_merged: number
  active_remaining?: number
}
export const getTraits = () => get<TraitsData>('api/kin/traits')
export const consolidateTraits = () => post<TraitConsolidation>('api/kin/traits/consolidate')
export const revokeTrait = (input: { id: string; revision?: number; text?: string; reason?: string }) =>
  post<{ trait: TraitItem; state: 'revoked' | 'already-revoked' }>('api/kin/traits/revoke', input)

export const getMemes = () => get<{ items: MemeItem[] }>('api/kin/memes')
export const uploadMeme = (input: { dataUrl: string; filename?: string; description: string; tags?: string[] }) =>
  post<Ok & { item: MemeItem; existed: boolean }>('api/kin/memes', { ...input, action: 'upload' })
export const updateMeme = (input: Pick<MemeItem, 'id' | 'description' | 'tags'>) =>
  post<Ok & { item: MemeItem }>('api/kin/memes', { ...input, action: 'update' })
export const deleteMeme = (id: string) => post<Ok & { id: string }>('api/kin/memes', { action: 'delete', id })

// Memories
export interface RecalledMemory extends Memory { revision: string | number | null; truncated?: true }
export interface MemoriesData { memories: RecalledMemory[] }
export interface MemoryEventsData { events: MainMemoryEvent[]; has_more?: boolean; next_offset?: number }
export interface MemoryEventData { event: MainMemoryEventDetail }
export type MemoryEventRevision = { id: string; expectedRevision: number; reason?: string } & (
  | { action: 'correct'; title: string; text?: string }
  | { action: 'correct'; title?: string; text: string }
  | { action: 'merge'; targetId: string; targetRevision: number }
)
export interface MemoryRevisionResult extends Ok {
  result: {
    state: 'applied'
    action: MemoryEventRevision['action']
    command_id: string
    before: Record<string, { id: string; kind: string; revision: number }>
    after_revisions: Record<string, number>
  }
}
export interface CleanupQuery {
  action: 'cleanup-status'
  job_id?: string
  job_ids?: string[]
  ids?: string[]
  record_ids?: string[]
  source_ids?: string[]
}
export type MemoryAction = CleanupQuery | {
  action: 'quiet' | 'unquiet' | 'memorable' | 'delete'; id: string; kind?: string; reason?: string
}
export interface MemoryDeletion extends MemoryCleanupStatus { ok: boolean; action: 'delete'; id: string; deleted: boolean }
export type MemoryActionResult =
  | (Ok & { action: 'quiet' | 'unquiet'; id: string; quiet: boolean })
  | (Ok & { action: 'memorable'; id: string })
  | MemoryDeletion | MemoryCleanupStatus

export interface SleepArchiveEntry {
  truncated?: boolean
  original_id: string
  content: string
  source_ids: string[]
  reason: 'expired' | 'exact_duplicate' | 'near_duplicate'
  merged_into: string | null
}
export interface MemorySleepPreview {
  archive_total?: number; synthesis_total?: number; kept_count?: number
  offset?: number; limit?: number; has_more?: boolean
  examined: number
  archive_proposed: SleepArchiveEntry[]
  synthesis_proposed: {
    content: string; durability: 'permanent' | 'temporary'; source_ids: string[]; member_ids: string[]
  }[]
  kept_ids: string[]
}
export interface MemorySleepRun extends MemorySleepPreview {
  run_id: string
  archived: number
  synthesized: number
  archive_proposed: (SleepArchiveEntry & { archive_id: string })[]
}
export interface RestoredMemory extends Omit<SleepArchiveEntry, 'original_id'> {
  archive_id: string; id: string; archived_at: string; restored_at: string
}
export interface MemorySleepRestore { restored: RestoredMemory | null }
export interface EmbedStatus {
  mode: 'hybrid' | 'lexical_fallback'
  missing_vectors: number
  degraded: boolean
  notice: string | null
}

export const recallMemories = (query: string) => post<MemoriesData>('api/kin/recall', { query })
export const correctMemory = (input: { id: string; text: string; memory: string }) => post<{ corrected: true }>('api/kin/correct', input)
export const getMemoryTopics = (offset = 0, limit = 40) => get<{ topics: MemoryTopic[]; total?: number; has_more?: boolean }>('api/kin/memories/topics', { offset, limit })
export const getMemoryEvents = (query?: string, limit = 20, offset = 0) => get<MemoryEventsData>('api/kin/memories/events', { query, limit, offset })
export const getMemoryEvent = (id: string) => get<MemoryEventData>('api/kin/memories/event', { id })
export const reviseMemoryEvent = (change: MemoryEventRevision) => post<MemoryRevisionResult>('api/kin/memories/event/revise', change)
export function memoryAction(input: CleanupQuery): Promise<MemoryCleanupStatus>
export function memoryAction(input: MemoryAction & { action: 'delete' }): Promise<MemoryDeletion>
export function memoryAction(input: MemoryAction): Promise<MemoryActionResult>
export function memoryAction(input: MemoryAction) {
  return post<MemoryActionResult>('api/kin/memories/action', input)
}
export const previewMemorySleep = (offset = 0, limit = 30) => get<MemorySleepPreview>('api/kin/memory/sleep/preview', { offset, limit, max_chars: 280 })
export const runMemorySleep = () => post<MemorySleepRun>('api/kin/memory/sleep/run')
export const restoreMemorySleep = (archiveId: string) => post<MemorySleepRestore>('api/kin/memory/sleep/restore', { archive_id: archiveId })
export const getEmbedStatus = () => get<EmbedStatus>('api/kin/memory/embed-status')

// People and contact
export type Stranger = Omit<Inbound, 'text' | 'files' | 'id'>
export interface PeopleData extends People { configVersion?: number; strangers: Stranger[] }
type NewOrExisting<T extends { id: string }> = Omit<T, 'id'> & { id?: string }
export interface PeopleInput { configVersion?: number; people: NewOrExisting<Person>[]; groups: NewOrExisting<ContactGroup>[] }
export interface ContactDelivery extends Omit<Delivery, 'parts'> { name: string; partCount: number }
export interface ContactData {
  rules: ContactRules
  status: Record<string, Reach>
  activity: Record<string, Activity>
  alerts: string[]
  deliveries: ContactDelivery[]
  people: Record<string, { name: string; group: boolean }>
}
export type DeliveryAction = 'retry' | 'cancel' | 'confirm-delivered' | 'confirm-not-delivered' | 'dismiss'
export type ImpressionEdit =
  | ({ action: 'upsert'; id?: string } & Omit<ImpressionItem, 'id' | 'basis' | 'updatedAt' | 'pendingSuggestion'>)
  | { action: 'delete'; personId: string; id: string }
  | { action: 'accept_suggestion' | 'dismiss_suggestion'; personId: string; id: string }

export const getPeople = () => get<PeopleData>('api/kin/people')
export const savePeople = ({ people, groups, configVersion }: PeopleInput) => post<People & { configVersion?: number }>('api/kin/people', { people, groups, expectedConfigVersion: configVersion })
export const getContact = () => get<ContactData>('api/kin/contact')
export const saveContact = (rules: Partial<ContactRules>) => post<ContactRules>('api/kin/contact', rules)
export const updateDelivery = (id: string, action: DeliveryAction) =>
  post<Ok & ({ delivery: Delivery } | { id: string })>('api/kin/contact/delivery', { id, action })
export const clearContactWait = (id: string) => post<Ok>('api/kin/contact/wait', { id })
export const getImpressions = () => get<ImpressionsResponse>('api/kin/impressions')
export const editImpression = (input: ImpressionEdit) => post<Ok & { person: PersonImpressionCard }>('api/kin/impressions/edit', input)
export const refreshImpressions = (personId?: string): Promise<ImpressionRefreshResponse> =>
  post<ImpressionRefreshResponse>('api/kin/impressions/refresh', { personId })

// Studio · room and task controls
export type WeaveData = NonNullable<RoomEvent['weave']>
export type WeaveClaim = WeaveData['claims'][number]
export type WeaveEvidence = WeaveClaim['ev'][number]
export interface LgWorkRoomMessage extends WorkRoomMessage {
  weave?: WeaveData
}
export interface LgWorkRoomResponse {
  task?: LgWork | null
  revision?: number
  workId: string
  generation: number
  messages?: LgWorkRoomMessage[]
  events?: LgWorkRoomMessage[]
  oldestSeq?: number | null
  newestSeq?: number | null
  hasMore?: boolean
}
export function roomMessagesOf(res: LgWorkRoomResponse | undefined): LgWorkRoomMessage[] {
  return res?.events ?? res?.messages ?? []
}

export interface BlindBatch {
  batchId: string; generation: number; seatTotal: number; okCount: number; sealed: boolean; unsealedAt?: string
}
export interface LgWork extends Work {
  session?: string
  blindBatches?: BlindBatch[]
  unsealedBatches?: Record<string, string>
  archivedAt?: string
  allowRules?: TaskAllowRule[]
  goal?: GoalState
  sourceMessageId?: string
  replyTo?: string
  deliveryError?: string
  cleanupPending?: string
}
export interface LgWorkSummary extends WorkSummary { work: LgWork[] }

// The host projects its unseal timestamps onto the individual blind batches.
export function asLgWork(work: LgWork): LgWork {
  if (work.unsealedBatches || !work.blindBatches?.length) return work
  const unsealedBatches: Record<string, string> = {}
  for (const batch of work.blindBatches) {
    if (batch.unsealedAt) unsealedBatches[batch.batchId] = batch.unsealedAt
  }
  return { ...work, unsealedBatches }
}
export type WorkQuery = {
  id?: string
  scope?: 'all' | 'swarm'
  state?: 'all' | 'running' | 'waiting' | 'issue' | 'attention' | 'done' | 'archived'
  includeArchived?: boolean
  limit?: number
  offset?: number
}
export type RoomCursor = { beforeSeq?: number; sinceSeq?: number; limit?: number }
export interface WorkIdentity { id: string; expectedGeneration: number }
type WorkTarget = WorkIdentity
export type WorkTell = WorkTarget & ({ message: string; text?: never } | { text: string; message?: never }) & {
  target?: string; expectedSeatRev?: number; requestId?: string; structuredTarget?: boolean; approveHuman?: boolean
}
export type WorkAnswer = WorkTarget & { approvalId: string } & (
  | { allow: boolean; scope?: 'once' }
  | { allow: true; scope: 'task' }
)
export interface WorkSeat extends WorkIdentity {
  specialistId: string; mode: ApprovalMode; configVersion: number; expectedSeatRev: number; requestId: string
}
export type WorkNoticeInput = WorkIdentity & { eventId: string; windowId: string } & (
  | { action: 'claim'; claimId?: string } | { action: 'ack' | 'release'; claimId: string }
)
export type WorkNoticeResult = Ok | { claimed: true; windowId: string; claimId: string; expiresAt: number }
export type WorkResult = Ok & { work: LgWork }
export type WorkLaunchResult = (WorkResult & { pruned?: false }) | (Ok & { pruned: true; work: { id: string } })

export function workUrl({ includeArchived, ...query }: WorkQuery = {}): string {
  return queryUrl('api/kin/work', { ...query, includeArchived: includeArchived ? 1 : undefined })
}
export async function getWork(query?: WorkQuery): Promise<LgWorkSummary> {
  const result = await get<LgWorkSummary>(workUrl(query))
  return { ...result, work: result.work.map(asLgWork) }
}
export const workRoomUrl = (id: string, cursor?: RoomCursor) => queryUrl('api/kin/work/room', { id, ...cursor })
export const getWorkRoom = (id: string, cursor: RoomCursor = { limit: 40 }) => get<LgWorkRoomResponse>(workRoomUrl(id, cursor))
export async function launchWork(input: WorkLaunch): Promise<WorkLaunchResult> {
  const result = await post<WorkLaunchResult>('api/kin/work/launch', input)
  return result.pruned ? result : { ...result, work: asLgWork(result.work) }
}
export const stopWork = (input: WorkTarget) => post<{ stopping: true }>('api/kin/work/stop', input)
export const tellWork = (input: WorkTell) => post<Ok & { sent: true }>('api/kin/work/tell', input)
export const unsealWork = (input: WorkIdentity & { batchId: string }) =>
  post<Ok & { batchId: string; unsealedAt: string }>('api/kin/work/unseal', input)
export async function archiveWork(input: WorkIdentity & { archived: boolean }): Promise<WorkResult> {
  const result = await post<WorkResult>('api/kin/work/archive', input)
  return { ...result, work: asLgWork(result.work) }
}
export async function renameWork(input: WorkIdentity & { label: string }): Promise<WorkResult> {
  const result = await post<WorkResult>('api/kin/work/rename', input)
  return { ...result, work: asLgWork(result.work) }
}
export const cancelWorkRun = (input: WorkIdentity & { runId: string }) =>
  post<Ok & { cancelled: true; runId: string; specialistId: string }>('api/kin/work/cancel-run', input)
export const clearWorkAllowRules = (input: WorkTarget) => post<Ok>('api/kin/work/allow-rules/clear', input)
export const answerWork = (input: WorkAnswer) =>
  post<Ok & { answered: true; allow: boolean; message: string }>('api/kin/work/answer', input)
export const replyWork = (input: OwnerReply & { seat?: Omit<WorkSeat, keyof WorkIdentity | 'requestId'> }) => post<{ accepted: true; askId: string }>('api/kin/work/reply', input)
export const setWorkSeat = (input: WorkSeat) => post<SeatState>('api/kin/work/seat', input)
export const getWorkOutput = (input: WorkIdentity & { runId: string; offset?: number }) =>
  post<WorkOutput>('api/kin/work/output', input)
export const updateWorkNotice = (input: WorkNoticeInput) => post<WorkNoticeResult>('api/kin/work/notice', input)

// A display hint. Only the host can resolve real paths and check its task allowlist.
export function isClientHighRiskApproval(summary: string, detail = '', tool = ''): boolean {
  const text = [tool, summary, detail].join('\n').replace(/['"\\]/g, '')
  const destructive = /\brm\s+(?:-\w+\s+)*(?:-[a-z]*r\w*|--recursive)\b|\bgit\s+(?:push\b|reset\b[^;&|\n]*--hard\b|clean\b[^;&|\n]*-[a-z]*f)/i
  const system = /\b(?:sudo|launchctl|diskutil|mkfs|chmod|chown)\b|\bdd\s+(?:if|of)=|\b(?:curl|wget)\b[^;\n]*\|\s*(?:\/\S+\/)?(?:ba)?sh\b|>\s*\/(?:etc|System|Library)\b/i
  const gate = /(?:^|[\W_])gate(?:$|[\W_])|outside[-_ ]+(?:the[-_ ]+)?workspace|门禁|工作区外|超出工作区|(?:^|[\s:/])\.\.\//i
  const secrets = /(?:^|[\s/:=])(?:\.(?:ssh|aws|gnupg|kube|password-store|kin-sensitive|netrc|npmrc|pypirc|env)\b|id_(?:rsa|ed25519|ecdsa)|wechat-archive\.(?:json|sqlite3)|credentials\.json|cookies\.sqlite)|\.(?:pem|key|p12|pfx|sqlite-wal|sqlite-shm)\b|keystore/i
  const protectedPath = /(?:library\/keychains|\.config\/gh|\.codex\/auth\.json|\.claude\/\.credentials|\.gemini\/antigravity-cli\/antigravity-oauth-token|\/etc\/(?:shadow|master\.passwd)|\/var\/db\/dslocal)/i
  return destructive.test(text) || system.test(text) || gate.test(text) || secrets.test(text) || protectedPath.test(text)
}
export function canAllowForTask(work: Pick<Work, 'tainted'>, approval: Omit<WaitingApproval, 'id'>): boolean {
  return !work.tainted && !isClientHighRiskApproval(approval.summary, approval.detail, approval.tool)
}

// Studio · snapshots, goals, skills and orchestration
export interface CheckpointsData { checkpoints: Checkpoint[]; diff?: CheckpointChanges | null }
export interface CheckpointRestore { before: Checkpoint; changes: CheckpointChanges }
export interface GoalData { goal: GoalState | null; running: boolean }
export type GoalChange = { workId: string } & (
  | { action?: 'set'; condition: string; maxTurns?: number }
  | { action: 'pause' | 'resume' | 'clear' }
)
export interface RecipesData { recipes: RecipeMatch[]; readyRecipes: RecipeMatch[] }
export interface SkillsData { dir: string; skills: KinSkillEntry[] }
export type PermissionPreset = 'workspace-write' | 'auto' | 'danger-full-access'
export interface PermissionData { offered: PermissionPreset[]; current: PermissionPreset | null }

export const getCheckpoints = (workId: string, tree?: string) =>
  get<CheckpointsData>('api/kin/steward/checkpoints', { workId, tree })
export const restoreCheckpoint = (workId: string, tree: string) =>
  post<CheckpointRestore>('api/kin/steward/checkpoints/restore', { workId, tree })
export const getGoal = (workId: string) => get<GoalData>('api/kin/steward/goal', { workId })
export const updateGoal = (input: GoalChange) => post<GoalData>('api/kin/steward/goal', input)
export const getRecipes = (workId: string) => get<RecipesData>('api/kin/skills/recipes', { workId })
export const saveRecipe = (workId: string, recipeId: string) => post<{ name: string }>('api/kin/skills/recipes', { workId, recipeId })
export const getSkills = () => get<SkillsData>('api/kin/skills')
export const deleteSkill = (name: string) => post<{ deleted: true; name: string }>('api/kin/skills/delete', { name })
export const getPermission = () => get<PermissionData>('api/kin/permission')
export const savePermission = (preset: PermissionPreset) => post<Saved>('api/kin/permission', { preset })

export interface LgOrchestratorConfig extends OrchestratorConfigData {
  configVersion: number
  autoCleanupWorktrees: boolean
  specialists: (SpecialistProfile & { displayName?: string })[]
}
export const getOrchestratorModels = () => get<OrchestratorModelsData>('api/kin/orchestrator/models')
export const refreshOrchestratorModels = () => post<OrchestratorModelsData>('api/kin/orchestrator/models/refresh')
export const getOrchestratorQuota = () => get<QuotaResponse>('api/kin/orchestrator/quota')
export const refreshOrchestratorQuota = (specialistId?: string) =>
  post<{ accepted: boolean; refreshing: boolean }>('api/kin/orchestrator/quota/refresh', { specialistId })
export const getOrchestratorConfig = () => get<LgOrchestratorConfig>('api/kin/orchestrator/config')
export const saveOrchestratorConfig = ({ configVersion, ...config }: LgOrchestratorConfig) =>
  post<LgOrchestratorConfig>('api/kin/orchestrator/config', { ...config, expectedConfigVersion: configVersion })
export const getOrchestratorStatus = () => get<OrchestratorStatusData>('api/kin/orchestrator/status')
export const testSpecialist = (id: string) => post<SpecialistTestResult>('api/kin/orchestrator/test', { id })

// Settings · rhythm, model routes and conversation
export interface RhythmValues {
  interactionSettleSeconds: number
  idleMinMinutes: number
  idleMaxMinutes: number
  idleQuietMinutes: number
  coalesceDelivery: boolean
  enrichmentSettleMinutes: number
  concernStaleDays: number | null
}
export type RhythmPreset = 'active' | 'balanced' | 'saver'
export interface RhythmStatus extends RhythmValues {
  preset: RhythmPreset | 'custom'
  presets: Record<RhythmPreset, RhythmValues>
}
export type RhythmPatch = Partial<Omit<RhythmStatus, 'presets'>>
export interface RhythmResult extends Saved {
  interactionSettleSeconds: number
  idle_min_minutes?: number
  idle_max_minutes?: number
  idle_quiet_minutes?: number
  coalesce_delivery?: boolean
  enrichment_settle_minutes?: number
  concern_stale_days?: number | null
}
export interface EnergyContext {
  enabled: boolean
  basis?: 'host-estimated-role-state'
  value?: number
  tier?: 'low' | 'normal' | 'high'
  rest?: 'rhythm' | 'idle' | null
  low_threshold?: number
  high_threshold?: number
  reserve?: number
  fatigue?: number
  night_penalty?: number
  mode?: string
  rhythm_mode?: string
  active_execution_count?: number
  timezone?: string
  local_time?: string
  as_of?: string
  revision?: number
  config_version?: number
  recovery_per_hour?: number
  costs?: Record<string, number>
  settling_recovery_per_hour?: number
  effective_recovery_per_hour?: number
  rest_recovery_per_hour?: number
  awake_fatigue_per_hour?: number
  rest_fatigue_recovery_per_hour?: number
  max_fatigue?: number
  night_penalty_max?: number
  recent_costs?: Record<string, number>
  state_notes?: string
  expression_preferences?: string
}
export interface TalkData { held: number; replyChoice: 'always' | 'autonomous'; energy: EnergyContext }
export interface TalkChoices { replyChoice?: TalkData['replyChoice']; energy?: boolean }
export interface ModelTestResult { ok: boolean; ms: number; reason?: string }

export const getSettings = (refresh = false) => get<Settings>('api/kin/settings', { refresh: refresh ? 1 : undefined })
export const savePersona = (text: string) => post<Saved>('api/kin/persona', { text })
export const getRhythm = () => get<RhythmStatus>('api/kin/rhythm')
export const saveRhythm = (patch: RhythmPatch) => post<RhythmResult>('api/kin/rhythm', patch)
export const saveFeatures = (patch: Partial<Record<Feature, boolean>>) => post<Saved>('api/kin/features', patch)
export const saveModels = (lane: keyof Settings['models']['lanes'], routes: Route[]) =>
  post<Saved>('api/kin/models', { lane, routes })
export const testModel = (route: Route) => post<ModelTestResult>('api/kin/models/test', route)
export const getTalk = () => get<TalkData>('api/kin/talk')
export const saveTalkChoices = (input: TalkChoices) => post<Saved>('api/kin/talk/choices', input)

// Settings · channels, speech and integrations
export type ChannelId = 'wechat' | 'feishu'
export type ChannelStatus = ReturnType<Transport['status']>
export interface WeChatSettings { baseUrl: string; cdnBaseUrl: string }
export interface FeishuSettings { appId: string; domain: string; replyInThread?: boolean; appSecret?: string }
export interface HearingConfig { python: string; model?: string; ffmpeg?: string }
export interface ChannelsData {
  wechat: (WeChatSettings & { userId: string | null; status: ChannelStatus }) | null
  feishu: { appId: string; domain: string; replyInThread: boolean; status: ChannelStatus } | null
  voice: VoiceConfig | null
  hearing: HearingConfig | null
  hasDeepSeekKey: boolean
}
export type ChannelTestResult = { ms: number } & (
  | { id: 'wechat'; ok: true; state: 'connected' | 'reachable'; userId?: string }
  | { id: 'wechat'; ok: false; state?: 'login-required' | 'failed'; reachable?: boolean; error: string }
  | { id: 'feishu'; ok: true; socketState: ChannelStatus['state']; botName?: string; openId?: string }
  | { id: 'feishu'; ok: false; socketState?: ChannelStatus['state']; error: string }
)
export const getChannels = () => get<ChannelsData>('api/kin/channels')
export const saveWeChat = (input: WeChatSettings) => post<ChannelsData>('api/kin/channels/wechat', input)
export function hasWeChatAddresses(account?: Partial<WeChatSettings> | null) {
  return [account?.baseUrl, account?.cdnBaseUrl].every(url => url && URL.canParse(url) && ['http:', 'https:'].includes(new URL(url).protocol))
}
export const loginWeChat = () => post<ChannelsData>('api/kin/channels/wechat/login')
export const saveFeishu = (input: FeishuSettings) => post<ChannelsData>('api/kin/channels/feishu', input)
export const removeChannel = (id: ChannelId) => post<ChannelsData>('api/kin/channels/remove', { id })
export const testChannel = (id: ChannelId) => post<ChannelTestResult>('api/kin/channels/test', { id })

export async function saveVoice(patch: VoiceConfig & { clear?: boolean }) {
  const result = await post<ChannelsData>('api/kin/channels/voice', patch)
  notifyVoiceConfigChanged()
  return result
}
export async function saveHearing(patch: Partial<HearingConfig> & { clear?: boolean }) {
  const result = await post<ChannelsData>('api/kin/channels/hearing', patch)
  notifyVoiceConfigChanged()
  return result
}
export async function previewVoice(input: { text: string; voiceId?: string; style?: string }, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch('api/kin/speak', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal,
  })
  if (!response.ok) return binaryError(response, '语音合成失败，请重试。')
  return response.blob()
}

export interface McpBridgesData { bridges: McpBridgeStatus[] }
export const getMcpBridges = () => get<McpBridgesData>('api/kin/mcp-bridges')
export const saveMcpBridges = (input: { bridge: McpBridgeEdit } | { bridges: McpBridgeEdit[] }) =>
  post<Saved & McpBridgesData>('api/kin/mcp-bridges', input)
export const refreshMcpBridges = () => post<McpBridgesData & { refreshed: true }>('api/kin/mcp-bridges/refresh')

export interface PhoneRelayConfig { enabled: boolean; baseUrl: string; tlsPinSha256: string; hasToken: boolean }
export type PhoneRelayInput = Omit<PhoneRelayConfig, 'hasToken'> & { token?: string }
export interface PhoneRelayStatus {
  enabled: boolean
  state: 'stopped' | 'configuration-error' | 'connecting' | 'wss' | 'poll' | 'reconnecting'
}
export const getPhoneRelayConfig = () => get<PhoneRelayConfig>('api/kin/phone-relay/config')
export const savePhoneRelayConfig = ({ enabled, baseUrl, tlsPinSha256, token }: PhoneRelayInput) =>
  post<PhoneRelayConfig>('api/kin/phone-relay/config', { enabled, baseUrl, tlsPinSha256, token })
export const getPhoneRelayStatus = () => get<PhoneRelayStatus>('api/kin/phone-relay/status')

export type FsChoice = { kind: 'directory' | 'file'; purpose?: FsPurpose }
export const detectTools = () => get<DetectedToolsData>('api/kin/fs/detect-tools')
export const pickPath = (input: FsChoice & { extensions?: string[] }) => post<FsPickResult>('api/kin/fs/pick', input)
export const listPaths = (params: Partial<FsChoice> & { path?: string } = {}) => get<FsListData>('api/kin/fs/list', params)
export const revealPath = (path: string) => post<Ok | { unsupported: true }>('api/kin/fs/reveal', { path })

// Health
export type HealthDepth = 'watch' | 'self' | 'daily'
export interface HealthProblem extends Finding { from: HealthDepth; since: string }
export interface RearviewData { recent: RearviewEntry[]; stats: RearviewStats }
export interface HealthData {
  rearview?: RearviewData
  frozen: { since: string; until?: string } | null
  problems: HealthProblem[]
  resolved: { title: string; since: string; until: string }[]
  checked: Partial<Record<HealthDepth, string>>
  days: { at: string; ok: boolean; problems: string[]; reviews: Record<string, number> }[]
  now: {
    replying: boolean
    delivering: boolean
    rounds: { lane: string; name: string; since: string }[]
    lastMinute: string | null
  }
  worker: Mind['memoryWorker']
  replies: Reply[]
}
export const getHealth = () => get<HealthData>('api/kin/health')
export const checkHealth = () => post<HealthData>('api/kin/health/check')
export const getRearview = () => get<RearviewData>('api/kin/health/rearview')
export const exportRearview = () => get<{ snapshot: string }>('api/kin/health/rearview/export')
export const freezeHealth = (frozen: boolean, until?: string | null) =>
  post<HealthData>('api/kin/health/freeze', { frozen, until })

// 微信 archive
export type WeChatConfigPatch = Partial<Omit<WeChatArchiveConfig, 'multimodal'>> & {
  multimodal?: Partial<WeChatArchiveConfig['multimodal']>
  clearKey?: boolean
}
export interface WeChatConfigData {
  config: WeChatArchivePublicConfig & Pick<WeChatArchiveConfig, 'maxDurationSec' | 'maxAsrPerTick' | 'maxVisionPerTick'>
}
export interface WeChatMissingKey extends WeChatConfigData {
  config: WeChatConfigData['config'] & { hasKey: false; credentialError: string }
}
export interface LgWeChatArchiveStatus extends WeChatArchiveStatus {
  syncing: boolean
  warnings: string[]
  last_eventize_at: string | null
  last_consolidate_at: string | null
  stats: Required<WeChatArchiveStatus['stats']> & {
    messages_visible: number; episodes_visible: number; file_links_visible: number
  }
}
export interface WeChatTierInput {
  convId: string
  tier: WeChatArchiveConversation['tier']
  linkedPersonId?: string | null
}
export type WeChatEventStatus = 'ongoing' | 'pending' | 'resolved' | 'archived'
export type WeChatEventsQuery = { offset?: number; compact?: number; status?: WeChatEventStatus | 'active' | 'all'; query?: string; limit?: number }
interface WeChatEventFields { expectedRevision?: number; title?: string; status?: WeChatEventStatus; summary?: string }
export interface WeChatEventUpdate extends WeChatEventFields {
  eventId: string
  keyDecisions?: string[]
  openItems?: string[]
  relatedFiles?: string[]
  timeline?: WeChatArchiveTimelineEntry[]
  addProgress?: { note: string; at?: string; conv_name?: string }
  changeNote?: string
}
export interface WeChatEventMerge extends WeChatEventFields {
  targetEventId: string
  sourceEventIds: string[]
  progressNote?: string
}
export interface WeChatPulse {
  synced_at: string | null
  active_events: (Pick<WeChatArchiveEvent, 'event_id' | 'title' | 'summary' | 'status' | 'last_at' | 'open_items' | 'related_files'>
    & { conv_names: string[]; latest_progress?: string })[]
}
export interface WeChatEventizeReport {
  eventize_skipped: boolean
  events_created: number
  events_updated: number
  events_merged: number
  events_closed: number
  warnings: string[]
  pulse: WeChatPulse | null
}
export interface WeChatSyncReport extends WeChatEventizeReport {
  synced_at: string
  conversations_scanned: number
  messages_added: number
  episodes_updated: number
  media_processed: { asr: number; vision: number; files: number }
}
export type WeChatPurgeScope = { convId: string } | { eventId: string } | { all: true }
export interface WeChatPurgeResult {
  purged: boolean
  deleted_messages?: number
  deleted_events?: number
  deleted_episodes?: number
  deleted_observations?: number
}

const archive = 'api/kin/wechat-archive/'
export function isWeChatMissingKeyError(err: unknown): boolean {
  return apiErrorStatus(err) === 424 || /^(?:凭据未配置(?:或已被清除。)?|系统凭据读取失败)$/.test(apiErrorMessage(err))
}
export async function getWeChatArchiveConfig(): Promise<WeChatConfigData> {
  try {
    return await get<WeChatConfigData>(archive + 'config')
  } catch (err) {
    if (!isWeChatMissingKeyError(err)) throw err
    return get<WeChatMissingKey>(archive + 'config', { allowMissingKey: 1 })
  }
}
export const saveWeChatArchiveConfig = (patch: WeChatConfigPatch) => post<Saved & WeChatConfigData>(archive + 'config', patch)
export const reloadWeChatArchive = () => post<WeChatConfigData>(archive + 'reload')
export const getWeChatArchiveStatus = () => get<{ status: LgWeChatArchiveStatus }>(archive + 'status')
export const getWeChatConversations = (refresh = false) =>
  get<{ conversations: WeChatArchiveConversation[] }>(archive + 'conversations', { refresh: refresh ? 1 : undefined })
export const setWeChatTier = (input: WeChatTierInput) =>
  post<Ok & Pick<WeChatTierInput, 'convId' | 'tier'>>(archive + 'tier', input)
export const getWeChatEvents = (params?: WeChatEventsQuery) => get<{ events: WeChatArchiveEvent[]; has_more?: boolean; next_offset?: number }>(archive + 'events', params)
export const getWeChatEvent = (eventId: string) => get<{ event: WeChatArchiveEventDetail | null }>(archive + 'event', { eventId })
export const updateWeChatEvent = (input: WeChatEventUpdate) => post<Ok & { event: WeChatArchiveEvent }>(archive + 'event/update', input)
export const mergeWeChatEvents = (input: WeChatEventMerge) =>
  post<Ok & { event: WeChatArchiveEvent; mergedIds: string[] }>(archive + 'event/merge', input)
export const eventizeWeChatArchive = (consolidate?: boolean) =>
  post<Ok & { report: WeChatEventizeReport }>(archive + 'eventize', { consolidate })
export const syncWeChatArchive = (forceEventize?: boolean) =>
  post<{ synced: true; report: WeChatSyncReport }>(archive + 'sync', { forceEventize })
export const backfillWeChatArchive = (convId: string, start: string, end: string) =>
  post<Ok & { report: WeChatSyncReport & { conv_id: string } }>(archive + 'backfill', { convId, start, end })
export const purgeWeChatArchive = (scope: WeChatPurgeScope) => post<WeChatPurgeResult>(archive + 'purge', scope)
