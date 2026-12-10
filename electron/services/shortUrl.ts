import type { ShortUrlState } from '../../types/shortUrl'
import { IDLE_SHORT_URL } from '../../types/shortUrl'

export const SHORTENER_ORIGIN = 'https://shorten.corn323.com'
export const SHORTENER_CREATE_ENDPOINT = `${SHORTENER_ORIGIN}/api/create`
export const SHORTENER_TIMEOUT_MS = 8_000

export interface CreatedShortUrl {
  id: string
  shortUrl: string
}

export type ShortUrlErrorCode
  = | 'invalid_target'
    | 'invalid_response'
    | 'invalid_url'
    | 'not_deployed'
    | 'rate_limited'
    | 'server_error'
    | 'timeout'
    | 'network'
    | 'unknown'

const ERROR_MESSAGES: Record<ShortUrlErrorCode, string> = {
  invalid_target: '目前沒有可建立的公開網址，請先啟動服務。',
  invalid_response: '短網址服務回傳的資料格式不正確，請稍後再試。',
  invalid_url: '短網址服務無法接受目前的網址，請重新嘗試。',
  not_deployed: '短網址服務尚未就緒，仍可先使用原始網址分享。',
  rate_limited: '短網址服務忙碌中，請稍後再試一次。',
  server_error: '短網址服務暫時發生錯誤，仍可先使用原始網址分享。',
  timeout: '短網址服務回應逾時，請檢查網路後再試。',
  network: '無法連線到短網址服務，請檢查網路後再試。',
  unknown: '短網址建立失敗，仍可先使用原始網址分享。',
}

export class ShortUrlError extends Error {
  readonly code: ShortUrlErrorCode

  constructor(code: ShortUrlErrorCode, message = ERROR_MESSAGES[code]) {
    super(message)
    this.name = 'ShortUrlError'
    this.code = code
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface CreateShortUrlOptions {
  fetchImpl?: FetchLike
  timeoutMs?: number
}

export function isShareableTarget(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096) {
    return false
  }
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.username === '' && url.password === ''
  }
  catch {
    return false
  }
}

export function isShortenerUrl(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  try {
    const url = new URL(value)
    if (url.origin !== SHORTENER_ORIGIN || url.search !== '' || url.hash !== '') {
      return false
    }
    return /^\/[\w-]+$/.test(url.pathname)
  }
  catch {
    return false
  }
}

function parsePayload(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  }
  catch {
    return null
  }
}

function errorCodeForStatus(status: number): ShortUrlErrorCode {
  if (status === 400) {
    return 'invalid_url'
  }
  if (status === 404) {
    return 'not_deployed'
  }
  if (status === 429) {
    return 'rate_limited'
  }
  if (status >= 500) {
    return 'server_error'
  }
  return 'unknown'
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message.includes('aborted'))
}

export async function createShortUrl(
  target: string,
  options: CreateShortUrlOptions = {},
): Promise<CreatedShortUrl> {
  if (!isShareableTarget(target)) {
    throw new ShortUrlError('invalid_target')
  }

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? SHORTENER_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let response: Response
  try {
    response = await fetchImpl(SHORTENER_CREATE_ENDPOINT, {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url: target }),
      signal: controller.signal,
    })
  }
  catch (error) {
    if (isAbortError(error)) {
      throw new ShortUrlError('timeout')
    }
    throw new ShortUrlError('network')
  }
  finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => '')
  const payload = parsePayload(text)

  if (!response.ok) {
    if (payload?.ok === false && payload.error === 'invalid_url') {
      throw new ShortUrlError('invalid_url')
    }
    throw new ShortUrlError(errorCodeForStatus(response.status))
  }

  if (!payload || payload.ok !== true) {
    throw new ShortUrlError('invalid_response')
  }
  if (typeof payload.id !== 'string' || payload.id.length === 0 || payload.id.length > 64) {
    throw new ShortUrlError('invalid_response')
  }
  if (!isShortenerUrl(payload.shortUrl)) {
    throw new ShortUrlError('invalid_response')
  }

  return {
    id: payload.id,
    shortUrl: payload.shortUrl,
  }
}

export interface ShortUrlManagerOptions {
  create?: (target: string) => Promise<CreatedShortUrl>
  logger?: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
  }
}

export class ShortUrlManager {
  private state: ShortUrlState = { ...IDLE_SHORT_URL }
  private epoch = 0
  private pendingTarget: string | null = null
  private pending: Promise<ShortUrlState> | null = null

  constructor(private readonly options: ShortUrlManagerOptions = {}) {}

  getState(): ShortUrlState {
    return { ...this.state }
  }

  reset(): void {
    this.epoch += 1
    this.pendingTarget = null
    this.pending = null
    this.state = { ...IDLE_SHORT_URL }
  }

  async ensure(target: string | null, options: { force?: boolean } = {}): Promise<ShortUrlState> {
    if (!target) {
      this.reset()
      return this.getState()
    }
    if (!options.force && this.state.status === 'ready' && this.state.target === target && this.state.url) {
      return this.getState()
    }
    if (this.pending && this.pendingTarget === target) {
      return this.pending
    }

    const epoch = this.epoch
    this.state = {
      status: 'generating',
      url: null,
      target,
      error: null,
    }

    const holder: { promise: Promise<ShortUrlState> | null } = { promise: null }
    const promise = (async () => {
      try {
        const created = await this.create(target)
        if (epoch !== this.epoch) {
          return this.getState()
        }
        this.state = {
          status: 'ready',
          url: created.shortUrl,
          target,
          error: null,
        }
        this.options.logger?.info('已建立短網址')
      }
      catch (error) {
        if (epoch !== this.epoch) {
          return this.getState()
        }
        const code = error instanceof ShortUrlError
          ? error.code
          : 'unknown'
        this.state = {
          status: 'error',
          url: null,
          target,
          error: error instanceof ShortUrlError
            ? error.message
            : ERROR_MESSAGES.unknown,
        }
        this.options.logger?.warn('短網址建立失敗', { code })
      }
      finally {
        if (this.pending === holder.promise) {
          this.pending = null
          this.pendingTarget = null
        }
      }
      return this.getState()
    })()

    holder.promise = promise
    this.pending = promise
    this.pendingTarget = target
    return promise
  }

  private create(target: string): Promise<CreatedShortUrl> {
    return this.options.create
      ? this.options.create(target)
      : createShortUrl(target)
  }
}
