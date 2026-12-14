// Wire shapes shared with the Rust crates (subset used by the UI).
export type ConnectionMode = 'quick' | 'vps-p2p' | 'vps-relay'
export type ThemeMode = 'light' | 'dark' | 'system'
export type WavingItemPreset = 'classic' | 'custom'

export interface WavingItemSettings {
  preset: WavingItemPreset
  color: string
  size: number
  swingAmplitude: number
  customAssetId: string | null
}

export interface AppSettings {
  theme: ThemeMode
  wavingItem: WavingItemSettings
  tunnelMode: ConnectionMode
}

export interface SettingsPatch {
  theme?: ThemeMode
  wavingItem?: WavingItemSettings
  tunnelMode?: ConnectionMode
}

export type VpsLinkStatus =
  | 'disabled'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'error'

export interface TransportState {
  vps: VpsLinkStatus
  p2pCount: number
  relayCount: number
  fallbackCount: number
  error: string | null
}

export interface ServiceState {
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error'
  publicPort: number
  localPort: number
  startedAt: number | null
  error: string | null
}

export interface TunnelState {
  status: 'disabled' | 'starting' | 'online' | 'reconnecting' | 'error'
  publicUrl: string | null
  startedAt: number | null
  error: string | null
}

export interface ShortUrlState {
  status: 'idle' | 'generating' | 'ready' | 'error'
  url: string | null
  target: string | null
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
  tauri: string
  webview: string
  rust: string
}

export interface RendererWavingItemAsset {
  kind: 'image'
  dataUrl: string
}

export const IDLE_TRANSPORT_STATE: TransportState = {
  vps: 'disabled',
  p2pCount: 0,
  relayCount: 0,
  fallbackCount: 0,
  error: null,
}

export const IDLE_SHORT_URL: ShortUrlState = {
  status: 'idle',
  url: null,
  target: null,
  error: null,
}

export const DEFAULT_WAVING_ITEM: WavingItemSettings = {
  preset: 'classic',
  color: '#7dd3fc',
  size: 1,
  swingAmplitude: 1,
  customAssetId: null,
}

export function isConnectionMode(value: unknown): value is ConnectionMode {
  return value === 'quick' || value === 'vps-p2p' || value === 'vps-relay'
}

export const VIEWER_COUNT_NOTICE = 120
export const VIEWER_COUNT_RECOMMEND = 150
export const VIEWER_COUNT_WARNING = 180

export function viewerCountNotice(count: number): 'none' | 'notice' | 'recommend' | 'warning' {
  if (!Number.isFinite(count) || count < VIEWER_COUNT_NOTICE) {
    return 'none'
  }
  if (count >= VIEWER_COUNT_WARNING) {
    return 'warning'
  }
  if (count >= VIEWER_COUNT_RECOMMEND) {
    return 'recommend'
  }
  return 'notice'
}
