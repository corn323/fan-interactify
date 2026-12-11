import type { D1Database } from '../worker/src/types'
import type { WorkerHarness } from './helpers/workerHarness'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRequest, handleScheduled } from '../worker/src/app'
import { createWorkerHarness } from './helpers/workerHarness'

function apiRequest(harness: WorkerHarness): Request {
  return new Request('https://worker.test/v1/sessions', {
    method: 'POST',
    headers: {
      'cf-connecting-ip': '203.0.113.10',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      turnstileToken: harness.nextTurnstileToken(),
    }),
  })
}

const harnesses: WorkerHarness[] = []

function harness(): WorkerHarness {
  const created = createWorkerHarness()
  harnesses.push(created)
  return created
}

afterEach(() => {
  for (const item of harnesses.splice(0)) {
    item.close()
  }
})

function scheduled(h: WorkerHarness): Promise<void> {
  return handleScheduled({
    scheduledTime: h.now(),
    cron: '*/10 * * * *',
  }, h.env, undefined, h.deps)
}

async function insertProvisioning(
  h: WorkerHarness,
  options: { id: string, tunnelId: string | null, tunnelName: string, status?: string },
): Promise<void> {
  await h.db.prepare(`
    INSERT INTO sessions (
      id, tunnel_id, tunnel_name, hostname, dns_record_id, zone_id, secret_hash, status,
      created_at, expires_at, deleted_at, delete_attempts, last_error
    ) VALUES (?1, ?2, ?3, ?4, NULL, NULL, 'hash', ?5, ?6, ?7, NULL, 0, NULL)
  `).bind(
    options.id,
    options.tunnelId,
    options.tunnelName,
    `fi-${options.id.slice(0, 12)}.tunnel.test`,
    options.status ?? 'provisioning',
    h.now() - 11 * 60 * 1000,
    h.now() + 60 * 60 * 1000,
  ).run()
}

describe('provisioning recovery', () => {
  it('does not call Cloudflare when the provisioning row cannot be written', async () => {
    const h = harness()
    const original = h.env.DB
    h.env.DB = {
      prepare: (sql: string) => {
        if (/INSERT INTO sessions/.test(sql)) {
          throw new Error('d1 write failed')
        }
        return original.prepare(sql)
      },
      batch: <T>(statements: Parameters<D1Database['batch']>[0]) => original.batch<T>(statements),
    }

    const response = await handleRequest(apiRequest(h), h.env, undefined, h.deps)
    expect(response.status).toBe(503)
    expect(h.cf.calls.filter(call => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'))).toEqual([])
    expect(h.db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active).toBe(0)
  })

  it('cleans a tunnel whose id never reached D1, using the deterministic name', async () => {
    const h = harness()
    const id = 'a'.repeat(32)
    const tunnelName = `fan-interactify-${id}`
    h.cf.tunnels.set('tunnel-orphan', { id: 'tunnel-orphan', name: tunnelName, config: null })
    h.cf.tunnels.set('tunnel-other', { id: 'tunnel-other', name: 'other-app', config: null })
    await insertProvisioning(h, { id, tunnelId: null, tunnelName })

    await scheduled(h)

    expect(h.cf.tunnels.has('tunnel-orphan')).toBe(false)
    expect(h.cf.tunnels.has('tunnel-other')).toBe(true)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('deleted')

    await scheduled(h)
    expect(h.cf.tunnels.has('tunnel-other')).toBe(true)
  })

  it('refuses to delete a tunnel whose name does not match the D1 session', async () => {
    const h = harness()
    const id = 'b'.repeat(32)
    h.cf.tunnels.set('tunnel-other', { id: 'tunnel-other', name: 'other-app', config: null })
    await insertProvisioning(h, {
      id,
      tunnelId: 'tunnel-other',
      tunnelName: `fan-interactify-${id}`,
      status: 'cleanup_pending',
    })

    await scheduled(h)

    expect(h.cf.tunnels.has('tunnel-other')).toBe(true)
    expect(h.db.query<{ status: string }>('SELECT status FROM sessions')[0]?.status).toBe('cleanup_failed')
  })

  it('cleans up when attaching the tunnel id to D1 fails', async () => {
    const h = harness()
    const original = h.env.DB
    h.env.DB = {
      prepare: (sql: string) => {
        if (/UPDATE sessions SET tunnel_id/.test(sql)) {
          throw new Error('d1 write failed')
        }
        return original.prepare(sql)
      },
      batch: <T>(statements: Parameters<D1Database['batch']>[0]) => original.batch<T>(statements),
    }

    const response = await handleRequest(apiRequest(h), h.env, undefined, h.deps)
    expect(response.status).toBe(502)
    expect(h.cf.tunnels.size).toBe(0)
    expect(h.db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active).toBe(0)
  })

  it('does not exceed the active tunnel quota under concurrent requests', async () => {
    const h = createWorkerHarness({ maxActiveTunnels: 1 })
    harnesses.push(h)

    const responses = await Promise.all([
      handleRequest(apiRequest(h), h.env, undefined, h.deps),
      handleRequest(apiRequest(h), h.env, undefined, h.deps),
    ])
    const statuses = responses.map(response => response.status).sort()
    expect(statuses).toEqual([201, 429])
    expect(h.cf.tunnels.size).toBe(1)
    expect(h.db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active).toBe(1)
  })
})
