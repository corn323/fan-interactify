import { Buffer } from 'node:buffer'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const TOKEN_BYTES = 32

export class SessionToken {
  private token: string | null = null

  rotate(): string {
    this.token = randomBytes(TOKEN_BYTES).toString('base64url')
    return this.token
  }

  current(): string | null {
    return this.token
  }

  adopt(token: string): void {
    this.token = token.length > 0
      ? token
      : null
  }

  invalidate(): void {
    this.token = null
  }

  isValid(candidate: unknown): boolean {
    if (!this.token || typeof candidate !== 'string' || candidate.length === 0) {
      return false
    }
    const expected = Buffer.from(this.token, 'utf8')
    const received = Buffer.from(candidate, 'utf8')
    if (expected.length !== received.length) {
      return false
    }
    return timingSafeEqual(expected, received)
  }
}
