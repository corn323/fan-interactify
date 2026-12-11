import type { WorkerHarness } from './helpers/workerHarness'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRequest } from '../worker/src/app'
import { createWorkerHarness } from './helpers/workerHarness'

function apiRequest(body: unknown = {}): Request {
  return new Request('https://worker.test/v1/sessions', {
    method: 'POST',
    headers: {
      'cf-connecting-ip': '203.0.113.9',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

const harnesses: WorkerHarness[] = []

function harness(
  limits: Parameters<typeof createWorkerHarness>[0] = {},
  env: Parameters<typeof createWorkerHarness>[1] = {},
): WorkerHarness {
  const created = createWorkerHarness(limits, env)
  harnesses.push(created)
  return created
}

afterEach(() => {
  for (const item of harnesses.splice(0)) {
    item.close()
  }
})

describe('turnstile enforcement', () => {
  it('fails closed when the turnstile secret is missing', async () => {
    const h = harness({}, { TURNSTILE_SECRET: undefined })
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_configured' },
    })
    expect(h.cf.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'))).toEqual([])
  })

  it('accepts the official test secret', async () => {
    const h = harness()
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(201)
  })

  it('accepts a real secret only when hostname and action match', async () => {
    const h = harness({}, { TURNSTILE_SECRET: 'real-looking-secret-value' })
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(201)
  })

  it('rejects a hostname mismatch', async () => {
    const h = harness({}, { TURNSTILE_SECRET: 'real-looking-secret-value' })
    h.cf.turnstileHostname = 'evil.example'
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { code: 'turnstile_failed' },
    })
    expect(h.cf.tunnels.size).toBe(0)
  })

  it('rejects an action mismatch', async () => {
    const h = harness({}, { TURNSTILE_SECRET: 'real-looking-secret-value' })
    h.cf.turnstileAction = 'another_action'
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { code: 'turnstile_failed' },
    })
  })

  it('reports an expired token so the client can request a new one', async () => {
    const h = harness()
    h.cf.turnstileResponse = {
      'success': false,
      'error-codes': ['timeout-or-duplicate'],
    }
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { code: 'turnstile_expired' },
    })
  })

  it('rejects a reused token', async () => {
    const h = harness()
    const token = h.nextTurnstileToken()
    expect((await handleRequest(apiRequest({ turnstileToken: token }), h.env, undefined, h.deps)).status).toBe(201)

    const reused = await handleRequest(apiRequest({ turnstileToken: token }), h.env, undefined, h.deps)
    expect(reused.status).toBe(403)
    expect(await reused.json()).toMatchObject({
      error: { code: 'turnstile_expired' },
    })
  })
})

describe('ip hash salt', () => {
  it('rejects a missing salt', async () => {
    const h = harness({}, { IP_HASH_SALT: undefined })
    const response = await handleRequest(apiRequest(), h.env, undefined, h.deps)
    expect(response.status).toBe(503)
    expect(h.cf.calls).toEqual([])
  })

  it('rejects a short salt', async () => {
    const h = harness({}, { IP_HASH_SALT: 'too-short' })
    const response = await handleRequest(apiRequest(), h.env, undefined, h.deps)
    expect(response.status).toBe(503)
  })

  it('rejects a low-entropy salt', async () => {
    const h = harness({}, {
      IP_HASH_SALT: 'a'.repeat(64),
    })
    const response = await handleRequest(apiRequest(), h.env, undefined, h.deps)
    expect(response.status).toBe(503)
  })

  it('accepts a sufficiently random salt', async () => {
    const h = harness()
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(201)
  })
})

describe('zone validation', () => {
  it('rejects a base domain that is not inside the configured zone', async () => {
    const h = harness()
    h.cf.zoneName = 'other.example'
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_configured' },
    })
    expect(h.cf.tunnels.size).toBe(0)
    expect(h.db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active).toBe(0)
  })

  it('looks up the zone by name when no zone id is configured', async () => {
    const h = harness({}, { CF_ZONE_ID: undefined })
    const response = await handleRequest(apiRequest({
      turnstileToken: h.nextTurnstileToken(),
    }), h.env, undefined, h.deps)

    expect(response.status).toBe(201)
    expect(h.cf.calls.some(call => call.method === 'GET' && call.path === '/client/v4/zones')).toBe(true)
  })
})
