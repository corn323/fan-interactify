import type { WorkerHarness } from './helpers/workerHarness'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRequest, handleScheduled } from '../worker/src/app'
import { createWorkerHarness } from './helpers/workerHarness'

interface CreatedSession {
  id: string
  hostname: string
  token: string
  secret: string
  expiresAt: number
}

function apiRequest(method: string, urlPath: string, options: { body?: unknown, secret?: string, ip?: string } = {}): Request {
  const headers = new Headers({ 'cf-connecting-ip': options.ip ?? '203.0.113.8' })
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
  }
  if (options.secret) {
    headers.set('authorization', `Bearer ${options.secret}`)
  }
  return new Request(`https://worker.test${urlPath}`, {
    method,
    headers,
    body: options.body === undefined
      ? undefined
      : JSON.stringify(options.body),
  })
}

async function createSession(harness: WorkerHarness): Promise<CreatedSession> {
  const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
    body: {
      turnstileToken: harness.nextTurnstileToken(),
    },
  }), harness.env, undefined, harness.deps)
  expect(response.status).toBe(201)
  const payload = await response.json() as { session: CreatedSession }
  return payload.session
}

function quotaActive(harness: WorkerHarness): number {
  return harness.db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active ?? -1
}

function dailyCreated(harness: WorkerHarness): number {
  return harness.db.query<{ created: number }>('SELECT created FROM daily_usage')[0]?.created ?? 0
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

describe('tunnel worker limits', () => {
  it('rejects when the active tunnel limit is reached', async () => {
    const h = harness({ maxActiveTunnels: 1 })
    await createSession(h)

    const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: { code: 'capacity_limit' },
    })
    expect(h.cf.tunnels.size).toBe(1)
    expect(quotaActive(h)).toBe(1)
  })

  it('rejects when the daily creation limit is reached and releases the reserved slot', async () => {
    const h = harness({ maxDailyTunnels: 1 })
    await createSession(h)

    const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: { code: 'daily_limit' },
    })
    expect(quotaActive(h)).toBe(1)
    expect(dailyCreated(h)).toBe(1)
  })

  it('refuses to create when the account already has 900 tunnels', async () => {
    const h = harness()
    h.cf.totalTunnels = 900

    const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: 'account_capacity' },
    })
    expect(h.cf.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'))).toEqual([])
    expect(quotaActive(h)).toBe(0)
    expect(dailyCreated(h)).toBe(0)
  })

  it('refuses conservatively when the account tunnel count cannot be verified', async () => {
    const h = harness({ maxCreateAttempts: 1 })
    h.cf.failTunnelList = 1

    const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: 'capacity_unverified' },
    })
    expect(quotaActive(h)).toBe(0)
  })

  it('stops retrying Cloudflare 429 responses after the configured attempts', async () => {
    const h = harness({ maxCreateAttempts: 3 })
    h.cf.rateLimitTunnelCreate = 99

    const response = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: { code: 'cloudflare_rate_limited' },
    })
    expect(h.cf.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'))).toHaveLength(3)
    expect(quotaActive(h)).toBe(1)
    expect(dailyCreated(h)).toBe(1)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('cleanup_pending')

    await handleScheduled({
      scheduledTime: h.now(),
      cron: '*/10 * * * *',
    }, h.env, undefined, h.deps)
    expect(quotaActive(h)).toBe(0)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('deleted')
  })

  it('retries a transient 429 and then succeeds', async () => {
    const h = harness({ maxCreateAttempts: 3 })
    h.cf.rateLimitTunnelCreate = 2

    await createSession(h)
    expect(h.cf.tunnels.size).toBe(1)
    expect(h.cf.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'))).toHaveLength(3)
  })

  it('enforces the worker request budget', async () => {
    const h = harness({ maxDailyRequests: 1 })
    const first = await handleRequest(apiRequest('GET', '/v1/health'), h.env, undefined, h.deps)
    expect(first.status).toBe(200)
    const second = await handleRequest(apiRequest('GET', '/v1/health'), h.env, undefined, h.deps)
    expect(second.status).toBe(429)
    expect(await second.json()).toMatchObject({
      error: { code: 'worker_budget_exhausted' },
    })
  })

  it('enforces the per-IP request rate limit', async () => {
    const h = harness({ requestRatePerMinute: 1 })
    expect((await handleRequest(apiRequest('GET', '/v1/health'), h.env, undefined, h.deps)).status).toBe(200)
    const second = await handleRequest(apiRequest('GET', '/v1/health'), h.env, undefined, h.deps)
    expect(second.status).toBe(429)
    expect(await second.json()).toMatchObject({
      error: { code: 'rate_limited' },
    })
  })

  it('enforces the per-IP session creation rate limit', async () => {
    const h = harness({ createRatePerHour: 1 })
    await createSession(h)

    const second = await handleRequest(apiRequest('POST', '/v1/sessions', {
      body: {
        turnstileToken: h.nextTurnstileToken(),
      },
    }), h.env, undefined, h.deps)
    expect(second.status).toBe(429)
    expect(await second.json()).toMatchObject({
      error: { code: 'rate_limited' },
    })
    expect(h.cf.tunnels.size).toBe(1)
  })
})

describe('tunnel worker scheduled cleanup', () => {
  it('deletes expired tunnels and DNS records and releases quota', async () => {
    const h = harness()
    await createSession(h)
    h.setNow(h.now() + 12 * 60 * 60 * 1000 + 1)

    await handleScheduled({
      scheduledTime: h.now(),
      cron: '*/10 * * * *',
    }, h.env, undefined, h.deps)

    expect(h.cf.tunnels.size).toBe(0)
    expect(h.cf.dns.size).toBe(0)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('deleted')
    expect(quotaActive(h)).toBe(0)
  })

  it('keeps a failed cleanup for a later retry and eventually marks it failed', async () => {
    const h = harness({ maxCreateAttempts: 1, cleanupMaxAttempts: 2 })
    await createSession(h)
    h.setNow(h.now() + 12 * 60 * 60 * 1000 + 1)
    h.cf.failTunnelDelete = 10

    await handleScheduled({
      scheduledTime: h.now(),
      cron: '*/10 * * * *',
    }, h.env, undefined, h.deps)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('cleanup_pending')

    await handleScheduled({
      scheduledTime: h.now(),
      cron: '*/10 * * * *',
    }, h.env, undefined, h.deps)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('cleanup_failed')
    expect(quotaActive(h)).toBe(1)

    const callsBefore = h.cf.calls.length
    await handleScheduled({
      scheduledTime: h.now(),
      cron: '*/10 * * * *',
    }, h.env, undefined, h.deps)
    expect(h.cf.calls.length).toBe(callsBefore)
  })
})
