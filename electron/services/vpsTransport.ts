import type { ConnectionMode, TransportState } from '../../types/connection'
import type { AudienceEvent, SignalData, VpsSessionMode } from '../../types/protocol'
import type { WavingItemPreset } from '../../types/settings'
import type { WebRtcEvent, WebRtcHost } from '../webrtcProtocol'
import type { LiveState } from './liveState'
import type { LocalServer } from './localServer'
import type { RelayEndpoint } from './relayConfig'
import type { RelayPool } from './relayPool'
import type { SessionToken } from './sessionToken'
import type { DisplaySnapshot, WavingItemStore } from './wavingItemStore'
import { randomUUID } from 'node:crypto'
import EventEmitter from 'node:events'
import { WebSocket } from 'ws'
import {
  IDLE_TRANSPORT_STATE,
} from '../../types/connection'
import {
  eventSeq,
  isAudienceEvent,
  isSignalData,
  P2P_VIEWER_LIMIT,
  PROTOCOL_VERSION,
} from '../../types/protocol'

export interface VpsTransportOptions {
  // The pool supplies relay endpoints; a session is pinned to the node that
  // created it for its whole lifetime.
  relayPool: RelayPool
  maxP2pPeers?: number
  motionFlushMs?: number
  localServer: Pick<LocalServer, 'setPublicUrl'>
  sessionToken: Pick<SessionToken, 'adopt' | 'invalidate'>
  liveState: LiveState
  wavingItems: WavingItemStore
  getSettings: () => { wavingItem: { preset: WavingItemPreset, customAssetId: string | null } }
  agent: WebRtcHost
  logger: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
}

interface RelaySessionInfo {
  id: string
  hostToken: string
  joinUrl: string
  joinToken: string
  expiresAt: number
}

interface StoredDisplay {
  preset: WavingItemPreset
  color: string
  size: number
  swingAmplitude: number
  version: number
}

interface CreateSessionResponse {
  ok: boolean
  session: { id: string, mode: VpsSessionMode, expiresAt: number, reused?: boolean }
  hostToken: string
  joinUrl: string
}

const RECONNECT_MIN_MS = 500
const RECONNECT_MAX_MS = 15_000
const DISPLAY_DEBOUNCE_MS = 150
const HTTP_TIMEOUT_MS = 10_000
const DEFAULT_MOTION_FLUSH_MS = 25

class RelayHttpError extends Error {
  constructor(readonly status: number) {
    super(`Relay session request failed (${status}).`)
  }
}

/**
 * A create request may have reached the relay, but its outcome could not be
 * confirmed. Another relay must not be asked to create the session: the
 * idempotency record only exists on the node that received the request.
 */
export class SessionCreationOutcomeUnknownError extends Error {
  readonly code = 'SessionCreationOutcomeUnknown'

  constructor(
    readonly endpoint: RelayEndpoint,
    readonly idempotencyKey: string,
    readonly reason: string,
  ) {
    super('Session 建立結果不確定，已保留原 Relay 節點的重試資訊。')
    this.name = 'SessionCreationOutcomeUnknownError'
  }
}

interface PendingSessionCreation {
  idempotencyKey: string
  endpoint: RelayEndpoint
}

export class VpsTransport extends EventEmitter {
  private state: TransportState = { ...IDLE_TRANSPORT_STATE }
  private socket: WebSocket | null = null
  private session: RelaySessionInfo | null = null
  private endpoint: RelayEndpoint | null = null
  private mode: VpsSessionMode = 'vps-p2p'
  private stopped = true
  private generation = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectDelay = RECONNECT_MIN_MS
  private restartTimer: NodeJS.Timeout | null = null
  private displayTimer: NodeJS.Timeout | null = null
  private displayBusy = false
  private displayPending = false
  private unsubscribeDisplay: (() => void) | null = null
  private lastAssetId: string | null | undefined
  private readonly seqByClient = new Map<string, number>()
  private readonly clientIds = new Set<string>()
  private readonly p2pClients = new Set<string>()
  private readonly relayClients = new Set<string>()
  private readonly closingPeers = new Set<string>()
  private readonly negotiatingPeers = new Set<string>()
  private readonly peerTimers = new Map<string, NodeJS.Timeout>()
  private readonly pendingMotions = new Map<string, number>()
  private motionTimer: NodeJS.Timeout | null = null
  private readonly maxP2pPeers: number
  private readonly motionFlushMs: number
  private fallbackCount = 0
  // Kept across retries (including stop/start of this transport instance) so
  // an unconfirmed create is only ever replayed on the node that may have
  // received it, with the same idempotency key.
  private pendingSessionCreation: PendingSessionCreation | null = null

  constructor(private readonly options: VpsTransportOptions) {
    super()
    this.maxP2pPeers = options.maxP2pPeers ?? P2P_VIEWER_LIMIT
    this.motionFlushMs = options.motionFlushMs ?? DEFAULT_MOTION_FLUSH_MS
  }

  getState(): TransportState {
    return { ...this.state }
  }

  async start(mode: ConnectionMode): Promise<void> {
    if (mode === 'quick') {
      throw new Error('VPS transport cannot run in quick mode.')
    }
    if (!this.stopped && this.mode === mode) {
      return
    }
    await this.stop()
    this.stopped = false
    this.mode = mode
    this.generation += 1
    this.setState({ vps: 'connecting', error: null })
    this.reconnectDelay = RECONNECT_MIN_MS
    try {
      await this.options.agent.start()
      await this.createSession()
      this.subscribeDisplay()
      this.connectHost()
    }
    catch (error) {
      const message = toMessage(error)
      this.setState({ vps: 'error', error: message })
      this.options.logger.error('VPS 連線建立失敗', { message })
      throw error
    }
  }

  async stop(): Promise<void> {
    const wasRunning = !this.stopped
    this.stopped = true
    this.generation += 1
    this.clearTimers()
    this.unsubscribeDisplay?.()
    this.unsubscribeDisplay = null
    this.closeSocket(1000, 'client shutdown')
    const session = this.session
    this.session = null
    // Wait for the DELETE so closing the app actually frees the session
    // instead of leaving it to the idle timeout.
    await this.releaseSession(session)
    this.endpoint = null
    this.resetClientState()
    this.options.sessionToken.invalidate()
    this.options.localServer.setPublicUrl(null)
    this.emit('join', null)
    try {
      await this.options.agent.stop()
    }
    catch {
      // The agent may already be gone.
    }
    if (wasRunning) {
      this.options.liveState.clear()
    }
    this.setState({ ...IDLE_TRANSPORT_STATE })
  }

  // The WebRTC renderer crashed: no peer can make progress any more, so move
  // them to relay fallback while the signaling socket is still alive.
  handleAgentCrash(): void {
    if (this.stopped) {
      return
    }
    for (const clientId of [
      ...this.p2pClients,
      ...this.negotiatingPeers,
    ]) {
      if (!this.closingPeers.has(clientId)) {
        this.failPeer(clientId, 'webrtc_agent_crashed')
      }
    }
  }

  handleAgentEvent(event: WebRtcEvent): void {
    if (this.stopped) {
      return
    }
    if (event.type === 'ready') {
      return
    }
    if (event.type === 'answer') {
      this.sendSignal(event.clientId, { kind: 'answer', sdp: event.sdp })
      return
    }
    if (event.type === 'ice') {
      this.sendSignal(event.clientId, { kind: 'ice', candidate: event.candidate })
      return
    }
    if (event.type === 'data') {
      if (isAudienceEvent(event.event)) {
        this.handleEvent(event.clientId, event.event, 'p2p')
      }
      return
    }
    if (event.type === 'error') {
      this.options.logger.warn('WebRTC peer error', {
        clientId: event.clientId,
        message: event.message,
      })
      if (!this.closingPeers.has(event.clientId)) {
        this.failPeer(event.clientId, 'webrtc_error')
      }
      return
    }
    if (event.type === 'state') {
      if (event.state === 'connected') {
        this.clearPeerTimer(event.clientId)
        this.negotiatingPeers.delete(event.clientId)
        this.p2pClients.add(event.clientId)
        this.relayClients.delete(event.clientId)
        this.closingPeers.delete(event.clientId)
        this.updateCounts()
      }
      else if (event.state === 'disconnected') {
        this.schedulePeerFailure(event.clientId)
      }
      else if (event.state === 'failed') {
        if (!this.closingPeers.has(event.clientId)) {
          this.failPeer(event.clientId, 'webrtc_failed')
        }
      }
      else if (event.state === 'closed') {
        this.clearPeerTimer(event.clientId)
        this.negotiatingPeers.delete(event.clientId)
        this.p2pClients.delete(event.clientId)
        this.closingPeers.delete(event.clientId)
        this.updateCounts()
      }
    }
  }

  private async createSession(): Promise<void> {
    const display = this.displayPayload()
    const pending = this.pendingSessionCreation
    // The key identifies the whole operation, including retries on another
    // node after a *definite* failure, and retries of an unconfirmed create
    // on the node that may already hold it.
    const idempotencyKey = pending?.idempotencyKey ?? randomUUID()
    const ordered = pending
      ? [pending.endpoint]
      : await this.orderedEndpoints()
    if (ordered.length === 0) {
      throw new Error('尚未設定任何 Relay 節點。')
    }

    let lastError: unknown = null
    for (const endpoint of ordered) {
      let created: CreateSessionResponse | null = null
      try {
        created = await this.createSessionOn(endpoint, idempotencyKey, display)
        this.endpoint = endpoint
        this.pendingSessionCreation = null
        this.adoptSession(created)
        return
      }
      catch (error) {
        if (created) {
          // The node did create a session but we could not adopt it; delete it
          // instead of leaving an orphan behind.
          await this.releaseSession({
            id: created.session.id,
            hostToken: created.hostToken,
            joinUrl: created.joinUrl,
            joinToken: '',
            expiresAt: created.session.expiresAt,
          }, endpoint)
          this.endpoint = null
        }
        if (error instanceof SessionCreationOutcomeUnknownError) {
          // The request may have reached this node. Another node has no
          // idempotency record for it, so switching would create a second
          // session; keep the state needed to retry here safely instead.
          this.pendingSessionCreation = { idempotencyKey, endpoint }
          this.options.logger.warn('Relay Session 建立結果不確定，保留原節點重試', {
            url: endpoint.url,
            message: toMessage(error),
          })
          throw error
        }
        lastError = error
        this.options.logger.warn('Relay 節點建立 Session 失敗', {
          url: endpoint.url,
          message: toMessage(error),
        })
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('無法在任一 Relay 節點建立 Session。')
  }

  private async orderedEndpoints(): Promise<RelayEndpoint[]> {
    const candidates = await this.options.relayPool.candidates()
    const ordered: RelayEndpoint[] = []
    const pinned = this.endpoint
      ? candidates.find(node => node.endpoint.url === this.endpoint?.url)?.endpoint
      : undefined
    if (pinned) {
      ordered.push(pinned)
    }
    for (const candidate of candidates) {
      if (!ordered.some(endpoint => endpoint.url === candidate.endpoint.url)) {
        ordered.push(candidate.endpoint)
      }
    }
    // If health checks all failed, still try every configured node once. A
    // probe can fail while the relay itself is reachable.
    if (this.endpoint && !ordered.some(endpoint => endpoint.url === this.endpoint?.url)) {
      ordered.push(this.endpoint)
    }
    for (const endpoint of this.options.relayPool.list()) {
      if (!ordered.some(entry => entry.url === endpoint.url)) {
        ordered.push(endpoint)
      }
    }
    return ordered
  }

  private async createSessionOn(
    endpoint: RelayEndpoint,
    idempotencyKey: string,
    display: StoredDisplay,
  ): Promise<CreateSessionResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      // The relay reuses the session if a previous POST succeeded but its
      // response was lost, instead of creating an orphan on timeout.
      'idempotency-key': idempotencyKey,
    }
    if (endpoint.hostKey) {
      headers['x-relay-host-key'] = endpoint.hostKey
    }
    let lastError: unknown = null
    // Set once an attempt could have reached the relay. From then on the
    // outcome is unknown, even if a later attempt fails definitively.
    let mayHaveReachedRelay = false
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let response: Response
      try {
        response = await fetch(new URL('/v1/sessions', endpoint.url), {
          method: 'POST',
          headers,
          body: JSON.stringify({ mode: this.mode, display }),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        })
      }
      catch (error) {
        if (requestMayHaveReachedRelay(error)) {
          mayHaveReachedRelay = true
        }
        lastError = error
        if (attempt === 1) {
          break
        }
        continue
      }
      if (!response.ok) {
        lastError = new RelayHttpError(response.status)
        // A 5xx (or an interrupted request) can happen after the session was
        // stored. A 4xx is a rejection before creation, so it is safe to try
        // another node.
        if (response.status >= 500 || response.status === 408 || response.status === 425) {
          mayHaveReachedRelay = true
          if (attempt === 1) {
            break
          }
          continue
        }
        if (mayHaveReachedRelay) {
          break
        }
        throw lastError
      }
      try {
        return parseCreated(await response.json())
      }
      catch (error) {
        // The relay answered 2xx, so it created the session even though the
        // body could not be understood.
        mayHaveReachedRelay = true
        lastError = error
        if (attempt === 1) {
          break
        }
      }
    }
    if (mayHaveReachedRelay) {
      throw new SessionCreationOutcomeUnknownError(
        endpoint,
        idempotencyKey,
        toMessage(lastError),
      )
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('Relay session request failed.')
  }

  private adoptSession(created: CreateSessionResponse): void {
    const parsed = new URL(created.joinUrl)
    const joinToken = parsed.searchParams.get('t')
    if (!joinToken) {
      throw new Error('Relay join URL is missing a token.')
    }
    this.session = {
      id: created.session.id,
      hostToken: created.hostToken,
      joinUrl: created.joinUrl,
      joinToken,
      expiresAt: created.session.expiresAt,
    }
    this.options.sessionToken.adopt(joinToken)
    this.lastAssetId = undefined
    if (created.session.reused !== true) {
      // A rebuilt session gets a new URL, so the QR code and short URL must be
      // regenerated. A reused session keeps the same join URL.
      this.options.localServer.setPublicUrl(created.joinUrl)
      this.emit('join', created.joinUrl)
    }
    this.options.logger.info('VPS session ready', {
      sessionId: created.session.id,
      mode: created.session.mode,
      reused: created.session.reused === true,
      relay: this.endpoint?.url,
    })
  }

  private subscribeDisplay(): void {
    this.unsubscribeDisplay?.()
    this.unsubscribeDisplay = this.options.wavingItems.subscribe((snapshot) => {
      this.scheduleDisplay(snapshot)
    })
    this.scheduleDisplay(this.options.wavingItems.snapshot())
  }

  private scheduleDisplay(snapshot: DisplaySnapshot): void {
    if (this.stopped || !this.session) {
      return
    }
    if (this.displayTimer) {
      clearTimeout(this.displayTimer)
    }
    this.displayTimer = setTimeout(() => {
      this.displayTimer = null
      void this.syncDisplay(snapshot)
    }, DISPLAY_DEBOUNCE_MS)
    this.displayTimer.unref?.()
  }

  private async syncDisplay(snapshot: DisplaySnapshot): Promise<void> {
    const session = this.session
    if (!session || this.stopped) {
      return
    }
    if (this.displayBusy) {
      this.displayPending = true
      return
    }
    this.displayBusy = true
    try {
      const settings = this.options.getSettings().wavingItem
      const assetId = settings.preset === 'custom'
        ? settings.customAssetId
        : null
      if (assetId !== this.lastAssetId) {
        await this.syncAsset(session, assetId)
        this.lastAssetId = assetId
      }
      const body = this.displayPayload()
      const url = this.relayUrl(`/v1/sessions/${session.id}/display`)
      if (!url) {
        return
      }
      const response = await fetch(url, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${session.hostToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      if (!response.ok) {
        throw new Error(`display_${response.status}`)
      }
    }
    catch (error) {
      this.options.logger.warn('VPS 顯示設定同步失敗', {
        message: toMessage(error),
      })
    }
    finally {
      this.displayBusy = false
      if (this.displayPending) {
        this.displayPending = false
        this.scheduleDisplay(snapshot)
      }
    }
  }

  private async syncAsset(session: RelaySessionInfo, assetId: string | null): Promise<void> {
    const endpoint = this.relayUrl(`/v1/sessions/${session.id}/asset`)
    if (!endpoint) {
      return
    }
    if (!assetId) {
      await fetch(endpoint, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${session.hostToken}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      return
    }
    const asset = this.options.wavingItems.readCurrentAsset()
    const response = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        'content-type': asset.contentType,
        'authorization': `Bearer ${session.hostToken}`,
      },
      body: new Uint8Array(asset.data),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new Error(`asset_${response.status}`)
    }
  }

  private relayUrl(pathname: string): URL | null {
    return this.endpoint
      ? new URL(pathname, this.endpoint.url)
      : null
  }

  private displayPayload(): StoredDisplay {
    const snapshot = this.options.wavingItems.snapshot()
    return {
      preset: snapshot.preset,
      color: snapshot.color,
      size: snapshot.size,
      swingAmplitude: snapshot.swingAmplitude,
      version: snapshot.version,
    }
  }

  private connectHost(): void {
    const session = this.session
    const relay = this.endpoint
    if (!session || !relay || this.stopped) {
      return
    }
    const url = new URL('/signal', relay.url)
    url.protocol = url.protocol === 'https:'
      ? 'wss:'
      : 'ws:'
    url.search = new URLSearchParams({
      session: session.id,
      role: 'host',
      v: String(PROTOCOL_VERSION),
      token: session.hostToken,
    }).toString()

    const generation = this.generation
    let socket: WebSocket
    try {
      socket = new WebSocket(url, { handshakeTimeout: 10_000 })
    }
    catch (error) {
      this.options.logger.warn('VPS WebSocket 建立失敗', {
        message: toMessage(error),
      })
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.on('open', () => {
      if (this.socket !== socket) {
        return
      }
      this.reconnectDelay = RECONNECT_MIN_MS
    })
    socket.on('message', (raw) => {
      if (this.socket !== socket || generation !== this.generation) {
        return
      }
      this.handleHostMessage(raw.toString())
    })
    socket.on('close', (code, reason) => {
      if (this.socket !== socket) {
        return
      }
      this.socket = null
      if (this.stopped) {
        return
      }
      this.options.logger.warn('VPS host WebSocket 已關閉', {
        code,
        reason: reason.toString(),
      })
      // 4004 means the relay no longer knows this session (for example after a
      // VPS restart wiped its in-memory store). 4000 is the session ending.
      if (code === 4000 || code === 4004) {
        this.scheduleRestart('session_closed')
        return
      }
      this.setState({ vps: 'reconnecting' })
      this.scheduleReconnect()
    })
    socket.on('error', (error) => {
      this.options.logger.warn('VPS host WebSocket 錯誤', {
        message: toMessage(error),
      })
    })
  }

  private handleHostMessage(text: string): void {
    let payload: unknown
    try {
      payload = JSON.parse(text)
    }
    catch {
      return
    }
    if (!isRecord(payload) || typeof payload.type !== 'string') {
      return
    }
    if (payload.type === 'welcome') {
      this.setState({ vps: 'online', error: null })
      return
    }
    if (payload.type === 'client-joined' && typeof payload.clientId === 'string') {
      this.addClient(payload.clientId)
      return
    }
    if (payload.type === 'client-left' && typeof payload.clientId === 'string') {
      this.removeClient(payload.clientId)
      return
    }
    if (payload.type === 'signal' && typeof payload.clientId === 'string' && isSignalData(payload.data)) {
      this.handleSignal(payload.clientId, payload.data)
      return
    }
    if (payload.type === 'relay' && typeof payload.clientId === 'string' && isAudienceEvent(payload.event)) {
      this.handleEvent(payload.clientId, payload.event, 'relay')
      return
    }
    if (payload.type === 'error' && typeof payload.message === 'string') {
      this.options.logger.warn('VPS relay 回報錯誤', { message: payload.message })
    }
  }

  private handleSignal(clientId: string, data: SignalData): void {
    if (data.kind === 'offer') {
      if (this.mode !== 'vps-p2p') {
        this.sendSignal(clientId, { kind: 'fallback', reason: 'relay_mode' })
        return
      }
      this.addClient(clientId)
      if (!this.p2pClients.has(clientId)
        && this.p2pClients.size + this.negotiatingPeers.size >= this.maxP2pPeers) {
        // Never let the host accumulate more PeerConnections than the P2P
        // capacity allows; the viewer stays on relay fallback in this session.
        this.sendSignal(clientId, { kind: 'fallback', reason: 'p2p_capacity' })
        return
      }
      this.closingPeers.delete(clientId)
      this.negotiatingPeers.add(clientId)
      this.options.agent.applyOffer(clientId, data.sdp)
      return
    }
    if (data.kind === 'ice') {
      this.options.agent.addIce(clientId, data.candidate)
      return
    }
    if (data.kind === 'fallback') {
      this.failPeer(clientId, data.reason || 'client_fallback')
    }
  }

  private sendSignal(clientId: string, data: SignalData): void {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return
    }
    try {
      socket.send(JSON.stringify({ type: 'signal', clientId, data }))
    }
    catch {
      // The close handler will reconnect.
    }
  }

  private addClient(clientId: string): void {
    if (!this.clientIds.has(clientId)) {
      this.clientIds.add(clientId)
      this.ensureDevice(clientId)
      this.updateCounts()
    }
  }

  private removeClient(clientId: string): void {
    this.clientIds.delete(clientId)
    this.p2pClients.delete(clientId)
    this.relayClients.delete(clientId)
    this.seqByClient.delete(clientId)
    this.pendingMotions.delete(clientId)
    this.negotiatingPeers.delete(clientId)
    this.clearPeerTimer(clientId)
    this.closingPeers.delete(clientId)
    this.options.agent.closePeer(clientId)
    this.options.liveState.remove(clientId)
    this.updateCounts()
  }

  private ensureDevice(clientId: string): void {
    if (this.options.liveState.has(clientId)) {
      return
    }
    const device = this.options.liveState.addDevice(clientId)
    if (!device) {
      this.options.logger.warn('VPS 觀眾數已達上限', { clientId })
    }
  }

  private handleEvent(clientId: string, event: AudienceEvent, source: 'p2p' | 'relay'): void {
    const seq = eventSeq(event)
    if (seq > 0) {
      const last = this.seqByClient.get(clientId) ?? -1
      if (seq <= last) {
        return
      }
      this.seqByClient.set(clientId, seq)
    }
    this.ensureDevice(clientId)
    if (event.type === 'motion') {
      this.queueMotion(clientId, event.gamma)
      if (source === 'p2p') {
        this.p2pClients.add(clientId)
        this.relayClients.delete(clientId)
        this.closingPeers.delete(clientId)
      }
      else {
        if (this.p2pClients.delete(clientId)) {
          this.fallbackCount += 1
        }
        this.relayClients.add(clientId)
      }
      this.updateCounts()
      return
    }
    if (event.type === 'heartbeat') {
      this.options.liveState.touch(clientId)
      return
    }
    this.options.liveState.remove(clientId)
    this.clientIds.delete(clientId)
    this.p2pClients.delete(clientId)
    this.relayClients.delete(clientId)
    this.seqByClient.delete(clientId)
    this.pendingMotions.delete(clientId)
    this.negotiatingPeers.delete(clientId)
    this.clearPeerTimer(clientId)
    this.options.agent.closePeer(clientId)
    this.updateCounts()
  }

  // Motion arrives at up to ~10 Hz per viewer. Only the newest value per
  // client matters for the current frame, so updates are coalesced and applied
  // together; the last value is always applied.
  private queueMotion(clientId: string, gamma: number): void {
    this.pendingMotions.set(clientId, gamma)
    if (this.motionTimer) {
      return
    }
    this.motionTimer = setTimeout(() => {
      this.motionTimer = null
      this.flushMotions()
    }, this.motionFlushMs)
    this.motionTimer.unref?.()
  }

  private flushMotions(): void {
    if (this.pendingMotions.size === 0) {
      return
    }
    const pending = [...this.pendingMotions]
    this.pendingMotions.clear()
    for (const [clientId, gamma] of pending) {
      this.options.liveState.update(clientId, { gamma })
    }
  }

  private failPeer(clientId: string, reason: string): void {
    this.clearPeerTimer(clientId)
    this.negotiatingPeers.delete(clientId)
    this.p2pClients.delete(clientId)
    this.relayClients.add(clientId)
    this.closingPeers.add(clientId)
    this.options.agent.closePeer(clientId)
    this.sendSignal(clientId, { kind: 'fallback', reason })
    this.fallbackCount += 1
    this.updateCounts()
  }

  private schedulePeerFailure(clientId: string): void {
    if (this.peerTimers.has(clientId)) {
      return
    }
    const timer = setTimeout(() => {
      this.peerTimers.delete(clientId)
      if (!this.p2pClients.has(clientId) && !this.stopped) {
        this.failPeer(clientId, 'webrtc_disconnected')
      }
    }, 5_000)
    timer.unref?.()
    this.peerTimers.set(clientId, timer)
  }

  private clearPeerTimer(clientId: string): void {
    const timer = this.peerTimers.get(clientId)
    if (timer) {
      clearTimeout(timer)
      this.peerTimers.delete(clientId)
    }
  }

  private updateCounts(): void {
    const p2pCount = this.p2pClients.size
    const relayCount = Math.max(0, this.clientIds.size - p2pCount)
    if (this.state.p2pCount === p2pCount
      && this.state.relayCount === relayCount
      && this.state.fallbackCount === this.fallbackCount) {
      return
    }
    this.state = {
      ...this.state,
      p2pCount,
      relayCount,
      fallbackCount: this.fallbackCount,
    }
    this.emitState()
  }

  private closeSocket(code: number, reason: string): void {
    const socket = this.socket
    this.socket = null
    if (!socket) {
      return
    }
    socket.removeAllListeners()
    socket.on('error', () => {})
    if (socket.readyState === WebSocket.CONNECTING) {
      socket.terminate()
      return
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.close(code, reason)
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return
    }
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(RECONNECT_MAX_MS, Math.round(delay * 1.7))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.reconnect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  // If the relay restarted, this session id is gone. The HTTP probe tells us
  // whether we can safely reuse the session or must create a new one.
  private async reconnect(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    if (await this.sessionStillValid(session)) {
      this.connectHost()
      return
    }
    this.scheduleRestart('session_gone')
  }

  private async sessionStillValid(session: RelaySessionInfo): Promise<boolean> {
    const url = this.relayUrl(`/v1/sessions/${session.id}/display`)
    if (!url) {
      return false
    }
    try {
      const response = await fetch(url, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${session.hostToken}`,
        },
        body: JSON.stringify(this.displayPayload()),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      return response.ok
    }
    catch {
      // Network is still down: keep retrying with the same session.
      return true
    }
  }

  private scheduleRestart(reason: string): void {
    if (this.stopped || this.restartTimer) {
      return
    }
    this.options.logger.warn('VPS session 已失效，準備重建', { reason })
    this.setState({ vps: 'reconnecting', error: 'Session 已失效，正在重新建立連線。' })
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      void this.restartSession()
    }, 1_000)
    this.restartTimer.unref?.()
  }

  private async restartSession(): Promise<void> {
    if (this.stopped) {
      return
    }
    this.generation += 1
    this.closeSocket(1000, 'session restart')
    const previous = this.session
    this.session = null
    void this.releaseSession(previous)
    this.resetClientState()
    this.options.sessionToken.invalidate()
    this.options.localServer.setPublicUrl(null)
    this.emit('join', null)
    try {
      await this.createSession()
      this.subscribeDisplay()
      this.connectHost()
    }
    catch (error) {
      this.setState({
        vps: 'error',
        error: toMessage(error),
      })
      this.scheduleRestart('restart_failed')
    }
  }

  private async releaseSession(session: RelaySessionInfo | null, endpoint: RelayEndpoint | null = this.endpoint): Promise<void> {
    if (!session || !endpoint) {
      return
    }
    const url = new URL(`/v1/sessions/${session.id}`, endpoint.url)
    try {
      await fetch(url, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${session.hostToken}` },
        signal: AbortSignal.timeout(3_000),
      })
    }
    catch {
      // The relay may already be unreachable while shutting down.
    }
  }

  private resetClientState(): void {
    for (const timer of this.peerTimers.values()) {
      clearTimeout(timer)
    }
    this.peerTimers.clear()
    if (this.motionTimer) {
      clearTimeout(this.motionTimer)
      this.motionTimer = null
    }
    this.pendingMotions.clear()
    // Existing PeerConnections are intentionally kept: they do not depend on
    // the relay session, so viewers already in P2P keep sending data even if
    // the session had to be rebuilt.
    this.seqByClient.clear()
    this.clientIds.clear()
    this.p2pClients.clear()
    this.relayClients.clear()
    this.closingPeers.clear()
    this.negotiatingPeers.clear()
    this.fallbackCount = 0
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.displayTimer) {
      clearTimeout(this.displayTimer)
      this.displayTimer = null
    }
    if (this.motionTimer) {
      clearTimeout(this.motionTimer)
      this.motionTimer = null
    }
    for (const timer of this.peerTimers.values()) {
      clearTimeout(timer)
    }
    this.peerTimers.clear()
  }

  private setState(patch: Partial<TransportState>): void {
    this.state = {
      ...this.state,
      ...patch,
    }
    this.emitState()
  }

  private emitState(): void {
    this.emit('state', this.getState())
  }
}

function parseCreated(value: unknown): CreateSessionResponse {
  if (!isRecord(value)
    || !isRecord(value.session)
    || typeof value.session.id !== 'string'
    || (value.session.mode !== 'vps-p2p' && value.session.mode !== 'vps-relay')
    || typeof value.hostToken !== 'string'
    || typeof value.joinUrl !== 'string') {
    throw new Error('Relay returned an invalid session response.')
  }
  const expiresAt = typeof value.session.expiresAt === 'number'
    ? value.session.expiresAt
    : Date.now()
  return {
    ok: value.ok === true,
    session: {
      id: value.session.id,
      mode: value.session.mode,
      expiresAt,
      reused: value.session.reused === true,
    },
    hostToken: value.hostToken,
    joinUrl: value.joinUrl,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// A request that never established a connection cannot have created a
// session. Everything else (timeout, reset, hang up, ...) is treated as
// possibly delivered, because the relay may have processed it before the
// failure.
function requestMayHaveReachedRelay(error: unknown): boolean {
  if (isTimeoutOrAbort(error)) {
    return true
  }
  const code = errorCode(error)
  if (code === 'ECONNREFUSED'
    || code === 'ENOTFOUND'
    || code === 'EAI_AGAIN'
    || code === 'EHOSTUNREACH'
    || code === 'ENETUNREACH') {
    return false
  }
  return true
}

function isTimeoutOrAbort(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const name = (error as { name?: unknown }).name
  if (name === 'TimeoutError' || name === 'AbortError') {
    return true
  }
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /timed? ?out|abort/i.test(message)
}

function errorCode(error: unknown): string | null {
  let current: unknown = error
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') {
      return code
    }
    current = (current as { cause?: unknown }).cause
  }
  return null
}

function toMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}
