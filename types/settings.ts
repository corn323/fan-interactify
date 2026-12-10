import type { ConnectionMode } from './connection'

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

export interface RendererWavingItemAsset {
  kind: 'image'
  dataUrl: string
}

export interface PublicSettings extends AppSettings {}

export interface StoredSettings extends AppSettings {}

export const DEFAULT_WAVING_ITEM: WavingItemSettings = {
  preset: 'classic',
  color: '#7dd3fc',
  size: 1,
  swingAmplitude: 1,
  customAssetId: null,
}

export const DEFAULT_SETTINGS: StoredSettings = {
  theme: 'system',
  wavingItem: { ...DEFAULT_WAVING_ITEM },
  tunnelMode: 'quick',
}

export function wavingItemEquals(a: WavingItemSettings, b: WavingItemSettings): boolean {
  return a.preset === b.preset
    && a.color === b.color
    && a.size === b.size
    && a.swingAmplitude === b.swingAmplitude
    && a.customAssetId === b.customAssetId
}
