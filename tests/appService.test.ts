import type { LocalServer } from '../electron/services/localServer'
import type { PublicServer } from '../electron/services/publicServer'
import type { CreatedShortUrl } from '../electron/services/shortUrl'
import type { TunnelController } from '../electron/services/tunnel'
import type { ConnectionMode } from '../types/connection'
import type { AppRuntimeState } from '../types/ipc'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppService } from '../electron/services/appService'
import { openDatabase } from '../electron/services/database'
import { LiveState } from '../electron/services/liveState'
import { SessionToken } from '../electron/services/sessionToken'
import { SettingsStore } from '../electron/services/settings'
import { ShortUrlManager } from '../electron/services/shortUrl'
import { WavingItemStore } from '../electron/services/wavingItemStore'

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

class FakeTunnel implements TunnelController {
  readonly mode: ConnectionMode
  startCount = 0
  stopCount = 0
  restartCount = 0
  url: string | null = null
  lastPort = 0

  constructor(mode: ConnectionMode = 'quick') {
    this.mode = mode
  }

  async start(port: number): Promise<void> {
    this.startCount += 1
    this.lastPort = port
  }

  async restart(): Promise<void> {
    this.restartCount += 1
  }

  async stop(): Promise<void> {
    this.stopCount += 1
    this.url = null
  }
}

interface Harness {
  service: AppService
  tunnel: FakeTunnel
  localServer: LocalServer
  publicServer: PublicServer
  session: SessionToken
  wavingItems: WavingItemStore
  close: () => Promise<void>
}

const SHORT_URL = 'https://shorten.corn323.com/Abc12345'

async function createHarness(options: {
  shortUrlCreate?: (target: string) => Promise<CreatedShortUrl>
} = {}): Promise<Harness> {
  const db = openDatabase({ file: ':memory:' })
  const settings = new SettingsStore(db)
  await settings.initialize()

  const session = new SessionToken()
  const tunnel = new FakeTunnel('quick')
  let publicUrl: string | null = null
  let localRunning = false
  let publicRunning = false

  const localServer: LocalServer = {
    port: 3002,
    localUrl: 'http://127.0.0.1:3002',
    start: async () => {
      localRunning = true
    },
    stop: async () => {
      localRunning = false
    },
    setPublicUrl: (url) => {
      publicUrl = url
    },
    getPublicUrl: () => publicUrl,
    getJoinUrl: () => {
      const token = session.current()
      if (!publicUrl || !token) {
        return null
      }
      const url = new URL(publicUrl)
      url.searchParams.set('t', token)
      return url.toString()
    },
    isRunning: () => localRunning,
  }

  const publicServer: PublicServer = {
    port: 3001,
    localUrl: 'http://127.0.0.1:3001',
    start: async () => {
      publicRunning = true
    },
    stop: async () => {
      publicRunning = false
    },
    notifyReconnect: () => 0,
    isRunning: () => publicRunning,
  }

  const shortUrl = new ShortUrlManager({
    create: options.shortUrlCreate ?? (async () => ({ id: 'Abc12345', shortUrl: SHORT_URL })),
    logger: silentLogger,
  })

  const wavingItems = new WavingItemStore({
    publicDir: path.join(process.cwd(), 'audience'),
    assetsDir: path.join(os.tmpdir(), 'fan-interactify-test-waving-items'),
    getSettings: () => settings.get().wavingItem,
  })

  const service = new AppService({
    settings,
    liveState: new LiveState(),
    publicServer,
    localServer,
    sessionToken: session,
    quickTunnel: tunnel,
    vps: null,
    shortUrl,
    wavingItems,
    logger: silentLogger,
    publicPort: 3001,
    localPort: 3002,
  })

  return {
    service,
    tunnel,
    localServer,
    publicServer,
    session,
    wavingItems,
    close: async () => {
      await service.shutdown()
      db.close()
    },
  }
}

const activeHarnesses: Harness[] = []

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await harness.close()
  }
})

async function harness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const created = await createHarness(options)
  activeHarnesses.push(created)
  return created
}

function online(service: AppService, url: string): void {
  service.handleTunnelUpdate({
    status: 'online',
    publicUrl: url,
    error: null,
  })
}

describe('appService lifecycle', () => {
  it('does not start the service or tunnel automatically', async () => {
    const { service, tunnel, localServer, publicServer } = await harness()

    await new Promise(resolve => setTimeout(resolve, 40))
    const state: AppRuntimeState = service.getState()

    expect(state.service.status).toBe('stopped')
    expect(state.tunnel.status).toBe('disabled')
    expect(state.shortUrl.status).toBe('idle')
    expect(tunnel.startCount).toBe(0)
    expect(localServer.isRunning()).toBe(false)
    expect(publicServer.isRunning()).toBe(false)
  })

  it('starts and stops only when asked', async () => {
    const { service, tunnel, localServer, publicServer, session } = await harness()

    const started = await service.startService()
    expect(started.service.status).toBe('running')
    expect(tunnel.startCount).toBe(1)
    expect(tunnel.lastPort).toBe(3001)
    expect(localServer.isRunning()).toBe(true)
    expect(publicServer.isRunning()).toBe(true)
    expect(session.current()).toBeTruthy()

    online(service, 'https://demo.trycloudflare.com')
    expect(service.getJoinUrl()).toBe(`https://demo.trycloudflare.com/?t=${session.current()}`)

    const stopped = await service.stopService()
    expect(stopped.service.status).toBe('stopped')
    expect(tunnel.stopCount).toBe(1)
    expect(localServer.isRunning()).toBe(false)
    expect(publicServer.isRunning()).toBe(false)
    expect(session.current()).toBeNull()
    expect(service.getState().shortUrl.status).toBe('idle')
  })

  it('builds a short URL from the complete join URL without regenerating the QR code', async () => {
    const { service, session } = await harness()
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')
    const joinUrl = `https://demo.trycloudflare.com/?t=${session.current()}`

    const qrBefore = await service.getQrCode()
    expect(qrBefore).toMatch(/^data:image\/png;base64,/)
    expect(qrBefore).toBe(await QRCode.toDataURL(joinUrl, {
      width: 512,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#2b2b27', light: '#f7f5ef' },
    }))

    const shortUrl = await service.generateShortUrl()
    expect(shortUrl).toMatchObject({
      status: 'ready',
      target: joinUrl,
      url: SHORT_URL,
    })

    expect(await service.getQrCode()).toBe(qrBefore)
  })

  it('keeps the QR code and session when the short URL API fails', async () => {
    const { service, session } = await harness({
      shortUrlCreate: async () => {
        throw new Error('shortener unavailable')
      },
    })
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')
    const token = session.current()
    const qrBefore = await service.getQrCode()

    const shortUrl = await service.generateShortUrl(true)
    expect(shortUrl.status).toBe('error')
    expect(await service.getQrCode()).toBe(qrBefore)
    expect(session.current()).toBe(token)
  })

  it('expires the short URL when the tunnel URL changes', async () => {
    const { service } = await harness()
    await service.startService()
    online(service, 'https://first.trycloudflare.com')
    await service.generateShortUrl()
    expect(service.getState().shortUrl.status).toBe('ready')

    online(service, 'https://second.trycloudflare.com')
    expect(service.getState().shortUrl.status).toBe('idle')
  })

  it('expires the short URL when the session token changes', async () => {
    const { service, session } = await harness()
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')
    await service.generateShortUrl()
    const firstToken = session.current()

    await service.stopService()
    await service.startService()

    expect(session.current()).not.toBe(firstToken)
    expect(service.getState().shortUrl.status).toBe('idle')
  })

  it('keeps the service usable when the short URL API fails', async () => {
    const { service, session } = await harness({
      shortUrlCreate: async () => {
        throw new Error('shortener unavailable')
      },
    })
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')

    const shortUrl = await service.generateShortUrl()
    expect(shortUrl.status).toBe('error')
    expect(service.getJoinUrl()).toBe(`https://demo.trycloudflare.com/?t=${session.current()}`)
    expect(service.getState().service.status).toBe('running')
    expect(service.getState().tunnel.status).toBe('online')
  })

  it('notifies display listeners for waving item changes but not for theme changes', async () => {
    const { service, wavingItems } = await harness()
    const seen: string[] = []
    wavingItems.subscribe((snapshot) => {
      seen.push(snapshot.preset)
    })

    await service.saveSettings({ theme: 'dark' })
    expect(seen).toEqual([])

    await service.saveSettings({
      wavingItem: {
        preset: 'classic',
        color: '#c58e9d',
        size: 1.2,
        swingAmplitude: 1,
        customAssetId: null,
      },
    })
    expect(seen).toEqual(['classic'])
    expect(wavingItems.snapshot().color).toBe('#c58e9d')
  })

  it('does not call the short URL API twice for the same URL', async () => {
    const create = vi.fn(async () => ({ id: 'Abc12345', shortUrl: SHORT_URL }))
    const { service } = await harness({ shortUrlCreate: create })
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')

    await service.generateShortUrl()
    await service.generateShortUrl()

    expect(create).toHaveBeenCalledTimes(1)
  })

  it('keeps the public URL while the tunnel connector reconnects', async () => {
    const { service, localServer } = await harness()
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')

    service.handleTunnelUpdate({
      status: 'reconnecting',
      publicUrl: null,
      error: '正在重新連線',
    })

    expect(service.getState().tunnel.publicUrl).toBe('https://demo.trycloudflare.com')
    expect(localServer.getPublicUrl()).toBe('https://demo.trycloudflare.com')
  })

  it('rejects VPS modes when no relay is configured', async () => {
    const { service, tunnel } = await harness()

    await expect(service.setTunnelMode('vps-p2p')).rejects.toThrow('VPS 模式尚未設定 Relay 服務')
    expect(service.getPublicSettings().tunnelMode).toBe('quick')
    expect(service.getState().relayAvailable).toBe(false)
    expect(tunnel.startCount).toBe(0)
  })

  it('does not start anything when the same mode is saved while stopped', async () => {
    const { service, tunnel } = await harness()

    await service.setTunnelMode('quick')

    expect(service.getPublicSettings().tunnelMode).toBe('quick')
    expect(tunnel.startCount).toBe(0)
  })

  it('restarts the quick tunnel without rotating the session token', async () => {
    const { service, tunnel, session } = await harness()
    await service.startService()
    online(service, 'https://demo.trycloudflare.com')
    const token = session.current()

    await service.restartTunnel()

    expect(tunnel.restartCount).toBe(1)
    expect(session.current()).toBe(token)
  })
})
