import type { SecretCodec } from '../electron/services/settings'
import { describe, expect, it } from 'vitest'
import { openDatabase } from '../electron/services/database'
import { SettingsStore } from '../electron/services/settings'

function memoryCodec(): SecretCodec {
  return {
    isAvailable: async () => true,
    encrypt: async plain => `encrypted:${plain}`,
    decrypt: async cipher => cipher.replace('encrypted:', ''),
  }
}

describe('settingsStore', () => {
  it('starts with defaults and persists settings', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db, memoryCodec())
    await store.initialize()

    expect(store.getPublic()).toMatchObject({
      theme: 'system',
      tunnelProvider: 'cloudflare',
      autoStartService: true,
      autoStartTunnel: true,
      hasNgrokToken: false,
    })

    await store.save({ theme: 'dark', autoStartTunnel: false })
    expect(store.getPublic()).toMatchObject({
      theme: 'dark',
      autoStartTunnel: false,
    })

    const reloaded = new SettingsStore(db, memoryCodec())
    await reloaded.initialize()
    expect(reloaded.get().theme).toBe('dark')
    db.close()
  })

  it('encrypts and restores the ngrok token', async () => {
    const db = openDatabase({ file: ':memory:' })
    const store = new SettingsStore(db, memoryCodec())
    await store.initialize()

    await store.save({ ngrokToken: '  token-value  ' })
    expect(db.getSetting('secrets.ngrokToken')).toBe('encrypted:token-value')
    expect(store.getPublic()).toMatchObject({
      hasNgrokToken: true,
      ngrokTokenPersisted: true,
    })

    const reloaded = new SettingsStore(db, memoryCodec())
    await reloaded.initialize()
    expect(reloaded.get().ngrokToken).toBe('token-value')

    await reloaded.save({ ngrokToken: '' })
    expect(db.getSetting('secrets.ngrokToken')).toBeNull()
    expect(reloaded.getPublic().hasNgrokToken).toBe(false)
    db.close()
  })

  it('keeps the token in memory when encryption is unavailable', async () => {
    const db = openDatabase({ file: ':memory:' })
    const codec: SecretCodec = {
      isAvailable: async () => false,
      encrypt: async plain => plain,
      decrypt: async cipher => cipher,
    }
    const store = new SettingsStore(db, codec)
    await store.initialize()
    await store.save({ ngrokToken: 'session-only' })

    expect(store.getPublic()).toMatchObject({
      hasNgrokToken: true,
      ngrokTokenPersisted: false,
    })
    expect(db.getSetting('secrets.ngrokToken')).toBeNull()
    db.close()
  })
})
