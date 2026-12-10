import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function tokenMatches(expectedHash: string, presented: string | null): boolean {
  if (!presented) {
    return false
  }
  const received = Buffer.from(hashToken(presented), 'hex')
  const expected = Buffer.from(expectedHash, 'hex')
  if (received.length !== expected.length) {
    return false
  }
  return timingSafeEqual(received, expected)
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) {
    return false
  }
  return timingSafeEqual(left, right)
}

export function clientId(): string {
  return randomBytes(12).toString('hex')
}
