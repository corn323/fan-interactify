import { describe, expect, it } from 'vitest'
import { RateLimiter } from '../server/relay/rateLimiter'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

describe('rate limiter', () => {
  it('keeps the quota for the whole configured window', () => {
    let now = 0
    const limiter = new RateLimiter(2, HOUR, {
      now: () => now,
    })
    expect(limiter.consume('ip')).toBe(true)
    expect(limiter.consume('ip')).toBe(true)
    expect(limiter.consume('ip')).toBe(false)

    now = 5 * MINUTE
    limiter.sweep()
    expect(limiter.consume('ip')).toBe(false)

    now = HOUR
    limiter.sweep()
    expect(limiter.consume('ip')).toBe(true)
    expect(limiter.consume('ip')).toBe(true)
    expect(limiter.consume('ip')).toBe(false)
  })

  it('does not clear a bucket before its window ends', () => {
    let now = 0
    const limiter = new RateLimiter(1, HOUR, {
      now: () => now,
    })
    limiter.consume('ip')
    now = 5 * MINUTE
    expect(limiter.sweep()).toBe(0)
    expect(limiter.size).toBe(1)
    expect(limiter.consume('ip')).toBe(false)
  })

  it('removes a bucket once its window has ended', () => {
    let now = 0
    const limiter = new RateLimiter(1, HOUR, {
      now: () => now,
    })
    limiter.consume('ip')
    now = HOUR
    expect(limiter.sweep()).toBe(1)
    expect(limiter.size).toBe(0)
    expect(limiter.consume('ip')).toBe(true)
  })

  it('gives each limiter its own window', () => {
    let now = 0
    const hourly = new RateLimiter(1, HOUR, {
      now: () => now,
    })
    const perSecond = new RateLimiter(1, 1_000, {
      now: () => now,
    })
    expect(hourly.consume('key')).toBe(true)
    expect(perSecond.consume('key')).toBe(true)

    now = 2_000
    perSecond.sweep()
    hourly.sweep()
    expect(perSecond.consume('key')).toBe(true)
    expect(hourly.consume('key')).toBe(false)
  })

  it('bounds memory across many keys and windows', () => {
    let now = 0
    const limiter = new RateLimiter(10, MINUTE, {
      now: () => now,
    })
    for (let round = 0; round < 10; round += 1) {
      for (let index = 0; index < 1_000; index += 1) {
        limiter.consume(`ip-${round}-${index}`)
      }
      expect(limiter.size).toBe(1_000)
      now += MINUTE
      expect(limiter.sweep()).toBe(1_000)
      expect(limiter.size).toBe(0)
    }
  })

  it('caps the bucket count and rejects new keys when full', () => {
    const now = 0
    const limiter = new RateLimiter(5, HOUR, {
      now: () => now,
      maxKeys: 2,
    })
    expect(limiter.capacity).toBe(2)
    expect(limiter.consume('a')).toBe(true)
    expect(limiter.consume('b')).toBe(true)
    expect(limiter.consume('c')).toBe(false)
    expect(limiter.consume('d')).toBe(false)
    expect(limiter.size).toBe(2)
  })

  it('keeps existing buckets and their counters when full', () => {
    const now = 0
    const limiter = new RateLimiter(1, HOUR, {
      now: () => now,
      maxKeys: 2,
    })
    expect(limiter.consume('a')).toBe(true)
    expect(limiter.consume('b')).toBe(true)
    expect(limiter.consume('c')).toBe(false)
    expect(limiter.consume('a')).toBe(false)
    expect(limiter.size).toBe(2)
  })

  it('releases capacity only after buckets expire', () => {
    let now = 0
    const limiter = new RateLimiter(1, MINUTE, {
      now: () => now,
      maxKeys: 2,
    })
    limiter.consume('a')
    limiter.consume('b')
    expect(limiter.consume('c')).toBe(false)
    now = MINUTE
    expect(limiter.consume('c')).toBe(true)
    expect(limiter.size).toBe(1)
  })
})
