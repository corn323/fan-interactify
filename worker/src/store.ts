import type { D1Database } from './types'

export type SessionStatus = 'provisioning' | 'active' | 'deleting' | 'cleanup_pending' | 'cleanup_failed' | 'deleted'

export interface TunnelSessionRow {
  id: string
  tunnel_id: string | null
  tunnel_name: string
  hostname: string
  dns_record_id: string | null
  zone_id: string | null
  secret_hash: string
  status: SessionStatus
  created_at: number
  expires_at: number
  deleted_at: number | null
  delete_attempts: number
  last_error: string | null
}

export interface NewSessionRow {
  id: string
  tunnelName: string
  hostname: string
  secretHash: string
  createdAt: number
  expiresAt: number
}

export class SessionStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number,
  ) {}

  async reserveRequest(day: string, limit: number): Promise<boolean> {
    const result = await this.db.prepare(`
      INSERT INTO daily_usage (day, requests) VALUES (?1, 1)
      ON CONFLICT(day) DO UPDATE SET requests = requests + 1
      WHERE daily_usage.requests < ?2
    `).bind(day, limit).run()
    return result.meta.changes > 0
  }

  async reserveActiveSlot(limit: number): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE quota_state SET active = active + 1 WHERE id = 1 AND active < ?1
    `).bind(limit).run()
    return result.meta.changes > 0
  }

  async reserveDailyCreate(day: string, limit: number): Promise<boolean> {
    const result = await this.db.prepare(`
      INSERT INTO daily_usage (day, created) VALUES (?1, 1)
      ON CONFLICT(day) DO UPDATE SET created = created + 1
      WHERE daily_usage.created < ?2
    `).bind(day, limit).run()
    return result.meta.changes > 0
  }

  async releaseActiveSlot(): Promise<void> {
    await this.db.prepare(`
      UPDATE quota_state SET active = CASE WHEN active > 0 THEN active - 1 ELSE 0 END WHERE id = 1
    `).run()
  }

  async releaseDailyCreate(day: string): Promise<void> {
    await this.db.prepare(`
      UPDATE daily_usage SET created = CASE WHEN created > 0 THEN created - 1 ELSE 0 END WHERE day = ?1
    `).bind(day).run()
  }

  async consumeRateLimit(key: string, windowStart: number, limit: number): Promise<boolean> {
    const result = await this.db.prepare(`
      INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
        window_start = excluded.window_start
      WHERE rate_limits.window_start <> excluded.window_start OR rate_limits.count < ?3
    `).bind(key, windowStart, limit).run()
    return result.meta.changes > 0
  }

  async insertProvisioning(row: NewSessionRow): Promise<void> {
    await this.db.prepare(`
      INSERT INTO sessions (
        id, tunnel_id, tunnel_name, hostname, dns_record_id, zone_id, secret_hash, status,
        created_at, expires_at, deleted_at, delete_attempts, last_error
      ) VALUES (?1, NULL, ?2, ?3, NULL, NULL, ?4, 'provisioning', ?5, ?6, NULL, 0, NULL)
    `).bind(row.id, row.tunnelName, row.hostname, row.secretHash, row.createdAt, row.expiresAt).run()
  }

  async attachTunnelId(id: string, tunnelId: string): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE sessions SET tunnel_id = ?1
      WHERE id = ?2 AND status = 'provisioning' AND tunnel_id IS NULL
    `).bind(tunnelId, id).run()
    return result.meta.changes > 0
  }

  async activateSession(id: string, zoneId: string, dnsRecordId: string, expiresAt: number): Promise<void> {
    await this.db.prepare(`
      UPDATE sessions SET status = 'active', zone_id = ?1, dns_record_id = ?2, expires_at = ?3
      WHERE id = ?4 AND status = 'provisioning'
    `).bind(zoneId, dnsRecordId, expiresAt, id).run()
  }

  async getSession(id: string): Promise<TunnelSessionRow | null> {
    return this.db.prepare(`
      SELECT id, tunnel_id, tunnel_name, hostname, dns_record_id, zone_id, secret_hash, status,
        created_at, expires_at, deleted_at, delete_attempts, last_error
      FROM sessions WHERE id = ?1
    `).bind(id).first<TunnelSessionRow>()
  }

  async markDeleting(id: string): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE sessions SET status = 'deleting', delete_attempts = delete_attempts + 1
      WHERE id = ?1 AND status IN ('active', 'cleanup_pending', 'deleting')
    `).bind(id).run()
    return result.meta.changes > 0
  }

  async markDeleted(id: string): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE sessions SET status = 'deleted', deleted_at = ?1, last_error = NULL
      WHERE id = ?2 AND status <> 'deleted'
    `).bind(this.now(), id).run()
    return result.meta.changes > 0
  }

  async markCleanupPending(id: string, error: string): Promise<void> {
    await this.db.prepare(`
      UPDATE sessions SET status = 'cleanup_pending', last_error = ?1
      WHERE id = ?2 AND status <> 'deleted'
    `).bind(error.slice(0, 200), id).run()
  }

  async markCleanupRetry(id: string, error: string): Promise<void> {
    await this.db.prepare(`
      UPDATE sessions SET status = 'cleanup_pending', delete_attempts = delete_attempts + 1, last_error = ?1
      WHERE id = ?2 AND status <> 'deleted'
    `).bind(error.slice(0, 200), id).run()
  }

  async markCleanupFailed(id: string, error: string): Promise<void> {
    await this.db.prepare(`
      UPDATE sessions SET status = 'cleanup_failed', last_error = ?1 WHERE id = ?2
    `).bind(error.slice(0, 200), id).run()
  }

  async listForCleanup(now: number, staleBefore: number, limit: number): Promise<TunnelSessionRow[]> {
    const result = await this.db.prepare(`
      SELECT id, tunnel_id, tunnel_name, hostname, dns_record_id, zone_id, secret_hash, status,
        created_at, expires_at, deleted_at, delete_attempts, last_error
      FROM sessions
      WHERE (status = 'active' AND expires_at <= ?1)
        OR (status = 'provisioning' AND created_at <= ?2)
        OR status IN ('cleanup_pending', 'deleting')
      ORDER BY created_at
      LIMIT ?3
    `).bind(now, staleBefore, limit).all<TunnelSessionRow>()
    return result.results
  }

  async reconcileActiveSlots(): Promise<void> {
    await this.db.prepare(`
      UPDATE quota_state SET active = (
        SELECT COUNT(*) FROM sessions
        WHERE status IN ('active', 'provisioning', 'cleanup_pending', 'deleting', 'cleanup_failed')
      ) WHERE id = 1
    `).run()
  }

  async countByStatus(): Promise<Record<string, number>> {
    const result = await this.db.prepare(`
      SELECT status, COUNT(*) AS count FROM sessions GROUP BY status
    `).all<{ status: string, count: number }>()
    const counts: Record<string, number> = {}
    for (const row of result.results) {
      counts[row.status] = Number(row.count)
    }
    return counts
  }

  async cleanupRateLimits(before: number): Promise<void> {
    await this.db.prepare('DELETE FROM rate_limits WHERE window_start < ?1').bind(before).run()
  }

  async cleanupDailyUsage(beforeDay: string): Promise<void> {
    await this.db.prepare('DELETE FROM daily_usage WHERE day < ?1').bind(beforeDay).run()
  }
}
