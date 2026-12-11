import { TURNSTILE_VERIFY_URL } from './config'

export interface TurnstileOptions {
  secret: string
  fetchImpl?: typeof fetch
}

export async function verifyTurnstile(token: string | undefined, remoteIp: string, options: TurnstileOptions): Promise<boolean> {
  if (!token || token.length > 2_048) {
    return false
  }
  const body = new URLSearchParams({
    secret: options.secret,
    response: token,
    remoteip: remoteIp,
  })
  try {
    const response = await (options.fetchImpl ?? fetch)(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    if (!response.ok) {
      return false
    }
    const payload = await response.json() as { success?: unknown }
    return payload.success === true
  }
  catch {
    return false
  }
}
