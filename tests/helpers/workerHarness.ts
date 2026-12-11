import type { AppDependencies } from '../../worker/src/app'
import type { TunnelLimits } from '../../worker/src/config'
import type { Env } from '../../worker/src/types'
import type { FakeD1 } from './fakeD1'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { LIMITS } from '../../worker/src/config'
import { createFakeD1 } from './fakeD1'

export interface RecordedCall {
  method: string
  path: string
  body: unknown
}

interface FakeTunnel {
  id: string
  name: string
  config: unknown
}

interface FakeDnsRecord {
  id: string
  name: string
  content: string
}

export interface FakeCloudflare {
  fetchImpl: typeof fetch
  calls: RecordedCall[]
  tunnels: Map<string, FakeTunnel>
  dns: Map<string, FakeDnsRecord>
  totalTunnels: number | null
  failDnsCreate: number
  failTunnelCreate: number
  failTunnelCreateAfterCreate: number
  failTunnelList: number
  rateLimitTunnelCreate: number
  failDnsDelete: number
  failTunnelDelete: number
}

export function createFakeCloudflare(): FakeCloudflare {
  let tunnelSequence = 0
  let dnsSequence = 0
  const cf: FakeCloudflare = {
    calls: [],
    tunnels: new Map(),
    dns: new Map(),
    totalTunnels: null,
    failDnsCreate: 0,
    failTunnelCreate: 0,
    failTunnelCreateAfterCreate: 0,
    failTunnelList: 0,
    rateLimitTunnelCreate: 0,
    failDnsDelete: 0,
    failTunnelDelete: 0,
    fetchImpl: async () => new Response('{}', { status: 404 }),
  }

  function envelope(result: unknown, resultInfo?: unknown): Response {
    return new Response(JSON.stringify({
      success: true,
      errors: [],
      messages: [],
      result,
      ...(resultInfo
        ? { result_info: resultInfo }
        : {}),
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  cf.fetchImpl = async (input, init) => {
    const url = new URL(typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const requestPath = url.pathname
    const body = typeof init?.body === 'string'
      ? JSON.parse(init.body) as unknown
      : null
    cf.calls.push({ method, path: requestPath, body })

    if (requestPath === '/client/v4/accounts/account/cfd_tunnel' && method === 'GET') {
      if (cf.failTunnelList > 0) {
        cf.failTunnelList -= 1
        return new Response('{}', { status: 500 })
      }
      return envelope([
        ...cf.tunnels.values(),
      ], { total_count: cf.totalTunnels ?? cf.tunnels.size })
    }
    if (requestPath === '/client/v4/accounts/account/cfd_tunnel' && method === 'POST') {
      if (cf.rateLimitTunnelCreate > 0) {
        cf.rateLimitTunnelCreate -= 1
        return new Response('{}', { status: 429 })
      }
      if (cf.failTunnelCreate > 0) {
        cf.failTunnelCreate -= 1
        return new Response('{}', { status: 500 })
      }
      tunnelSequence += 1
      const id = `tunnel-${tunnelSequence}`
      const name = (body as { name?: string } | null)?.name ?? ''
      cf.tunnels.set(id, { id, name, config: null })
      if (cf.failTunnelCreateAfterCreate > 0) {
        cf.failTunnelCreateAfterCreate -= 1
        return new Response('{}', { status: 500 })
      }
      return envelope({ id, token: `token-${id}` })
    }

    const tokenMatch = /^\/client\/v4\/accounts\/account\/cfd_tunnel\/([^/]+)\/token$/.exec(requestPath)
    if (tokenMatch?.[1] && method === 'GET') {
      return envelope(`token-${tokenMatch[1]}`)
    }

    const configMatch = /^\/client\/v4\/accounts\/account\/cfd_tunnel\/([^/]+)\/configurations$/.exec(requestPath)
    if (configMatch?.[1] && method === 'PUT') {
      const tunnel = cf.tunnels.get(configMatch[1])
      if (tunnel) {
        tunnel.config = body
      }
      return envelope({})
    }

    if (requestPath === '/client/v4/zones/zone/dns_records' && method === 'POST') {
      if (cf.failDnsCreate > 0) {
        cf.failDnsCreate -= 1
        return new Response('{}', { status: 500 })
      }
      dnsSequence += 1
      const id = `dns-${dnsSequence}`
      const record = body as { name?: string, content?: string } | null
      cf.dns.set(id, { id, name: record?.name ?? '', content: record?.content ?? '' })
      return envelope({ id })
    }

    const dnsDeleteMatch = /^\/client\/v4\/zones\/zone\/dns_records\/([^/]+)$/.exec(requestPath)
    if (dnsDeleteMatch?.[1] && method === 'DELETE') {
      if (cf.failDnsDelete > 0) {
        cf.failDnsDelete -= 1
        return new Response('{}', { status: 500 })
      }
      if (!cf.dns.has(dnsDeleteMatch[1])) {
        return new Response('{}', { status: 404 })
      }
      cf.dns.delete(dnsDeleteMatch[1])
      return envelope({ id: dnsDeleteMatch[1] })
    }

    const tunnelDeleteMatch = /^\/client\/v4\/accounts\/account\/cfd_tunnel\/([^/]+)$/.exec(requestPath)
    if (tunnelDeleteMatch?.[1] && method === 'DELETE') {
      if (cf.failTunnelDelete > 0) {
        cf.failTunnelDelete -= 1
        return new Response('{}', { status: 500 })
      }
      if (!cf.tunnels.has(tunnelDeleteMatch[1])) {
        return new Response('{}', { status: 404 })
      }
      cf.tunnels.delete(tunnelDeleteMatch[1])
      return envelope({ id: tunnelDeleteMatch[1] })
    }

    return new Response('{}', { status: 404 })
  }

  return cf
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export interface WorkerHarness {
  env: Env
  deps: AppDependencies
  limits: TunnelLimits
  cf: FakeCloudflare
  db: FakeD1
  now: () => number
  setNow: (value: number) => void
  close: () => void
}

export function createWorkerHarness(overrides: Partial<TunnelLimits> = {}): WorkerHarness {
  const db = createFakeD1()
  const migration = fs.readFileSync(
    path.join(process.cwd(), 'worker', 'migrations', '0001_init.sql'),
    'utf8',
  )
  db.exec(migration)
  let current = Date.UTC(2026, 0, 15, 12, 0, 0)
  const cf = createFakeCloudflare()
  const limits: TunnelLimits = {
    ...LIMITS,
    ...overrides,
  }
  const env: Env = {
    DB: db,
    CF_API_TOKEN: 'api-token',
    CF_ACCOUNT_ID: 'account',
    TUNNEL_BASE_DOMAIN: 'tunnel.test',
    CF_ZONE_ID: 'zone',
    IP_HASH_SALT: 'test-salt',
  }
  const deps: AppDependencies = {
    fetchImpl: cf.fetchImpl,
    now: () => current,
    sleep: async () => {},
    limits,
    logger: silentLogger,
  }
  return {
    env,
    deps,
    limits,
    cf,
    db,
    now: () => current,
    setNow: (value) => {
      current = value
    },
    close: () => db.close(),
  }
}
