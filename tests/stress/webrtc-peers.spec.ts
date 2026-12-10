import type { Browser, Page } from '@playwright/test'
import type { RelayServer } from '../../server/relay/app'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { chromium, _electron as electron, expect, test } from '@playwright/test'
import { createRelayServer } from '../../server/relay/app'

/**
 * Repeatable WebRTC peer capacity run.
 *
 *   npx playwright test --config playwright.stress.config.ts
 *   STRESS_VIEWERS=150 npx playwright test --config playwright.stress.config.ts
 *
 * It opens N real viewers in Chromium against the real Electron WebRTC host,
 * waits for every viewer to reach P2P, samples the Electron process metrics,
 * and writes test-results/webrtc-stress.json. This is a measuring tool, not a
 * pass/fail capacity claim: read the report before stating a supported count.
 */

const HOST_KEY = 'stress-host-key'
const VIEWERS = Number(process.env.STRESS_VIEWERS ?? 20)
const CONNECT_TIMEOUT_MS = Number(process.env.STRESS_CONNECT_TIMEOUT_MS ?? 300_000)
const LOCAL_STATE_URL = 'http://127.0.0.1:3002/api/state'
const DEV_SESSION_URL = 'http://127.0.0.1:3002/api/dev/session'

interface ProcessMetricLike {
  type: string
  cpu: { percentCPUUsage: number }
  memory: { workingSetSize: number }
}

interface StressReport {
  generatedAt: string
  viewersRequested: number
  viewersConnected: number
  timeToConnectMs: number | null
  hostProcesses: Array<{ type: string, cpuPercent: number, memoryMB: number }>
  hostMemoryMB: number
  hostCpuPercent: number
  // Sampled once per second while viewers connect, so the negotiation cost is
  // visible instead of only the idle state after everyone is connected.
  peakHostCpuPercent: number
  peakHostMemoryMB: number
  transport: string | null
  notes: string[]
}

async function startRelay(): Promise<{ relay: RelayServer, url: string }> {
  const relay = createRelayServer({
    port: 0,
    audienceDir: path.resolve('audience'),
    hostKey: HOST_KEY,
    publicBaseUrl: null,
    allowedOrigins: [],
    trustProxy: false,
    assetVersion: 'stress',
    sessionTtlMs: 60 * 60 * 1000,
    sessionIdleMs: 60 * 60 * 1000,
    maxSessions: 5,
    maxClientsPerSession: Math.max(1_000, VIEWERS + 10),
    maxP2pClientsPerSession: Math.max(500, VIEWERS + 10),
    maxConnections: 2_000,
    maxConnectionsPerIp: Math.max(1_500, VIEWERS + 50),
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

// One Chromium instance gets throttled somewhere in its network/renderer
// layers when several hundred tabs open WebSockets to the same host, which
// would measure the test browser instead of the Electron host. Real viewers
// are separate devices, so spread the tabs over several browser processes.
const VIEWERS_PER_BROWSER = 100

async function viewerBrowsers(primary: Browser, count: number): Promise<{ all: Browser[], launched: Browser[] }> {
  const needed = Math.max(1, Math.ceil(count / VIEWERS_PER_BROWSER))
  const launched: Browser[] = []
  for (let index = 1; index < needed; index += 1) {
    launched.push(await chromium.launch())
  }
  return {
    all: [primary, ...launched],
    launched,
  }
}

async function openViewers(browsers: Browser[], joinUrl: string, count: number): Promise<Page[]> {
  const pages: Page[] = []
  let remaining = count
  for (const [index, browser] of browsers.entries()) {
    if (remaining <= 0) {
      break
    }
    const shard = index === browsers.length - 1
      ? remaining
      : Math.min(remaining, Math.ceil(count / browsers.length))
    const context = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    })
    for (let opened = 0; opened < shard; opened += 1) {
      const page = await context.newPage()
      await page.goto(joinUrl)
      pages.push(page)
    }
    remaining -= shard
  }
  return pages
}

async function p2pConnected(page: Page): Promise<boolean> {
  return (await page.locator('#status-text').textContent()) === '已連線'
}

test('measures how many real WebRTC peers the Electron host sustains', async ({ browser }) => {
  test.setTimeout(1_800_000)
  const relay = await startRelay()
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-stress-'))
  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
      FAN_INTERACTIFY_RELAY_URL: relay.url,
      FAN_INTERACTIFY_RELAY_HOST_KEY: HOST_KEY,
    },
  })
  const notes: string[] = []
  let pages: Page[] = []
  let viewerPool: { all: Browser[], launched: Browser[] } = {
    all: [browser],
    launched: [],
  }
  try {
    const settingsPage = await app.firstWindow()
    await expect.poll(() => new URL(settingsPage.url()).pathname).toBe('/')
    await settingsPage.getByRole('link', { name: '設定' }).click()
    await settingsPage.locator('.tunnel-mode-select').selectOption('vps-p2p')
    await settingsPage.getByRole('button', { name: '啟動服務' }).click()
    await expect(settingsPage.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 120_000 })

    const session = await devSession()
    viewerPool = await viewerBrowsers(browser, VIEWERS)
    const started = Date.now()
    pages = await openViewers(viewerPool.all, session.joinUrl, VIEWERS)

    let connected = 0
    let peakHostCpuPercent = 0
    let peakHostMemoryMB = 0
    const deadline = Date.now() + CONNECT_TIMEOUT_MS
    while (Date.now() < deadline) {
      connected = 0
      for (const page of pages) {
        if (page.isClosed()) {
          continue
        }
        try {
          if (await p2pConnected(page)) {
            connected += 1
          }
        }
        catch {
          // Page still navigating or closing.
        }
      }
      const sampled = await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics()) as ProcessMetricLike[]
      peakHostCpuPercent = Math.max(
        peakHostCpuPercent,
        Math.round(sampled.reduce((total, metric) => total + metric.cpu.percentCPUUsage, 0) * 10) / 10,
      )
      peakHostMemoryMB = Math.max(
        peakHostMemoryMB,
        Math.round(sampled.reduce((total, metric) => total + metric.memory.workingSetSize, 0) / 1024),
      )
      if (connected >= VIEWERS) {
        break
      }
      await new Promise(resolve => setTimeout(resolve, 1_000))
    }
    const timeToConnectMs = connected >= VIEWERS
      ? Date.now() - started
      : null
    if (connected < VIEWERS) {
      notes.push(`only ${connected}/${VIEWERS} viewers reached P2P before the timeout`)
      const statusCounts = new Map<string, number>()
      for (const page of pages) {
        if (page.isClosed()) {
          statusCounts.set('closed page', (statusCounts.get('closed page') ?? 0) + 1)
          continue
        }
        try {
          const text = await page.locator('#status-text').textContent({ timeout: 2_000 }) ?? '(empty)'
          statusCounts.set(text, (statusCounts.get(text) ?? 0) + 1)
        }
        catch {
          statusCounts.set('unresponsive page', (statusCounts.get('unresponsive page') ?? 0) + 1)
        }
      }
      notes.push(`page statuses: ${JSON.stringify(Object.fromEntries(statusCounts))}`)
      notes.push(`relay clients registered: ${relay.relay.store.clientCount}`)
    }

    // percentCPUUsage is measured since the previous getAppMetrics call, so
    // take a baseline, let traffic run, then read the real window.
    await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics())
    await new Promise(resolve => setTimeout(resolve, 3_000))
    const metrics = await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics()) as ProcessMetricLike[]
    const hostProcesses = metrics.map(metric => ({
      type: metric.type,
      cpuPercent: metric.cpu.percentCPUUsage,
      memoryMB: Math.round(metric.memory.workingSetSize / 1024),
    }))
    const hostMemoryMB = hostProcesses.reduce((total, metric) => total + metric.memoryMB, 0)
    const hostCpuPercent = Math.round(hostProcesses.reduce((total, metric) => total + metric.cpuPercent, 0) * 10) / 10

    // Read the dedicated status value; the surrounding line also contains the
    // device count, which must not be glued onto the Relay count.
    const statusValues = await settingsPage.locator('.status-value').allTextContents()
    const transport = statusValues.find(text => text.startsWith('P2P ')) ?? null

    const live = await (await fetch(LOCAL_STATE_URL)).json() as { snapshot: { devices: unknown[] } }
    if (live.snapshot.devices.length !== connected) {
      notes.push(`LiveState has ${live.snapshot.devices.length} devices, ${connected} viewers reported P2P`)
    }

    const report: StressReport = {
      generatedAt: new Date().toISOString(),
      viewersRequested: VIEWERS,
      viewersConnected: connected,
      timeToConnectMs,
      hostProcesses,
      hostMemoryMB,
      hostCpuPercent,
      peakHostCpuPercent,
      peakHostMemoryMB,
      transport,
      notes,
    }
    fs.mkdirSync('test-results', { recursive: true })
    fs.writeFileSync(path.join('test-results', 'webrtc-stress.json'), JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report, null, 2))

    expect(connected).toBe(VIEWERS)
  }
  finally {
    for (const extra of viewerPool.launched) {
      await extra.close().catch(() => {})
    }
    await pages[0]?.context().close().catch(() => {})
    await app.close()
    await relay.relay.stop()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
