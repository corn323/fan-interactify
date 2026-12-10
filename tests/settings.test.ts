import { describe, expect, it } from 'vitest'
import { openDatabase } from '../electron/services/database'
import { SettingsStore } from '../electron/services/settings'
import { DEFAULT_WAVING_ITEM } from '../types/settings'

describe('settingsStore', () => {
  it('starts with defaults and persists the theme', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    expect(store.getPublic()).toEqual({ theme: 'system', wavingItem: DEFAULT_WAVING_ITEM })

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
    })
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

    expect(store.getPublic()).toEqual({ theme: 'light', wavingItem: DEFAULT_WAVING_ITEM })
    db.close()
  })

  it('persists waving item changes and rejects invalid ones', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    const saved = await store.save({
      wavingItem: {
        preset: 'star',
        color: '#c58e9d',
        size: 1.4,
        swingAmplitude: 0.8,
        customAssetId: null,
      },
    })
    expect(saved.wavingItem).toMatchObject({ preset: 'star', size: 1.4 })

    const reloaded = new SettingsStore(db)
    await reloaded.initialize()
    expect(reloaded.get().wavingItem.preset).toBe('star')

    await expect(store.save({
      wavingItem: {
        preset: 'heart',
        color: 'not-a-color',
        size: 1,
        swingAmplitude: 1,
        customAssetId: null,
      },
    })).rejects.toThrow('設定格式不正確')

    await expect(store.save({
      wavingItem: {
        preset: 'heart',
        color: '#ffffff',
        size: 99,
        swingAmplitude: 1,
        customAssetId: null,
      },
    })).rejects.toThrow('設定格式不正確')

    db.close()
  })
})
