import type { AppDependencies } from '../../worker/src/app'
import type { TunnelLimits } from '../../worker/src/config'
import type { Env } from '../../worker/src/types'
import type { FakeD1 } from './fakeD1'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { MANAGED_TUNNEL_TURNSTILE_ACTION } from '../../types/managedTunnel'
import { LIMITS } from '../../worker/src/config'
import { createFakeD1 } from './fakeD1'

export const TEST_TURNSTILE_SECRET = '1x0000000000000000000000000000000AA'
export const TEST_IP_HASH_SALT = 'unit-test-salt-0123456789abcdefABCDEF'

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
  zoneName: string
  failDnsCreate: number
  failTunnelCreate: number
  failTunnelCreateAfterCreate: number
  failTunnelList: number
  rateLimitTunnelCreate: number
  failDnsDelete: number
  failTunnelDelete: number
  turnstileHostname: string
  turnstileAction: string
  turnstileResponse: Record<string, unknown> | null
  turnstileSecrets: string[]
  turnstileTokens: string[]
  usedTurnstileTokens: Set<string>
}

export function createFakeCloudflare(): FakeCloudflare {
  let tunnelSequence = 0
  let dnsSequence = 0
  const cf: FakeCloudflare = {
    calls: [],
    tunnels: new Map(),
    dns: new Map(),
    totalTunnels: null,
    zoneName: 'tunnel.test',
    failDnsCreate: 0,
    failTunnelCreate: 0,
    failTunnelCreateAfterCreate: 0,
    failTunnelList: 0,
    rateLimitTunnelCreate: 0,
    failDnsDelete: 0,
    failTunnelDelete: 0,
    turnstileHostname: '127.0.0.1',
    turnstileAction: MANAGED_TUNNEL_TURNSTILE_ACTION,
    turnstileResponse: null,
    turnstileSecrets: [],
    turnstileTokens: [],
    usedTurnstileTokens: new Set(),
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

    if (url.origin === 'https://challenges.cloudflare.com' && requestPath === '/turnstile/v0/siteverify') {
      const form = new URLSearchParams(typeof init?.body === 'string'
        ? init.body
        : '')
      const secret = form.get('secret') ?? ''
      const token = form.get('response') ?? ''
      cf.turnstileSecrets.push(secret)
      cf.turnstileTokens.push(token)
      if (cf.turnstileResponse) {
        return new Response(JSON.stringify(cf.turnstileResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (!token) {
        return new Response(JSON.stringify({
          'success': false,
          'error-codes': ['missing-input-response'],
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (cf.usedTurnstileTokens.has(token)) {
        return new Response(JSON.stringify({
          'success': false,
          'error-codes': ['timeout-or-duplicate'],
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      cf.usedTurnstileTokens.add(token)
      const payload = secret === TEST_TURNSTILE_SECRET
        ? { 'success': true, 'hostname': 'example.com', 'error-codes': [] }
        : {
            'success': true,
            'hostname': cf.turnstileHostname,
            'action': cf.turnstileAction,
            'error-codes': [],
          }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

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

    if (requestPath === '/client/v4/zones/zone' && method === 'GET') {
      return envelope({ id: 'zone', name: cf.zoneName })
    }
    if (requestPath === '/client/v4/zones' && method === 'GET') {
      const name = url.searchParams.get('name')
      return envelope(name === cf.zoneName
        ? [
            { id: 'zone', name: cf.zoneName },
          ]
        : [])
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

    if (requestPath === '/client/v4/zones/zone/dns_records' && method === 'GET') {
      return envelope([
        ...cf.dns.values(),
      ])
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

    const tunnelDetailMatch = /^\/client\/v4\/accounts\/account\/cfd_tunnel\/([^/]+)$/.exec(requestPath)
    if (tunnelDetailMatch?.[1] && method === 'GET') {
      const tunnel = cf.tunnels.get(tunnelDetailMatch[1])
      return tunnel
        ? envelope({ id: tunnel.id, name: tunnel.name })
        : new Response('{}', { status: 404 })
    }
    if (tunnelDetailMatch?.[1] && method === 'DELETE') {
      if (cf.failTunnelDelete > 0) {
        cf.failTunnelDelete -= 1
        return new Response('{}', { status: 500 })
      }
      if (!cf.tunnels.has(tunnelDetailMatch[1])) {
        return new Response('{}', { status: 404 })
      }
      cf.tunnels.delete(tunnelDetailMatch[1])
      return envelope({ id: tunnelDetailMatch[1] })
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
  nextTurnstileToken: () => string
  close: () => void
}

export function createWorkerHarness(
  overrides: Partial<TunnelLimits> = {},
  envOverrides: Partial<Env> = {},
): WorkerHarness {
  const db = createFakeD1()
  const migrationDir = path.join(process.cwd(), 'worker', 'migrations')
  const migrations = fs.readdirSync(migrationDir)
    .filter(file => file.endsWith('.sql'))
    .sort()
  for (const migration of migrations) {
    db.exec(fs.readFileSync(path.join(migrationDir, migration), 'utf8'))
  }
  let current = Date.UTC(2026, 0, 15, 12, 0, 0)
  let turnstileSequence = 0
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
    IP_HASH_SALT: TEST_IP_HASH_SALT,
    TURNSTILE_SECRET: TEST_TURNSTILE_SECRET,
    TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
    ...envOverrides,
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
    nextTurnstileToken: () => {
      turnstileSequence += 1
      return `turnstile-token-${turnstileSequence}`
    },
    close: () => db.close(),
  }
}
