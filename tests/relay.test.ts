import type { RelayAppConfig } from '../server/relay/config'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createRelayServer } from '../server/relay/app'

const HOST_KEY = 'test-host-key'

let audienceDir: string
let relay: ReturnType<typeof createRelayServer>
let baseUrl: string
let wsUrl: string

function config(overrides: Partial<RelayAppConfig> = {}): RelayAppConfig {
  return {
    port: 0,
    audienceDir,
    hostKey: HOST_KEY,
    publicBaseUrl: 'https://relay.test',
    assetVersion: 'test',
    sessionTtlMs: 60_000,
    sessionIdleMs: 60_000,
    maxSessions: 50,
    maxClientsPerSession: 300,
    maxP2pClientsPerSession: 300,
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
    ...overrides,
  }
}

beforeAll(async () => {
  audienceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-relay-test-'))
  fs.writeFileSync(path.join(audienceDir, 'index.html'), '<!doctype html><link rel="stylesheet" href="/audience.css"><script src="/audience.js"></script>')
  fs.writeFileSync(path.join(audienceDir, 'audience.css'), 'body{background:#000}')
  fs.writeFileSync(path.join(audienceDir, 'audience.js'), 'console.log("audience")')
  relay = createRelayServer(config())
  const port = await relay.start()
  baseUrl = `http://127.0.0.1:${port}`
  wsUrl = `ws://127.0.0.1:${port}`
})

afterAll(async () => {
  await relay.stop()
  fs.rmSync(audienceDir, { recursive: true, force: true })
})

interface SessionFixture {
  id: string
  hostToken: string
  joinToken: string
  joinUrl: string
}

async function createSession(mode = 'vps-p2p'): Promise<SessionFixture> {
  const res = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-relay-host-key': HOST_KEY,
    },
    body: JSON.stringify({ mode }),
  })
  expect(res.status).toBe(201)
  const body = asRecord(await res.json())
  const session = asRecord(body.session)
  const joinUrl = stringField(body, 'joinUrl')
  return {
    id: stringField(session, 'id'),
    hostToken: stringField(body, 'hostToken'),
    joinToken: new URL(joinUrl).searchParams.get('t') ?? '',
    joinUrl,
  }
}

class Probe {
  private readonly queue: Record<string, unknown>[] = []
  private readonly waiters: Array<(message: Record<string, unknown>) => void> = []
  readonly socket: WebSocket

  constructor(socket: WebSocket) {
    this.socket = socket
    socket.on('message', (raw) => {
      const parsed = asRecord(JSON.parse(raw.toString()))
      const waiter = this.waiters.shift()
      if (waiter) {
        waiter(parsed)
        return
      }
      this.queue.push(parsed)
    })
  }

  next(timeoutMs = 3_000): Promise<Record<string, unknown>> {
    const queued = this.queue.shift()
    if (queued) {
      return Promise.resolve(queued)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for a websocket message'))
      }, timeoutMs)
      this.waiters.push((message) => {
        clearTimeout(timer)
        resolve(message)
      })
    })
  }

  async expectSilence(timeoutMs = 300): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null
      const onMessage = (message: Record<string, unknown>): void => {
        if (timer) {
          clearTimeout(timer)
        }
        const index = this.waiters.indexOf(onMessage)
        if (index >= 0) {
          this.waiters.splice(index, 1)
        }
        reject(new Error(`Expected no message, received ${JSON.stringify(message)}`))
      }
      timer = setTimeout(() => {
        const index = this.waiters.indexOf(onMessage)
        if (index >= 0) {
          this.waiters.splice(index, 1)
        }
        resolve()
      }, timeoutMs)
      this.waiters.push(onMessage)
    })
  }

  close(): void {
    this.socket.close()
  }
}

async function connect(url: string): Promise<Probe> {
  const socket = new WebSocket(url)
  const probe = new Probe(socket)
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return probe
}

interface ClientCredential {
  clientId: string
  credential: string
}

async function issueCredential(session: SessionFixture): Promise<ClientCredential> {
  const response = await fetch(
    `${baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`,
    { method: 'POST' },
  )
  expect(response.status).toBe(200)
  const body = asRecord(await response.json())
  return {
    clientId: stringField(body, 'clientId'),
    credential: stringField(body, 'credential'),
  }
}

function clientUrl(session: SessionFixture, credential: ClientCredential): string {
  return `${wsUrl}/signal?session=${session.id}&role=client&v=1&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`
}

async function connectClient(session: SessionFixture): Promise<Probe> {
  const credential = await issueCredential(session)
  return connect(clientUrl(session, credential))
}

function hostUrl(session: SessionFixture): string {
  return `${wsUrl}/signal?session=${session.id}&role=host&v=1&token=${encodeURIComponent(session.hostToken)}`
}

describe('relay session API', () => {
  it('reports the build identity on health without exposing secrets', async () => {
    const response = await fetch(`${baseUrl}/health`)
    expect(response.status).toBe(200)
    const body = asRecord(await response.json())
    expect(body).toMatchObject({
      ok: true,
      service: 'fan-interactify-relay',
      protocolVersion: 1,
    })
    const build = asRecord(body.build)
    expect(Object.keys(build).sort()).toEqual([
      'builtAt',
      'commit',
      'dirty',
      'version',
    ])
    expect(typeof build.version).toBe('string')
    expect(typeof build.commit).toBe('string')
    expect(typeof build.builtAt).toBe('string')
    expect(typeof build.dirty).toBe('boolean')
    const capacity = asRecord(body.capacity)
    expect(capacity).toMatchObject({
      sessions: 50,
      clientsPerSession: 300,
      p2pClientsPerSession: 300,
    })
    const resources = asRecord(body.resources)
    expect(typeof resources.rssBytes).toBe('number')
    expect(Array.isArray(resources.loadAverage)).toBe(true)
    expect(JSON.stringify(body)).not.toContain(HOST_KEY)
  })

  it('rejects malformed JSON with a client error instead of a 500', async () => {
    const response = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    })
    expect(response.status).toBe(400)
  })

  it('requires the host key to create a session', async () => {
    const unauthorized = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'vps-p2p' }),
    })
    expect(unauthorized.status).toBe(401)

    const session = await createSession()
    expect(session.joinUrl).toContain(`https://relay.test/j/${session.id}?t=`)
    expect(session.hostToken.length).toBeGreaterThan(20)
    expect(session.joinToken.length).toBeGreaterThan(20)
  })

  it('invalidates join and host tokens once the session is deleted', async () => {
    const session = await createSession()
    const deleted = await fetch(`${baseUrl}/v1/sessions/${session.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${session.hostToken}` },
    })
    expect(deleted.status).toBe(200)
    const joinPage = await fetch(`${baseUrl}/j/${session.id}?t=${encodeURIComponent(session.joinToken)}`)
    expect(joinPage.status).toBe(404)
    const credential = await fetch(`${baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, { method: 'POST' })
    expect(credential.status).toBe(401)
    const hostReuse = await fetch(`${baseUrl}/v1/sessions/${session.id}/display`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${session.hostToken}`,
      },
      body: JSON.stringify({
        preset: 'classic',
        color: '#ffffff',
        size: 1,
        swingAmplitude: 1,
        version: 1,
      }),
    })
    expect(hostReuse.status).toBe(401)
  })

  it('serves the join page and static audience files', async () => {
    const session = await createSession()
    const withoutToken = await fetch(`${baseUrl}/j/${session.id}`)
    expect(withoutToken.status).toBe(404)

    const page = await fetch(`${baseUrl}/j/${session.id}?t=${encodeURIComponent(session.joinToken)}`)
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('/audience.js?v=test')
    expect(html).toContain('/audience.css?v=test')

    const script = await fetch(`${baseUrl}/audience.js`)
    expect(script.status).toBe(200)
    expect(await script.text()).toContain('console.log')
  })

  it('relays signaling, audience events, and display updates', async () => {
    const session = await createSession()
    const credential = await issueCredential(session)
    const clientId = credential.clientId
    const client = await connect(clientUrl(session, credential))
    const clientWelcome = await client.next()
    expect(clientWelcome.type).toBe('welcome')
    expect(clientWelcome.mode).toBe('vps-p2p')
    expect(clientWelcome.hostOnline).toBe(false)

    const host = await connect(hostUrl(session))
    const hostWelcome = await host.next()
    expect(hostWelcome.type).toBe('welcome')
    expect(hostWelcome.clientCount).toBe(1)
    const joined = await host.next()
    expect(joined).toMatchObject({ type: 'client-joined', clientId })
    expect(await client.next()).toMatchObject({ type: 'host-status', online: true })

    client.socket.send(JSON.stringify({
      type: 'relay',
      event: {
        type: 'motion',
        gamma: 12,
        seq: 1,
        ts: Date.now(),
      },
    }))
    const motion = await host.next()
    expect(motion).toMatchObject({ type: 'relay', clientId })
    expect(asRecord(motion.event)).toMatchObject({ type: 'motion', gamma: 12 })

    client.socket.send(JSON.stringify({
      type: 'relay',
      event: {
        type: 'motion',
        gamma: 40,
        seq: 1,
        ts: Date.now(),
      },
    }))
    await host.expectSilence()

    host.socket.send(JSON.stringify({
      type: 'display',
      display: {
        preset: 'classic',
        color: '#ff0000',
        size: 1,
        swingAmplitude: 1,
        version: 2,
      },
    }))
    const display = await client.next()
    expect(display.type).toBe('display')
    expect(asRecord(display.display)).toMatchObject({
      color: '#ff0000',
      imageUrl: '/lightStick.png',
    })

    host.socket.send(JSON.stringify({
      type: 'signal',
      clientId,
      data: { kind: 'offer', sdp: 'v=0' },
    }))
    expect(await client.next()).toMatchObject({
      type: 'signal',
      data: { kind: 'offer' },
    })

    client.socket.send(JSON.stringify({
      type: 'signal',
      data: { kind: 'answer', sdp: 'v=0' },
    }))
    expect(await host.next()).toMatchObject({
      type: 'signal',
      clientId,
      data: { kind: 'answer' },
    })

    client.close()
    host.close()
  })

  it('stores and serves a custom image asset', async () => {
    const session = await createSession()
    const png = Buffer.from([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
      0x01,
      0x02,
    ])
    const upload = await fetch(`${baseUrl}/v1/sessions/${session.id}/asset`, {
      method: 'PUT',
      headers: {
        'content-type': 'image/png',
        'authorization': `Bearer ${session.hostToken}`,
      },
      body: png,
    })
    expect(upload.status).toBe(200)

    const missing = await fetch(`${baseUrl}/v1/sessions/${session.id}/asset`)
    expect(missing.status).toBe(404)

    const asset = await fetch(`${baseUrl}/v1/sessions/${session.id}/asset?t=${encodeURIComponent(session.joinToken)}`)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toContain('image/png')
    expect(Buffer.from(await asset.arrayBuffer())).toEqual(png)

    const invalid = await fetch(`${baseUrl}/v1/sessions/${session.id}/asset`, {
      method: 'PUT',
      headers: {
        'content-type': 'image/png',
        'authorization': `Bearer ${session.hostToken}`,
      },
      body: Buffer.from('not an image'),
    })
    expect(invalid.status).toBe(415)
  })

  it('closes connected clients when the host deletes the session', async () => {
    const session = await createSession()
    const client = await connectClient(session)
    await client.next()

    const closeCode = new Promise<number>((resolve) => {
      client.socket.on('close', code => resolve(code))
    })
    const deleted = await fetch(`${baseUrl}/v1/sessions/${session.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${session.hostToken}` },
    })
    expect(deleted.status).toBe(200)
    expect(await closeCode).toBe(4000)
  })

  it('reports relay mode in the audience welcome', async () => {
    const session = await createSession('vps-relay')
    const client = await connectClient(session)
    const welcome = await client.next()
    expect(welcome.mode).toBe('vps-relay')
    client.close()
  })
})

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Expected an object, received ${String(value)}`)
  }
  return value as Record<string, unknown>
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') {
    throw new TypeError(`Expected string field ${key}`)
  }
  return value
}
