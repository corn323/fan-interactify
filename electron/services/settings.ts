import type { PublicSettings, SettingsPatch, StoredSettings } from '../../types/settings'
import type { AppDatabase } from './database'
import { z } from 'zod'
import { DEFAULT_SETTINGS } from '../../types/settings'

export interface SecretCodec {
  isAvailable: () => Promise<boolean>
  encrypt: (plain: string) => Promise<string>
  decrypt: (cipher: string) => Promise<string>
}

const settingsSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']),
  tunnelProvider: z.enum(['cloudflare', 'ngrok']),
  autoStartService: z.boolean(),
  autoStartTunnel: z.boolean(),
})

const patchSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  tunnelProvider: z.enum(['cloudflare', 'ngrok']).optional(),
  autoStartService: z.boolean().optional(),
  autoStartTunnel: z.boolean().optional(),
  ngrokToken: z.string().max(256).optional(),
}).strict()

const SETTINGS_KEY = 'app.settings'
const TOKEN_KEY = 'secrets.ngrokToken'
const LAST_URL_KEY = 'app.lastPublicUrl'

export class SettingsStore {
  private settings: StoredSettings = { ...DEFAULT_SETTINGS }
  private sessionToken: string | null = null
  private persistedToken = false
  private codecAvailable = false
  private initialized = false

  constructor(
    private readonly db: AppDatabase,
    private readonly codec: SecretCodec,
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) {
      return
    }
    this.codecAvailable = await this.codec.isAvailable().catch(() => false)
    const fallback: StoredSettings = { ...DEFAULT_SETTINGS }
    const raw = this.db.getSetting(SETTINGS_KEY)
    if (raw) {
      try {
        const parsed = settingsSchema.safeParse(JSON.parse(raw))
        if (parsed.success) {
          Object.assign(fallback, parsed.data)
        }
      }
      catch {
        // Ignore corrupt settings and keep defaults.
      }
    }

    const encrypted = this.db.getSetting(TOKEN_KEY)
    if (encrypted && this.codecAvailable) {
      try {
        const token = await this.codec.decrypt(encrypted)
        fallback.ngrokToken = token
        this.persistedToken = token.length > 0
      }
      catch {
        this.db.deleteSetting(TOKEN_KEY)
        fallback.ngrokToken = null
      }
    }

    fallback.lastPublicUrl = this.db.getSetting(LAST_URL_KEY)
    this.settings = fallback
    this.initialized = true
  }

  get(): StoredSettings {
    return {
      ...this.settings,
      ngrokToken: this.settings.ngrokToken ?? this.sessionToken,
    }
  }

  getPublic(): PublicSettings {
    const stored = this.get()
    return {
      theme: stored.theme,
      tunnelProvider: stored.tunnelProvider,
      autoStartService: stored.autoStartService,
      autoStartTunnel: stored.autoStartTunnel,
      lastPublicUrl: stored.lastPublicUrl,
      hasNgrokToken: Boolean(stored.ngrokToken && stored.ngrokToken.length > 0),
      ngrokTokenPersisted: this.persistedToken && this.codecAvailable,
    }
  }

  async save(patch: SettingsPatch): Promise<PublicSettings> {
    const parsed = patchSchema.safeParse(patch)
    if (!parsed.success) {
      throw new Error('設定格式不正確')
    }
    const data = parsed.data
    if (data.theme !== undefined) {
      this.settings.theme = data.theme
    }
    if (data.tunnelProvider !== undefined) {
      this.settings.tunnelProvider = data.tunnelProvider
    }
    if (data.autoStartService !== undefined) {
      this.settings.autoStartService = data.autoStartService
    }
    if (data.autoStartTunnel !== undefined) {
      this.settings.autoStartTunnel = data.autoStartTunnel
    }
    if (data.ngrokToken !== undefined) {
      const token = data.ngrokToken.trim()
      if (token.length === 0) {
        this.settings.ngrokToken = null
        this.sessionToken = null
        this.persistedToken = false
        this.db.deleteSetting(TOKEN_KEY)
      }
      else if (this.codecAvailable) {
        this.settings.ngrokToken = token
        this.sessionToken = null
        this.persistedToken = true
        this.db.setSetting(TOKEN_KEY, await this.codec.encrypt(token))
      }
      else {
        this.settings.ngrokToken = token
        this.sessionToken = token
        this.persistedToken = false
      }
    }

    this.persist()
    return this.getPublic()
  }

  setLastPublicUrl(url: string | null): void {
    this.settings.lastPublicUrl = url
    if (url) {
      this.db.setSetting(LAST_URL_KEY, url)
    }
    else {
      this.db.deleteSetting(LAST_URL_KEY)
    }
  }

  reset(): PublicSettings {
    this.settings = { ...DEFAULT_SETTINGS }
    this.sessionToken = null
    this.persistedToken = false
    this.db.clearSettings()
    return this.getPublic()
  }

  private persist(): void {
    const { theme, tunnelProvider, autoStartService, autoStartTunnel } = this.settings
    this.db.setSetting(
      SETTINGS_KEY,
      JSON.stringify({
        theme,
        tunnelProvider,
        autoStartService,
        autoStartTunnel,
      }),
    )
  }
}
