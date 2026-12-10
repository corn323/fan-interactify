import { describe, expect, it } from 'vitest'
import { openDatabase } from '../electron/services/database'
import { SettingsStore } from '../electron/services/settings'

describe('settingsStore', () => {
  it('starts with defaults and persists the theme', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db)
    await store.initialize()

    expect(store.getPublic()).toEqual({ theme: 'system' })

    await store.save({ theme: 'dark' })
    expect(store.getPublic()).toEqual({ theme: 'dark' })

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

    expect(store.getPublic()).toEqual({ theme: 'dark' })
    expect(db.getSetting('secrets.ngrokToken')).toBeNull()
    expect(db.getSetting('app.lastPublicUrl')).toBeNull()
    expect(JSON.parse(db.getSetting('app.settings')!)).toEqual({ theme: 'dark' })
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

    expect(store.reset()).toEqual({ theme: 'system' })
    expect(store.get().theme).toBe('system')
    db.close()
  })
})
