import { describe, expect, it, vi } from 'vitest'
import {
  createShortUrl,
  isShareableTarget,
  isShortenerUrl,
  ShortUrlError,
  ShortUrlManager,
} from '../electron/services/shortUrl'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const TARGET = 'https://example.trycloudflare.com/?t=session-token'
const SHORT = 'https://shorten.corn323.com/Abc12345'

describe('createShortUrl', () => {
  it('posts the complete join URL and validates the response', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      ok: true,
      id: 'Abc12345',
      shortUrl: SHORT,
    }))

    const result = await createShortUrl(TARGET, { fetchImpl })

    expect(result).toEqual({ id: 'Abc12345', shortUrl: SHORT })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [endpoint, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(endpoint).toBe('https://shorten.corn323.com/api/create')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ url: TARGET })
  })

  it('rejects non-https targets without calling the API', async () => {
    const fetchImpl = vi.fn()
    await expect(createShortUrl('http://example.com', { fetchImpl })).rejects.toMatchObject({
      code: 'invalid_target',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects responses whose short URL is not on the shortener origin', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      ok: true,
      id: 'Abc12345',
      shortUrl: 'https://evil.example/Abc12345',
    }))

    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('rejects malformed JSON responses', async () => {
    const fetchImpl = vi.fn(async () => new Response('not json', { status: 200 }))
    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('maps HTTP 400 to invalid_url', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false, error: 'invalid_url' }, 400))
    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'invalid_url',
    })
  })

  it('maps HTTP 404 to not_deployed', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false, error: 'not_found' }, 404))
    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'not_deployed',
    })
  })

  it('maps HTTP 429 to rate_limited', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false, error: 'rate_limited' }, 429))
    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'rate_limited',
    })
  })

  it('maps HTTP 500 to server_error', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false }, 500))
    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'server_error',
    })
  })

  it('maps network failures to network', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(createShortUrl(TARGET, { fetchImpl })).rejects.toMatchObject({
      code: 'network',
    })
  })

  it('aborts slow requests', async () => {
    const fetchImpl = vi.fn((_input: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    })

    await expect(createShortUrl(TARGET, { fetchImpl, timeoutMs: 10 })).rejects.toMatchObject({
      code: 'timeout',
    })
  })
})

describe('short URL validation helpers', () => {
  it('accepts only https targets', () => {
    expect(isShareableTarget(TARGET)).toBe(true)
    expect(isShareableTarget('http://example.com')).toBe(false)
    expect(isShareableTarget('javascript:alert(1)')).toBe(false)
  })

  it('accepts only shortener URLs', () => {
    expect(isShortenerUrl(SHORT)).toBe(true)
    expect(isShortenerUrl('https://shorten.corn323.com/')).toBe(false)
    expect(isShortenerUrl('https://shorten.corn323.com.evil.test/A1')).toBe(false)
    expect(isShortenerUrl('https://evil.test/Abc12345')).toBe(false)
  })
})

describe('shortUrlManager', () => {
  it('reuses a short URL for the same target', async () => {
    const create = vi.fn(async () => ({ id: 'Abc12345', shortUrl: SHORT }))
    const manager = new ShortUrlManager({ create })

    const first = await manager.ensure(TARGET)
    const second = await manager.ensure(TARGET)

    expect(first).toEqual(second)
    expect(create).toHaveBeenCalledTimes(1)
    expect(manager.getState()).toMatchObject({
      status: 'ready',
      url: SHORT,
      target: TARGET,
      error: null,
    })
  })

  it('regenerates a short URL when forced', async () => {
    const create = vi.fn(async () => ({ id: 'Abc12345', shortUrl: SHORT }))
    const manager = new ShortUrlManager({ create })

    await manager.ensure(TARGET)
    await manager.ensure(TARGET, { force: true })

    expect(create).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent requests for the same target', async () => {
    let resolveCreate: ((value: { id: string, shortUrl: string }) => void) | undefined
    const create = vi.fn(() => new Promise<{ id: string, shortUrl: string }>((resolve) => {
      resolveCreate = resolve
    }))
    const manager = new ShortUrlManager({ create })

    const a = manager.ensure(TARGET)
    const b = manager.ensure(TARGET)
    resolveCreate?.({ id: 'Abc12345', shortUrl: SHORT })

    const [first, second] = await Promise.all([a, b])
    expect(first).toEqual(second)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('creates a new short URL when the tunnel URL changes', async () => {
    const otherTarget = 'https://other.trycloudflare.com/?t=session-token'
    const create = vi.fn(async (target: string) => ({
      id: target === TARGET
        ? 'Abc12345'
        : 'Def67890',
      shortUrl: target === TARGET
        ? SHORT
        : 'https://shorten.corn323.com/Def67890',
    }))
    const manager = new ShortUrlManager({ create })

    await manager.ensure(TARGET)
    const next = await manager.ensure(otherTarget)

    expect(create).toHaveBeenCalledTimes(2)
    expect(next.target).toBe(otherTarget)
    expect(next.url).toBe('https://shorten.corn323.com/Def67890')
  })

  it('invalidates the short URL when the session token or service changes', async () => {
    const create = vi.fn(async () => ({ id: 'Abc12345', shortUrl: SHORT }))
    const manager = new ShortUrlManager({ create })

    await manager.ensure(TARGET)
    manager.reset()
    expect(manager.getState()).toMatchObject({ status: 'idle', url: null, target: null })

    await manager.ensure(TARGET)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('ignores a late result after the service stops', async () => {
    let resolveCreate: ((value: { id: string, shortUrl: string }) => void) | undefined
    const manager = new ShortUrlManager({
      create: () => new Promise((resolve) => {
        resolveCreate = resolve
      }),
    })

    const pending = manager.ensure(TARGET)
    manager.reset()
    resolveCreate?.({ id: 'Abc12345', shortUrl: SHORT })

    await pending
    expect(manager.getState()).toEqual({
      status: 'idle',
      url: null,
      target: null,
      error: null,
    })
  })

  it('surfaces friendly errors and permits retries', async () => {
    const create = vi.fn()
      .mockRejectedValueOnce(new ShortUrlError('not_deployed'))
      .mockResolvedValueOnce({ id: 'Abc12345', shortUrl: SHORT })
    const manager = new ShortUrlManager({ create })

    const failed = await manager.ensure(TARGET)
    expect(failed.status).toBe('error')
    expect(failed.error).toContain('短網址服務尚未就緒')

    const retried = await manager.ensure(TARGET)
    expect(retried.status).toBe('ready')
    expect(retried.url).toBe(SHORT)
  })
})
