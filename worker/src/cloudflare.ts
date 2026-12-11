import { CF_API_BASE } from './config'
import { CloudflareApiError } from './errors'

export interface CloudflareApiOptions {
  accountId: string
  token: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  maxAttempts?: number
  apiBase?: string
}

interface CloudflareEnvelope<T> {
  success: boolean
  result: T
  errors?: Array<{ code?: number, message?: string }>
  result_info?: {
    page?: number
    per_page?: number
    total_count?: number
  }
}

export interface CreatedTunnel {
  id: string
  token: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isRetryable(error: unknown): boolean {
  return error instanceof CloudflareApiError && (error.status === 429 || error.status >= 500)
}

export class CloudflareApi {
  private readonly accountId: string
  private readonly token: string
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly maxAttempts: number
  private readonly apiBase: string

  constructor(options: CloudflareApiOptions) {
    this.accountId = options.accountId
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleep ?? defaultSleep
    this.maxAttempts = options.maxAttempts ?? 3
    this.apiBase = options.apiBase ?? CF_API_BASE
  }

  private async request<T>(path: string, init: RequestInit = {}, retry = true): Promise<CloudflareEnvelope<T>> {
    const attempts = retry
      ? this.maxAttempts
      : 1
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const response = await this.fetchImpl(`${this.apiBase}${path}`, {
        ...init,
        headers: {
          'authorization': `Bearer ${this.token}`,
          'content-type': 'application/json',
          'accept': 'application/json',
          ...init.headers,
        },
      })
      const retryable = response.status === 429 || response.status >= 500
      if (retryable && attempt < attempts) {
        await response.body?.cancel()
        const retryAfter = Number(response.headers.get('retry-after'))
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(2_000, retryAfter * 1_000)
          : Math.min(2_000, 250 * 2 ** (attempt - 1))
        await this.sleep(delay)
        continue
      }
      const text = await response.text()
      let payload: CloudflareEnvelope<T> | null = null
      try {
        payload = JSON.parse(text) as CloudflareEnvelope<T>
      }
      catch {
        payload = null
      }
      if (!response.ok || !payload || payload.success !== true) {
        const code = payload?.errors?.[0]?.code
        throw new CloudflareApiError(response.status, typeof code === 'number'
          ? String(code)
          : null)
      }
      return payload
    }
    throw new CloudflareApiError(503, null)
  }

  async createTunnel(name: string): Promise<CreatedTunnel> {
    const requestPath = `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel`
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify({ name, config_src: 'cloudflare' }),
    }
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const payload = await this.request<{ id?: string, token?: string }>(requestPath, init, false)
        const id = payload.result?.id
        if (typeof id !== 'string' || id.length === 0) {
          throw new CloudflareApiError(200, 'missing_tunnel_id')
        }
        const token = payload.result?.token ?? await this.getTunnelToken(id)
        return { id, token }
      }
      catch (error) {
        if (!isRetryable(error) || attempt === this.maxAttempts) {
          throw error
        }
        const existing = await this.findTunnelByName(name).catch(() => null)
        if (existing) {
          return { id: existing, token: await this.getTunnelToken(existing) }
        }
        await this.sleep(Math.min(2_000, 250 * 2 ** (attempt - 1)))
      }
    }
    throw new CloudflareApiError(503, null)
  }

  async findTunnelByName(name: string): Promise<string | null> {
    const payload = await this.request<Array<{ id?: string, name?: string }>>(
      `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel?name=${encodeURIComponent(name)}&is_deleted=false&per_page=50`,
    )
    const tunnel = payload.result?.find(item => item.name === name)
    return tunnel?.id ?? null
  }

  async getTunnelToken(tunnelId: string): Promise<string> {
    const payload = await this.request<string | { token?: string }>(
      `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
    )
    const token = typeof payload.result === 'string'
      ? payload.result
      : payload.result?.token
    if (typeof token !== 'string' || token.length === 0) {
      throw new CloudflareApiError(200, 'missing_tunnel_token')
    }
    return token
  }

  async configureTunnel(tunnelId: string, hostname: string, service: string): Promise<void> {
    await this.request(
      `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
      {
        method: 'PUT',
        body: JSON.stringify({
          config: {
            ingress: [
              {
                hostname,
                service,
                originRequest: {},
              },
              { service: 'http_status:404' },
            ],
          },
        }),
      },
    )
  }

  async createDnsRecord(zoneId: string, hostname: string, tunnelId: string): Promise<string> {
    const requestPath = `/zones/${encodeURIComponent(zoneId)}/dns_records`
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify({
        type: 'CNAME',
        proxied: true,
        name: hostname,
        content: `${tunnelId}.cfargotunnel.com`,
      }),
    }
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const payload = await this.request<{ id?: string }>(requestPath, init, false)
        const id = payload.result?.id
        if (typeof id !== 'string' || id.length === 0) {
          throw new CloudflareApiError(200, 'missing_dns_record_id')
        }
        return id
      }
      catch (error) {
        if (!isRetryable(error) || attempt === this.maxAttempts) {
          throw error
        }
        const existing = await this.findDnsRecord(zoneId, hostname, tunnelId).catch(() => null)
        if (existing) {
          return existing
        }
        await this.sleep(Math.min(2_000, 250 * 2 ** (attempt - 1)))
      }
    }
    throw new CloudflareApiError(503, null)
  }

  async findDnsRecord(zoneId: string, hostname: string, tunnelId: string): Promise<string | null> {
    const payload = await this.request<Array<{ id?: string, name?: string, content?: string }>>(
      `/zones/${encodeURIComponent(zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}&per_page=50`,
    )
    const expected = `${tunnelId}.cfargotunnel.com`
    const record = payload.result?.find(item => item.name === hostname && item.content === expected)
    return record?.id ?? null
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    try {
      await this.request(
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
        { method: 'DELETE' },
      )
    }
    catch (error) {
      if (!(error instanceof CloudflareApiError) || error.status !== 404) {
        throw error
      }
    }
  }

  async deleteTunnel(tunnelId: string): Promise<void> {
    try {
      await this.request(
        `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`,
        { method: 'DELETE' },
      )
    }
    catch (error) {
      if (!(error instanceof CloudflareApiError) || error.status !== 404) {
        throw error
      }
    }
  }

  async countAccountTunnels(): Promise<number> {
    const pageSize = 100
    const maxPages = 50
    let total = 0
    for (let page = 1; page <= maxPages; page += 1) {
      const payload = await this.request<unknown[]>(
        `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel?is_deleted=false&per_page=${pageSize}&page=${page}`,
      )
      const rows = Array.isArray(payload.result)
        ? payload.result
        : []
      const reportedTotal = payload.result_info?.total_count
      if (typeof reportedTotal === 'number' && Number.isFinite(reportedTotal)) {
        return reportedTotal
      }
      total += rows.length
      if (rows.length < pageSize) {
        return total
      }
    }
    return Number.POSITIVE_INFINITY
  }

  async getTunnel(tunnelId: string): Promise<{ id: string, name: string } | null> {
    try {
      const payload = await this.request<{ id?: string, name?: string }>(
        `/accounts/${encodeURIComponent(this.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`,
      )
      if (!payload.result?.id || !payload.result.name) {
        return null
      }
      return { id: payload.result.id, name: payload.result.name }
    }
    catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) {
        return null
      }
      throw error
    }
  }

  async resolveZoneId(baseDomain: string, configuredZoneId?: string): Promise<string> {
    if (configuredZoneId) {
      const payload = await this.request<{ id?: string, name?: string }>(
        `/zones/${encodeURIComponent(configuredZoneId)}`,
      )
      const zoneName = payload.result?.name
      if (!zoneName || !domainMatchesZone(baseDomain, zoneName)) {
        throw new CloudflareApiError(400, 'zone_mismatch')
      }
      return configuredZoneId
    }
    const labels = baseDomain.split('.')
    for (let index = 0; index <= labels.length - 2; index += 1) {
      const candidate = labels.slice(index).join('.')
      const payload = await this.request<Array<{ id?: string, name?: string }>>(
        `/zones?name=${encodeURIComponent(candidate)}`,
      )
      const zone = payload.result?.find(item => item.name === candidate) ?? payload.result?.[0]
      if (zone?.id) {
        return zone.id
      }
    }
    throw new CloudflareApiError(404, 'zone_not_found')
  }
}

function domainMatchesZone(domain: string, zoneName: string): boolean {
  return domain === zoneName || domain.endsWith(`.${zoneName}`)
}
