import type { AppearanceData } from '../../api.js'
import type { AmbientSnapshot } from '../../../ambient.js'
import type { SceneId, WeatherSlug } from '../engine/types.js'

export type LgViewId = 'presence' | 'almanac' | 'studio' | 'settings'
export type AlmanacTabId = 'days' | 'pages' | 'memories' | 'people'

export interface LgSharedProps {
  paneRef: { readonly current: HTMLElement | null }
  appearance: AppearanceData | null
  ambient: AmbientSnapshot | null
  onRefreshAppearance: () => Promise<void>
  onRefreshAmbient: (force?: boolean) => Promise<void>
  onNavigate: (view: LgViewId, opts?: { almanacTab?: AlmanacTabId; taskId?: string; section?: string }) => void
  onOpenDialogue: (opts?: { detent?: 'half' | 'full'; shutter?: boolean; seedText?: string }) => void
  onSceneOverride?: (scene: SceneId | null) => void
  onWeatherOverride?: (weather: WeatherSlug | null) => void
  onHourOverride?: (hour: number | null) => void
  onSwitchShell: (shell: 'classic' | 'living-glass') => Promise<void>
}

export interface AlmanacViewProps extends LgSharedProps {
  initialTab?: AlmanacTabId
}

export interface StudioViewProps extends LgSharedProps {
  work?: import('./Presence.js').PresenceProps['work']
  initialTaskId?: string
}

export interface SettingsViewProps extends LgSharedProps {
  initialSection?: string
}
