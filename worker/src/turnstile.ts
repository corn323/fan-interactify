import { TURNSTILE_VERIFY_URL } from './config'

const TEST_SECRETS = new Set([
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
])

export type TurnstileFailure
  = | 'action_mismatch'
    | 'hostname_mismatch'
    | 'invalid'
    | 'token_expired'
    | 'unavailable'

export interface TurnstileResult {
  ok: boolean
  failure: TurnstileFailure | null
}

export interface TurnstileOptions {
  secret: string
  expectedHostname: string
  expectedAction: string
  fetchImpl?: typeof fetch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function verifyTurnstile(
  token: string | undefined,
  remoteIp: string,
  options: TurnstileOptions,
): Promise<TurnstileResult> {
  if (!token || token.length > 2_048) {
    return { ok: false, failure: 'invalid' }
  }
  const body = new URLSearchParams({
    secret: options.secret,
    response: token,
    remoteip: remoteIp,
  })
  let payload: unknown
  try {
    const response = await (options.fetchImpl ?? fetch)(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    if (!response.ok) {
      return { ok: false, failure: 'unavailable' }
    }
    payload = await response.json()
  }
  catch {
    return { ok: false, failure: 'unavailable' }
  }
  if (!isRecord(payload) || payload.success !== true) {
    const codes = isRecord(payload) && Array.isArray(payload['error-codes'])
      ? payload['error-codes']
      : []
    if (codes.includes('timeout-or-duplicate')) {
      return { ok: false, failure: 'token_expired' }
    }
    return { ok: false, failure: 'invalid' }
  }

  // Official Turnstile test keys do not return hostname or action.
  if (TEST_SECRETS.has(options.secret)) {
    return { ok: true, failure: null }
  }
  if (payload.hostname !== options.expectedHostname) {
    return { ok: false, failure: 'hostname_mismatch' }
  }
  if (payload.action !== options.expectedAction) {
    return { ok: false, failure: 'action_mismatch' }
  }
  return { ok: true, failure: null }
}
