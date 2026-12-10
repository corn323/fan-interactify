export interface RateBucket {
  start: number
  count: number
}

export interface RateLimiterOptions {
  now?: () => number
  maxKeys?: number
}

export const DEFAULT_MAX_BUCKETS = 50_000

const RECLAIM_INTERVAL_MS = 1_000

export class RateLimiter {
  private readonly buckets = new Map<string, RateBucket>()
  private readonly now: () => number
  private readonly maxKeys: number
  private lastReclaimAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    options: RateLimiterOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_BUCKETS
  }

  get size(): number {
    return this.buckets.size
  }

  get capacity(): number {
    return this.maxKeys
  }

  consume(key: string): boolean {
    const now = this.now()
    const bucket = this.buckets.get(key)
    if (bucket) {
      if (now - bucket.start >= this.windowMs) {
        this.buckets.set(key, { start: now, count: 1 })
        return true
      }
      bucket.count += 1
      return bucket.count <= this.limit
    }
    if (this.buckets.size >= this.maxKeys) {
      this.reclaim(now)
      if (this.buckets.size >= this.maxKeys) {
        return false
      }
    }
    this.buckets.set(key, { start: now, count: 1 })
    return true
  }

  sweep(): number {
    const now = this.now()
    let removed = 0
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.start < this.windowMs) {
        continue
      }
      this.buckets.delete(key)
      removed += 1
    }
    return removed
  }

  private reclaim(now: number): void {
    if (now - this.lastReclaimAt < RECLAIM_INTERVAL_MS) {
      return
    }
    this.lastReclaimAt = now
    this.sweep()
  }
}
