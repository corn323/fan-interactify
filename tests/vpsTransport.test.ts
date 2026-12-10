import type { WebRtcEvent, WebRtcHost } from '../electron/webrtcProtocol'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { LiveState } from '../electron/services/liveState'
import { RelayPool } from '../electron/services/relayPool'
import { SessionCreationOutcomeUnknownError, VpsTransport } from '../electron/services/vpsTransport'
import { WavingItemStore } from '../electron/services/wavingItemStore'
import { createRelayServer } from '../server/relay/app'

const HOST_KEY = 'test-host-key'

interface Harness {
  relay: ReturnType<typeof createRelayServer>
  relays: ReturnType<typeof createRelayServer>[]
  transport: VpsTransport
  relayUrl: string
  wsUrl: string
  agent: FakeAgent
  publicUrls: (string | null)[]
  adopted: string[]
  invalidated: number
  cleanup: () => Promise<void>
  tempDir: string
}

class FakeAgent implements WebRtcHost {
  offers: { clientId: string, sdp: string }[] = []
  ice: { clientId: string, candidate: unknown }[] = []
  closed: string[] = []
  started = 0
  stopped = 0

  async start(): Promise<void> {
    this.started += 1
  }

  async stop(): Promise<void> {
    this.stopped += 1
  }

  applyOffer(clientId: string, sdp: string): void {
    this.offers.push({ clientId, sdp })
  }

  addIce(clientId: string, candidate: unknown): void {
    this.ice.push({ clientId, candidate })
  }

  closePeer(clientId: string): void {
    this.closed.push(clientId)
  }
}

async function createHarness(endpointHostKeys: string[] = [HOST_KEY]): Promise<Harness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-vps-transport-'))
  const publicDir = path.join(tempDir, 'public')
  const assetsDir = path.join(tempDir, 'assets')
  fs.mkdirSync(publicDir)
  fs.mkdirSync(assetsDir)
  const settings = {
    wavingItem: {
      preset: 'classic' as const,
      customAssetId: null,
    },
  }
  const wavingItems = new WavingItemStore({
    publicDir,
    assetsDir,
    getSettings: () => ({
      preset: settings.wavingItem.preset,
      color: '#ffffff',
      size: 1,
      swingAmplitude: 1,
      customAssetId: settings.wavingItem.customAssetId,
    }),
  })
  const relays: ReturnType<typeof createRelayServer>[] = []
  const endpoints = []
  for (const hostKey of endpointHostKeys) {
    const relay = createRelayServer({
      port: 0,
      audienceDir: path.resolve('audience'),
      hostKey: HOST_KEY,
      publicBaseUrl: 'https://relay.test',
      assetVersion: 'test',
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
    relays.push(relay)
    endpoints.push({ url: `http://127.0.0.1:${port}`, hostKey })
  }
  const relay = relays[0]!
  const relayUrl = endpoints[0]!.url
  const port = new URL(relayUrl).port
  const publicUrls: (string | null)[] = []
  const adopted: string[] = []
  let invalidated = 0
  const agent = new FakeAgent()
  const transport = new VpsTransport({
    relayPool: new RelayPool({ endpoints }),
    localServer: {
      setPublicUrl: (url) => {
        publicUrls.push(url)
      },
    },
    sessionToken: {
      adopt: (token) => {
        adopted.push(token)
      },
      invalidate: () => {
        invalidated += 1
      },
    },
    liveState: new LiveState(),
    wavingItems,
    getSettings: () => settings,
    agent,
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  })
  return {
    relay,
    relays,
    transport,
    relayUrl,
    wsUrl: `ws://127.0.0.1:${port}`,
    agent,
    publicUrls,
    adopted,
    get invalidated() {
      return invalidated
    },
    tempDir,
    cleanup: async () => {
      await transport.stop()
      for (const server of relays) {
        await server.stop()
      }
      fs.rmSync(tempDir, { recursive: true, force: true })
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition.')
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function connectClient(harness: Harness): Promise<WebSocket> {
  const session = new URL(harness.publicUrls.find(url => url) ?? '')
  const token = session.searchParams.get('t') ?? ''
  const sessionId = session.pathname.split('/').pop() ?? ''
  const credentialResponse = await fetch(
    `${harness.relayUrl}/v1/sessions/${sessionId}/connect?t=${encodeURIComponent(token)}`,
    { method: 'POST' },
  )
  const credential = await credentialResponse.json() as { clientId: string, credential: string }
  const ws = new WebSocket(`${harness.wsUrl}/signal?session=${encodeURIComponent(sessionId)}&role=client&v=1&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`)
  const welcome = new Promise<Record<string, unknown>>((resolve) => {
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>
      if (message.type === 'welcome') {
        resolve(message)
      }
    })
  })
  await once(ws, 'open')
  await welcome
  return ws
}

let harness: Harness | null = null

afterEach(async () => {
  await harness?.cleanup()
  harness = null
})

describe('vps transport', () => {
  it('creates a session, adopts its token, and publishes the join URL', async () => {
    harness = await createHarness()
    const h = harness
    await h.transport.start('vps-p2p')
    await waitFor(() => h.publicUrls.some(url => url !== null))
    const joinUrl = h.publicUrls.find(url => url !== null) ?? ''
    expect(new URL(joinUrl).pathname).toMatch(/^\/j\/[a-f0-9]+$/)
    expect(h.publicUrls.at(-1)).toBe(joinUrl)
    expect(h.adopted.at(-1)).toBe(new URL(joinUrl).searchParams.get('t'))
    expect(h.agent.started).toBe(1)
    await waitFor(() => h.transport.getState().vps === 'online')
  })

  it('tracks relay clients and falls back from P2P on relay traffic', async () => {
    harness = await createHarness()
    const h = harness
    await h.transport.start('vps-p2p')
    await waitFor(() => h.transport.getState().vps === 'online')

    const client = await connectClient(h)
    await waitFor(() => h.transport.getState().relayCount === 1)

    client.send(JSON.stringify({
      type: 'signal',
      data: { kind: 'offer', sdp: 'v=0' },
    }))
    await waitFor(() => h.agent.offers.length === 1)
    const clientId = h.agent.offers[0]!.clientId
    expect(h.agent.offers[0]).toMatchObject({ sdp: 'v=0' })

    h.transport.handleAgentEvent({
      type: 'state',
      clientId,
      state: 'connected',
    })
    await waitFor(() => h.transport.getState().p2pCount === 1)
    expect(h.transport.getState()).toMatchObject({
      p2pCount: 1,
      relayCount: 0,
      fallbackCount: 0,
    })

    client.send(JSON.stringify({
      type: 'relay',
      event: {
        type: 'motion',
        gamma: 30,
        seq: 1,
        ts: Date.now(),
      },
    }))
    await waitFor(() => h.transport.getState().fallbackCount === 1)
    expect(h.transport.getState()).toMatchObject({
      p2pCount: 0,
      relayCount: 1,
      fallbackCount: 1,
    })

    const p2pEvent: WebRtcEvent = {
      type: 'data',
      clientId,
      event: {
        type: 'motion',
        gamma: -30,
        seq: 2,
        ts: Date.now(),
      },
    }
    h.transport.handleAgentEvent(p2pEvent)
    await waitFor(() => h.transport.getState().p2pCount === 1)

    client.close()
  })

  it('falls back to the next relay node when session creation fails', async () => {
    harness = await createHarness(['wrong-host-key', HOST_KEY])
    const h = harness
    await h.transport.start('vps-relay')
    await waitFor(() => h.transport.getState().vps === 'online')
    expect(h.relays[0]!.store.size).toBe(0)
    expect(h.relays[1]!.store.size).toBe(1)
    expect(h.publicUrls.some(url => url !== null)).toBe(true)
    await h.transport.stop()
    expect(h.relays[0]!.store.size).toBe(0)
    expect(h.relays[1]!.store.size).toBe(0)
  })

  it('replays an unconfirmed create on the same node instead of creating a second session elsewhere', async () => {
    harness = await createHarness([HOST_KEY, HOST_KEY])
    const h = harness
    const realFetch = globalThis.fetch
    let dropped = 0
    let droppedSessionId: string | null = null
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url)
      if (dropped === 0 && init?.method === 'POST' && url.pathname === '/v1/sessions' && url.origin === h.relayUrl) {
        dropped += 1
        const response = await realFetch(input, init)
        const body = JSON.parse(await response.text()) as { session: { id: string } }
        droppedSessionId = body.session.id
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      return realFetch(input, init)
    })
    try {
      await h.transport.start('vps-relay')
      await waitFor(() => h.transport.getState().vps === 'online')
    }
    finally {
      vi.unstubAllGlobals()
    }
    expect(dropped).toBe(1)
    expect(h.relays[0]!.store.size).toBe(1)
    expect(h.relays[1]!.store.size).toBe(0)
    const joinUrl = h.publicUrls.find(url => url !== null) ?? ''
    expect(new URL(joinUrl).pathname).toBe(`/j/${droppedSessionId}`)
  })

  it('refuses to fail over while the create outcome is unknown, then resolves on the original node', async () => {
    harness = await createHarness([HOST_KEY, HOST_KEY])
    const h = harness
    const realFetch = globalThis.fetch
    let dropCreates = true
    let droppedSessionId: string | null = null
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url)
      if (dropCreates && init?.method === 'POST' && url.pathname === '/v1/sessions' && url.origin === h.relayUrl) {
        const response = await realFetch(input, init)
        const body = JSON.parse(await response.text()) as { session: { id: string } }
        droppedSessionId = body.session.id
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      return realFetch(input, init)
    })
    let failure: unknown = null
    try {
      await h.transport.start('vps-relay')
    }
    catch (error) {
      failure = error
    }
    finally {
      dropCreates = false
      vi.unstubAllGlobals()
    }
    expect(failure).toBeInstanceOf(SessionCreationOutcomeUnknownError)
    expect(h.relays[0]!.store.size).toBe(1)
    expect(h.relays[1]!.store.size).toBe(0)
    expect(h.publicUrls.filter(url => url !== null)).toHaveLength(0)

    await h.transport.stop()
    await h.transport.start('vps-relay')
    await waitFor(() => h.transport.getState().vps === 'online')
    expect(h.relays[0]!.store.size).toBe(1)
    expect(h.relays[1]!.store.size).toBe(0)
    const joinUrl = h.publicUrls.find(url => url !== null) ?? ''
    expect(new URL(joinUrl).pathname).toBe(`/j/${droppedSessionId}`)
  })

  it('still fails over when the first node is confirmed unavailable before the request is sent', async () => {
    harness = await createHarness([HOST_KEY, HOST_KEY])
    const h = harness
    await h.relays[0]!.stop()
    await h.transport.start('vps-relay')
    await waitFor(() => h.transport.getState().vps === 'online')
    expect(h.relays[0]!.store.size).toBe(0)
    expect(h.relays[1]!.store.size).toBe(1)
  })

  it('does not fail over when the node answers 5xx after possibly storing the session', async () => {
    harness = await createHarness([HOST_KEY, HOST_KEY])
    const h = harness
    const realFetch = globalThis.fetch
    let failures = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url)
      if (failures < 2 && init?.method === 'POST' && url.pathname === '/v1/sessions' && url.origin === h.relayUrl) {
        failures += 1
        const response = await realFetch(input, init)
        await response.text()
        return new Response(JSON.stringify({ ok: false }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      return realFetch(input, init)
    })
    let failure: unknown = null
    try {
      await h.transport.start('vps-relay')
    }
    catch (error) {
      failure = error
    }
    finally {
      vi.unstubAllGlobals()
    }
    expect(failures).toBe(2)
    expect(failure).toBeInstanceOf(SessionCreationOutcomeUnknownError)
    expect(h.relays[0]!.store.size).toBe(1)
    expect(h.relays[1]!.store.size).toBe(0)
  })

  it('fails over when the node definitely rejects the create with 4xx', async () => {
    harness = await createHarness([HOST_KEY, HOST_KEY])
    const h = harness
    const realFetch = globalThis.fetch
    let rejected = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url)
      if (init?.method === 'POST' && url.pathname === '/v1/sessions' && url.origin === h.relayUrl) {
        rejected += 1
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'capacity' },
        }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      }
      return realFetch(input, init)
    })
    try {
      await h.transport.start('vps-relay')
      await waitFor(() => h.transport.getState().vps === 'online')
    }
    finally {
      vi.unstubAllGlobals()
    }
    expect(rejected).toBe(1)
    expect(h.relays[0]!.store.size).toBe(0)
    expect(h.relays[1]!.store.size).toBe(1)
  })

  it('does not fail over when an earlier attempt may have succeeded and a later one is rejected', async () => {
    harness = await createHarness([HOST_KEY, HOST_KEY])
    const h = harness
    const realFetch = globalThis.fetch
    let posts = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url)
      if (init?.method === 'POST' && url.pathname === '/v1/sessions' && url.origin === h.relayUrl) {
        posts += 1
        if (posts === 1) {
          const response = await realFetch(input, init)
          await response.text()
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        }
        return new Response(JSON.stringify({ ok: false }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      }
      return realFetch(input, init)
    })
    let failure: unknown = null
    try {
      await h.transport.start('vps-relay')
    }
    catch (error) {
      failure = error
    }
    finally {
      vi.unstubAllGlobals()
    }
    expect(posts).toBe(2)
    expect(failure).toBeInstanceOf(SessionCreationOutcomeUnknownError)
    expect(h.relays[0]!.store.size).toBe(1)
    expect(h.relays[1]!.store.size).toBe(0)
  })

  it('rejects P2P offers in relay mode and invalidates on stop', async () => {
    harness = await createHarness()
    const h = harness
    await h.transport.start('vps-relay')
    await waitFor(() => h.transport.getState().vps === 'online')

    const client = await connectClient(h)
    await waitFor(() => h.transport.getState().relayCount === 1)
    const messages: string[] = []
    client.on('message', (raw) => {
      messages.push(raw.toString())
    })
    client.send(JSON.stringify({
      type: 'signal',
      data: { kind: 'offer', sdp: 'v=0' },
    }))
    await waitFor(() => messages.some(message => message.includes('fallback')))
    expect(h.agent.offers).toHaveLength(0)

    client.close()
    await h.transport.stop()
    expect(h.invalidated).toBeGreaterThan(0)
    expect(h.relay.store.size).toBe(0)
    expect(h.publicUrls.at(-1)).toBeNull()
    expect(h.agent.stopped).toBeGreaterThanOrEqual(1)
  })
})
