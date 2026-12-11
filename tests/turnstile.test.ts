import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { TunnelStateUpdate } from '../electron/services/tunnel'
import type { TurnstileWindowOpenOptions } from '../electron/services/turnstile'
import type { ManagedTunnelSessionCreated } from '../types/managedTunnel'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createManagedTunnelClient, ManagedTunnelApiError, ManagedTunnelManager } from '../electron/services/managedTunnel'
import { createTurnstileTokenProvider, resolveTurnstileSiteKey } from '../electron/services/turnstile'
import { TURNSTILE_TEST_SITE_KEY } from '../types/managedTunnel'

const SITE_KEY = '0x4AAAAAAA_test_sitekey'

describe('turnstile site key', () => {
  it('uses the official test key only where test keys are allowed', () => {
    expect(resolveTurnstileSiteKey({}, true)).toBe(TURNSTILE_TEST_SITE_KEY)
    expect(resolveTurnstileSiteKey({}, false)).toBeNull()
    expect(resolveTurnstileSiteKey({ FAN_INTERACTIFY_TURNSTILE_SITE_KEY: TURNSTILE_TEST_SITE_KEY }, false)).toBeNull()
    expect(resolveTurnstileSiteKey({ FAN_INTERACTIFY_TURNSTILE_SITE_KEY: SITE_KEY }, false)).toBe(SITE_KEY)
    expect(resolveTurnstileSiteKey({ FAN_INTERACTIFY_TURNSTILE_SITE_KEY: 'bad key!' }, true)).toBeNull()
  })
})

describe('turnstile token provider', () => {
  it('resolves the token from the verification window and closes it', async () => {
    const close = vi.fn()
    const host = {
      open: vi.fn((options: TurnstileWindowOpenOptions) => {
        expect(options.url).toContain(`/turnstile?request=${'a'.repeat(32)}`)
        expect(options.url).toContain(encodeURIComponent(SITE_KEY))
        queueMicrotask(() => options.onToken(options.requestId, 'turnstile-token'))
        return { close }
      }),
    }
    const provider = createTurnstileTokenProvider({
      siteKey: SITE_KEY,
      localUrl: 'http://127.0.0.1:3002/',
      host,
      requestId: () => 'a'.repeat(32),
    })

    await expect(provider.acquireToken()).resolves.toBe('turnstile-token')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('rejects when the verification window is closed', async () => {
    const host = {
      open: vi.fn((options: TurnstileWindowOpenOptions) => {
        queueMicrotask(() => options.onClosed())
        return {
          close: vi.fn(),
        }
      }),
    }
    const provider = createTurnstileTokenProvider({
      siteKey: SITE_KEY,
      localUrl: 'http://127.0.0.1:3002',
      host,
    })

    await expect(provider.acquireToken()).rejects.toThrow('人機驗證視窗已關閉')
  })

  it('rejects when the verification times out', async () => {
    const host = {
      open: vi.fn(() => ({
        close: vi.fn(),
      })),
    }
    const provider = createTurnstileTokenProvider({
      siteKey: SITE_KEY,
      localUrl: 'http://127.0.0.1:3002',
      host,
      timeoutMs: 10,
    })

    await expect(provider.acquireToken()).rejects.toThrow('人機驗證逾時')
  })
})

class FakeChild extends EventEmitter {
  pid: number | undefined = undefined
  exitCode: number | null = null
  stdout = new PassThrough()
  stderr = new PassThrough()
}

function session(): ManagedTunnelSessionCreated {
  return {
    id: 'session-1',
    hostname: 'fi-test.tunnel.test',
    token: 't'.repeat(32),
    secret: 's'.repeat(43),
    expiresAt: Date.now() + 60_000,
  }
}

function healthFetch(): typeof fetch {
  return (async () => new Response(JSON.stringify({ ok: true, service: 'fan-interactify' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
}

describe('managed tunnel turnstile handoff', () => {
  it('sends the token to the worker client without putting it in the process arguments', async () => {
    const child = new FakeChild()
    const states: TunnelStateUpdate[] = []
    const received: Array<{ turnstileToken?: string } | undefined> = []
    const spawn = vi.fn((_command: string, args: string[], _options: SpawnOptions) => {
      expect(args.join(' ')).not.toContain('turnstile-token')
      return child as unknown as ChildProcess
    })
    const manager = new ManagedTunnelManager({
      binaryPath: process.execPath,
      client: {
        createSession: async (options) => {
          received.push(options)
          return session()
        },
        deleteSession: async () => {},
      },
      turnstile: {
        acquireToken: async () => 'turnstile-token',
      },
      onState: update => states.push(update),
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
      },
      spawnProcess: spawn as never,
      killProcess: async () => {},
      fetchImpl: healthFetch(),
      verifyTimeoutMs: 100,
    })

    const starting = manager.start(3001)
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
    await starting
    child.stderr.write('INF Registered tunnel connection\n')
    await vi.waitFor(() => expect(states.at(-1)?.status).toBe('online'))

    expect(received).toEqual([
      { turnstileToken: 'turnstile-token' },
    ])
    await manager.stop()
  })

  it('requests a fresh token once when the worker reports an expired token', async () => {
    const child = new FakeChild()
    const acquireToken = vi.fn()
      .mockResolvedValueOnce('first-token')
      .mockResolvedValueOnce('second-token')
    const createSession = vi.fn()
      .mockRejectedValueOnce(new ManagedTunnelApiError('turnstile_expired', '人機驗證已過期，請重新嘗試。'))
      .mockResolvedValueOnce(session())
    const manager = new ManagedTunnelManager({
      binaryPath: process.execPath,
      client: {
        createSession,
        deleteSession: async () => {},
      },
      turnstile: { acquireToken },
      onState: () => {},
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
      },
      spawnProcess: vi.fn(() => child as unknown as ChildProcess) as never,
      killProcess: async () => {},
      fetchImpl: healthFetch(),
      verifyTimeoutMs: 100,
    })

    await manager.start(3001)

    expect(acquireToken).toHaveBeenCalledTimes(2)
    expect(createSession).toHaveBeenNthCalledWith(1, { turnstileToken: 'first-token' })
    expect(createSession).toHaveBeenNthCalledWith(2, { turnstileToken: 'second-token' })
    await manager.stop()
  })
})

describe('managed tunnel client', () => {
  it('passes the turnstile token in the request body', async () => {
    let body: string | undefined
    const client = createManagedTunnelClient({
      workerUrl: 'https://worker.example.com',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        body = typeof init?.body === 'string'
          ? init.body
          : undefined
        return new Response(JSON.stringify({
          ok: true,
          session: session(),
        }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })

    await client.createSession({ turnstileToken: 'token-in-body' })
    expect(JSON.parse(body!)).toEqual({ turnstileToken: 'token-in-body' })
  })

  it('does not include the token when none is provided', async () => {
    let body: string | undefined
    const client = createManagedTunnelClient({
      workerUrl: 'https://worker.example.com',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        body = typeof init?.body === 'string'
          ? init.body
          : undefined
        return new Response(JSON.stringify({
          ok: true,
          session: session(),
        }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })

    await client.createSession()
    expect(JSON.parse(body!)).toEqual({})
  })
})
