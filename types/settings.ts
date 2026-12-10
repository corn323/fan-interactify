export type ThemeMode = 'light' | 'dark' | 'system'

export interface AppSettings {
  theme: ThemeMode
}

export interface SettingsPatch {
  theme?: ThemeMode
}

export interface PublicSettings extends AppSettings {}

export interface StoredSettings extends AppSettings {}

export const DEFAULT_SETTINGS: StoredSettings = {
  theme: 'system',
}
