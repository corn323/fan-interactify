import type { NextFunction, Request, Response } from 'express'

export interface RateLimiterOptions {
  windowMs: number
  max: number
  key?: (req: Request) => string
}

export interface RateLimiter {
  middleware: (req: Request, res: Response, next: NextFunction) => void
  dispose: () => void
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const buckets = new Map<string, { count: number, resetAt: number }>()
  const timer = setInterval(() => {
    const now = Date.now()
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) {
        buckets.delete(key)
      }
    }
  }, Math.max(10_000, options.windowMs))
  timer.unref?.()

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const key = options.key?.(req) ?? req.ip ?? 'unknown'
    const now = Date.now()
    const bucket = buckets.get(key)
    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs })
      next()
      return
    }
    bucket.count += 1
    if (bucket.count > options.max) {
      res.status(429).json({ error: 'too_many_requests' })
      return
    }
    next()
  }

  return {
    middleware,
    dispose: () => clearInterval(timer),
  }
}

export function clientKey(req: Request): string {
  const forwarded = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0]!.trim()
  }
  return req.ip ?? 'unknown'
}

export function applySecurityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    [
      'default-src \'none\'',
      'script-src \'self\'',
      'style-src \'self\' \'unsafe-inline\'',
      'img-src \'self\' data: http://127.0.0.1:3002 http://localhost:3002',
      'connect-src \'self\' wss: ws: http://127.0.0.1:3002 http://localhost:3002',
      'font-src \'self\'',
      'base-uri \'none\'',
      'form-action \'none\'',
      'frame-ancestors \'none\'',
    ].join('; '),
  )
  next()
}

export function publicOriginAllowed(origin: string | undefined): boolean {
  if (!origin) {
    return true
  }
  try {
    const url = new URL(origin)
    if (url.protocol === 'https:') {
      return true
    }
    return url.protocol === 'http:' && isLoopbackHost(url.hostname)
  }
  catch {
    return false
  }
}

export function loopbackOriginAllowed(origin: string | undefined): boolean {
  if (!origin) {
    return true
  }
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname)
  }
  catch {
    return false
  }
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}
