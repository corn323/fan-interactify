import type { WebSocket } from 'ws'
import type { ConnectionMode } from '../../types/connection'
import type { StoredDisplay } from './display'
import { Buffer } from 'node:buffer'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { DEFAULT_STORED_DISPLAY, publicDisplay } from './display'
import { hashToken, clientId as newClientId, randomToken, tokenMatches } from './tokens'

export interface RelayAsset {
  data: Buffer
  contentType: 'image/png' | 'image/webp'
}

export interface RelayClient {
  id: string
  socket: WebSocket
  ip: string
  joinedAt: number
  lastSeq: number
  windowStart: number
  windowCount: number
}

export interface RelaySession {
  id: string
  mode: Exclude<ConnectionMode, 'quick'>
  createdAt: number
  expiresAt: number
  lastActivity: number
  creatorIp: string
  hostEverConnected: boolean
  hostTokenHash: string
  joinTokenHash: string
  display: StoredDisplay
  asset: RelayAsset | null
  host: WebSocket | null
  hostGeneration: number
  clients: Map<string, RelayClient>
}

export interface CreatedSession {
  session: RelaySession
  hostToken: string
  joinToken: string
}

export interface IssuedConnectCredential {
  clientId: string
  credential: string
  expiresAt: number
}

export interface SessionStoreOptions {
  sessionTtlMs: number
  sessionIdleMs: number
  maxSessions: number
  maxClientsPerSession: number
  maxP2pClientsPerSession?: number
  unclaimedSessionMs?: number
  credentialTtlMs?: number
  credentialSecret?: Buffer
  now?: () => number
}

const DEFAULT_CREDENTIAL_TTL_MS = 2 * 60 * 60 * 1000
const DEFAULT_UNCLAIMED_SESSION_MS = 5 * 60 * 1000

export class SessionStore {
  private readonly sessions = new Map<string, RelaySession>()
  private readonly now: () => number
  private readonly credentialTtlMs: number
  private readonly credentialSecret: Buffer
  private readonly unclaimedSessionMs: number

  constructor(private readonly options: SessionStoreOptions) {
    this.now = options.now ?? Date.now
    this.credentialTtlMs = options.credentialTtlMs ?? DEFAULT_CREDENTIAL_TTL_MS
    this.credentialSecret = options.credentialSecret ?? randomBytes(32)
    this.unclaimedSessionMs = options.unclaimedSessionMs ?? DEFAULT_UNCLAIMED_SESSION_MS
  }

  get size(): number {
    return this.sessions.size
  }

  get atCapacity(): boolean {
    return this.sessions.size >= this.options.maxSessions
  }

  get clientCount(): number {
    let total = 0
    for (const session of this.sessions.values()) {
      total += session.clients.size
    }
    return total
  }

  create(mode: Exclude<ConnectionMode, 'quick'>, display: StoredDisplay | null, creatorIp = 'unknown'): CreatedSession | null {
    if (this.sessions.size >= this.options.maxSessions) {
      return null
    }
    const now = this.now()
    const hostToken = randomToken()
    const joinToken = randomToken()
    const session: RelaySession = {
      id: newClientId(),
      mode,
      createdAt: now,
      expiresAt: now + this.options.sessionTtlMs,
      lastActivity: now,
      creatorIp,
      hostEverConnected: false,
      hostTokenHash: hashToken(hostToken),
      joinTokenHash: hashToken(joinToken),
      display: display ?? { ...DEFAULT_STORED_DISPLAY },
      asset: null,
      host: null,
      hostGeneration: 0,
      clients: new Map(),
    }
    this.sessions.set(session.id, session)
    return { session, hostToken, joinToken }
  }

  activeCountForIp(ip: string): number {
    const now = this.now()
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.creatorIp === ip && now < session.expiresAt) {
        count += 1
      }
    }
    return count
  }

  get(id: string): RelaySession | null {
    const session = this.sessions.get(id)
    if (!session) {
      return null
    }
    if (this.now() >= session.expiresAt) {
      this.delete(id)
      return null
    }
    return session
  }

  touch(session: RelaySession): void {
    session.lastActivity = this.now()
  }

  delete(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session) {
      return false
    }
    this.dispose(session)
    this.sessions.delete(id)
    return true
  }

  validateHost(session: RelaySession, token: string | null): boolean {
    return tokenMatches(session.hostTokenHash, token)
  }

  validateJoin(session: RelaySession, token: string | null): boolean {
    return tokenMatches(session.joinTokenHash, token)
  }

  canAddClient(session: RelaySession): boolean {
    const limit = session.mode === 'vps-p2p'
      ? (this.options.maxP2pClientsPerSession ?? this.options.maxClientsPerSession)
      : this.options.maxClientsPerSession
    return session.clients.size < limit
  }

  issueConnectCredential(sessionId: string): IssuedConnectCredential {
    const clientId = newClientId()
    const expiresAt = this.now() + this.credentialTtlMs
    const credential = `${expiresAt.toString(36)}.${this.credentialMac(sessionId, clientId, expiresAt)}`
    return { clientId, credential, expiresAt }
  }

  validateConnectCredential(sessionId: string, clientId: string | null, credential: string | null): boolean {
    if (!clientId || !credential || !this.get(sessionId)) {
      return false
    }
    const separator = credential.indexOf('.')
    if (separator <= 0 || separator === credential.length - 1) {
      return false
    }
    const expiresAt = Number.parseInt(credential.slice(0, separator), 36)
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
      return false
    }
    const expected = Buffer.from(this.credentialMac(sessionId, clientId, expiresAt), 'utf8')
    const received = Buffer.from(credential.slice(separator + 1), 'utf8')
    if (received.length !== expected.length) {
      return false
    }
    return timingSafeEqual(expected, received)
  }

  private credentialMac(sessionId: string, clientId: string, expiresAt: number): string {
    return createHmac('sha256', this.credentialSecret)
      .update(`${sessionId}\n${clientId}\n${expiresAt}`)
      .digest('hex')
  }

  addClient(session: RelaySession, id: string, socket: WebSocket, ip: string): RelayClient | null {
    const existing = session.clients.get(id)
    if (existing) {
      if (existing.socket !== socket) {
        closeSocket(existing.socket, 4001, 'replaced')
      }
    }
    else if (!this.canAddClient(session)) {
      return null
    }
    const now = this.now()
    const client: RelayClient = {
      id,
      socket,
      ip,
      joinedAt: existing?.joinedAt ?? now,
      lastSeq: existing?.lastSeq ?? -1,
      windowStart: now,
      windowCount: 0,
    }
    session.clients.set(id, client)
    this.touch(session)
    return client
  }

  removeClient(session: RelaySession, id: string, socket?: WebSocket): RelayClient | null {
    const client = session.clients.get(id)
    if (!client) {
      return null
    }
    if (socket && client.socket !== socket) {
      return null
    }
    session.clients.delete(id)
    this.touch(session)
    return client
  }

  displayFor(session: RelaySession): ReturnType<typeof publicDisplay> {
    return publicDisplay(session.id, session.display, session.asset !== null)
  }

  setDisplay(session: RelaySession, display: StoredDisplay): void {
    session.display = display
    this.touch(session)
  }

  setAsset(session: RelaySession, asset: RelayAsset | null): void {
    session.asset = asset
    this.touch(session)
  }

  cleanup(): number {
    const now = this.now()
    let removed = 0
    for (const [id, session] of this.sessions) {
      const expired = now >= session.expiresAt
      const idle = session.host === null
        && session.clients.size === 0
        && now - session.lastActivity > this.options.sessionIdleMs
      // A session nobody ever claimed only wastes a capacity slot.
      const unclaimed = !session.hostEverConnected
        && session.clients.size === 0
        && now - session.createdAt > this.unclaimedSessionMs
      if (!expired && !idle && !unclaimed) {
        continue
      }
      this.dispose(session)
      this.sessions.delete(id)
      removed += 1
    }
    return removed
  }

  private dispose(session: RelaySession): void {
    if (session.host) {
      closeSocket(session.host, 4000, 'session closed')
      session.host = null
    }
    for (const client of session.clients.values()) {
      closeSocket(client.socket, 4000, 'session closed')
    }
    session.clients.clear()
    session.asset = null
  }
}

export function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason)
  }
  catch {
    socket.terminate()
  }
}
