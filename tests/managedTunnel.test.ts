import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { TunnelStateUpdate } from '../electron/services/tunnel'
import type { ManagedTunnelSessionCreated, TurnstileTokenProvider } from '../types/managedTunnel'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  buildManagedCloudflaredArgs,
  buildManagedTunnelEnv,
  createManagedTunnelClient,
  ManagedTunnelApiError,
  ManagedTunnelManager,
  resolveManagedTunnelWorkerUrl,
} from '../electron/services/managedTunnel'

class FakeChild extends EventEmitter {
  pid: number | undefined = undefined
  exitCode: number | null = null
  stdout = new PassThrough()
  stderr = new PassThrough()
}

function session(overrides: Partial<ManagedTunnelSessionCreated> = {}): ManagedTunnelSessionCreated {
  return {
    id: 'session-1',
    hostname: 'fi-test.tunnel.test',
    token: 'tunnel-token-value',
    secret: 'session-secret-value-1234567890',
    expiresAt: Date.now() + 60_000,
    ...overrides,
  }
}

function healthFetch(ok = true): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url
    if (url.endsWith('/health') && ok) {
      return new Response(JSON.stringify({ ok: true, service: 'fan-interactify' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch
}

interface ManagerHarness {
  manager: ManagedTunnelManager
  child: FakeChild
  spawn: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  createSession: ReturnType<typeof vi.fn>
  deleteSession: ReturnType<typeof vi.fn>
  states: TunnelStateUpdate[]
  logs: string[]
}

function createManager(options: {
  fetchImpl?: typeof fetch
  createImpl?: () => Promise<ManagedTunnelSessionCreated>
  deleteImpl?: (id: string, secret: string) => Promise<void>
  turnstile?: TurnstileTokenProvider
} = {}): ManagerHarness {
  const child = new FakeChild()
  const states: TunnelStateUpdate[] = []
  const logs: string[] = []
  const spawn = vi.fn((_command: string, _args: string[], spawnOptions: SpawnOptions) => {
    expect(spawnOptions.env?.TUNNEL_TOKEN).toBe('tunnel-token-value')
    return child as unknown as ChildProcess
  })
  const kill = vi.fn(async () => {})
  const createSession = vi.fn(options.createImpl ?? (async () => session()))
  const deleteSession = vi.fn(options.deleteImpl ?? (async () => {}))
  const logger = {
    info: (message: string, extra?: unknown) => logs.push(`${message} ${JSON.stringify(extra ?? '')}`),
    warn: (message: string, extra?: unknown) => logs.push(`${message} ${JSON.stringify(extra ?? '')}`),
    error: (message: string, extra?: unknown) => logs.push(`${message} ${JSON.stringify(extra ?? '')}`),
  }
  const manager = new ManagedTunnelManager({
    binaryPath: process.execPath,
    client: { createSession, deleteSession },
    turnstile: options.turnstile,
    onState: update => states.push(update),
    logger,
    spawnProcess: spawn as never,
    killProcess: kill,
    fetchImpl: options.fetchImpl ?? healthFetch(),
    verifyTimeoutMs: 1_000,
  })
  return {
    manager,
    child,
    spawn,
    kill,
    createSession,
    deleteSession,
    states,
    logs,
  }
}

describe('managed tunnel process', () => {
  it('never places the tunnel token in the command line', () => {
    const args = buildManagedCloudflaredArgs()
    expect(args).toEqual(['tunnel', '--no-autoupdate', 'run'])
    expect(args.join(' ')).not.toContain('tunnel-token-value')
    expect(buildManagedTunnelEnv({ PATH: 'x' }, 'tunnel-token-value')).toMatchObject({
      PATH: 'x',
      TUNNEL_TOKEN: 'tunnel-token-value',
    })
  })

  it('accepts only https worker URLs, with loopback http for development', () => {
    expect(resolveManagedTunnelWorkerUrl({ FAN_INTERACTIFY_MANAGED_TUNNEL_URL: 'https://worker.example.com/' }))
      .toBe('https://worker.example.com')
    expect(resolveManagedTunnelWorkerUrl({ FAN_INTERACTIFY_MANAGED_TUNNEL_URL: 'http://127.0.0.1:8787' }))
      .toBe('http://127.0.0.1:8787')
    expect(resolveManagedTunnelWorkerUrl({ FAN_INTERACTIFY_MANAGED_TUNNEL_URL: 'http://worker.example.com' }))
      .toBeNull()
    expect(resolveManagedTunnelWorkerUrl({})).toBeNull()
  })

  it('surfaces the worker quota reason without leaking server details', async () => {
    const client = createManagedTunnelClient({
      workerUrl: 'https://worker.example.com',
      fetchImpl: (async () => new Response(JSON.stringify({
        ok: false,
        error: { code: 'account_capacity', message: 'internal detail' },
      }), { status: 503 })) as typeof fetch,
    })

    await expect(client.createSession()).rejects.toThrow('Cloudflare 帳號的 Tunnel 數量已接近安全上限')
  })

  it('starts cloudflared, verifies the public hostname and then reports online', async () => {
    const h = createManager()
    const starting = h.manager.start(3001)
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1))
    await starting

    h.child.stderr.write('INF Registered tunnel connection connIndex=0\n')

    await vi.waitFor(() => expect(h.states.at(-1)?.status).toBe('online'))
    expect(h.states.at(-1)?.publicUrl).toBe('https://fi-test.tunnel.test')
    expect(h.logs.join('\n')).not.toContain('tunnel-token-value')
    expect(h.logs.join('\n')).not.toContain('session-secret-value')

    await h.manager.stop()
    expect(h.kill).toHaveBeenCalledTimes(1)
    expect(h.deleteSession).toHaveBeenCalledWith('session-1', 'session-secret-value-1234567890')
  })

  it('reports an error and does not spawn cloudflared when session creation fails', async () => {
    const h = createManager({
      createImpl: async () => {
        throw new ManagedTunnelApiError('network', '無法連線到管理服務，請檢查網路後再試。')
      },
    })
    await h.manager.start(3001)

    expect(h.spawn).not.toHaveBeenCalled()
    expect(h.states.at(-1)).toMatchObject({
      status: 'error',
      error: '無法連線到管理服務，請檢查網路後再試。',
    })
  })

  it('still stops cleanly when remote deletion fails and never logs secrets', async () => {
    const h = createManager({
      deleteImpl: async () => {
        throw new ManagedTunnelApiError('service_unavailable', '管理服務暫時無法使用。')
      },
    })
    const starting = h.manager.start(3001)
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1))
    await starting
    h.child.stderr.write('INF Registered tunnel connection\n')
    await vi.waitFor(() => expect(h.states.at(-1)?.status).toBe('online'))

    await h.manager.stop()

    expect(h.deleteSession).toHaveBeenCalledTimes(2)
    expect(h.states.at(-1)?.status).toBe('disabled')
    expect(h.logs.join('\n')).not.toContain('tunnel-token-value')
    expect(h.logs.join('\n')).not.toContain('session-secret-value')
  })
})
