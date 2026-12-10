import path from 'node:path'
import { expect, test } from '@playwright/test'
import { WebSocket } from 'ws'
import { createRelayServer } from '../../server/relay/app'

const HOST_KEY = 'e2e-host-key'

interface RelayMessage {
  type?: string
  clientId?: string
  event?: {
    type?: string
    gamma?: number
  }
  display?: {
    color?: string
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition.')
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

test('relay audience receives display updates and sends motion to the host', async ({ browser }) => {
  test.setTimeout(60_000)
  const relay = createRelayServer({
    port: 0,
    audienceDir: path.resolve('audience'),
    hostKey: HOST_KEY,
    publicBaseUrl: 'https://relay.test',
    assetVersion: 'e2e',
    sessionTtlMs: 60_000,
    sessionIdleMs: 60_000,
    maxSessions: 10,
    maxClientsPerSession: 20,
    maxP2pClientsPerSession: 20,
    maxConnections: 1_000,
    maxConnectionsPerIp: 400,
    maxHostConnectionsPerIp: 40,
    maxBufferedBytes: 512 * 1024,
    allowedOrigins: [],
    trustProxy: false,
    maxAssetBytes: 3 * 1024 * 1024,
    maxActiveSessionsPerIp: 10,
    unclaimedSessionMs: 60_000,
    createWindowMs: 60_000,
    createLimit: 100,
    connectWindowMs: 60_000,
    connectLimit: 600,
  })
  const port = await relay.start()
  const baseUrl = `http://127.0.0.1:${port}`
  const wsUrl = `ws://127.0.0.1:${port}`
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  })
  let host: WebSocket | null = null
  try {
    const created = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-host-key': HOST_KEY,
      },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(created.status).toBe(201)
    const body = await created.json() as {
      session: { id: string }
      hostToken: string
      joinUrl: string
    }
    const joinUrl = new URL(body.joinUrl)
    const hostMessages: RelayMessage[] = []
    host = new WebSocket(`${wsUrl}/signal?session=${body.session.id}&role=host&v=1&token=${encodeURIComponent(body.hostToken)}`)
    host.on('message', (raw) => {
      hostMessages.push(JSON.parse(raw.toString()) as RelayMessage)
    })
    await waitFor(() => hostMessages.some(message => message.type === 'welcome'))

    const page = await context.newPage()
    await page.goto(`${baseUrl}${joinUrl.pathname}${joinUrl.search}`)
    await expect(page.locator('#status-text')).toHaveText('已連線（Relay）')
    await waitFor(() => hostMessages.some(message => message.type === 'client-joined'))

    await page.evaluate(() => {
      window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', {
        alpha: 0,
        beta: 0,
        gamma: 40,
        absolute: true,
      }))
    })
    await waitFor(() => hostMessages.some(message => message.type === 'relay'
      && message.event?.type === 'motion'
      && message.event.gamma === 40))

    const updated = await fetch(`${baseUrl}/v1/sessions/${body.session.id}/display`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${body.hostToken}`,
      },
      body: JSON.stringify({
        preset: 'classic',
        color: '#ff0000',
        size: 1.2,
        swingAmplitude: 1.4,
        version: 2,
      }),
    })
    expect(updated.status).toBe(200)
    await expect.poll(() => page.evaluate(() => {
      const stick = document.getElementById('stick')
      return stick?.style.getPropertyValue('--stick-color') ?? ''
    })).toBe('#ff0000')
  }
  finally {
    host?.close()
    await context.close()
    await relay.stop()
  }
})
