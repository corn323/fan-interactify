import type { Page } from '@playwright/test'
import type { RelayServer } from '../../server/relay/app'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'
import { WebSocket } from 'ws'
import { createRelayServer } from '../../server/relay/app'
import { PROTOCOL_VERSION } from '../../types/protocol'

/**
 * End-to-end relay capacity: the real Electron host (LiveState, motion
 * coalescing, OBS page) plus N Node audience WebSockets sending motion.
 *
 *   VIEWERS=1000 npx playwright test --config playwright.stress.config.ts tests/stress/relay-host.spec.ts
 *
 * Set RELAY_URL=https://relay2.corn323.com to point the Electron host at a
 * deployed relay instead of a local one.
 */

const VIEWERS = Number(process.env.VIEWERS ?? 1_000)
const MOTION_HZ = 10
const MOTION_SECONDS = Number(process.env.MOTION_SECONDS ?? 10)
const BATCH_SIZE = 50
const EXTERNAL_URL = (process.env.RELAY_URL ?? '').trim().replace(/\/+$/, '')
const LOCAL_STATE_URL = 'http://127.0.0.1:3002/api/state'
const DEV_SESSION_URL = 'http://127.0.0.1:3002/api/dev/session'

interface Fixture {
  relay: RelayServer | null
  url: string
}

async function startRelay(): Promise<Fixture> {
  if (EXTERNAL_URL) {
    return { relay: null, url: EXTERNAL_URL }
  }
  const relay = createRelayServer({
    port: 0,
    audienceDir: path.resolve('audience'),
    hostKey: '',
    publicBaseUrl: null,
    allowedOrigins: [],
    trustProxy: false,
    assetVersion: 'stress',
    sessionTtlMs: 60 * 60 * 1000,
    sessionIdleMs: 60 * 60 * 1000,
    maxSessions: 5,
    maxClientsPerSession: 1_000,
    maxP2pClientsPerSession: 500,
    maxConnections: 5_000,
    maxConnectionsPerIp: 1_500,
    maxHostConnectionsPerIp: 40,
    maxBufferedBytes: 512 * 1024,
    maxAssetBytes: 3 * 1024 * 1024,
    maxActiveSessionsPerIp: 5,
    unclaimedSessionMs: 10 * 60 * 1000,
    createWindowMs: 60_000,
    createLimit: 100,
    connectWindowMs: 60_000,
    connectLimit: 1_500,
  })
  const port = await relay.start()
  return { relay, url: `http://127.0.0.1:${port}` }
}

async function devSession(): Promise<{ joinUrl: string }> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(DEV_SESSION_URL)
      if (response.ok) {
        return await response.json() as { joinUrl: string }
      }
    }
    catch {
      // Still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Dev session endpoint did not become ready')
}

async function liveDevices(): Promise<number> {
  const payload = await (await fetch(LOCAL_STATE_URL)).json() as { snapshot: { devices: unknown[] } }
  return payload.snapshot.devices.length
}

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) => {
      reject(new Error(`upgrade rejected: ${response.statusCode}`))
      response.destroy()
    })
  })
}

async function openWindow(app: Awaited<ReturnType<typeof electron.launch>>, url: string): Promise<Page> {
  const windowPromise = app.waitForEvent('window')
  await app.evaluate(async ({ BrowserWindow }, target) => {
    const win = new BrowserWindow({
      width: 900,
      height: 700,
      show: false,
      webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: false },
    })
    await win.loadURL(target)
  }, url)
  return windowPromise
}

test('the Electron host keeps up with a 1,000-viewer relay session', async () => {
  test.setTimeout(600_000)
  const fixture = await startRelay()
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-relay-host-'))
  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
      FAN_INTERACTIFY_RELAY_URL: fixture.url,
    },
  })
  const sockets: WebSocket[] = []
  let obsPage: Page | null = null
  try {
    const window = await app.firstWindow()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/')
    await window.getByRole('link', { name: '設定' }).click()
    await window.locator('.tunnel-mode-select').selectOption('vps-relay')
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 120_000 })

    obsPage = await openWindow(app, 'http://127.0.0.1:3001/interactionPage/?layer=sticks')

    const session = await devSession()
    const join = new URL(session.joinUrl)
    const sessionId = join.pathname.split('/').pop() ?? ''
    const joinToken = join.searchParams.get('t') ?? ''
    const wsUrl = fixture.url.replace(/^http/, 'ws')
    const connectStarted = Date.now()
    for (let start = 0; start < VIEWERS; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE, VIEWERS)
      await Promise.all(
        Array.from({ length: end - start }, async (_value, offset) => {
          const index = start + offset
          const response = await fetch(`${fixture.url}/v1/sessions/${sessionId}/connect?t=${encodeURIComponent(joinToken)}`, { method: 'POST' })
          expect(response.status).toBe(200)
          const credential = await response.json() as { clientId: string, credential: string }
          const socket = await openSocket(`${wsUrl}/signal?session=${sessionId}&role=client&v=${PROTOCOL_VERSION}&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`)
          sockets[index] = socket
        }),
      )
    }
    const connectMs = Date.now() - connectStarted

    // The host's LiveState must reach all 1,000 devices; the OBS page draws a
    // capped, readable subset of them.
    const motionStarted = Date.now()
    const intervalMs = Math.round(1000 / MOTION_HZ)
    let seq = 0
    const timers = sockets.map((socket, clientIndex) => setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) {
        return
      }
      seq += 1
      socket.send(JSON.stringify({
        type: 'relay',
        event: {
          type: 'motion',
          gamma: (clientIndex % 90) - 45,
          seq,
          ts: Date.now(),
        },
      }))
    }, intervalMs))
    await new Promise(resolve => setTimeout(resolve, MOTION_SECONDS * 1000))
    for (const timer of timers) {
      clearInterval(timer)
    }
    const motionMs = Date.now() - motionStarted

    await expect.poll(() => liveDevices(), { timeout: 60_000 }).toBe(VIEWERS)
    const obsDevices = await obsPage.evaluate(() => document.querySelectorAll('#stage .device').length)
    expect(obsDevices).toBeGreaterThan(0)
    expect(obsDevices).toBeLessThanOrEqual(96)

    await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics())
    await new Promise(resolve => setTimeout(resolve, 3_000))
    const metrics = await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics()) as Array<{
      type: string
      cpu: { percentCPUUsage: number }
      memory: { workingSetSize: number }
    }>
    const hostProcesses = metrics.map(metric => ({
      type: metric.type,
      cpuPercent: Math.round(metric.cpu.percentCPUUsage * 10) / 10,
      memoryMB: Math.round(metric.memory.workingSetSize / 1024),
    }))
    const report = {
      relay: EXTERNAL_URL || 'local',
      viewers: VIEWERS,
      connectMs,
      motionMs,
      liveStateDevices: await liveDevices(),
      obsVisibleSticks: obsDevices,
      hostProcesses,
      hostMemoryMB: hostProcesses.reduce((total, entry) => total + entry.memoryMB, 0),
      hostCpuPercent: Math.round(hostProcesses.reduce((total, entry) => total + entry.cpuPercent, 0) * 10) / 10,
    }
    console.log(JSON.stringify(report, null, 2))
    fs.mkdirSync('test-results', { recursive: true })
    fs.writeFileSync(path.join('test-results', 'relay-host-stress.json'), JSON.stringify(report, null, 2))

    for (const socket of sockets) {
      socket.close()
    }
    await expect.poll(() => liveDevices(), { timeout: 30_000 }).toBe(0)
  }
  finally {
    for (const socket of sockets) {
      socket?.close()
    }
    if (obsPage) {
      await obsPage.evaluate(() => window.close()).catch(() => {})
    }
    await app.close()
    if (fixture.relay) {
      await fixture.relay.stop()
    }
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
