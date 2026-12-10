import path from 'node:path'
import process from 'node:process'
import { P2P_VIEWER_LIMIT, RELAY_VIEWER_LIMIT } from '../../types/protocol'
import { RELAY_BUILD, resolveAssetVersion } from './build'

export interface RelayConfig {
  host: string
  port: number
  audienceDir: string
  hostKey: string
  publicBaseUrl: string | null
  allowedOrigins: string[]
  trustProxy: boolean
  assetVersion: string
  sessionTtlMs: number
  sessionIdleMs: number
  maxSessions: number
  maxClientsPerSession: number
  maxP2pClientsPerSession: number
  maxConnections: number
  maxConnectionsPerIp: number
  maxHostConnectionsPerIp: number
  maxBufferedBytes: number
  maxAssetBytes: number
  maxActiveSessionsPerIp: number
  unclaimedSessionMs: number
  createWindowMs: number
  createLimit: number
  connectWindowMs: number
  connectLimit: number
}

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const DEFAULT_SESSION_IDLE_MS = 2 * 60 * 60 * 1000
const DEFAULT_MAX_SESSIONS = 30
// Relay mode is targeted at 1,000 viewers per session; P2P sessions are capped
// lower because every viewer costs the host a PeerConnection.
const DEFAULT_MAX_CLIENTS = RELAY_VIEWER_LIMIT
const DEFAULT_MAX_P2P_CLIENTS = P2P_VIEWER_LIMIT
// One public IP can be a whole venue, school or mobile carrier NAT. The limit
// is per source IP, not per viewer, so it must comfortably exceed one full
// 1,000-viewer session plus reconnect headroom while still bounding memory.
const DEFAULT_MAX_IP_CONNECTIONS = 1_500
// Node-wide bound on WebSocket connections, independent of per-IP fairness.
const DEFAULT_MAX_CONNECTIONS = 5_000
const DEFAULT_MAX_HOST_IP_CONNECTIONS = 40
const DEFAULT_MAX_BUFFERED_BYTES = 512 * 1024
const DEFAULT_MAX_ASSET_BYTES = 3 * 1024 * 1024
const DEFAULT_MAX_ACTIVE_SESSIONS_PER_IP = 3
const DEFAULT_UNCLAIMED_SESSION_MS = 5 * 60 * 1000
const DEFAULT_CREATE_WINDOW_MS = 60 * 60 * 1000
const DEFAULT_CREATE_LIMIT = 120
// Credentials are cheap to issue but each viewer needs one (and a few more on
// reconnect). The limit is per IP so a whole venue behind one NAT still fits a
// 1,000-viewer join burst while remaining a finite quota.
const DEFAULT_CONNECT_WINDOW_MS = 60 * 1000
const DEFAULT_CONNECT_LIMIT = 1_500

function numberFromEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    return fallback
  }
  return Math.max(min, Math.min(max, Math.floor(parsed)))
}

function booleanFromEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') {
    return fallback
  }
  return value === '1' || value.toLowerCase() === 'true'
}

function listFromEnv(value: string | undefined): string[] {
  if (!value) {
    return []
  }
  const origins = new Set<string>()
  for (const entry of value.split(',')) {
    const trimmed = entry.trim()
    if (!trimmed) {
      continue
    }
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origins.add(parsed.origin)
      }
    }
    catch {
      // Ignore malformed origins instead of silently allowing everything.
    }
  }
  return [
    ...origins,
  ]
}

export function loadRelayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const audienceDir = env.RELAY_AUDIENCE_DIR
    ? path.resolve(env.RELAY_AUDIENCE_DIR)
    : path.resolve(process.cwd(), 'audience')
  const publicBaseUrl = env.RELAY_PUBLIC_URL
    ? env.RELAY_PUBLIC_URL.replace(/\/+$/, '')
    : null
  const configuredOrigins = listFromEnv(env.RELAY_ALLOWED_ORIGINS)
  const allowedOrigins = configuredOrigins.length > 0
    ? configuredOrigins
    : publicBaseUrl
      ? listFromEnv(publicBaseUrl)
      : []
  return {
    host: env.RELAY_HOST ?? '127.0.0.1',
    port: numberFromEnv(env.RELAY_PORT, 8787, 1, 65_535),
    audienceDir,
    hostKey: (env.RELAY_HOST_KEY ?? '').trim(),
    publicBaseUrl,
    allowedOrigins,
    trustProxy: booleanFromEnv(env.RELAY_TRUST_PROXY, false),
    assetVersion: resolveAssetVersion(env.RELAY_ASSET_VERSION, RELAY_BUILD),
    sessionTtlMs: numberFromEnv(env.RELAY_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS, 60_000, 7 * 24 * 60 * 60 * 1000),
    sessionIdleMs: numberFromEnv(env.RELAY_SESSION_IDLE_MS, DEFAULT_SESSION_IDLE_MS, 60_000, 7 * 24 * 60 * 60 * 1000),
    maxSessions: numberFromEnv(env.RELAY_MAX_SESSIONS, DEFAULT_MAX_SESSIONS, 1, 1_000),
    maxClientsPerSession: numberFromEnv(env.RELAY_MAX_CLIENTS_PER_SESSION, DEFAULT_MAX_CLIENTS, 1, 10_000),
    maxP2pClientsPerSession: numberFromEnv(env.RELAY_MAX_P2P_CLIENTS_PER_SESSION, DEFAULT_MAX_P2P_CLIENTS, 1, 5_000),
    maxConnections: numberFromEnv(env.RELAY_MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS, 1, 100_000),
    maxConnectionsPerIp: numberFromEnv(env.RELAY_MAX_CONNECTIONS_PER_IP, DEFAULT_MAX_IP_CONNECTIONS, 1, 20_000),
    maxHostConnectionsPerIp: numberFromEnv(env.RELAY_MAX_HOST_CONNECTIONS_PER_IP, DEFAULT_MAX_HOST_IP_CONNECTIONS, 1, 1_000),
    maxBufferedBytes: numberFromEnv(env.RELAY_MAX_BUFFERED_BYTES, DEFAULT_MAX_BUFFERED_BYTES, 16 * 1024, 16 * 1024 * 1024),
    maxAssetBytes: numberFromEnv(env.RELAY_MAX_ASSET_BYTES, DEFAULT_MAX_ASSET_BYTES, 1_024, 3 * 1024 * 1024),
    maxActiveSessionsPerIp: numberFromEnv(env.RELAY_MAX_ACTIVE_SESSIONS_PER_IP, DEFAULT_MAX_ACTIVE_SESSIONS_PER_IP, 1, 1_000),
    unclaimedSessionMs: numberFromEnv(env.RELAY_UNCLAIMED_SESSION_MS, DEFAULT_UNCLAIMED_SESSION_MS, 10_000, 24 * 60 * 60 * 1000),
    createWindowMs: numberFromEnv(env.RELAY_CREATE_WINDOW_MS, DEFAULT_CREATE_WINDOW_MS, 1_000, 24 * 60 * 60 * 1000),
    createLimit: numberFromEnv(env.RELAY_CREATE_LIMIT, DEFAULT_CREATE_LIMIT, 1, 10_000),
    connectWindowMs: numberFromEnv(env.RELAY_CONNECT_WINDOW_MS, DEFAULT_CONNECT_WINDOW_MS, 1_000, 24 * 60 * 60 * 1000),
    connectLimit: numberFromEnv(env.RELAY_CONNECT_LIMIT, DEFAULT_CONNECT_LIMIT, 1, 100_000),
  }
}

export type RelayAppConfig = Omit<RelayConfig, 'host'>
