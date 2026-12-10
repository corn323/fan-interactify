import type { RelayEndpoint } from './relayConfig'
import { PROTOCOL_VERSION } from '../../types/protocol'

export interface RelayHealth {
  endpoint: RelayEndpoint
  url: string
  ok: boolean
  protocolVersion: number | null
  buildCommit: string | null
  buildDirty: boolean | null
  sessions: number
  clients: number
  // Real node-wide WebSocket connections (hosts and viewers), not the sum of
  // per-session viewer counts.
  connections: number | null
  sessionCapacity: number | null
  connectionCapacity: number | null
  // 0 (idle) .. 1 (at capacity), the worse of the session and connection
  // ratios. Only comparable between nodes that report the same kind of
  // health payload.
  load: number
  latencyMs: number | null
  error: string | null
}

export interface RelayPoolOptions {
  endpoints: RelayEndpoint[]
  fetchImpl?: typeof fetch
  timeoutMs?: number
  expectedProtocolVersion?: number
}

const DEFAULT_TIMEOUT_MS = 5_000
const DIRTY_BUILD_PENALTY = 0.05

export class RelayPool {
  private readonly endpoints: RelayEndpoint[]
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly expectedProtocolVersion: number

  constructor(options: RelayPoolOptions) {
    this.endpoints = [...options.endpoints]
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.expectedProtocolVersion = options.expectedProtocolVersion ?? PROTOCOL_VERSION
  }

  get size(): number {
    return this.endpoints.length
  }

  list(): RelayEndpoint[] {
    return [...this.endpoints]
  }

  async probe(endpoint: RelayEndpoint): Promise<RelayHealth> {
    const started = Date.now()
    const base: RelayHealth = {
      endpoint,
      url: endpoint.url,
      ok: false,
      protocolVersion: null,
      buildCommit: null,
      buildDirty: null,
      sessions: 0,
      clients: 0,
      connections: null,
      sessionCapacity: null,
      connectionCapacity: null,
      load: 0,
      latencyMs: null,
      error: null,
    }
    try {
      const response = await this.fetchImpl(new URL('/health', endpoint.url), {
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { accept: 'application/json' },
      })
      const latencyMs = Date.now() - started
      if (!response.ok) {
        return { ...base, latencyMs, error: `http_${response.status}` }
      }
      const payload: unknown = await response.json()
      if (!isRecord(payload) || payload.ok !== true) {
        return { ...base, latencyMs, error: 'invalid_health' }
      }
      if (typeof payload.service === 'string' && payload.service !== 'fan-interactify-relay') {
        return { ...base, latencyMs, error: 'not_a_relay' }
      }
      const protocolVersion = finiteNumber(payload.protocolVersion)
      if (protocolVersion !== this.expectedProtocolVersion) {
        return {
          ...base,
          latencyMs,
          protocolVersion,
          error: 'protocol_mismatch',
        }
      }
      const build = isRecord(payload.build)
        ? payload.build
        : null
      const capacity = isRecord(payload.capacity)
        ? payload.capacity
        : null
      const sessions = nonNegativeNumber(payload.sessions)
      const connections = nonNegativeNumber(payload.connections)
      const clients = nonNegativeNumber(payload.clients) ?? 0
      const sessionCapacity = positiveNumber(capacity?.sessions)
      const connectionCapacity = positiveNumber(capacity?.connections)
      // An unknown load must never be treated as zero: without the real
      // connection count and the node-wide capacity the node cannot be
      // compared with the others, so it is reported as unhealthy and left out
      // of selection (the transport still falls back to trying every node).
      if (sessions === null
        || connections === null
        || sessionCapacity === null
        || connectionCapacity === null) {
        return {
          ...base,
          latencyMs,
          protocolVersion,
          error: 'incomplete_health',
        }
      }
      return {
        ...base,
        ok: true,
        protocolVersion,
        buildCommit: typeof build?.commit === 'string'
          ? build.commit
          : null,
        buildDirty: typeof build?.dirty === 'boolean'
          ? build.dirty
          : null,
        sessions,
        clients,
        connections,
        sessionCapacity,
        connectionCapacity,
        load: computeLoad(sessions, connections, sessionCapacity, connectionCapacity),
        latencyMs,
        error: null,
      }
    }
    catch (error) {
      const latencyMs = Date.now() - started
      const message = error instanceof Error
        ? error.message
        : String(error)
      return {
        ...base,
        latencyMs,
        error: /timed? ?out|abort/i.test(message)
          ? 'timeout'
          : message.slice(0, 120),
      }
    }
  }

  async probeAll(): Promise<RelayHealth[]> {
    return Promise.all(this.endpoints.map(endpoint => this.probe(endpoint)))
  }

  /**
   * Healthy nodes ordered by effective load (lowest first). Ties keep the
   * configured order, so the choice is deterministic.
   */
  async candidates(): Promise<RelayHealth[]> {
    return (await this.probeAll())
      .map((node, index) => ({ node, index }))
      .filter(({ node }) => node.ok)
      .sort((a, b) => effectiveLoad(a.node) - effectiveLoad(b.node) || a.index - b.index)
      .map(({ node }) => node)
  }

  async select(): Promise<RelayHealth | null> {
    return (await this.candidates())[0] ?? null
  }
}

function effectiveLoad(node: RelayHealth): number {
  return Math.min(1, node.load + (node.buildDirty ? DIRTY_BUILD_PENALTY : 0))
}

function computeLoad(
  sessions: number,
  connections: number,
  sessionCapacity: number,
  connectionCapacity: number,
): number {
  // Both resources are independent bottlenecks: a node can be out of session
  // slots while its connection pool is empty, or nearly out of connections
  // with a single session. The worse ratio represents the node.
  return Math.min(1, Math.max(
    sessions / sessionCapacity,
    connections / connectionCapacity,
  ))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : null
}

function nonNegativeNumber(value: unknown): number | null {
  const number = finiteNumber(value)
  return number !== null && number >= 0
    ? number
    : null
}

function positiveNumber(value: unknown): number | null {
  const number = finiteNumber(value)
  return number !== null && number > 0
    ? number
    : null
}
