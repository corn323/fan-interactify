const encoder = new TextEncoder()

export const MIN_IP_HASH_SALT_LENGTH = 32

export function isValidIpHashSalt(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < MIN_IP_HASH_SALT_LENGTH || value.trim() !== value) {
    return false
  }
  return new Set(value).size >= 8
}

function toHex(bytes: Uint8Array): string {
  let value = ''
  for (const byte of bytes) {
    value += byte.toString(16).padStart(2, '0')
  }
  return value
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toHex(bytes)
}

export function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return toHex(new Uint8Array(digest))
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false
  }
  let mismatch = 0
  for (let index = 0; index < a.length; index += 1) {
    mismatch |= a.charCodeAt(index) ^ b.charCodeAt(index)
  }
  return mismatch === 0
}

export async function hashIp(ip: string, salt: string): Promise<string> {
  return sha256Hex(`${salt}:${ip}`)
}

export function dayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}
