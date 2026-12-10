import type { ConnectionMode, TransportState } from './connection'
import type { LiveSnapshot } from './live'
import type { PublicSettings, RendererWavingItemAsset, SettingsPatch, ThemeMode } from './settings'
import type { ShortUrlState } from './shortUrl'

export type ServiceStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

export type TunnelStatus = 'disabled' | 'starting' | 'online' | 'reconnecting' | 'error'

export interface ServiceState {
  status: ServiceStatus
  publicPort: number
  localPort: number
  startedAt: number | null
  error: string | null
}

export interface TunnelState {
  status: TunnelStatus
  publicUrl: string | null
  startedAt: number | null
  error: string | null
}

export interface AppRuntimeState {
  service: ServiceState
  tunnel: TunnelState
  transport: TransportState
  shortUrl: ShortUrlState
  deviceCount: number
  relayAvailable: boolean
  updatedAt: number
}

export interface AppVersionInfo {
  app: string
  electron: string
  chrome: string
  node: string
}

export interface BridgeApi {
  getState: () => Promise<AppRuntimeState>
  getSettings: () => Promise<PublicSettings>
  saveSettings: (patch: SettingsPatch) => Promise<PublicSettings>
  getVersion: () => Promise<AppVersionInfo>
  getQrCode: () => Promise<string | null>
  getJoinUrl: () => Promise<string | null>
  getShortUrl: () => Promise<ShortUrlState>
  generateShortUrl: (force?: boolean) => Promise<ShortUrlState>
  service: {
    start: () => Promise<AppRuntimeState>
    stop: () => Promise<AppRuntimeState>
  }
  tunnel: {
    start: () => Promise<AppRuntimeState>
    restart: () => Promise<AppRuntimeState>
    setMode: (mode: ConnectionMode) => Promise<AppRuntimeState>
  }
  devices: {
    clear: () => Promise<AppRuntimeState>
  }
  wavingItem: {
    getAsset: () => Promise<RendererWavingItemAsset | null>
    importImage: () => Promise<PublicSettings | null>
  }
  data: {
    resetSettings: (confirm: boolean) => Promise<PublicSettings>
    clearLegacy: (confirm: boolean) => Promise<boolean>
  }
  window: {
    minimize: () => Promise<void>
    toggleMaximize: () => Promise<boolean>
    close: () => Promise<void>
    isMaximized: () => Promise<boolean>
  }
  openExternal: (url: string) => Promise<boolean>
  onState: (listener: (payload: AppRuntimeState) => void) => () => void
  onMaximizedChange: (listener: (payload: boolean) => void) => () => void
  onLiveSnapshot: (listener: (payload: LiveSnapshot) => void) => () => void
  onThemeChange: (listener: (payload: ThemeMode) => void) => () => void
}

export const IPC_CHANNELS = {
  getState: 'app:get-state',
  getSettings: 'app:get-settings',
  saveSettings: 'app:save-settings',
  getVersion: 'app:get-version',
  getQrCode: 'app:get-qr-code',
  getJoinUrl: 'app:get-join-url',
  getShortUrl: 'app:get-short-url',
  generateShortUrl: 'app:generate-short-url',
  serviceStart: 'service:start',
  serviceStop: 'service:stop',
  tunnelStart: 'tunnel:start',
  tunnelRestart: 'tunnel:restart',
  tunnelSetMode: 'tunnel:set-mode',
  devicesClear: 'devices:clear',
  wavingItemGetAsset: 'waving-item:get-asset',
  wavingItemImportImage: 'waving-item:import-image',
  dataResetSettings: 'data:reset-settings',
  dataClearLegacy: 'data:clear-legacy',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowIsMaximized: 'window:is-maximized',
  openExternal: 'app:open-external',
  stateEvent: 'event:state',
  liveEvent: 'event:live',
  themeEvent: 'event:theme',
  maximizedEvent: 'event:maximized',
} as const

export type IpcChannel = typeof IPC_CHANNELS[keyof typeof IPC_CHANNELS]
