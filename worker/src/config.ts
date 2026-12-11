export interface TunnelLimits {
  maxActiveTunnels: number
  maxDailyTunnels: number
  maxCreateAttempts: number
  maxDailyRequests: number
  accountTunnelSafetyLimit: number
  createRatePerHour: number
  requestRatePerMinute: number
  cleanupBatch: number
  cleanupMaxAttempts: number
}

export const LIMITS: TunnelLimits = {
  maxActiveTunnels: 100,
  maxDailyTunnels: 200,
  maxCreateAttempts: 3,
  maxDailyRequests: 1_000,
  accountTunnelSafetyLimit: 900,
  createRatePerHour: 10,
  requestRatePerMinute: 60,
  cleanupBatch: 20,
  cleanupMaxAttempts: 5,
}

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const PROVISIONING_STALE_MS = 10 * 60 * 1000
export const API_PREFIX = '/v1'
export const CF_API_BASE = 'https://api.cloudflare.com/client/v4'
export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
