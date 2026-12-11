import { describe, expect, it } from 'vitest'
import { openDatabase } from '../electron/services/database'
import { SettingsStore } from '../electron/services/settings'
import { DEFAULT_WAVING_ITEM } from '../types/settings'

describe('settingsStore', () => {
  it('starts with defaults and persists the theme', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    expect(store.getPublic()).toEqual({ theme: 'system', wavingItem: DEFAULT_WAVING_ITEM, tunnelMode: 'quick' })

    await store.save({ theme: 'dark' })
    expect(store.getPublic()).toMatchObject({ theme: 'dark' })

    const reloaded = new SettingsStore(db)
    await reloaded.initialize()
    expect(reloaded.get().theme).toBe('dark')
    db.close()
  })

  it('drops obsolete version 1 settings without losing the theme', async () => {
    const db = openDatabase({ file: ':memory:' })
    db.setSetting('app.settings', JSON.stringify({
      theme: 'dark',
      tunnelProvider: 'ngrok',
      autoStartService: true,
      autoStartTunnel: true,
    }))
    db.setSetting('secrets.ngrokToken', 'encrypted-token')
    db.setSetting('app.lastPublicUrl', 'https://old.trycloudflare.com')

    const store = new SettingsStore(db)
    await store.initialize()

    expect(store.getPublic()).toMatchObject({ theme: 'dark' })
    expect(db.getSetting('secrets.ngrokToken')).toBeNull()
    expect(db.getSetting('app.lastPublicUrl')).toBeNull()
    expect(JSON.parse(db.getSetting('app.settings')!)).toEqual({
      theme: 'dark',
      wavingItem: DEFAULT_WAVING_ITEM,
      tunnelMode: 'quick',
    })
    db.close()
  })

  it('persists the tunnel mode choice', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    await store.save({ tunnelMode: 'managed' })
    expect(store.getPublic().tunnelMode).toBe('managed')

    const reloaded = new SettingsStore(db)
    await reloaded.initialize()
    expect(reloaded.get().tunnelMode).toBe('managed')
    db.close()
  })

  it('rejects unknown settings patches', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    await expect(store.save({ autoStartService: true } as never)).rejects.toThrow('設定格式不正確')
    db.close()
  })

  it('resets only settings data', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()
    await store.save({ theme: 'light' })

    expect(store.reset()).toMatchObject({ theme: 'system' })
    expect(store.get().theme).toBe('system')
    db.close()
  })

  it('loads an old theme-only payload and keeps the default waving item', async () => {
    const db = openDatabase({ file: ':memory:' })
    db.setSetting('app.settings', JSON.stringify({ theme: 'light' }))

    const store = new SettingsStore(db)
    await store.initialize()

    expect(store.getPublic()).toEqual({ theme: 'light', wavingItem: DEFAULT_WAVING_ITEM, tunnelMode: 'quick' })
    db.close()
  })

  it('persists waving item changes and rejects invalid ones', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    const saved = await store.save({
      wavingItem: {
        preset: 'classic',
        color: '#c58e9d',
        size: 1.4,
        swingAmplitude: 0.8,
        customAssetId: null,
      },
    })
    expect(saved.wavingItem).toMatchObject({ preset: 'classic', color: '#c58e9d', size: 1.4 })

    const reloaded = new SettingsStore(db)
    await reloaded.initialize()
    expect(reloaded.get().wavingItem).toMatchObject({ preset: 'classic', color: '#c58e9d', size: 1.4 })

    await expect(store.save({
      wavingItem: {
        preset: 'classic',
        color: 'not-a-color',
        size: 1,
        swingAmplitude: 1,
        customAssetId: null,
      },
    })).rejects.toThrow('設定格式不正確')

    await expect(store.save({
      wavingItem: {
        preset: 'classic',
        color: '#ffffff',
        size: 99,
        swingAmplitude: 1,
        customAssetId: null,
      },
    })).rejects.toThrow('設定格式不正確')

    await expect(store.save({
      wavingItem: {
        preset: 'heart' as never,
        color: '#ffffff',
        size: 1,
        swingAmplitude: 1,
        customAssetId: null,
      },
    })).rejects.toThrow('設定格式不正確')

    db.close()
  })

  it('migrates legacy waving item presets to classic without losing other settings', async () => {
    for (const preset of ['heart', 'star', 'fan', 'unknown']) {
      const db = openDatabase({ file: ':memory:' })
      db.setSetting('app.settings', JSON.stringify({
        theme: 'dark',
        wavingItem: {
          preset,
          color: '#c58e9d',
          size: 1.2,
          swingAmplitude: 0.7,
          customAssetId: null,
        },
      }))

      const store = new SettingsStore(db)
      await store.initialize()

      expect(store.get()).toMatchObject({
        theme: 'dark',
        wavingItem: {
          preset: 'classic',
          color: '#c58e9d',
          size: 1.2,
          swingAmplitude: 0.7,
        },
      })
      db.close()
    }
  })

  it('keeps a valid custom asset and falls back to classic when it is missing', async () => {
    const assetId = `${'a'.repeat(32)}.png`
    const payload = JSON.stringify({
      theme: 'light',
      wavingItem: {
        preset: 'custom',
        color: '#ffffff',
        size: 1,
        swingAmplitude: 1,
        customAssetId: assetId,
      },
    })

    const withAsset = openDatabase({ file: ':memory:' })
    withAsset.setSetting('app.settings', payload)
    const kept = new SettingsStore(withAsset, {
      customAssetExists: id => id === assetId,
    })
    await kept.initialize()
    expect(kept.get().wavingItem).toMatchObject({ preset: 'custom', customAssetId: assetId })
    withAsset.close()

    const withoutAsset = openDatabase({ file: ':memory:' })
    withoutAsset.setSetting('app.settings', payload)
    const fallback = new SettingsStore(withoutAsset, {
      customAssetExists: () => false,
    })
    await fallback.initialize()
    expect(fallback.get().wavingItem).toMatchObject({ preset: 'classic', customAssetId: null })
    withoutAsset.close()
  })
})
