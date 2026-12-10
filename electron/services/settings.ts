import type { PublicSettings, SettingsPatch, StoredSettings } from '../../types/settings'
import type { AppDatabase } from './database'
import { z } from 'zod'
import { DEFAULT_SETTINGS } from '../../types/settings'

const settingsSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']),
})

const patchSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
}).strict()

const SETTINGS_KEY = 'app.settings'
const LEGACY_LAST_URL_KEY = 'app.lastPublicUrl'
const LEGACY_NGROK_TOKEN_KEY = 'secrets.ngrokToken'

export class SettingsStore {
  private settings: StoredSettings = { ...DEFAULT_SETTINGS }
  private initialized = false

  constructor(private readonly db: AppDatabase) {}

  async initialize(): Promise<void> {
    if (this.initialized) {
      return
    }
    const fallback: StoredSettings = { ...DEFAULT_SETTINGS }
    const raw = this.db.getSetting(SETTINGS_KEY)
    if (raw) {
      try {
        const parsed = settingsSchema.safeParse(JSON.parse(raw))
        if (parsed.success) {
          fallback.theme = parsed.data.theme
        }
      }
      catch {
        // Ignore corrupt settings and keep defaults.
      }
    }

    // Version 2 no longer uses Ngrok or persisted tunnel URLs. Remove only the
    // obsolete keys so every other stored preference survives the migration.
    this.db.deleteSetting(LEGACY_NGROK_TOKEN_KEY)
    this.db.deleteSetting(LEGACY_LAST_URL_KEY)

    this.settings = fallback
    this.initialized = true
    this.persist()
  }

  get(): StoredSettings {
    return { ...this.settings }
  }

  getPublic(): PublicSettings {
    return { theme: this.settings.theme }
  }

  async save(patch: SettingsPatch): Promise<PublicSettings> {
    const parsed = patchSchema.safeParse(patch)
    if (!parsed.success) {
      throw new Error('設定格式不正確')
    }
    if (parsed.data.theme !== undefined) {
      this.settings.theme = parsed.data.theme
    }
    this.persist()
    return this.getPublic()
  }

  reset(): PublicSettings {
    this.settings = { ...DEFAULT_SETTINGS }
    this.db.clearSettings()
    this.persist()
    return this.getPublic()
  }

  private persist(): void {
    this.db.setSetting(
      SETTINGS_KEY,
      JSON.stringify({
        theme: this.settings.theme,
      }),
    )
  }
}
