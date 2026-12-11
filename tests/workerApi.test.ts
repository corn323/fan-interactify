import type { WorkerHarness } from './helpers/workerHarness'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRequest } from '../worker/src/app'
import { createWorkerHarness } from './helpers/workerHarness'

interface CreatedSession {
  id: string
  hostname: string
  token: string
  secret: string
  expiresAt: number
}

interface CreatePayload {
  ok: true
  session: CreatedSession
}

function apiRequest(
  method: string,
  urlPath: string,
  options: { body?: unknown, secret?: string, ip?: string, origin?: string } = {},
): Request {
  const headers = new Headers({ 'cf-connecting-ip': options.ip ?? '203.0.113.7' })
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
  }
  if (options.secret) {
    headers.set('authorization', `Bearer ${options.secret}`)
  }
  if (options.origin) {
    headers.set('origin', options.origin)
  }
  return new Request(`https://worker.test${urlPath}`, {
    method,
    headers,
    body: options.body === undefined
      ? undefined
      : JSON.stringify(options.body),
  })
}

async function createSession(harness: WorkerHarness, body: Record<string, unknown> = {}): Promise<CreatePayload> {
  const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
    body: {
      turnstileToken: harness.nextTurnstileToken(),
      ...body,
    },
  }), harness.env, undefined, harness.deps)
  expect(response.status).toBe(201)
  return await response.json() as CreatePayload
}

const harnesses: WorkerHarness[] = []

function harness(overrides: Parameters<typeof createWorkerHarness>[0] = {}): WorkerHarness {
  const created = createWorkerHarness(overrides)
  harnesses.push(created)
  return created
}

afterEach(() => {
  for (const item of harnesses.splice(0)) {
    item.close()
  }
})

describe('tunnel worker sessions', () => {
  it('creates a remote tunnel, ingress, DNS record and returns the token once', async () => {
    const h = harness()
    const payload = await createSession(h)

    expect(payload.session.hostname).toMatch(/^fi-[a-f0-9]{12}\.tunnel\.test$/)
    expect(payload.session.token).toMatch(/^token-tunnel-\d+$/)
    expect(payload.session.secret.length).toBeGreaterThanOrEqual(40)
    expect(payload.session.expiresAt).toBe(h.now() + 12 * 60 * 60 * 1000)

    const row = h.db.query<{ secret_hash: string, status: string }>('SELECT secret_hash, status FROM sessions')[0]!
    expect(row.status).toBe('active')
    expect(row.secret_hash).not.toBe(payload.session.secret)
    expect(JSON.stringify(row)).not.toContain(payload.session.token)
    expect(JSON.stringify(row)).not.toContain(payload.session.secret)

    const configuration = h.cf.calls.find(call => call.path.endsWith('/configurations'))
    const configurationText = JSON.stringify(configuration?.body)
    expect(configurationText).toContain(payload.session.hostname)
    expect(configurationText).toContain('http://127.0.0.1:3001')

    expect(h.cf.tunnels.size).toBe(1)
    expect(h.cf.dns.size).toBe(1)
  })

  it('ignores client supplied hostnames and forwarding destinations', async () => {
    const h = harness()
    const payload = await createSession(h, {
      hostname: 'attacker.example.com',
      service: 'http://169.254.169.254',
      tunnelName: 'attacker',
    })

    expect(payload.session.hostname).toMatch(/^fi-[a-f0-9]{12}\.tunnel\.test$/)
    const configurationText = JSON.stringify(h.cf.calls.find(call => call.path.endsWith('/configurations'))?.body)
    expect(configurationText).not.toContain('attacker')
    expect(configurationText).not.toContain('169.254.169.254')
    expect(configurationText).toContain('http://127.0.0.1:3001')
  })

  it('rejects browser origins', async () => {
    const h = harness()
    const response = await handleRequest(
      apiRequest('POST', '/v1/sessions', { body: {}, origin: 'https://evil.example' }),
      h.env,
      undefined,
      h.deps,
    )
    expect(response.status).toBe(403)
  })

  it('deletes its own tunnel and DNS record exactly once', async () => {
    const h = harness()
    const payload = await createSession(h)

    const response = await handleRequest(
      apiRequest('DELETE', `/v1/sessions/${payload.session.id}`, { secret: payload.session.secret }),
      h.env,
      undefined,
      h.deps,
    )
    expect(response.status).toBe(200)
    expect(h.cf.tunnels.size).toBe(0)
    expect(h.cf.dns.size).toBe(0)

    const deleteCalls = h.cf.calls.filter(call => call.method === 'DELETE').length
    const repeated = await handleRequest(
      apiRequest('DELETE', `/v1/sessions/${payload.session.id}`, { secret: payload.session.secret }),
      h.env,
      undefined,
      h.deps,
    )
    expect(repeated.status).toBe(200)
    expect(h.cf.calls.filter(call => call.method === 'DELETE').length).toBe(deleteCalls)
  })

  it('does not let one session delete or read another session', async () => {
    const h = harness()
    const first = await createSession(h)
    const second = await createSession(h)

    const response = await handleRequest(
      apiRequest('DELETE', `/v1/sessions/${first.session.id}`, { secret: second.session.secret }),
      h.env,
      undefined,
      h.deps,
    )
    expect(response.status).toBe(401)
    expect(h.cf.tunnels.size).toBe(2)

    const firstAgain = await handleRequest(
      apiRequest('DELETE', `/v1/sessions/${first.session.id}`, { secret: first.session.secret }),
      h.env,
      undefined,
      h.deps,
    )
    expect(firstAgain.status).toBe(200)
    const secondStillThere = await handleRequest(
      apiRequest('DELETE', `/v1/sessions/${second.session.id}`, { secret: second.session.secret }),
      h.env,
      undefined,
      h.deps,
    )
    expect(secondStillThere.status).toBe(200)
  })

  it('cleans up a half-created tunnel when DNS creation keeps failing', async () => {
    const h = harness({ maxCreateAttempts: 1 })
    h.cf.failDnsCreate = 1

    const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(502)
    expect(h.cf.tunnels.size).toBe(0)
    expect(h.cf.dns.size).toBe(0)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('deleted')
    expect(h.db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active).toBe(0)
  })

  it('reuses a tunnel created by an ambiguous failed request instead of duplicating it', async () => {
    const h = harness({ maxCreateAttempts: 3 })
    h.cf.failTunnelCreateAfterCreate = 1

    const payload = await createSession(h)
    expect(payload.session.token).toMatch(/^token-tunnel-\d+$/)
    expect(h.cf.tunnels.size).toBe(1)
    expect(h.cf.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'))).toHaveLength(1)
  })

  it('never calls billing or subscription endpoints', async () => {
    const h = harness()
    const payload = await createSession(h)
    await handleRequest(
      apiRequest('DELETE', `/v1/sessions/${payload.session.id}`, { secret: payload.session.secret }),
      h.env,
      undefined,
      h.deps,
    )

    const forbidden = h.cf.calls.filter(call => /billing|subscription|order|purchase|membership/i.test(call.path))
    expect(forbidden).toEqual([])
  })

  it('returns no tunnel token in health output', async () => {
    const h = harness()
    const payload = await createSession(h)
    const response = await handleRequest(apiRequest('GET', '/v1/health'), h.env, undefined, h.deps)
    const text = await response.text()
    expect(text).not.toContain(payload.session.token)
    expect(text).not.toContain(payload.session.secret)
  })
})
