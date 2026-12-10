import type { PublicSettings, SettingsPatch, StoredSettings } from '../../types/settings'
import type { AppDatabase } from './database'
import { z } from 'zod'
import { DEFAULT_SETTINGS, DEFAULT_WAVING_ITEM } from '../../types/settings'

export const wavingItemSchema = z.object({
  preset: z.enum([
    'classic',
    'heart',
    'star',
    'fan',
    'custom',
  ]),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  size: z.number().min(0.5).max(1.8),
  swingAmplitude: z.number().min(0.4).max(1.8),
  customAssetId: z.string().regex(/^[a-f0-9]{16,64}\.(png|webp)$/).nullable(),
})

const storedSettingsSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']),
  wavingItem: wavingItemSchema.partial().optional(),
})

export const settingsPatchSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  wavingItem: wavingItemSchema.optional(),
}).strict()

const SETTINGS_KEY = 'app.settings'
const LEGACY_LAST_URL_KEY = 'app.lastPublicUrl'
const LEGACY_NGROK_TOKEN_KEY = 'secrets.ngrokToken'

export class SettingsStore {
  private settings: StoredSettings = {
    theme: DEFAULT_SETTINGS.theme,
    wavingItem: { ...DEFAULT_WAVING_ITEM },
  }

  private initialized = false

  constructor(private readonly db: AppDatabase) {}

  async initialize(): Promise<void> {
    if (this.initialized) {
      return
    }
    const fallback: StoredSettings = {
      theme: DEFAULT_SETTINGS.theme,
      wavingItem: { ...DEFAULT_WAVING_ITEM },
    }
    const raw = this.db.getSetting(SETTINGS_KEY)
    if (raw) {
      try {
        const parsed = storedSettingsSchema.safeParse(JSON.parse(raw))
        if (parsed.success) {
          fallback.theme = parsed.data.theme
          fallback.wavingItem = {
            ...DEFAULT_WAVING_ITEM,
            ...parsed.data.wavingItem,
          }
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
    return {
      theme: this.settings.theme,
      wavingItem: { ...this.settings.wavingItem },
    }
  }

  getPublic(): PublicSettings {
    return this.get()
  }

  async save(patch: SettingsPatch): Promise<PublicSettings> {
    const parsed = settingsPatchSchema.safeParse(patch)
    if (!parsed.success) {
      throw new Error('設定格式不正確')
    }
    if (parsed.data.theme !== undefined) {
      this.settings.theme = parsed.data.theme
    }
    if (parsed.data.wavingItem !== undefined) {
      this.settings.wavingItem = { ...parsed.data.wavingItem }
    }
    this.persist()
    return this.getPublic()
  }

  reset(): PublicSettings {
    this.settings = {
      theme: DEFAULT_SETTINGS.theme,
      wavingItem: { ...DEFAULT_WAVING_ITEM },
    }
    this.db.clearSettings()
    this.persist()
    return this.getPublic()
  }

  private persist(): void {
    this.db.setSetting(
      SETTINGS_KEY,
      JSON.stringify({
        theme: this.settings.theme,
        wavingItem: this.settings.wavingItem,
      }),
    )
  }
}
