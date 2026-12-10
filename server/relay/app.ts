import type { IncomingMessage, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import type { RawData, WebSocket } from 'ws'
import type { RelayAppConfig } from './config'
import type { RelayClient, RelaySession } from './sessions'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import express from 'express'
import { WebSocketServer } from 'ws'
import {
  AUDIENCE_EVENT_MAX_BYTES,
  AUDIENCE_MESSAGE_LIMIT,
  AUDIENCE_MESSAGE_WINDOW_MS,
  eventSeq,
  isAudienceEvent,
  isSignalData,
  PROTOCOL_VERSION,
} from '../../types/protocol'
import { RELAY_BUILD } from './build'
import { normalizeDisplay } from './display'
import { RateLimiter } from './rateLimiter'
import { closeSocket, SessionStore } from './sessions'
import { safeEqual } from './tokens'

interface SocketMeta {
  role: 'host' | 'client'
  sessionId: string
  clientId: string | null
  ip: string
  alive: boolean
}

export interface RelayServer {
  readonly app: express.Express
  readonly server: Server
  readonly store: SessionStore
  start: () => Promise<number>
  stop: () => Promise<void>
}

const JSON_LIMIT = '32kb'
const PING_INTERVAL_MS = 25_000
const CLEANUP_INTERVAL_MS = 30_000
const MAX_SIGNAL_BYTES = 16_384
const BUCKET_SWEEP_INTERVAL_MS = 60_000
const HOST_MESSAGE_WINDOW_MS = 1_000
// A host negotiating 500-1,000 peers sends an answer plus several ICE
// candidates per peer, so this must comfortably exceed the old per-viewer
// limits while still bounding a compromised or buggy host.
const HOST_MESSAGE_LIMIT = 20_000
const IDEMPOTENCY_TTL_MS = 2 * 60 * 1000
const MAX_IDEMPOTENCY_ENTRIES = 1_000

interface IdempotentSession {
  sessionId: string
  hostToken: string
  joinToken: string
  ip: string
  expiresAt: number
}

export function createRelayServer(config: RelayAppConfig): RelayServer {
  const store = new SessionStore({
    sessionTtlMs: config.sessionTtlMs,
    sessionIdleMs: config.sessionIdleMs,
    maxSessions: config.maxSessions,
    maxClientsPerSession: config.maxClientsPerSession,
    maxP2pClientsPerSession: config.maxP2pClientsPerSession,
    unclaimedSessionMs: config.unclaimedSessionMs,
  })

  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', config.trustProxy ? 1 : false)

  const server = http.createServer(app)
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SIGNAL_BYTES })
  const sockets = new Map<WebSocket, SocketMeta>()
  const ipCounts = new Map<string, number>()
  const hostIpCounts = new Map<string, number>()
  const createLimiter = new RateLimiter(config.createLimit, config.createWindowMs)
  const connectLimiter = new RateLimiter(config.connectLimit, config.connectWindowMs)
  const hostMessageLimiter = new RateLimiter(HOST_MESSAGE_LIMIT, HOST_MESSAGE_WINDOW_MS)
  const allowedOrigins = new Set(config.allowedOrigins)
  const idempotentSessions = new Map<string, IdempotentSession>()

  let indexHtml: string | null = null
  let pingTimer: NodeJS.Timeout | null = null
  let cleanupTimer: NodeJS.Timeout | null = null
  let sweepTimer: NodeJS.Timeout | null = null

  app.use((_req, res, next) => {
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
        'img-src \'self\' data:',
        'connect-src \'self\' wss: ws:',
        'font-src \'self\'',
        'base-uri \'none\'',
        'form-action \'none\'',
        'frame-ancestors \'none\'',
      ].join('; '),
    )
    next()
  })

  const cpuCount = os.cpus().length

  app.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const memory = process.memoryUsage()
    res.json({
      ok: true,
      service: 'fan-interactify-relay',
      protocolVersion: PROTOCOL_VERSION,
      build: {
        version: RELAY_BUILD.version,
        commit: RELAY_BUILD.commit,
        builtAt: RELAY_BUILD.builtAt,
        dirty: RELAY_BUILD.dirty,
      },
      sessions: store.size,
      clients: store.clientCount,
      // Every upgraded WebSocket (hosts and viewers) is registered in
      // `sockets` and released from its close handler, so this is the real
      // node-wide connection count used for load reporting.
      connections: sockets.size,
      uptime: Math.round(process.uptime()),
      capacity: {
        sessions: config.maxSessions,
        clientsPerSession: config.maxClientsPerSession,
        p2pClientsPerSession: config.maxP2pClientsPerSession,
        connections: config.maxConnections,
        connectionsPerIp: config.maxConnectionsPerIp,
      },
      resources: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        loadAverage: os.loadavg(),
        cpuCount,
      },
    })
  })

  app.get('/', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.type('text/plain').send('Fan-Interactify Relay')
  })

  app.post('/v1/sessions', express.json({ limit: JSON_LIMIT }), (req, res) => {
    // A shared host key is optional. When the operator configures one, only
    // holders can create sessions (private deployment). Without one the relay
    // is public and relies on quotas instead of a secret that would have to
    // ship inside the desktop app.
    if (config.hostKey && !safeEqual(config.hostKey, req.get('x-relay-host-key') ?? '')) {
      res.status(401).json({
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid host key.' },
      })
      return
    }
    const identity = requestIdentity(req, config.trustProxy)
    if (config.trustProxy && !identity.trustedHop) {
      res.status(400).json({
        ok: false,
        error: { code: 'untrusted_proxy', message: 'Forwarded requests must come from a trusted proxy.' },
      })
      return
    }
    const idempotencyKey = (req.get('idempotency-key') ?? '').trim()
    if (idempotencyKey.length > 200) {
      res.status(400).json({
        ok: false,
        error: { code: 'invalid_idempotency_key', message: 'Idempotency key is too long.' },
      })
      return
    }
    // A POST that timed out may still have created the session. Replaying the
    // same key from the same creator returns that session instead of leaving an
    // orphan and consuming another slot.
    if (idempotencyKey) {
      const replay = idempotentSessions.get(idempotencyKey)
      if (replay && replay.expiresAt > Date.now() && replay.ip === identity.ip) {
        const existing = store.get(replay.sessionId)
        if (existing) {
          res.setHeader('Cache-Control', 'no-store')
          res.status(201).json({
            ok: true,
            session: {
              id: existing.id,
              mode: existing.mode,
              expiresAt: existing.expiresAt,
            },
            hostToken: replay.hostToken,
            joinUrl: `${publicBase(req)}/j/${existing.id}?t=${encodeURIComponent(replay.joinToken)}`,
          })
          return
        }
        idempotentSessions.delete(idempotencyKey)
      }
    }
    const body = isRecord(req.body)
      ? req.body
      : {}
    const mode = body.mode === 'vps-relay'
      ? 'vps-relay'
      : 'vps-p2p'
    const display = body.display === undefined
      ? null
      : normalizeDisplay(body.display)
    if (body.display !== undefined && !display) {
      res.status(400).json({
        ok: false,
        error: { code: 'invalid_display', message: 'Invalid display settings.' },
      })
      return
    }
    // Reject before consuming quota (and creating a bucket) when no session
    // could be created anyway.
    if (store.atCapacity) {
      res.status(429).json({
        ok: false,
        error: { code: 'capacity', message: 'Relay session capacity reached.' },
      })
      return
    }
    if (store.activeCountForIp(identity.ip) >= config.maxActiveSessionsPerIp) {
      res.status(429).json({
        ok: false,
        error: { code: 'rate_limited', message: 'Too many active sessions.' },
      })
      return
    }
    if (!createLimiter.consume(identity.ip)) {
      res.status(429).json({
        ok: false,
        error: { code: 'rate_limited', message: 'Too many sessions.' },
      })
      return
    }

    const created = store.create(mode, display, identity.ip)
    if (!created) {
      res.status(429).json({
        ok: false,
        error: { code: 'capacity', message: 'Relay session capacity reached.' },
      })
      return
    }
    const joinUrl = `${publicBase(req)}/j/${created.session.id}?t=${encodeURIComponent(created.joinToken)}`
    if (idempotencyKey) {
      rememberIdempotent(idempotencyKey, {
        sessionId: created.session.id,
        hostToken: created.hostToken,
        joinToken: created.joinToken,
        ip: identity.ip,
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
      })
    }
    res.setHeader('Cache-Control', 'no-store')
    res.status(201).json({
      ok: true,
      session: {
        id: created.session.id,
        mode: created.session.mode,
        expiresAt: created.session.expiresAt,
      },
      hostToken: created.hostToken,
      joinUrl,
    })
  })

  function rememberIdempotent(key: string, entry: IdempotentSession): void {
    const now = Date.now()
    for (const [existingKey, existing] of idempotentSessions) {
      if (existing.expiresAt > now) {
        break
      }
      idempotentSessions.delete(existingKey)
    }
    while (idempotentSessions.size >= MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = idempotentSessions.keys().next().value
      if (oldest === undefined) {
        break
      }
      idempotentSessions.delete(oldest)
    }
    idempotentSessions.set(key, entry)
  }

  app.post('/v1/sessions/:id/connect', (req, res) => {
    const session = store.get(sessionIdParam(req))
    if (!session || !store.validateJoin(session, queryToken(req))) {
      res.status(401).json({
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid join token.' },
      })
      return
    }
    if (!store.canAddClient(session)) {
      res.status(429).json({
        ok: false,
        error: { code: 'capacity', message: 'Session is full.' },
      })
      return
    }
    const identity = requestIdentity(req, config.trustProxy)
    if (!connectLimiter.consume(identity.ip)) {
      res.status(429).json({
        ok: false,
        error: { code: 'rate_limited', message: 'Too many credentials.' },
      })
      return
    }
    const issued = store.issueConnectCredential(session.id)
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      ok: true,
      clientId: issued.clientId,
      credential: issued.credential,
      expiresAt: issued.expiresAt,
    })
  })

  app.delete('/v1/sessions/:id', (req, res) => {
    const session = authorizedSession(req)
    if (!session) {
      res.status(401).json({
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid session token.' },
      })
      return
    }
    store.delete(session.id)
    res.json({ ok: true })
  })

  app.put('/v1/sessions/:id/display', express.json({ limit: JSON_LIMIT }), (req, res) => {
    const session = authorizedSession(req)
    if (!session) {
      res.status(401).json({
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid session token.' },
      })
      return
    }
    const display = normalizeDisplay(req.body)
    if (!display) {
      res.status(400).json({
        ok: false,
        error: { code: 'invalid_display', message: 'Invalid display settings.' },
      })
      return
    }
    store.setDisplay(session, display)
    const payload = store.displayFor(session)
    broadcast(session, { type: 'display', display: payload })
    res.json({ ok: true, display: payload })
  })

  app.put('/v1/sessions/:id/asset', express.raw({
    type: ['image/png', 'image/webp'],
    limit: config.maxAssetBytes,
  }), (req, res) => {
    const session = authorizedSession(req)
    if (!session) {
      res.status(401).json({
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid session token.' },
      })
      return
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({
        ok: false,
        error: { code: 'invalid_asset', message: 'Missing image data.' },
      })
      return
    }
    const contentType = assetContentType(req.body)
    if (!contentType) {
      res.status(415).json({
        ok: false,
        error: { code: 'invalid_asset', message: 'Only PNG or WebP is supported.' },
      })
      return
    }
    store.setAsset(session, { data: req.body, contentType })
    res.json({ ok: true })
  })

  app.delete('/v1/sessions/:id/asset', (req, res) => {
    const session = authorizedSession(req)
    if (!session) {
      res.status(401).json({
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid session token.' },
      })
      return
    }
    store.setAsset(session, null)
    res.json({ ok: true })
  })

  app.get('/v1/sessions/:id/asset', (req, res) => {
    const session = store.get(sessionIdParam(req))
    if (!session || !store.validateJoin(session, queryToken(req)) || !session.asset) {
      res.status(404).type('text/plain').send('Not found')
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    res.type(session.asset.contentType).send(session.asset.data)
  })

  app.get('/j/:id', (req, res) => {
    const session = store.get(sessionIdParam(req))
    if (!session || !store.validateJoin(session, queryToken(req))) {
      res.status(404).type('text/plain').send('\u6B64\u9023\u7DDA\u5DF2\u7D50\u675F\uFF0C\u8ACB\u91CD\u65B0\u6383\u63CF QR Code\u3002')
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    res.type('html').send(audienceIndex())
  })

  app.use(express.static(config.audienceDir, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store')
        return
      }
      res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate')
    },
  }))

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    res.status(404).type('text/plain').send('Not found')
  })

  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof error.status === 'number'
      ? error.status
      : 500
    if (status === 413 || error.message.includes('request entity too large')) {
      res.status(413).json({
        ok: false,
        error: { code: 'too_large', message: 'Payload too large.' },
      })
      return
    }
    if (status >= 400 && status < 500) {
      res.status(status).json({
        ok: false,
        error: { code: 'bad_request', message: 'Bad request.' },
      })
      return
    }
    console.error('[relay] request failed:', error.message)
    res.status(500).json({
      ok: false,
      error: { code: 'internal_error', message: 'Internal error.' },
    })
  })

  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head)
  })

  function originAllowed(req: IncomingMessage, origin: string): boolean {
    if (allowedOrigins.has(origin)) {
      return true
    }
    // The audience page is served by this relay, so its own origin is always
    // legitimate. A browser on another site cannot forge the Host header.
    try {
      const parsed = new URL(origin)
      return parsed.host === req.headers.host
    }
    catch {
      return false
    }
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    }
    catch {
      rejectUpgrade(socket, 400)
      return
    }
    if (url.pathname !== '/signal') {
      rejectUpgrade(socket, 404)
      return
    }
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin.length > 0 && !originAllowed(req, origin)) {
      rejectUpgrade(socket, 403)
      return
    }
    const role = url.searchParams.get('role')
    if (role !== 'host' && role !== 'client') {
      rejectUpgrade(socket, 400)
      return
    }
    if (Number(url.searchParams.get('v')) !== PROTOCOL_VERSION) {
      rejectUpgrade(socket, 426)
      return
    }
    const identity = requestIdentity(req, config.trustProxy)
    if (config.trustProxy && isForwarded(req) && !identity.trustedHop) {
      rejectUpgrade(socket, 400)
      return
    }
    const session = store.get(url.searchParams.get('session') ?? '')
    if (!session) {
      rejectUpgrade(socket, 404)
      return
    }
    if (role === 'host' && !store.validateHost(session, url.searchParams.get('token'))) {
      rejectUpgrade(socket, 401)
      return
    }
    const requestedClientId = url.searchParams.get('cid')
    if (role === 'client' && !store.validateConnectCredential(session.id, requestedClientId, url.searchParams.get('credential'))) {
      rejectUpgrade(socket, 401)
      return
    }
    // A reconnect replaces an existing client socket, so that socket's slot is
    // about to be freed. Counting it would wrongly reject the reconnect.
    const replaced = role === 'client'
      ? session.clients.get(requestedClientId ?? '')
      : undefined
    const replacedMeta = replaced
      ? sockets.get(replaced.socket)
      : undefined
    const freeing = replacedMeta && replacedMeta.ip === identity.ip
      ? 1
      : 0
    // Node-wide bound first: per-IP fairness must not let many sources fill
    // the process with sockets beyond what it can serve.
    if (sockets.size - freeing >= config.maxConnections) {
      rejectUpgrade(socket, 429)
      return
    }
    if ((ipCounts.get(identity.ip) ?? 0) - freeing >= config.maxConnectionsPerIp) {
      rejectUpgrade(socket, 429)
      return
    }
    if (role === 'host' && (hostIpCounts.get(identity.ip) ?? 0) >= config.maxHostConnectionsPerIp) {
      rejectUpgrade(socket, 429)
      return
    }
    if (role === 'client'
      && !session.clients.has(requestedClientId ?? '')
      && !store.canAddClient(session)) {
      rejectUpgrade(socket, 503)
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {})
      bump(ipCounts, identity.ip, 1)
      if (role === 'host') {
        bump(hostIpCounts, identity.ip, 1)
        registerHost(ws, session, identity.ip)
      }
      else {
        registerClient(ws, session, identity.ip, requestedClientId)
      }
    })
  }
  function registerHost(ws: WebSocket, session: RelaySession, ip: string): void {
    if (session.host && session.host !== ws) {
      closeSocket(session.host, 4001, 'replaced by a newer host connection')
    }
    session.host = ws
    session.hostGeneration += 1
    session.hostEverConnected = true
    const generation = session.hostGeneration
    store.touch(session)
    sockets.set(ws, {
      role: 'host',
      sessionId: session.id,
      clientId: null,
      ip,
      alive: true,
    })

    sendJson(ws, {
      type: 'welcome',
      sessionId: session.id,
      protocolVersion: PROTOCOL_VERSION,
      mode: session.mode,
      display: store.displayFor(session),
      clientCount: session.clients.size,
    }, config)
    for (const client of session.clients.values()) {
      sendJson(ws, { type: 'client-joined', clientId: client.id }, config)
    }
    broadcast(session, { type: 'host-status', online: true })

    ws.on('pong', () => markAlive(ws))
    ws.on('message', (raw) => {
      markAlive(ws)
      if (!ownsHost(session, ws, generation)) {
        return
      }
      if (!hostMessageLimiter.consume(`${session.id}:${generation}`)) {
        closeSocket(ws, 1008, 'message rate exceeded')
        return
      }
      handleHostMessage(session, raw)
    })
    ws.on('close', () => {
      releaseSocket(ws, 'host')
      if (ownsHost(session, ws, generation)) {
        session.host = null
        session.hostGeneration += 1
        store.touch(session)
        broadcast(session, { type: 'host-status', online: false })
      }
    })
  }

  function registerClient(ws: WebSocket, session: RelaySession, ip: string, requestedId: string | null): void {
    const id = requestedId ?? ''
    const client = store.addClient(session, id, ws, ip)
    if (!client) {
      bump(ipCounts, ip, -1)
      closeSocket(ws, 1013, 'session capacity reached')
      return
    }
    sockets.set(ws, {
      role: 'client',
      sessionId: session.id,
      clientId: id,
      ip,
      alive: true,
    })
    sendJson(ws, {
      type: 'welcome',
      clientId: id,
      protocolVersion: PROTOCOL_VERSION,
      mode: session.mode,
      display: store.displayFor(session),
      heartbeatMs: 4_000,
      hostOnline: session.host !== null,
    }, config)
    if (session.host) {
      sendJson(session.host, { type: 'client-joined', clientId: id }, config)
    }

    ws.on('pong', () => markAlive(ws))
    ws.on('message', (raw) => {
      markAlive(ws)
      handleClientMessage(session, client, raw)
    })
    ws.on('close', () => {
      releaseSocket(ws, 'client')
      const removed = store.removeClient(session, id, ws)
      if (removed && session.host) {
        sendJson(session.host, { type: 'client-left', clientId: id }, config)
      }
    })
  }

  function handleClientMessage(session: RelaySession, client: RelayClient, raw: RawData): void {
    const now = Date.now()
    if (now - client.windowStart > AUDIENCE_MESSAGE_WINDOW_MS) {
      client.windowStart = now
      client.windowCount = 0
    }
    client.windowCount += 1
    if (client.windowCount > AUDIENCE_MESSAGE_LIMIT * 4) {
      closeSocket(client.socket, 1008, 'message rate exceeded')
      return
    }
    const text = raw.toString()
    const payload = parseJson(text)
    if (!isRecord(payload)) {
      return
    }
    if (payload.type === 'signal') {
      if (!session.host) {
        sendJson(client.socket, { type: 'error', code: 'host_offline', message: 'Host is offline.' }, config)
        return
      }
      if (!isSignalData(payload.data)) {
        return
      }
      sendJson(session.host, { type: 'signal', clientId: client.id, data: payload.data }, config)
      store.touch(session)
      return
    }
    if (payload.type === 'relay') {
      if (Buffer.byteLength(text, 'utf8') > AUDIENCE_EVENT_MAX_BYTES) {
        closeSocket(client.socket, 1009, 'message too large')
        return
      }
      if (!isAudienceEvent(payload.event)) {
        return
      }
      const seq = eventSeq(payload.event)
      if (seq > 0 && seq <= client.lastSeq) {
        return
      }
      if (seq > 0) {
        client.lastSeq = seq
      }
      if (session.host) {
        sendJson(session.host, { type: 'relay', clientId: client.id, event: payload.event }, config)
      }
      store.touch(session)
    }
  }

  function handleHostMessage(session: RelaySession, raw: RawData): void {
    const payload = parseJson(raw.toString())
    if (!isRecord(payload)) {
      return
    }
    if (payload.type === 'signal') {
      if (typeof payload.clientId !== 'string' || !isSignalData(payload.data)) {
        return
      }
      const client = session.clients.get(payload.clientId)
      if (client) {
        sendJson(client.socket, { type: 'signal', data: payload.data }, config)
        store.touch(session)
      }
      return
    }
    if (payload.type === 'display') {
      const display = normalizeDisplay(payload.display)
      if (!display) {
        return
      }
      store.setDisplay(session, display)
      broadcast(session, {
        type: 'display',
        display: store.displayFor(session),
      })
      return
    }
    if (payload.type === 'relay') {
      if (typeof payload.clientId !== 'string') {
        return
      }
      const client = session.clients.get(payload.clientId)
      const display = isRecord(payload.event) && payload.event.type === 'display'
        ? normalizeDisplay(payload.event.display)
        : null
      if (client && display) {
        store.setDisplay(session, display)
        sendJson(client.socket, {
          type: 'display',
          display: store.displayFor(session),
        }, config)
      }
    }
  }

  function broadcast(session: RelaySession, payload: unknown): void {
    if (session.clients.size === 0) {
      return
    }
    // Serialize once for the whole fan-out instead of once per viewer.
    const text = JSON.stringify(payload)
    for (const client of session.clients.values()) {
      sendText(client.socket, text, config)
    }
  }

  function authorizedSession(req: express.Request): RelaySession | null {
    const session = store.get(sessionIdParam(req))
    if (!session) {
      return null
    }
    return store.validateHost(session, bearerToken(req))
      ? session
      : null
  }

  function audienceIndex(): string {
    if (indexHtml !== null) {
      return indexHtml
    }
    const raw = fs.readFileSync(path.join(config.audienceDir, 'index.html'), 'utf8')
    const version = encodeURIComponent(config.assetVersion)
    indexHtml = raw
      .replaceAll('/audience.css', `/audience.css?v=${version}`)
      .replaceAll('/audience.js', `/audience.js?v=${version}`)
    return indexHtml
  }

  function publicBase(req: express.Request): string {
    if (config.publicBaseUrl) {
      return config.publicBaseUrl
    }
    return `${req.protocol}://${req.get('host') ?? '127.0.0.1'}`
  }

  function markAlive(ws: WebSocket): void {
    const meta = sockets.get(ws)
    if (meta) {
      meta.alive = true
    }
  }

  function releaseSocket(ws: WebSocket, role: 'host' | 'client'): void {
    const meta = sockets.get(ws)
    if (!meta) {
      return
    }
    sockets.delete(ws)
    bump(ipCounts, meta.ip, -1)
    if (role === 'host') {
      bump(hostIpCounts, meta.ip, -1)
    }
  }

  function startTimers(): void {
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        for (const [ws, meta] of sockets) {
          if (!meta.alive) {
            ws.terminate()
            continue
          }
          meta.alive = false
          try {
            ws.ping()
          }
          catch {
            ws.terminate()
          }
        }
      }, PING_INTERVAL_MS)
      pingTimer.unref()
    }
    if (!cleanupTimer) {
      cleanupTimer = setInterval(() => {
        store.cleanup()
        const now = Date.now()
        for (const [key, entry] of idempotentSessions) {
          if (entry.expiresAt > now) {
            break
          }
          idempotentSessions.delete(key)
        }
      }, CLEANUP_INTERVAL_MS)
      cleanupTimer.unref()
    }
    if (!sweepTimer) {
      sweepTimer = setInterval(() => {
        createLimiter.sweep()
        connectLimiter.sweep()
        hostMessageLimiter.sweep()
      }, BUCKET_SWEEP_INTERVAL_MS)
      sweepTimer.unref()
    }
  }

  function stopTimers(): void {
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    if (cleanupTimer) {
      clearInterval(cleanupTimer)
      cleanupTimer = null
    }
    if (sweepTimer) {
      clearInterval(sweepTimer)
      sweepTimer = null
    }
  }

  return {
    app,
    server,
    store,
    start: () => new Promise<number>((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server.once('error', onError)
      server.listen(config.port ?? 0, '127.0.0.1', () => {
        server.removeListener('error', onError)
        startTimers()
        const address = server.address() as AddressInfo | null
        resolve(address?.port ?? 0)
      })
    }),
    stop: () => new Promise<void>((resolve) => {
      stopTimers()
      for (const ws of sockets.keys()) {
        closeSocket(ws, 1001, 'server shutting down')
      }
      sockets.clear()
      ipCounts.clear()
      hostIpCounts.clear()
      idempotentSessions.clear()
      wss.close()
      if (!server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  }
  catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ownsHost(session: RelaySession, socket: WebSocket, generation: number): boolean {
  return session.host === socket && session.hostGeneration === generation
}

function isForwarded(req: IncomingMessage | express.Request): boolean {
  return req.headers['x-forwarded-for'] !== undefined
    || req.headers.forwarded !== undefined
}

function requestIdentity(req: IncomingMessage | express.Request, trustProxy: boolean): { ip: string, trustedHop: boolean } {
  const remote = req.socket.remoteAddress ?? 'unknown'
  if (!trustProxy) {
    // Without an explicitly trusted proxy, X-Forwarded-For is attacker-controlled.
    return { ip: remote, trustedHop: !isForwarded(req) }
  }
  const forwarded = req.headers['x-forwarded-for']
  const value = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded
  if (typeof value !== 'string' || value.length === 0) {
    return {
      ip: remote,
      trustedHop: isLoopback(remote),
    }
  }
  const chain = value.split(',').map(entry => entry.trim()).filter(Boolean)
  if (chain.length === 0) {
    return {
      ip: remote,
      trustedHop: isLoopback(remote),
    }
  }
  // Only a loopback peer (the local reverse proxy) may set the forwarded chain.
  if (!isLoopback(remote)) {
    return { ip: remote, trustedHop: false }
  }
  // The right-most entry is the address our reverse proxy saw and appended; a
  // direct client cannot forge it because the proxy owns the last hop.
  return { ip: chain[chain.length - 1]!, trustedHop: true }
}

function isLoopback(address: string): boolean {
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || address.startsWith('127.')
}

function bump(counts: Map<string, number>, key: string, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta
  if (next <= 0) {
    counts.delete(key)
  }
  else {
    counts.set(key, next)
  }
}

function queryToken(req: express.Request): string | null {
  return typeof req.query.t === 'string'
    ? req.query.t
    : null
}

function sessionIdParam(req: express.Request): string {
  return typeof req.params.id === 'string'
    ? req.params.id
    : ''
}

function bearerToken(req: express.Request): string | null {
  const header = req.get('authorization') ?? ''
  if (!header.toLowerCase().startsWith('bearer ')) {
    return null
  }
  const token = header.slice(7).trim()
  if (token.length === 0) {
    return null
  }
  return token
}

function sendJson(socket: WebSocket, payload: unknown, config: RelayAppConfig): void {
  sendText(socket, JSON.stringify(payload), config)
}

function sendText(socket: WebSocket, text: string, config: RelayAppConfig): void {
  if (socket.readyState !== socket.OPEN) {
    return
  }
  // A slow or dead client must not let the outbound buffer grow without bound.
  if (socket.bufferedAmount > config.maxBufferedBytes) {
    socket.terminate()
    return
  }
  try {
    socket.send(text)
  }
  catch {
    socket.terminate()
  }
}

function rejectUpgrade(socket: Duplex, status: number): void {
  const reason = status === 401
    ? 'Unauthorized'
    : status === 403
      ? 'Forbidden'
      : status === 404
        ? 'Not Found'
        : status === 426
          ? 'Upgrade Required'
          : status === 429
            ? 'Too Many Requests'
            : status === 503
              ? 'Service Unavailable'
              : 'Bad Request'
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

function assetContentType(data: Buffer): 'image/png' | 'image/webp' | null {
  if (data.length >= 8
    && data[0] === 0x89
    && data[1] === 0x50
    && data[2] === 0x4E
    && data[3] === 0x47
    && data[4] === 0x0D
    && data[5] === 0x0A
    && data[6] === 0x1A
    && data[7] === 0x0A) {
    return 'image/png'
  }
  if (data.length >= 12
    && data.toString('ascii', 0, 4) === 'RIFF'
    && data.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  return null
}
