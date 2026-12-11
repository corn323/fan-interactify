import type { TunnelLimits } from './config'
import type { Env, ExecutionContext, ScheduledEvent } from './types'
import { CloudflareApi } from './cloudflare'
import { LIMITS, PROVISIONING_STALE_MS, SESSION_TTL_MS } from './config'
import { ApiError, CloudflareApiError } from './errors'
import { dayKey, hashIp, randomBase64Url, randomHex, sha256Hex, timingSafeEqualHex } from './security'
import { SessionStore } from './store'
import { verifyTurnstile } from './turnstile'

export interface AppDependencies {
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  limits?: TunnelLimits
  logger?: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
}

function fail(status: number, code: string, message: string): Response {
  return json(status, {
    ok: false,
    error: { code, message },
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeBaseDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/\.$/, '')
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    return null
  }
  return domain
}

function originService(env: Env): string {
  const fallback = 'http://127.0.0.1:3001'
  const value = env.ORIGIN_SERVICE ?? fallback
  try {
    const url = new URL(value)
    const allowedHost = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
    if (url.protocol !== 'http:' || !allowedHost || url.username || url.password) {
      return fallback
    }
    return url.toString().replace(/\/$/, '')
  }
  catch {
    return fallback
  }
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (text.length > 4_096) {
    throw new ApiError(413, 'payload_too_large', '請求內容過大。')
  }
  if (!text) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  }
  catch {
    throw new ApiError(400, 'invalid_request', '請求格式不正確。')
  }
  if (!isRecord(parsed)) {
    throw new ApiError(400, 'invalid_request', '請求格式不正確。')
  }
  return parsed
}

async function health(store: SessionStore, limits: TunnelLimits): Promise<Response> {
  const counts = await store.countByStatus()
  return json(200, {
    ok: true,
    worker: 'fan-interactify-tunnel',
    sessions: {
      active: counts.active ?? 0,
      cleanupPending: (counts.cleanup_pending ?? 0) + (counts.deleting ?? 0),
      cleanupFailed: counts.cleanup_failed ?? 0,
    },
    limits: {
      maxActiveTunnels: limits.maxActiveTunnels,
      maxDailyTunnels: limits.maxDailyTunnels,
      accountTunnelSafetyLimit: limits.accountTunnelSafetyLimit,
    },
  })
}

async function createSession(
  request: Request,
  env: Env,
  store: SessionStore,
  ip: string,
  ipHash: string,
  now: number,
  limits: TunnelLimits,
  deps: AppDependencies,
): Promise<Response> {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.TUNNEL_BASE_DOMAIN) {
    return fail(503, 'not_configured', '管理服務尚未完成設定。')
  }
  const baseDomain = normalizeBaseDomain(env.TUNNEL_BASE_DOMAIN)
  if (!baseDomain) {
    return fail(503, 'not_configured', '管理服務尚未完成設定。')
  }

  const hourWindow = Math.floor(now / 3_600_000) * 3_600_000
  if (!await store.consumeRateLimit(`create:${ipHash}`, hourWindow, limits.createRatePerHour)) {
    return fail(429, 'rate_limited', '建立連線過於頻繁，請稍後再試。')
  }

  const body = await readJsonBody(request)
  const turnstileToken = typeof body.turnstileToken === 'string'
    ? body.turnstileToken
    : undefined
  if (env.TURNSTILE_SECRET) {
    const verified = await verifyTurnstile(turnstileToken, ip, {
      secret: env.TURNSTILE_SECRET,
      fetchImpl: deps.fetchImpl,
    })
    if (!verified) {
      return fail(403, 'turnstile_failed', '人機驗證失敗，請重新嘗試。')
    }
  }

  const day = dayKey(now)
  if (!await store.reserveActiveSlot(limits.maxActiveTunnels)) {
    return fail(429, 'capacity_limit', '目前高人數連線已滿，請稍後再試。')
  }
  if (!await store.reserveDailyCreate(day, limits.maxDailyTunnels)) {
    await store.releaseActiveSlot()
    return fail(429, 'daily_limit', '今日高人數連線額度已用完，請改用一般模式。')
  }

  const cf = new CloudflareApi({
    accountId: env.CF_ACCOUNT_ID,
    token: env.CF_API_TOKEN,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    maxAttempts: limits.maxCreateAttempts,
  })

  let accountTunnels: number
  try {
    accountTunnels = await cf.countAccountTunnels()
  }
  catch {
    await store.releaseActiveSlot()
    await store.releaseDailyCreate(day)
    return fail(503, 'capacity_unverified', '目前無法確認 Cloudflare 帳號容量，請稍後再試。')
  }
  if (accountTunnels >= limits.accountTunnelSafetyLimit) {
    await store.releaseActiveSlot()
    await store.releaseDailyCreate(day)
    return fail(503, 'account_capacity', 'Cloudflare 帳號的 Tunnel 數量已接近安全上限，請稍後再試。')
  }

  const sessionId = randomHex(16)
  const hostname = `fi-${sessionId.slice(0, 12)}.${baseDomain}`
  const secret = randomBase64Url(32)
  const secretHash = await sha256Hex(secret)
  const expiresAt = now + SESSION_TTL_MS

  let tunnelId: string | null = null
  let dnsRecordId: string | null = null
  let zoneId: string | null = null

  try {
    const tunnel = await cf.createTunnel(`fan-interactify-${sessionId}`)
    tunnelId = tunnel.id
    await store.insertProvisioning({
      id: sessionId,
      tunnelId,
      hostname,
      secretHash,
      createdAt: now,
      expiresAt,
    })
    zoneId = await cf.resolveZoneId(baseDomain, env.CF_ZONE_ID)
    await cf.configureTunnel(tunnel.id, hostname, originService(env))
    dnsRecordId = await cf.createDnsRecord(zoneId, hostname, tunnel.id)
    await store.activateSession(sessionId, zoneId, dnsRecordId, expiresAt)
    return json(201, {
      ok: true,
      session: {
        id: sessionId,
        hostname,
        token: tunnel.token,
        secret,
        expiresAt,
      },
    })
  }
  catch (error) {
    let cleaned = true
    if (dnsRecordId && zoneId) {
      try {
        await cf.deleteDnsRecord(zoneId, dnsRecordId)
      }
      catch {
        cleaned = false
      }
    }
    if (tunnelId) {
      try {
        await cf.deleteTunnel(tunnelId)
      }
      catch {
        cleaned = false
      }
    }
    if (tunnelId) {
      if (cleaned) {
        await store.markDeleted(sessionId)
        await store.releaseActiveSlot()
      }
      else {
        await store.markCleanupPending(sessionId, 'cleanup_failed')
      }
    }
    else {
      await store.releaseActiveSlot()
      await store.releaseDailyCreate(day)
    }
    if (error instanceof CloudflareApiError) {
      if (error.status === 429) {
        return fail(429, 'cloudflare_rate_limited', 'Cloudflare 暫時限流，請稍後再試。')
      }
      return fail(502, 'cloudflare_error', 'Cloudflare 暫時無法建立 Tunnel，請稍後再試。')
    }
    throw error
  }
}

async function deleteSession(
  request: Request,
  env: Env,
  store: SessionStore,
  sessionId: string,
  limits: TunnelLimits,
  deps: AppDependencies,
): Promise<Response> {
  if (!/^[a-z0-9-]{8,64}$/i.test(sessionId)) {
    return fail(400, 'invalid_request', '連線識別碼格式不正確。')
  }
  const authorization = request.headers.get('authorization') ?? ''
  const match = /^Bearer ([\w-]{20,200})$/.exec(authorization)
  if (!match?.[1]) {
    return fail(401, 'unauthorized', '沒有權限操作此連線。')
  }
  const session = await store.getSession(sessionId)
  if (!session) {
    return fail(404, 'session_not_found', '找不到此連線。')
  }
  const providedHash = await sha256Hex(match[1])
  if (!timingSafeEqualHex(providedHash, session.secret_hash)) {
    return fail(401, 'unauthorized', '沒有權限操作此連線。')
  }
  if (session.status === 'deleted') {
    return json(200, { ok: true })
  }
  if (session.status === 'provisioning') {
    return fail(409, 'session_busy', '連線仍在建立中，請稍後再試。')
  }
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) {
    return fail(503, 'not_configured', '管理服務尚未完成設定。')
  }

  await store.markDeleting(sessionId)
  const cf = new CloudflareApi({
    accountId: env.CF_ACCOUNT_ID,
    token: env.CF_API_TOKEN,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    maxAttempts: limits.maxCreateAttempts,
  })

  let cleaned = true
  if (session.dns_record_id) {
    const zoneId = session.zone_id ?? env.CF_ZONE_ID
    if (zoneId) {
      try {
        await cf.deleteDnsRecord(zoneId, session.dns_record_id)
      }
      catch {
        cleaned = false
      }
    }
    else {
      cleaned = false
    }
  }
  if (cleaned) {
    try {
      await cf.deleteTunnel(session.tunnel_id)
    }
    catch {
      cleaned = false
    }
  }
  if (cleaned) {
    if (await store.markDeleted(sessionId)) {
      await store.releaseActiveSlot()
    }
    return json(200, { ok: true })
  }
  await store.markCleanupPending(sessionId, 'cleanup_failed')
  return fail(503, 'cleanup_failed', '遠端資源暫時無法刪除，會在到期後自動清理。')
}

interface Route {
  kind: 'health' | 'create' | 'delete'
  sessionId?: string
}

function matchRoute(method: string, pathname: string): Route | null {
  if (method === 'GET' && pathname === '/v1/health') {
    return { kind: 'health' }
  }
  if (method === 'POST' && pathname === '/v1/sessions') {
    return { kind: 'create' }
  }
  const deleteMatch = /^\/v1\/sessions\/([a-z0-9-]{8,64})$/i.exec(pathname)
  if (method === 'DELETE' && deleteMatch?.[1]) {
    return { kind: 'delete', sessionId: deleteMatch[1] }
  }
  return null
}

export async function handleRequest(
  request: Request,
  env: Env,
  _context?: ExecutionContext,
  deps: AppDependencies = {},
): Promise<Response> {
  const now = deps.now?.() ?? Date.now()
  const limits = deps.limits ?? LIMITS
  if (request.headers.get('origin')) {
    return fail(403, 'forbidden_origin', '不允許瀏覽器來源直接呼叫此服務。')
  }
  const route = matchRoute(request.method, new URL(request.url).pathname)
  if (!route) {
    return fail(404, 'not_found', 'Not found')
  }

  try {
    const store = new SessionStore(env.DB, () => now)
    const ip = request.headers.get('cf-connecting-ip') ?? '127.0.0.1'
    const ipHash = await hashIp(ip, env.IP_HASH_SALT ?? '')
    const minuteWindow = Math.floor(now / 60_000) * 60_000
    if (!await store.consumeRateLimit(`request:${ipHash}`, minuteWindow, limits.requestRatePerMinute)) {
      return fail(429, 'rate_limited', '請求過於頻繁，請稍後再試。')
    }
    if (!await store.reserveRequest(dayKey(now), limits.maxDailyRequests)) {
      return fail(429, 'worker_budget_exhausted', '管理服務今日請求額度已用完，請改用一般模式。')
    }

    if (route.kind === 'health') {
      return await health(store, limits)
    }
    if (route.kind === 'create') {
      return await createSession(request, env, store, ip, ipHash, now, limits, deps)
    }
    return await deleteSession(request, env, store, route.sessionId ?? '', limits, deps)
  }
  catch (error) {
    if (error instanceof ApiError) {
      return fail(error.status, error.code, error.message)
    }
    deps.logger?.error('管理服務發生未預期錯誤', {
      message: error instanceof Error
        ? error.message
        : 'unknown',
    })
    return fail(500, 'internal_error', '管理服務發生錯誤，請稍後再試。')
  }
}

export async function handleScheduled(
  event: ScheduledEvent,
  env: Env,
  _context?: ExecutionContext,
  deps: AppDependencies = {},
): Promise<void> {
  if (!env.DB) {
    return
  }
  const now = deps.now?.() ?? event.scheduledTime ?? Date.now()
  const limits = deps.limits ?? LIMITS
  const store = new SessionStore(env.DB, () => now)
  const rows = await store.listForCleanup(now, now - PROVISIONING_STALE_MS, limits.cleanupBatch)
  const cf = env.CF_API_TOKEN && env.CF_ACCOUNT_ID
    ? new CloudflareApi({
        accountId: env.CF_ACCOUNT_ID,
        token: env.CF_API_TOKEN,
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
        maxAttempts: limits.maxCreateAttempts,
      })
    : null

  for (const row of rows) {
    if (!cf) {
      break
    }
    let cleaned = true
    if (row.dns_record_id) {
      const zoneId = row.zone_id ?? env.CF_ZONE_ID
      if (zoneId) {
        try {
          await cf.deleteDnsRecord(zoneId, row.dns_record_id)
        }
        catch {
          cleaned = false
        }
      }
      else {
        cleaned = false
      }
    }
    if (cleaned) {
      try {
        await cf.deleteTunnel(row.tunnel_id)
      }
      catch {
        cleaned = false
      }
    }
    if (cleaned) {
      if (await store.markDeleted(row.id)) {
        await store.releaseActiveSlot()
      }
      continue
    }
    if (row.delete_attempts + 1 >= limits.cleanupMaxAttempts) {
      await store.markCleanupFailed(row.id, 'cleanup_failed')
    }
    else {
      await store.markCleanupRetry(row.id, 'cleanup_failed')
    }
  }

  await store.reconcileActiveSlots()
  await store.cleanupRateLimits(now - 86_400_000)
  await store.cleanupDailyUsage(dayKey(now - 30 * 86_400_000))
}
