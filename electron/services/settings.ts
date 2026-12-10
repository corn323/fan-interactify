import type { ConnectionMode } from '../../types/connection'
import type { PublicSettings, SettingsPatch, StoredSettings, ThemeMode, WavingItemSettings } from '../../types/settings'
import type { AppDatabase } from './database'
import { z } from 'zod'
import { CONNECTION_MODES } from '../../types/connection'
import { DEFAULT_SETTINGS, DEFAULT_WAVING_ITEM } from '../../types/settings'

export const wavingItemSchema = z.object({
  preset: z.enum(['classic', 'custom']),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  size: z.number().min(0.5).max(1.8),
  swingAmplitude: z.number().min(0.4).max(1.8),
  customAssetId: z.string().regex(/^[a-f0-9]{16,64}\.(png|webp)$/).nullable(),
})

const storedWavingItemSchema = z.object({
  preset: z.string().optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  size: z.number().min(0.5).max(1.8).optional(),
  swingAmplitude: z.number().min(0.4).max(1.8).optional(),
  customAssetId: z.string().regex(/^[a-f0-9]{16,64}\.(png|webp)$/).nullable().optional(),
})

export const settingsPatchSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  wavingItem: wavingItemSchema.optional(),
  tunnelMode: z.enum(['quick', 'vps-p2p', 'vps-relay']).optional(),
}).strict()

export interface SettingsStoreOptions {
  customAssetExists?: (id: string) => boolean
}

const THEMES: readonly ThemeMode[] = ['light', 'dark', 'system']
const SETTINGS_KEY = 'app.settings'
const LEGACY_LAST_URL_KEY = 'app.lastPublicUrl'
const LEGACY_NGROK_TOKEN_KEY = 'secrets.ngrokToken'

export class SettingsStore {
  private settings: StoredSettings = {
    theme: DEFAULT_SETTINGS.theme,
    wavingItem: { ...DEFAULT_WAVING_ITEM },
    tunnelMode: DEFAULT_SETTINGS.tunnelMode,
  }

  private initialized = false

  constructor(
    private readonly db: AppDatabase,
    private readonly options: SettingsStoreOptions = {},
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) {
      return
    }
    const fallback: StoredSettings = {
      theme: DEFAULT_SETTINGS.theme,
      wavingItem: { ...DEFAULT_WAVING_ITEM },
      tunnelMode: DEFAULT_SETTINGS.tunnelMode,
    }
    const raw = this.db.getSetting(SETTINGS_KEY)
    if (raw) {
      try {
        this.applyStored(JSON.parse(raw), fallback)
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
      tunnelMode: this.settings.tunnelMode,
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
    if (parsed.data.tunnelMode !== undefined) {
      this.settings.tunnelMode = parsed.data.tunnelMode
    }
    this.persist()
    return this.getPublic()
  }

  reset(): PublicSettings {
    this.settings = {
      theme: DEFAULT_SETTINGS.theme,
      wavingItem: { ...DEFAULT_WAVING_ITEM },
      tunnelMode: DEFAULT_SETTINGS.tunnelMode,
    }
    this.db.clearSettings()
    this.persist()
    return this.getPublic()
  }

  private applyStored(value: unknown, target: StoredSettings): void {
    if (typeof value !== 'object' || value === null) {
      return
    }
    const record = value as Record<string, unknown>
    if (THEMES.includes(record.theme as ThemeMode)) {
      target.theme = record.theme as ThemeMode
    }
    if (record.tunnelMode === 'managed') {
      target.tunnelMode = 'quick'
    }
    else if (CONNECTION_MODES.includes(record.tunnelMode as ConnectionMode)) {
      target.tunnelMode = record.tunnelMode as ConnectionMode
    }
    const waving = storedWavingItemSchema.safeParse(record.wavingItem)
    if (waving.success) {
      target.wavingItem = this.migrateWavingItem(waving.data)
    }
  }

  private migrateWavingItem(stored: z.infer<typeof storedWavingItemSchema>): WavingItemSettings {
    const customAssetId = stored.customAssetId ?? null
    const migrated: WavingItemSettings = {
      preset: stored.preset === 'custom'
        ? 'custom'
        : 'classic',
      color: stored.color ?? DEFAULT_WAVING_ITEM.color,
      size: stored.size ?? DEFAULT_WAVING_ITEM.size,
      swingAmplitude: stored.swingAmplitude ?? DEFAULT_WAVING_ITEM.swingAmplitude,
      customAssetId,
    }
    if (migrated.preset === 'custom') {
      const exists = customAssetId !== null && (this.options.customAssetExists?.(customAssetId) ?? true)
      if (!exists) {
        return { ...migrated, preset: 'classic', customAssetId: null }
      }
    }
    return migrated
  }

  private persist(): void {
    this.db.setSetting(
      SETTINGS_KEY,
      JSON.stringify({
        theme: this.settings.theme,
        wavingItem: this.settings.wavingItem,
        tunnelMode: this.settings.tunnelMode,
      }),
    )
  }
}
