export interface D1Meta {
  changes: number
  rows_read?: number
  rows_written?: number
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[]
  success: boolean
  meta: D1Meta
}

export interface D1PreparedStatement {
  bind: (...values: unknown[]) => D1PreparedStatement
  first: <T = Record<string, unknown>>() => Promise<T | null>
  all: <T = Record<string, unknown>>() => Promise<D1Result<T>>
  run: <T = Record<string, unknown>>() => Promise<D1Result<T>>
}

export interface D1Database {
  prepare: (query: string) => D1PreparedStatement
  batch: <T = Record<string, unknown>>(statements: D1PreparedStatement[]) => Promise<Array<D1Result<T>>>
}

export interface ExecutionContext {
  waitUntil: (promise: Promise<unknown>) => void
}

export interface ScheduledEvent {
  scheduledTime: number
  cron: string
}

export interface Env {
  DB: D1Database
  CF_API_TOKEN: string
  CF_ACCOUNT_ID: string
  TUNNEL_BASE_DOMAIN: string
  CF_ZONE_ID?: string
  IP_HASH_SALT?: string
  TURNSTILE_SECRET?: string
  TURNSTILE_EXPECTED_HOSTNAME?: string
  ORIGIN_SERVICE?: string
}
