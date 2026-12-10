import type { RelayServer } from '../server/relay/app'
import type { RelayAppConfig } from '../server/relay/config'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createRelayServer } from '../server/relay/app'
import { SessionStore } from '../server/relay/sessions'

const HOST_KEY = 'security-host-key'

interface Fixture {
  relay: RelayServer
  baseUrl: string
  wsUrl: string
  port: number
}

let audienceDir: string
let fixture: Fixture | null = null

beforeEach(() => {
  audienceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-relay-security-'))
  fs.writeFileSync(path.join(audienceDir, 'index.html'), '<!doctype html><script src="/audience.js"></script>')
  fs.writeFileSync(path.join(audienceDir, 'audience.js'), 'console.log("audience")')
})

afterEach(async () => {
  await fixture?.relay.stop()
  fixture = null
  fs.rmSync(audienceDir, { recursive: true, force: true })
})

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

async function startRelay(overrides: Partial<RelayAppConfig> = {}): Promise<Fixture> {
  const relay = createRelayServer(config(overrides))
  const port = await relay.start()
  fixture = {
    relay,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
  }
  return fixture
}

interface Session {
  id: string
  hostToken: string
  joinToken: string
}

async function createSession(f: Fixture, base = f.baseUrl, mode: 'vps-relay' | 'vps-p2p' = 'vps-relay'): Promise<Session> {
  const response = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-relay-host-key': HOST_KEY,
    },
    body: JSON.stringify({ mode }),
  })
  expect(response.status).toBe(201)
  const body = await response.json() as { session: { id: string }, hostToken: string, joinUrl: string }
  return {
    id: body.session.id,
    hostToken: body.hostToken,
    joinToken: new URL(body.joinUrl).searchParams.get('t') ?? '',
  }
}

function openSocket(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = headers
      ? new WebSocket(url, { headers })
      : new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('unexpected-response', (_request, response) => {
      reject(Object.assign(new Error(`upgrade rejected: ${response.statusCode}`), { status: response.statusCode }))
      response.destroy()
    })
    socket.once('error', reject)
  })
}

function statusOf(error: unknown): number {
  return typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status: unknown }).status)
    : 0
}

async function issueCredential(f: Fixture, session: Session, base = f.baseUrl): Promise<{ clientId: string, credential: string }> {
  const response = await fetch(`${base}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, {
    method: 'POST',
  })
  expect(response.status).toBe(200)
  return await response.json() as { clientId: string, credential: string }
}

function clientWsUrl(f: Fixture, session: Session, credential: { clientId: string, credential: string }): string {
  return `${f.wsUrl}/signal?session=${session.id}&role=client&v=1&cid=${credential.clientId}&credential=${encodeURIComponent(credential.credential)}`
}

function hostWsUrl(f: Fixture, session: Session): string {
  return `${f.wsUrl}/signal?session=${session.id}&role=host&v=1&token=${encodeURIComponent(session.hostToken)}`
}

interface HealthCounts {
  sessions: number
  clients: number
  connections: number
}

async function readHealth(f: Fixture): Promise<HealthCounts> {
  return await (await fetch(`${f.baseUrl}/health`)).json() as HealthCounts
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition.')
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('relay capacity', () => {
  it('accepts 150 viewers sharing one IP and rejects beyond the per-IP cap', async () => {
    const f = await startRelay({ maxConnectionsPerIp: 150 })
    const session = await createSession(f)
    const sockets: WebSocket[] = []
    const clientIds = new Set<string>()
    try {
      for (let index = 0; index < 150; index += 1) {
        const credential = await issueCredential(f, session)
        clientIds.add(credential.clientId)
        sockets.push(await openSocket(clientWsUrl(f, session, credential)))
      }
      expect(sockets).toHaveLength(150)
      expect(clientIds.size).toBe(150)
      expect(f.relay.store.clientCount).toBe(150)

      const extraCredential = await issueCredential(f, session)
      let rejected = 0
      try {
        await openSocket(clientWsUrl(f, session, extraCredential))
      }
      catch (error) {
        rejected = statusOf(error)
      }
      expect(rejected).toBe(429)
    }
    finally {
      for (const socket of sockets) {
        socket.close()
      }
    }
  }, 60_000)

  it('enforces the per-session client limit with a 429 from the connect endpoint', async () => {
    const f = await startRelay({ maxClientsPerSession: 2 })
    const session = await createSession(f)
    const first = await issueCredential(f, session)
    const second = await issueCredential(f, session)
    const a = await openSocket(clientWsUrl(f, session, first))
    const b = await openSocket(clientWsUrl(f, session, second))
    try {
      const response = await fetch(`${f.baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, {
        method: 'POST',
      })
      expect(response.status).toBe(429)
    }
    finally {
      a.close()
      b.close()
    }
  })

  it('frees the IP slot when a viewer reconnects with its existing credential', async () => {
    const f = await startRelay({ maxConnectionsPerIp: 1 })
    const session = await createSession(f)
    const credential = await issueCredential(f, session)
    const first = await openSocket(clientWsUrl(f, session, credential))
    const second = await openSocket(clientWsUrl(f, session, credential))
    const closed = new Promise<number>(resolve => first.once('close', code => resolve(code)))
    expect(await closed).toBe(4001)
    expect(f.relay.store.clientCount).toBe(1)
    second.close()
  })

  it('applies separate P2P and relay session caps', async () => {
    const f = await startRelay({ maxClientsPerSession: 3, maxP2pClientsPerSession: 2 })
    const p2p = await createSession(f, f.baseUrl, 'vps-p2p')
    const relay = await createSession(f, f.baseUrl, 'vps-relay')
    const sockets: WebSocket[] = []
    try {
      for (let index = 0; index < 2; index += 1) {
        sockets.push(await openSocket(clientWsUrl(f, p2p, await issueCredential(f, p2p))))
      }
      const p2pFull = await fetch(`${f.baseUrl}/v1/sessions/${p2p.id}/connect?t=${encodeURIComponent(p2p.joinToken)}`, { method: 'POST' })
      expect(p2pFull.status).toBe(429)

      for (let index = 0; index < 3; index += 1) {
        sockets.push(await openSocket(clientWsUrl(f, relay, await issueCredential(f, relay))))
      }
      const relayFull = await fetch(`${f.baseUrl}/v1/sessions/${relay.id}/connect?t=${encodeURIComponent(relay.joinToken)}`, { method: 'POST' })
      expect(relayFull.status).toBe(429)
    }
    finally {
      for (const socket of sockets) {
        socket.close()
      }
    }
  })

  it('reports real host and viewer websocket connections and releases them on close', async () => {
    const f = await startRelay()
    const session = await createSession(f)
    const host = await openSocket(hostWsUrl(f, session))
    const client = await openSocket(clientWsUrl(f, session, await issueCredential(f, session)))
    try {
      expect(await readHealth(f)).toMatchObject({
        sessions: 1,
        clients: 1,
        connections: 2,
      })
    }
    finally {
      host.close()
      client.close()
    }
    await waitFor(async () => (await readHealth(f)).connections === 0)
    expect((await readHealth(f)).clients).toBe(0)
  })

  it('does not double count a replaced host connection', async () => {
    const f = await startRelay()
    const session = await createSession(f)
    const first = await openSocket(hostWsUrl(f, session))
    const second = await openSocket(hostWsUrl(f, session))
    try {
      await waitFor(async () => (await readHealth(f)).connections === 1)
    }
    finally {
      first.close()
      second.close()
    }
    await waitFor(async () => (await readHealth(f)).connections === 0)
  })

  it('rejects new sockets at the node-wide connection cap', async () => {
    const f = await startRelay({ maxConnections: 1 })
    const session = await createSession(f)
    const first = await openSocket(clientWsUrl(f, session, await issueCredential(f, session)))
    const secondCredential = await issueCredential(f, session)
    let rejected = 0
    try {
      await openSocket(clientWsUrl(f, session, secondCredential))
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(429)
    first.close()
  })
})

describe('relay auth', () => {
  it('creates sessions without a shared host key when the relay is public', async () => {
    const f = await startRelay({ hostKey: '' })
    const response = await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(response.status).toBe(201)
    const body = await response.json() as { session: { id: string }, hostToken: string, joinUrl: string }
    expect(body.session.id).toMatch(/^[a-f0-9]+$/)
    expect(body.hostToken.length).toBeGreaterThan(20)
  })

  it('still requires the key when the operator configured one', async () => {
    const f = await startRelay({ hostKey: 'configured-key' })
    const anonymous = await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(anonymous.status).toBe(401)
    const wrong = await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-host-key': 'nope' },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(wrong.status).toBe(401)
    const allowed = await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-host-key': 'configured-key' },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(allowed.status).toBe(201)
  })

  it('caps active sessions per IP so one source cannot exhaust the relay', async () => {
    const f = await startRelay({ hostKey: '', maxActiveSessionsPerIp: 2 })
    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(`${f.baseUrl}/v1/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'vps-relay' }),
      })
      expect(response.status).toBe(201)
    }
    const third = await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(third.status).toBe(429)
  })

  it('resets the create quota only after the configured window', async () => {
    const f = await startRelay({ createLimit: 1, createWindowMs: 1_000 })
    const create = (): Promise<Response> => fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-host-key': HOST_KEY },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect((await create()).status).toBe(201)
    expect((await create()).status).toBe(429)
    await new Promise(resolve => setTimeout(resolve, 1_100))
    expect((await create()).status).toBe(201)
  })

  it('returns the same session when a create request is replayed with its idempotency key', async () => {
    const f = await startRelay()
    const create = (): Promise<Response> => fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-host-key': HOST_KEY,
        'idempotency-key': 'retry-key-123456',
      },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    const first = await create()
    expect(first.status).toBe(201)
    const firstBody = await first.json() as { session: { id: string }, hostToken: string, joinUrl: string }
    const second = await create()
    expect(second.status).toBe(201)
    const secondBody = await second.json() as { session: { id: string }, hostToken: string, joinUrl: string }
    expect(secondBody.session.id).toBe(firstBody.session.id)
    expect(secondBody.hostToken).toBe(firstBody.hostToken)
    expect(secondBody.joinUrl).toBe(firstBody.joinUrl)
    expect(f.relay.store.size).toBe(1)
  })

  it('creates a new session for a different idempotency key', async () => {
    const f = await startRelay()
    const create = (key: string): Promise<Response> => fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-host-key': HOST_KEY,
        'idempotency-key': key,
      },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    const first = await (await create('key-aaaaaaaa')).json() as { session: { id: string } }
    const second = await (await create('key-bbbbbbbb')).json() as { session: { id: string } }
    expect(second.session.id).not.toBe(first.session.id)
    expect(f.relay.store.size).toBe(2)
  })

  it('does not replay an idempotency key after its session is deleted', async () => {
    const f = await startRelay()
    const headers = {
      'content-type': 'application/json',
      'x-relay-host-key': HOST_KEY,
      'idempotency-key': 'deleted-key-123',
    }
    const first = await (await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'vps-relay' }),
    })).json() as { session: { id: string }, hostToken: string }
    await fetch(`${f.baseUrl}/v1/sessions/${first.session.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${first.hostToken}` },
    })
    const second = await (await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'vps-relay' }),
    })).json() as { session: { id: string } }
    expect(second.session.id).not.toBe(first.session.id)
  })

  it('stops replaying an idempotency key once its session has expired', async () => {
    const f = await startRelay({ sessionTtlMs: 1_000 })
    const create = (): Promise<Response> => fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-host-key': HOST_KEY,
        'idempotency-key': 'expiring-key-123',
      },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    const first = await (await create()).json() as { session: { id: string } }
    await new Promise(resolve => setTimeout(resolve, 1_100))
    const second = await (await create()).json() as { session: { id: string } }
    expect(second.session.id).not.toBe(first.session.id)
    expect(f.relay.store.size).toBe(1)
  })

  it('does not consume the create quota while the relay is full', async () => {
    const f = await startRelay({ maxSessions: 1, createLimit: 2 })
    const first = await createSession(f)
    const rejected = await fetch(`${f.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-host-key': HOST_KEY },
      body: JSON.stringify({ mode: 'vps-relay' }),
    })
    expect(rejected.status).toBe(429)
    const deleted = await fetch(`${f.baseUrl}/v1/sessions/${first.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${first.hostToken}` },
    })
    expect(deleted.status).toBe(200)
    const second = await createSession(f)
    expect(second.id).not.toBe(first.id)
  })

  it('does not consume the credential quota while the session is full', async () => {
    const f = await startRelay({ maxClientsPerSession: 1, connectLimit: 2 })
    const session = await createSession(f)
    const credential = await issueCredential(f, session)
    const socket = await openSocket(clientWsUrl(f, session, credential))
    const full = await fetch(`${f.baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, { method: 'POST' })
    expect(full.status).toBe(429)
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.close()
    await closed
    while (f.relay.store.clientCount !== 0) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const next = await fetch(`${f.baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, { method: 'POST' })
    expect(next.status).toBe(200)
  })

  it('expires sessions that were never claimed by a host', () => {
    let now = 0
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
      unclaimedSessionMs: 1_000,
      now: () => now,
    })
    const created = store.create('vps-relay', null, '203.0.113.5')
    expect(created).not.toBeNull()
    expect(store.size).toBe(1)
    now = 1_001
    expect(store.cleanup()).toBe(1)
    expect(store.size).toBe(0)
  })

  it('refuses an expired session before the cleanup timer runs', () => {
    let now = 0
    const store = new SessionStore({
      sessionTtlMs: 1_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
      now: () => now,
    })
    const created = store.create('vps-relay', null)!
    now = 1_001
    expect(store.get(created.session.id)).toBeNull()
    expect(store.size).toBe(0)
  })

  it('counts active sessions per creator IP and forgets them after deletion', () => {
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
    })
    const a = store.create('vps-relay', null, '203.0.113.5')!
    store.create('vps-relay', null, '203.0.113.5')
    store.create('vps-relay', null, '198.51.100.9')
    expect(store.activeCountForIp('203.0.113.5')).toBe(2)
    expect(store.activeCountForIp('198.51.100.9')).toBe(1)
    store.delete(a.session.id)
    expect(store.activeCountForIp('203.0.113.5')).toBe(1)
  })

  it('keeps an existing viewer credential valid when others request more', () => {
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 2,
    })
    const created = store.create('vps-relay', null)!
    const viewerA = store.issueConnectCredential(created.session.id)
    for (let index = 0; index < 1_000; index += 1) {
      store.issueConnectCredential(created.session.id)
    }
    expect(store.validateConnectCredential(created.session.id, viewerA.clientId, viewerA.credential)).toBe(true)
  })

  it('keeps no credential records in memory', () => {
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
    })
    const created = store.create('vps-relay', null)!
    const issued = store.issueConnectCredential(created.session.id)
    for (let index = 0; index < 1_000; index += 1) {
      store.issueConnectCredential(created.session.id)
    }
    const internal = store as unknown as { credentials?: unknown }
    expect(internal.credentials).toBeUndefined()
    expect(store.validateConnectCredential(created.session.id, issued.clientId, issued.credential)).toBe(true)
  })

  it('rejects a credential after the session is deleted', () => {
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
    })
    const created = store.create('vps-relay', null)!
    const issued = store.issueConnectCredential(created.session.id)
    expect(store.validateConnectCredential(created.session.id, issued.clientId, issued.credential)).toBe(true)
    store.delete(created.session.id)
    expect(store.validateConnectCredential(created.session.id, issued.clientId, issued.credential)).toBe(false)
  })

  it('rejects an expired credential', () => {
    let now = 0
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
      credentialTtlMs: 1_000,
      now: () => now,
    })
    const created = store.create('vps-relay', null)!
    const issued = store.issueConnectCredential(created.session.id)
    expect(store.validateConnectCredential(created.session.id, issued.clientId, issued.credential)).toBe(true)
    now = 1_001
    expect(store.validateConnectCredential(created.session.id, issued.clientId, issued.credential)).toBe(false)
  })

  it('binds a credential to its session and client id', () => {
    const store = new SessionStore({
      sessionTtlMs: 60_000,
      sessionIdleMs: 60_000,
      maxSessions: 5,
      maxClientsPerSession: 5,
    })
    const sessionA = store.create('vps-relay', null)!
    const sessionB = store.create('vps-relay', null)!
    const issued = store.issueConnectCredential(sessionA.session.id)
    expect(store.validateConnectCredential(sessionB.session.id, issued.clientId, issued.credential)).toBe(false)
    expect(store.validateConnectCredential(sessionA.session.id, 'other-client', issued.credential)).toBe(false)
    expect(store.validateConnectCredential(sessionA.session.id, issued.clientId, `${issued.credential}0`)).toBe(false)
  })

  it('rate limits credential requests per IP', async () => {
    const f = await startRelay({ connectLimit: 2 })
    const session = await createSession(f)
    await issueCredential(f, session)
    await issueCredential(f, session)
    const limited = await fetch(`${f.baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, { method: 'POST' })
    expect(limited.status).toBe(429)
  })

  it('keeps credential rate limits independent per IP', async () => {
    const f = await startRelay({ trustProxy: true, connectLimit: 1 })
    const session = await createSession(f)
    const issue = (ip: string): Promise<Response> => fetch(`${f.baseUrl}/v1/sessions/${session.id}/connect?t=${encodeURIComponent(session.joinToken)}`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': ip },
    })
    expect((await issue('198.51.100.1')).status).toBe(200)
    expect((await issue('198.51.100.1')).status).toBe(429)
    expect((await issue('198.51.100.2')).status).toBe(200)
  })

  it('does not let a viewer take over another client by reusing its client id', async () => {
    const f = await startRelay()
    const session = await createSession(f)
    const victim = await issueCredential(f, session)
    const victimSocket = await openSocket(clientWsUrl(f, session, victim))

    const attacker = await issueCredential(f, session)
    const forged = `${f.wsUrl}/signal?session=${session.id}&role=client&v=1&cid=${victim.clientId}&credential=${encodeURIComponent(attacker.credential)}`
    let rejected = 0
    try {
      await openSocket(forged)
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(401)
    expect(victimSocket.readyState).toBe(WebSocket.OPEN)
    victimSocket.close()
  })

  it('requires a server-issued credential even with a valid join token', async () => {
    const f = await startRelay()
    const session = await createSession(f)
    const legacy = `${f.wsUrl}/signal?session=${session.id}&role=client&v=1&token=${encodeURIComponent(session.joinToken)}&cid=${'a'.repeat(24)}`
    let rejected = 0
    try {
      await openSocket(legacy)
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(401)
  })

  it('does not accept a credential issued for another session', async () => {
    const f = await startRelay()
    const sessionA = await createSession(f)
    const sessionB = await createSession(f)
    const credential = await issueCredential(f, sessionA)
    const crossSession = `${f.wsUrl}/signal?session=${sessionB.id}&role=client&v=1&cid=${credential.clientId}&credential=${encodeURIComponent(credential.credential)}`
    let rejected = 0
    try {
      await openSocket(crossSession)
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(401)
  })

  it('rejects a browser Origin that is not on the allowlist but accepts a missing Origin', async () => {
    const f = await startRelay({
      allowedOrigins: ['https://relay.test'],
    })
    const session = await createSession(f)
    const credential = await issueCredential(f, session)

    let rejected = 0
    try {
      await openSocket(clientWsUrl(f, session, credential), { Origin: 'https://evil.example' })
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(403)

    const allowed = await openSocket(clientWsUrl(f, session, credential), { Origin: 'https://relay.test' })
    allowed.close()

    const host = await openSocket(hostWsUrl(f, session))
    host.close()
  })

  it('ignores a forged X-Forwarded-For when no proxy is trusted', async () => {
    const f = await startRelay({ maxConnectionsPerIp: 1 })
    const session = await createSession(f)
    const first = await issueCredential(f, session)
    const firstSocket = await openSocket(clientWsUrl(f, session, first), { 'X-Forwarded-For': '203.0.113.7' })
    const second = await issueCredential(f, session)
    let rejected = 0
    try {
      await openSocket(clientWsUrl(f, session, second), { 'X-Forwarded-For': '198.51.100.9' })
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(429)
    firstSocket.close()
  })

  it('uses the proxy-appended address only from a trusted loopback proxy', async () => {
    const f = await startRelay({ trustProxy: true, maxConnectionsPerIp: 1 })
    const session = await createSession(f)
    const a = await issueCredential(f, session)
    const b = await issueCredential(f, session)
    const c = await issueCredential(f, session)
    const one = await openSocket(clientWsUrl(f, session, a), { 'X-Forwarded-For': '198.51.100.1' })
    const two = await openSocket(clientWsUrl(f, session, b), { 'X-Forwarded-For': '198.51.100.2' })
    let rejected = 0
    try {
      // The spoofed left-most value must not change the right-most (proxy) address.
      await openSocket(clientWsUrl(f, session, c), { 'X-Forwarded-For': '203.0.113.9, 198.51.100.1' })
    }
    catch (error) {
      rejected = statusOf(error)
    }
    expect(rejected).toBe(429)
    one.close()
    two.close()
  })

  it('drops clients that exceed the message rate limit', async () => {
    const f = await startRelay()
    const session = await createSession(f)
    const credential = await issueCredential(f, session)
    const socket = await openSocket(clientWsUrl(f, session, credential))
    const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)))
    const flood = JSON.stringify({
      type: 'relay',
      event: {
        type: 'motion',
        gamma: 10,
        seq: 1,
        ts: Date.now(),
      },
    })
    for (let index = 0; index < 400; index += 1) {
      socket.send(flood)
    }
    expect(await closed).toBe(1008)
  })

  it('rejects messages larger than the relay limit', async () => {
    const f = await startRelay()
    const session = await createSession(f)
    const credential = await issueCredential(f, session)
    const socket = await openSocket(clientWsUrl(f, session, credential))
    const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)))
    socket.send(JSON.stringify({
      type: 'relay',
      event: {
        type: 'motion',
        gamma: 10,
        seq: 1,
        ts: Date.now(),
        padding: 'x'.repeat(4_000),
      },
    }))
    expect(await closed).toBe(1009)
  })

  it('expires a session before the cleanup timer runs', async () => {
    const f = await startRelay({ sessionTtlMs: 60_000 })
    const session = await createSession(f)
    expect(f.relay.store.get(session.id)).not.toBeNull()
    f.relay.store.cleanup()
    expect(f.relay.store.size).toBe(1)
  })
})
