import type { TurnstileTokenProvider } from '../../types/managedTunnel'
import { randomBytes } from 'node:crypto'
import { TURNSTILE_TEST_SITE_KEY } from '../../types/managedTunnel'

export const TURNSTILE_SITE_KEY_ENV = 'FAN_INTERACTIFY_TURNSTILE_SITE_KEY'
export const TURNSTILE_DEFAULT_SITE_KEY = ''

export function isValidTurnstileSiteKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{10,100}$/.test(value)
}

export function resolveTurnstileSiteKey(
  env: NodeJS.ProcessEnv,
  allowTestKey: boolean,
): string | null {
  const value = (env[TURNSTILE_SITE_KEY_ENV] ?? TURNSTILE_DEFAULT_SITE_KEY).trim()
  if (!value) {
    return allowTestKey
      ? TURNSTILE_TEST_SITE_KEY
      : null
  }
  if (!isValidTurnstileSiteKey(value)) {
    return null
  }
  if (!allowTestKey && value === TURNSTILE_TEST_SITE_KEY) {
    return null
  }
  return value
}

export interface TurnstileWindowHandle {
  close: () => void
}

export interface TurnstileWindowOpenOptions {
  url: string
  requestId: string
  onToken: (requestId: string, token: string) => void
  onClosed: () => void
}

export interface TurnstileWindowHost {
  open: (options: TurnstileWindowOpenOptions) => TurnstileWindowHandle
}

export interface TurnstileProviderOptions {
  siteKey: string
  localUrl: string
  host: TurnstileWindowHost
  timeoutMs?: number
  requestId?: () => string
}

export function createTurnstileTokenProvider(options: TurnstileProviderOptions): TurnstileTokenProvider {
  const nextRequestId = options.requestId ?? (() => randomBytes(16).toString('hex'))

  return {
    acquireToken: () => new Promise<string>((resolve, reject) => {
      const requestId = nextRequestId()
      let settled = false
      let handle: TurnstileWindowHandle | null = null
      let timer: NodeJS.Timeout | null = null

      const finish = (error: Error | null, token?: string): void => {
        if (settled) {
          return
        }
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        handle?.close()
        if (error) {
          reject(error)
        }
        else {
          resolve(token ?? '')
        }
      }

      timer = setTimeout(() => {
        finish(new Error('人機驗證逾時，請重新嘗試。'))
      }, options.timeoutMs ?? 120_000)
      timer.unref?.()

      try {
        handle = options.host.open({
          url: `${options.localUrl.replace(/\/+$/, '')}/turnstile?request=${requestId}&sitekey=${encodeURIComponent(options.siteKey)}`,
          requestId,
          onToken: (incomingRequestId, token) => {
            if (incomingRequestId === requestId) {
              finish(null, token)
            }
          },
          onClosed: () => {
            finish(new Error('人機驗證視窗已關閉，請重新嘗試。'))
          },
        })
      }
      catch {
        finish(new Error('無法開啟人機驗證視窗。'))
      }

      if (settled) {
        handle?.close()
      }
    }),
  }
}
