import type { RelayEndpoint } from '../electron/services/relayConfig'
import { describe, expect, it, vi } from 'vitest'
import { RelayPool } from '../electron/services/relayPool'

const PRIMARY: RelayEndpoint = { url: 'https://relay-one.test', hostKey: '' }
const SECONDARY: RelayEndpoint = { url: 'https://relay-two.test', hostKey: '' }

interface HealthOverrides {
  sessions?: number
  clients?: number
  connections?: number
  sessionCapacity?: number
  connectionCapacity?: number
  protocolVersion?: number
  dirty?: boolean
}

function healthPayload(overrides: HealthOverrides = {}): Record<string, unknown> {
  return {
    ok: true,
    service: 'fan-interactify-relay',
    protocolVersion: overrides.protocolVersion ?? 1,
    build: {
      version: '2.0.0',
      commit: 'abc',
      builtAt: '2026-12-13T00:00:00.000Z',
      dirty: overrides.dirty ?? false,
    },
    sessions: overrides.sessions ?? 0,
    clients: overrides.clients ?? 0,
    connections: overrides.connections ?? 0,
    capacity: {
      sessions: overrides.sessionCapacity ?? 30,
      clientsPerSession: 1_000,
      connections: overrides.connectionCapacity ?? 5_000,
    },
  }
}

function fakeFetch(handlers: Record<string, (() => Promise<Response>) | Response>): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
    const origin = new URL(url).origin
    const handler = handlers[origin]
    if (!handler) {
      throw new TypeError('fetch failed')
    }
    if (typeof handler === 'function') {
      return handler()
    }
    // A Response body can only be read once; each probe needs a fresh copy.
    return handler.clone()
  }) as unknown as typeof fetch
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('relay pool selection', () => {
  it('prefers the less loaded node when both are healthy', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({ connections: 4_500 })),
        'https://relay-two.test': jsonResponse(healthPayload({ connections: 50 })),
      }),
    })
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('prefers the first node when the second is more loaded', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({ sessions: 1 })),
        'https://relay-two.test': jsonResponse(healthPayload({ sessions: 20 })),
      }),
    })
    expect((await pool.select())?.url).toBe(PRIMARY.url)
  })

  it('uses the second node when the first is unreachable', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-two.test': jsonResponse(healthPayload()),
      }),
    })
    const candidates = await pool.candidates()
    expect(candidates.map(node => node.url)).toEqual([SECONDARY.url])
  })

  it('uses the first node when the second is unreachable', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload()),
      }),
    })
    expect((await pool.select())?.url).toBe(PRIMARY.url)
  })

  it('returns no node when both are unreachable', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({}),
    })
    expect(await pool.select()).toBeNull()
    expect(await pool.candidates()).toEqual([])
  })

  it('treats a health check timeout as unhealthy', async () => {
    const hanging = (): Promise<Response> => new Promise((_resolve, reject) => {
      const signal = AbortSignal.timeout(10)
      signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')))
    })
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      timeoutMs: 10,
      fetchImpl: fakeFetch({
        'https://relay-one.test': hanging,
        'https://relay-two.test': jsonResponse(healthPayload()),
      }),
    })
    const health = await pool.probeAll()
    expect(health[0]!.error).toBe('timeout')
    expect(health[0]!.ok).toBe(false)
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('rejects a node with an incompatible protocol version', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({ protocolVersion: 2 })),
        'https://relay-two.test': jsonResponse(healthPayload()),
      }),
    })
    const health = await pool.probeAll()
    expect(health[0]!.error).toBe('protocol_mismatch')
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('rejects a node whose health endpoint is not a relay or not ok', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse({ ok: false }),
        'https://relay-two.test': jsonResponse({ error: 'bad gateway' }, 502),
      }),
    })
    expect(await pool.select()).toBeNull()
  })

  it('keeps a dirty build behind a clean one at equal load', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({ dirty: true })),
        'https://relay-two.test': jsonResponse(healthPayload()),
      }),
    })
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('probes every configured endpoint', async () => {
    const fetchImpl = fakeFetch({
      'https://relay-one.test': jsonResponse(healthPayload()),
      'https://relay-two.test': jsonResponse(healthPayload()),
    })
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl,
    })
    const health = await pool.probeAll()
    expect(health).toHaveLength(2)
    expect(health.every(node => node.ok)).toBe(true)
    expect(health[0]!.buildCommit).toBe('abc')
    expect(health[0]!.sessionCapacity).toBe(30)
    expect(health[0]!.connectionCapacity).toBe(5_000)
    expect(health[0]!.connections).toBe(0)
  })

  it('measures node load against node-wide connections, not the per-session viewer cap', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({
          sessions: 2,
          clients: 1_000,
          connections: 1_002,
          sessionCapacity: 30,
          connectionCapacity: 5_000,
        })),
      }),
    })
    const health = (await pool.probeAll())[0]!
    // 2/30 sessions and 1002/5000 connections; the old clients/1000 metric
    // would have reported a fully loaded node.
    expect(health.load).toBeCloseTo(1_002 / 5_000, 5)
    expect(health.load).toBeLessThan(1)
  })

  it('still compares nodes when both hold more viewers than one session can', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({
          sessions: 2,
          clients: 1_500,
          connections: 4_000,
        })),
        'https://relay-two.test': jsonResponse(healthPayload({
          sessions: 2,
          clients: 1_500,
          connections: 1_500,
        })),
      }),
    })
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('keeps session pressure in the score even when connections are equal', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({
          sessions: 20,
          connections: 100,
        })),
        'https://relay-two.test': jsonResponse(healthPayload({
          sessions: 2,
          connections: 100,
        })),
      }),
    })
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('reports a high load when connections approach the node capacity', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({
          sessions: 1,
          connections: 4_900,
          connectionCapacity: 5_000,
        })),
      }),
    })
    const health = (await pool.probeAll())[0]!
    expect(health.load).toBeCloseTo(0.98, 5)
  })

  it('keeps the configured order when loads are equal', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(healthPayload({
          sessions: 3,
          connections: 300,
        })),
        'https://relay-two.test': jsonResponse(healthPayload({
          sessions: 3,
          connections: 300,
        })),
      }),
    })
    expect((await pool.select())?.url).toBe(PRIMARY.url)
    expect((await pool.select())?.url).toBe(PRIMARY.url)
    expect((await pool.candidates()).map(node => node.url)).toEqual([PRIMARY.url, SECONDARY.url])
  })

  it('excludes a node whose health omits the connection count instead of assuming zero load', async () => {
    const incomplete = healthPayload({ sessions: 1, connections: 4_000 })
    delete incomplete.connections
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(incomplete),
        'https://relay-two.test': jsonResponse(healthPayload()),
      }),
    })
    const health = await pool.probeAll()
    expect(health[0]!.ok).toBe(false)
    expect(health[0]!.error).toBe('incomplete_health')
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('excludes a node whose health omits the node-wide connection capacity', async () => {
    const payload = healthPayload({ connections: 10 })
    delete (payload.capacity as Record<string, unknown>).connections
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse(payload),
        'https://relay-two.test': jsonResponse(healthPayload()),
      }),
    })
    const health = await pool.probeAll()
    expect(health[0]!.error).toBe('incomplete_health')
    expect((await pool.select())?.url).toBe(SECONDARY.url)
  })

  it('rejects malformed connection stats', async () => {
    const pool = new RelayPool({
      endpoints: [PRIMARY, SECONDARY],
      fetchImpl: fakeFetch({
        'https://relay-one.test': jsonResponse({
          ...healthPayload(),
          connections: -1,
        }),
        'https://relay-two.test': jsonResponse({
          ...healthPayload(),
          connections: '10',
        }),
      }),
    })
    const health = await pool.probeAll()
    expect(health.map(node => node.error)).toEqual(['incomplete_health', 'incomplete_health'])
    expect(await pool.select()).toBeNull()
  })
})
