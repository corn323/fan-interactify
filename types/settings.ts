export type ThemeMode = 'light' | 'dark' | 'system'

export type TunnelProvider = 'cloudflare' | 'ngrok'

export interface AppSettings {
  theme: ThemeMode
  tunnelProvider: TunnelProvider
  autoStartService: boolean
  autoStartTunnel: boolean
}

export interface SettingsPatch {
  theme?: ThemeMode
  tunnelProvider?: TunnelProvider
  autoStartService?: boolean
  autoStartTunnel?: boolean
  ngrokToken?: string
}

export interface PublicSettings extends AppSettings {
  hasNgrokToken: boolean
  ngrokTokenPersisted: boolean
  lastPublicUrl: string | null
}

export interface StoredSettings extends AppSettings {
  ngrokToken: string | null
  lastPublicUrl: string | null
}

export const DEFAULT_SETTINGS: StoredSettings = {
  theme: 'system',
  tunnelProvider: 'cloudflare',
  autoStartService: true,
  autoStartTunnel: true,
  ngrokToken: null,
  lastPublicUrl: null,
}
