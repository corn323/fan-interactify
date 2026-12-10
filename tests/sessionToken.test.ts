import { describe, expect, it } from 'vitest'
import { SessionToken } from '../electron/services/sessionToken'

describe('sessionToken', () => {
  it('rejects connections before a token is created', () => {
    const token = new SessionToken()
    expect(token.current()).toBeNull()
    expect(token.isValid('anything')).toBe(false)
  })

  it('rotates tokens and validates only the current one', () => {
    const session = new SessionToken()
    const first = session.rotate()
    expect(first.length).toBeGreaterThanOrEqual(32)
    expect(session.isValid(first)).toBe(true)

    const second = session.rotate()
    expect(second).not.toBe(first)
    expect(session.isValid(first)).toBe(false)
    expect(session.isValid(second)).toBe(true)
  })

  it('invalidates tokens when the service stops', () => {
    const session = new SessionToken()
    const value = session.rotate()
    session.invalidate()
    expect(session.current()).toBeNull()
    expect(session.isValid(value)).toBe(false)
  })

  it('rejects malformed candidates', () => {
    const session = new SessionToken()
    session.rotate()
    expect(session.isValid(null)).toBe(false)
    expect(session.isValid(123)).toBe(false)
    expect(session.isValid('short')).toBe(false)
  })
})
