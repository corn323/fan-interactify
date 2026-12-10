import type { RelayServer } from '../../server/relay/app'
import path from 'node:path'
import process from 'node:process'
import { expect, test } from '@playwright/test'
import { WebSocket } from 'ws'
import { createRelayServer } from '../../server/relay/app'
import { PROTOCOL_VERSION } from '../../types/protocol'

/**
 * Relay-mode capacity run: one host plus N real audience WebSockets on one
 * relay node, each sending motion at the audience page's normal 10 Hz.
 *
 *   VIEWERS=1000 npx playwright test --config playwright.stress.config.ts tests/stress/relay-viewers.spec.ts
 *
 * This measures the relay code on the machine running the test. It is not a
 * substitute for a run on the deployed VPS.
 */

const HOST_KEY = process.env.RELAY_HOST_KEY ?? 'stress-relay-host-key'
const VIEWERS = Number(process.env.VIEWERS ?? 1_000)
const MOTION_HZ = 10
const MOTION_SECONDS = Number(process.env.MOTION_SECONDS ?? 10)
// When set (for example https://relay2.corn323.com), the run targets that
// deployed relay with an isolated test session instead of starting a local one.
const EXTERNAL_URL = (process.env.RELAY_URL ?? '').trim().replace(/\/+$/, '')
const SOAK_SECONDS = Number(process.env.SOAK_SECONDS ?? 0)
const BATCH_SIZE = 50
// Default: every viewer behind one NAT (127.0.0.1). Set DISTRIBUTED_IPS=1 to
// spread them over 10 forwarded addresses through the trusted-proxy path.
const DISTRIBUTED_IPS = process.env.DISTRIBUTED_IPS === '1'
const IP_COUNT = 10
const PER_IP_VIEWERS = Math.ceil(VIEWERS / IP_COUNT) + 50
const HOST_IP = '203.0.113.10'

function viewerIp(index: number): string | null {
  return DISTRIBUTED_IPS
    ? `198.51.100.${(index % IP_COUNT) + 1}`
    : null
}

function headersFor(ip: string | null): Record<string, string> | undefined {
  return ip
    ? { 'X-Forwarded-For': ip }
    : undefined
}

interface Fixture {
  relay: RelayServer | null
  baseUrl: string
  wsUrl: string
}

async function startRelay(): Promise<Fixture> {
  if (EXTERNAL_URL) {
    return {
      relay: null,
      baseUrl: EXTERNAL_URL,
      wsUrl: EXTERNAL_URL.replace(/^http/, 'ws'),
    }
  }
  const relay = createRelayServer({
    port: 0,
    audienceDir: path.resolve('audience'),
    hostKey: HOST_KEY,
    publicBaseUrl: null,
    allowedOrigins: [],
    trustProxy: DISTRIBUTED_IPS,
    assetVersion: 'stress',
    sessionTtlMs: 60 * 60 * 1000,
    sessionIdleMs: 60 * 60 * 1000,
    maxSessions: 5,
    maxClientsPerSession: Math.max(1_000, VIEWERS),
    maxP2pClientsPerSession: 500,
    maxConnections: 5_000,
    maxConnectionsPerIp: DISTRIBUTED_IPS
      ? PER_IP_VIEWERS
      : Math.max(1_500, VIEWERS + 100),
    maxHostConnectionsPerIp: 40,
    maxBufferedBytes: 512 * 1024,
    maxAssetBytes: 3 * 1024 * 1024,
    maxActiveSessionsPerIp: 5,
    unclaimedSessionMs: 10 * 60 * 1000,
    createWindowMs: 60_000,
    createLimit: 100,
    connectWindowMs: 60_000,
    connectLimit: DISTRIBUTED_IPS
      ? PER_IP_VIEWERS
      : Math.max(1_500, VIEWERS + 100),
  })
  const port = await relay.start()
  return { relay, baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}` }
}

function openSocket(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = headers
      ? new WebSocket(url, { headers })
      : new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) => {
      reject(new Error(`upgrade rejected: ${response.statusCode}`))
      response.destroy()
    })
  })
}

test('one relay node carries a full 1,000-viewer session with live motion', async () => {
  test.setTimeout(Math.max(300_000, (SOAK_SECONDS > 0
    ? SOAK_SECONDS
    : MOTION_SECONDS) * 1000 + 300_000))
  const fixture = await startRelay()
  const sockets: WebSocket[] = []
  let externalSession: { id: string, hostToken: string } | null = null
  try {
    const hostHeaders = headersFor(DISTRIBUTED_IPS ? HOST_IP : null)
    const createResponse = await fetch(`${fixture.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-host-key': HOST_KEY,
        ...hostHeaders,
      },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(createResponse.status).toBe(201)
    const created = await createResponse.json() as {
      session: { id: string }
      hostToken: string
      joinUrl: string
    }
    const joinToken = new URL(created.joinUrl).searchParams.get('t') ?? ''
    const sessionId = created.session.id
    if (EXTERNAL_URL) {
      externalSession = { id: sessionId, hostToken: created.hostToken }
    }

    const host = await openSocket(`${fixture.wsUrl}/signal?session=${sessionId}&role=host&v=${PROTOCOL_VERSION}&token=${encodeURIComponent(created.hostToken)}`, hostHeaders)
    sockets.push(host)
    let hostEvents = 0
    host.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type?: string }
      if (message.type === 'relay') {
        hostEvents += 1
      }
    })

    const rssBefore = process.memoryUsage().rss
    const connectStarted = Date.now()
    const clients: WebSocket[] = []
    const credentials: Array<{ clientId: string, credential: string }> = []
    // Joins happen in bursts like a real audience, not one slow handshake at a
    // time. A batch keeps index order for the credential array.
    for (let start = 0; start < VIEWERS; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE, VIEWERS)
      const batch = await Promise.all(
        Array.from({ length: end - start }, async (_value, offset) => {
          const index = start + offset
          const viewerHeaders = headersFor(viewerIp(index))
          const response = await fetch(`${fixture.baseUrl}/v1/sessions/${sessionId}/connect?t=${encodeURIComponent(joinToken)}`, {
            method: 'POST',
            headers: viewerHeaders,
          })
          expect(response.status).toBe(200)
          const credential = await response.json() as { clientId: string, credential: string }
          const socket = await openSocket(`${fixture.wsUrl}/signal?session=${sessionId}&role=client&v=${PROTOCOL_VERSION}&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`, viewerHeaders)
          return { index, credential, socket }
        }),
      )
      for (const joined of batch) {
        credentials[joined.index] = joined.credential
        clients[joined.index] = joined.socket
        sockets.push(joined.socket)
      }
    }
    const connectMs = Date.now() - connectStarted
    if (fixture.relay) {
      expect(fixture.relay.store.clientCount).toBe(VIEWERS)
    }

    // The session is full: another viewer must be refused at the connect
    // endpoint instead of being silently dropped later.
    const overflow = await fetch(`${fixture.baseUrl}/v1/sessions/${sessionId}/connect?t=${encodeURIComponent(joinToken)}`, {
      method: 'POST',
      headers: headersFor(viewerIp(0)),
    })
    expect(overflow.status).toBe(429)

    const intervalMs = Math.round(1000 / MOTION_HZ)
    // A single increasing counter stays monotonic for every client, so the
    // relay's per-client duplicate filter never drops a genuine measurement.
    let seq = 0
    let sent = 0
    const burst = (clientIndex: number): void => {
      const socket = clients[clientIndex]!
      if (socket.readyState !== WebSocket.OPEN) {
        return
      }
      seq += 1
      sent += 1
      const event = {
        type: 'motion',
        gamma: (clientIndex % 90) - 45,
        seq,
        ts: Date.now(),
      }
      socket.send(JSON.stringify({ type: 'relay', event }))
    }
    const runSeconds = SOAK_SECONDS > 0
      ? SOAK_SECONDS
      : MOTION_SECONDS
    const samples: Array<{ elapsedSeconds: number, rssMB: number, hostEvents: number, sent: number }> = []
    const sampleTimer = SOAK_SECONDS > 0
      ? setInterval(() => {
          samples.push({
            elapsedSeconds: samples.length * 60 + 60,
            rssMB: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
            hostEvents,
            sent,
          })
          console.log(`[soak] ${JSON.stringify(samples.at(-1))}`)
        }, 60_000)
      : null
    const timers: NodeJS.Timeout[] = clients.map((_socket, clientIndex) => setInterval(burst, intervalMs, clientIndex))
    await new Promise(resolve => setTimeout(resolve, runSeconds * 1000))
    for (const timer of timers) {
      clearInterval(timer)
    }
    if (sampleTimer) {
      clearInterval(sampleTimer)
    }
    // Let the last messages drain through the relay (longer over the internet).
    await new Promise(resolve => setTimeout(resolve, EXTERNAL_URL ? 3_000 : 1_000))
    const rssAfter = process.memoryUsage().rss
    const externalHealth = EXTERNAL_URL
      ? await (await fetch(`${EXTERNAL_URL}/health`)).json() as { clients?: number, resources?: { rssBytes?: number } }
      : null

    console.log(JSON.stringify({
      relay: EXTERNAL_URL || 'local',
      viewers: VIEWERS,
      connectMs,
      hostEvents,
      sentEvents: sent,
      deliveredRatio: Math.round((hostEvents / sent) * 1000) / 1000,
      rssDeltaMB: Math.round(((rssAfter - rssBefore) / 1024 / 1024) * 10) / 10,
      motionSeconds: runSeconds,
      relayClientsDuringRun: externalHealth?.clients ?? null,
      relayRssMB: externalHealth?.resources?.rssBytes
        ? Math.round((externalHealth.resources.rssBytes / 1024 / 1024) * 10) / 10
        : null,
      soakSamples: samples.length > 0
        ? samples
        : undefined,
    }, null, 2))
    expect(hostEvents).toBeGreaterThan(sent * 0.95)
    if (samples.length >= 2) {
      const first = samples[0]!
      const last = samples.at(-1)!
      // Catch unbounded growth while allowing GC noise.
      expect(last.rssMB).toBeLessThan(first.rssMB * 1.5 + 150)
    }

    for (const socket of clients) {
      socket.close()
    }
    if (fixture.relay) {
      const releaseDeadline = Date.now() + 15_000
      while (fixture.relay.store.clientCount > 0 && Date.now() < releaseDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(fixture.relay.store.clientCount).toBe(0)
    }
    else {
      await new Promise(resolve => setTimeout(resolve, 3_000))
    }

    // Reconnect a batch with the credentials they already hold.
    const reconnected: WebSocket[] = []
    for (let index = 0; index < 50; index += 1) {
      const credential = credentials[index]!
      reconnected.push(await openSocket(`${fixture.wsUrl}/signal?session=${sessionId}&role=client&v=${PROTOCOL_VERSION}&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`, headersFor(viewerIp(index))))
    }
    if (fixture.relay) {
      expect(fixture.relay.store.clientCount).toBe(50)
    }
    for (const socket of reconnected) {
      socket.close()
    }
  }
  finally {
    for (const socket of sockets) {
      socket.close()
    }
    if (fixture.relay) {
      await fixture.relay.stop()
    }
    if (EXTERNAL_URL && externalSession) {
      await fetch(`${EXTERNAL_URL}/v1/sessions/${externalSession.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${externalSession.hostToken}` },
      }).catch(() => {})
    }
  }
})
