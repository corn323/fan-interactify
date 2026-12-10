import type { Browser, Page } from '@playwright/test'
import type { RelayServer } from '../../server/relay/app'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'
import { createRelayServer } from '../../server/relay/app'

const HOST_KEY = 'e2e-webrtc-host-key'
const LOCAL_STATE_URL = 'http://127.0.0.1:3002/api/state'
const DEV_SESSION_URL = 'http://127.0.0.1:3002/api/dev/session'

interface LiveSnapshot {
  devices: Array<{ id: string, rotation: number }>
}

interface DevSession {
  token: string
  joinUrl: string
}

interface Harness {
  relay: RelayServer
  relayUrl: string
  relayPort: number
}

interface InstrumentedWindow {
  __pcs?: RTCPeerConnection[]
  __dcSent?: string[]
  __failOffers?: boolean
}

let harness: Harness | null = null
const tempDirs: string[] = []

async function startRelay(port = 0): Promise<{ relay: RelayServer, port: number }> {
  const relay = createRelayServer({
    port,
    audienceDir: path.resolve('audience'),
    hostKey: HOST_KEY,
    publicBaseUrl: null,
    allowedOrigins: [],
    trustProxy: false,
    assetVersion: 'e2e',
    sessionTtlMs: 120_000,
    sessionIdleMs: 120_000,
    maxSessions: 10,
    maxClientsPerSession: 300,
    maxP2pClientsPerSession: 300,
    maxConnections: 1_000,
    maxConnectionsPerIp: 400,
    maxHostConnectionsPerIp: 40,
    maxBufferedBytes: 512 * 1024,
    maxAssetBytes: 3 * 1024 * 1024,
    maxActiveSessionsPerIp: 10,
    unclaimedSessionMs: 60_000,
    createWindowMs: 60_000,
    createLimit: 100,
    connectWindowMs: 60_000,
    connectLimit: 600,
  })
  const actualPort = await relay.start()
  return { relay, port: actualPort }
}

async function launchApp(): Promise<Awaited<ReturnType<typeof electron.launch>>> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-webrtc-'))
  tempDirs.push(userDataDir)
  return electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
      FAN_INTERACTIFY_RELAY_URL: harness!.relayUrl,
      FAN_INTERACTIFY_RELAY_HOST_KEY: HOST_KEY,
    },
  })
}

async function startVpsService(app: Awaited<ReturnType<typeof electron.launch>>, mode: 'vps-p2p' | 'vps-relay'): Promise<Page> {
  const settingsPage = await app.firstWindow()
  await expect.poll(() => new URL(settingsPage.url()).pathname).toBe('/')
  await settingsPage.getByRole('link', { name: '設定' }).click()
  await expect.poll(() => new URL(settingsPage.url()).pathname).toBe('/settings')
  await settingsPage.locator('.tunnel-mode-select').selectOption(mode)
  await settingsPage.getByRole('button', { name: '啟動服務' }).click()
  await expect(settingsPage.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 60_000 })
  return settingsPage
}

async function devSession(): Promise<DevSession> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(DEV_SESSION_URL)
      if (response.ok) {
        return await response.json() as DevSession
      }
    }
    catch {
      // The service is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Dev session endpoint did not become ready')
}

async function liveSnapshot(): Promise<LiveSnapshot> {
  const response = await fetch(LOCAL_STATE_URL)
  const payload = await response.json() as { snapshot: LiveSnapshot }
  return payload.snapshot
}

async function tilt(page: Page, gamma: number): Promise<void> {
  await page.evaluate((value) => {
    window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', {
      alpha: 0,
      beta: 0,
      gamma: value,
      absolute: true,
    }))
  }, gamma)
}

async function openAudience(browser: Browser, joinUrl: string, initScript?: string): Promise<Page> {
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  })
  if (initScript) {
    await context.addInitScript(initScript)
  }
  const page = await context.newPage()
  await page.goto(joinUrl)
  return page
}

const CAPTURE_PEERS = `
  (() => {
    const Native = window.RTCPeerConnection;
    if (!Native) return;
    const Wrapped = function (...args) {
      const pc = new Native(...args);
      (window.__pcs ||= []).push(pc);
      return pc;
    };
    Wrapped.prototype = Native.prototype;
    window.RTCPeerConnection = Wrapped;
    const nativeSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      try { (window.__dcSent ||= []).push(typeof data === 'string' ? data : ''); } catch {}
      return nativeSend.call(this, data);
    };
  })();
`

const FAIL_OFFERS = `
  (() => {
    const nativeCreateOffer = RTCPeerConnection.prototype.createOffer;
    RTCPeerConnection.prototype.createOffer = function (...args) {
      if (window.__failOffers) return Promise.reject(new Error('forced offer failure'));
      return nativeCreateOffer.apply(this, args);
    };
  })();
`

const NO_WEBRTC = `
  Object.defineProperty(window, 'RTCPeerConnection', { value: undefined, configurable: true });
`

function sessionIdFrom(joinUrl: string): string {
  return new URL(joinUrl).pathname.split('/').pop() ?? ''
}

async function sentChannelTypes(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    return ((window as unknown as InstrumentedWindow).__dcSent ?? []).map((text) => {
      try {
        return (JSON.parse(text) as { type?: string }).type ?? ''
      }
      catch {
        return ''
      }
    })
  })
}

test.describe.configure({ mode: 'serial' })

test.beforeEach(async () => {
  const started = await startRelay()
  harness = {
    relay: started.relay,
    relayPort: started.port,
    relayUrl: `http://127.0.0.1:${started.port}`,
  }
})

test.afterEach(async () => {
  await harness?.relay.stop()
  harness = null
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real WebRTC P2P carries motion and heartbeat without touching the relay', async ({ browser }) => {
  test.setTimeout(180_000)
  const app = await launchApp()
  let audience: Page | null = null
  try {
    await startVpsService(app, 'vps-p2p')
    const session = await devSession()
    audience = await openAudience(browser, session.joinUrl, CAPTURE_PEERS)
    await expect(audience.locator('#status-text')).toHaveText('已連線', { timeout: 45_000 })

    const hostSocket = harness!.relay.store.get(sessionIdFrom(session.joinUrl))?.host
    expect(hostSocket).toBeTruthy()
    if (!hostSocket) {
      throw new Error('Host signaling socket was not registered')
    }
    const relayed: string[] = []
    const originalSend = hostSocket.send.bind(hostSocket)
    hostSocket.send = ((data: unknown, ...rest: unknown[]) => {
      relayed.push(typeof data === 'string'
        ? data
        : '')
      return (originalSend as (...args: unknown[]) => unknown)(data, ...rest)
    }) as typeof hostSocket.send

    await tilt(audience, 40)
    await expect.poll(async () => (await liveSnapshot()).devices[0]?.rotation, { timeout: 15_000 }).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 300))
    await tilt(audience, -40)
    await expect.poll(async () => (await liveSnapshot()).devices[0]?.rotation, { timeout: 15_000 }).toBe(-1)

    // Wait past one heartbeat interval; heartbeats must also stay off the relay.
    await new Promise(resolve => setTimeout(resolve, 5_000))
    const relayEvents = relayed
      .map((text) => {
        try {
          return JSON.parse(text) as { type?: string }
        }
        catch {
          return {}
        }
      })
      .filter(message => message.type === 'relay')
    expect(relayEvents).toEqual([])

    const channelTypes = await sentChannelTypes(audience)
    expect(channelTypes).toContain('motion')
    expect(channelTypes).toContain('heartbeat')
  }
  finally {
    await audience?.context().close().catch(() => {})
    await app.close()
  }
})

test('P2P survives a signaling outage and the host rebuilds an expired session', async ({ browser }) => {
  test.setTimeout(240_000)
  const app = await launchApp()
  let audience: Page | null = null
  try {
    await startVpsService(app, 'vps-p2p')
    const session = await devSession()
    audience = await openAudience(browser, session.joinUrl, CAPTURE_PEERS)
    await expect(audience.locator('#status-text')).toHaveText('已連線', { timeout: 45_000 })
    await tilt(audience, 40)
    await expect.poll(async () => (await liveSnapshot()).devices[0]?.rotation, { timeout: 15_000 }).toBe(1)

    const port = harness!.relayPort
    await harness!.relay.stop()

    // The signaling WebSocket is gone, but the DataChannel is not.
    await new Promise(resolve => setTimeout(resolve, 300))
    await tilt(audience, -40)
    await expect.poll(async () => (await liveSnapshot()).devices[0]?.rotation, { timeout: 15_000 }).toBe(-1)

    // Wait longer than the LiveState TTL (15s) without motion. Only P2P
    // heartbeats can keep the viewer alive.
    await new Promise(resolve => setTimeout(resolve, 17_000))
    expect((await liveSnapshot()).devices.length).toBe(1)

    const restart = await startRelay(port)
    harness!.relay = restart.relay

    // The host notices its session is gone and creates a new one with a new URL.
    await expect.poll(async () => {
      const response = await fetch(LOCAL_STATE_URL)
      const state = await response.json() as { publicUrl: string | null }
      return state.publicUrl !== null && state.publicUrl !== session.joinUrl
    }, { timeout: 60_000 }).toBe(true)

    // The restarted relay does not know the old session or its tokens.
    const oldSession = await fetch(session.joinUrl)
    expect(oldSession.status).toBe(404)

    // The audience is told to rescan instead of silently hanging forever.
    await expect(audience.locator('#status-text')).toHaveText('直播連線已更新', { timeout: 60_000 })
  }
  finally {
    await audience?.context().close().catch(() => {})
    await app.close()
  }
})

test('falls back to the relay when WebRTC is unsupported', async ({ browser }) => {
  test.setTimeout(180_000)
  const app = await launchApp()
  let audience: Page | null = null
  try {
    await startVpsService(app, 'vps-p2p')
    const session = await devSession()
    audience = await openAudience(browser, session.joinUrl, NO_WEBRTC)
    await expect(audience.locator('#status-text')).toHaveText('已連線（Relay 備援）', { timeout: 30_000 })
    await tilt(audience, 40)
    await expect.poll(async () => (await liveSnapshot()).devices[0]?.rotation, { timeout: 15_000 }).toBe(1)
  }
  finally {
    await audience?.context().close().catch(() => {})
    await app.close()
  }
})

test('falls back once after P2P retries are exhausted and the host drops the old peer', async ({ browser }) => {
  test.setTimeout(180_000)
  const app = await launchApp()
  let audience: Page | null = null
  try {
    const settingsPage = await startVpsService(app, 'vps-p2p')
    const session = await devSession()
    audience = await openAudience(browser, session.joinUrl, `${CAPTURE_PEERS}${FAIL_OFFERS}`)
    await expect(audience.locator('#status-text')).toHaveText('已連線', { timeout: 45_000 })

    // Every further negotiation fails, so the retries run out and the client
    // must switch to the relay exactly once.
    await audience.evaluate(() => {
      (window as unknown as InstrumentedWindow).__failOffers = true
      const pcs = (window as unknown as InstrumentedWindow).__pcs ?? []
      pcs.filter(pc => pc.connectionState !== 'closed').at(-1)?.close()
    })

    await expect(audience.locator('#status-text')).toHaveText('已連線（Relay 備援）', { timeout: 30_000 })
    await new Promise(resolve => setTimeout(resolve, 1_500))
    const statusText = await settingsPage.locator('.status-line').textContent() ?? ''
    expect(statusText, statusText).toContain('Relay 1')

    await tilt(audience, 30)
    await expect.poll(async () => (await liveSnapshot()).devices[0]?.rotation, { timeout: 15_000 }).toBe(1)
  }
  finally {
    await audience?.context().close().catch(() => {})
    await app.close()
  }
})
