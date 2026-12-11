export type TunnelMode = 'quick' | 'managed'

export const TUNNEL_MODES: readonly TunnelMode[] = ['quick', 'managed']

export const VIEWER_COUNT_NOTICE = 120
export const VIEWER_COUNT_RECOMMEND = 150
export const VIEWER_COUNT_WARNING = 180

export const MANAGED_TUNNEL_API_PREFIX = '/v1'

export const MANAGED_TUNNEL_TURNSTILE_ACTION = 'managed_tunnel'

export const TURNSTILE_TEST_SITE_KEY = '1x00000000000000000000AA'

export const TURNSTILE_REQUEST_ID_PATTERN = /^[a-f0-9]{32}$/

export function isValidTurnstileToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2_048
}

export interface TurnstileTokenProvider {
  acquireToken: () => Promise<string>
}

export interface ManagedTunnelSession {
  id: string
  hostname: string
  expiresAt: number
}

export interface ManagedTunnelSessionCreated extends ManagedTunnelSession {
  token: string
  secret: string
}

export interface ManagedTunnelApiErrorBody {
  ok: false
  error: {
    code: string
    message: string
  }
}

export function isTunnelMode(value: unknown): value is TunnelMode {
  return value === 'quick' || value === 'managed'
}

export function viewerCountNotice(count: number): 'none' | 'notice' | 'recommend' | 'warning' {
  if (!Number.isFinite(count) || count < VIEWER_COUNT_NOTICE) {
    return 'none'
  }
  if (count >= VIEWER_COUNT_WARNING) {
    return 'warning'
  }
  if (count >= VIEWER_COUNT_RECOMMEND) {
    return 'recommend'
  }
  return 'notice'
}
