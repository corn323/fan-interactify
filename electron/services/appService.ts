import type { Buffer } from 'node:buffer'
import type { ConnectionMode, TransportState, VpsLinkStatus } from '../../types/connection'
import type { AppRuntimeState, ServiceState, TunnelState, TunnelStatus } from '../../types/ipc'
import type { LiveSnapshot } from '../../types/live'
import type { PublicSettings, RendererWavingItemAsset, SettingsPatch } from '../../types/settings'
import type { ShortUrlState } from '../../types/shortUrl'
import type { WebRtcHost } from '../webrtcProtocol'
import type { AppDatabase } from './database'
import type { LocalServer } from './localServer'
import type { PublicServer } from './publicServer'
import type { RelayPool } from './relayPool'
import type { SessionToken } from './sessionToken'
import type { SettingsStore } from './settings'
import type { CreatedShortUrl } from './shortUrl'
import type { TunnelController } from './tunnel'
import type { VpsTransport } from './vpsTransport'
import EventEmitter from 'node:events'
import QRCode from 'qrcode'
import {
  IDLE_TRANSPORT_STATE,
  isConnectionMode,
  isVpsMode,
} from '../../types/connection'
import { wavingItemEquals } from '../../types/settings'
import { WebRtcAgent } from '../webrtcAgent'
import { LiveState } from './liveState'
import { createLocalServer } from './localServer'
import { createPublicServer } from './publicServer'
import { SessionToken as SessionTokenStore } from './sessionToken'
import { ShortUrlManager } from './shortUrl'
import { MockTunnelManager, TunnelManager } from './tunnel'
import { VpsTransport as VpsTransportImpl } from './vpsTransport'
import { WavingItemStore } from './wavingItemStore'

export interface AppServiceOptions {
  settings: SettingsStore
  liveState: LiveState
  publicServer: PublicServer
  localServer: LocalServer
  sessionToken: SessionToken
  quickTunnel: TunnelController
  vps: VpsTransport | null
  shortUrl: ShortUrlManager
  wavingItems: WavingItemStore
  logger: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
  publicPort: number
  localPort: number
  cleanupIntervalMs?: number
}

export class AppService extends EventEmitter {
  private service: ServiceState
  private tunnelState: TunnelState
  private transport: TransportState = { ...IDLE_TRANSPORT_STATE }
  private deviceCount = 0
  private cleanupTimer: NodeJS.Timeout
  private stateTimer: NodeJS.Timeout | null = null
  private liveTimer: NodeJS.Timeout | null = null
  private pendingLive: LiveSnapshot | null = null
  private qrCache: { url: string, dataUrl: string } | null = null
  private shuttingDown = false
  private activeMode: ConnectionMode

  constructor(private readonly options: AppServiceOptions) {
    super()
    this.service = {
      status: 'stopped',
      publicPort: options.publicPort,
      localPort: options.localPort,
      startedAt: null,
      error: null,
    }
    this.tunnelState = {
      status: 'disabled',
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.activeMode = options.settings.get().tunnelMode
    this.cleanupTimer = setInterval(() => this.options.liveState.cleanup(), options.cleanupIntervalMs ?? 5_000)
    this.cleanupTimer.unref?.()

    options.liveState.subscribe((snapshot) => {
      this.deviceCount = snapshot.devices.length
      if (this.listenerCount('live') > 0) {
        // The overlay updates at 20 FPS; the desktop UI does not need that
        // many full snapshots over IPC. Keep the newest one and send at most
        // four per second.
        this.pendingLive = snapshot
        if (!this.liveTimer) {
          this.liveTimer = setTimeout(() => {
            this.liveTimer = null
            const pending = this.pendingLive
            this.pendingLive = null
            if (pending) {
              this.emit('live', pending)
            }
          }, 250)
          this.liveTimer.unref?.()
        }
      }
      this.scheduleState()
    })

    options.vps?.on('state', (state: TransportState) => {
      this.handleVpsState(state)
    })
    options.vps?.on('join', (url: string | null) => {
      this.handleVpsJoin(url)
    })
  }

  getState(): AppRuntimeState {
    return {
      service: { ...this.service },
      tunnel: { ...this.tunnelState },
      transport: { ...this.transport },
      shortUrl: this.options.shortUrl.getState(),
      deviceCount: this.deviceCount,
      relayAvailable: this.relayAvailable,
      updatedAt: Date.now(),
    }
  }

  get relayAvailable(): boolean {
    return this.options.vps !== null
  }

  getShortUrlState(): ShortUrlState {
    return this.options.shortUrl.getState()
  }

  getPublicSettings(): PublicSettings {
    return this.options.settings.getPublic()
  }

  async saveSettings(patch: SettingsPatch): Promise<PublicSettings> {
    const before = this.options.settings.get()
    const updated = await this.options.settings.save(patch)
    if (updated.theme !== before.theme) {
      this.emit('theme', updated.theme)
    }
    if (!wavingItemEquals(updated.wavingItem, before.wavingItem)) {
      this.options.wavingItems.notifyChanged()
    }
    return updated
  }

  getWavingItemAsset(): RendererWavingItemAsset | null {
    return this.options.wavingItems.readRendererAsset()
  }

  async importWavingItemImage(buffer: Buffer): Promise<PublicSettings> {
    const assetId = this.options.wavingItems.writeCustomImage(buffer)
    const current = this.options.settings.get().wavingItem
    const updated = await this.saveSettings({
      wavingItem: { ...current, preset: 'custom', customAssetId: assetId },
    })
    this.options.wavingItems.pruneUnused(assetId)
    return updated
  }

  async startService(): Promise<AppRuntimeState> {
    if (this.service.status === 'running' || this.service.status === 'starting') {
      return this.getState()
    }
    this.service.status = 'starting'
    this.service.error = null
    this.service.startedAt = null
    this.options.sessionToken.rotate()
    this.options.shortUrl.reset()
    this.options.localServer.setPublicUrl(null)
    this.emitState()

    try {
      await this.options.publicServer.start()
    }
    catch (error) {
      this.service.status = 'error'
      this.service.error = portErrorMessage(error, this.options.publicPort, '觀眾服務')
      this.emitState()
      this.options.logger.error('公開伺服器啟動失敗', {
        message: toMessage(error),
      })
      return this.getState()
    }

    try {
      await this.options.localServer.start()
    }
    catch (error) {
      this.service.status = 'error'
      this.service.error = portErrorMessage(error, this.options.localPort, '本機控制服務')
      this.emitState()
      this.options.logger.error('本機伺服器啟動失敗', {
        message: toMessage(error),
      })
      await this.options.publicServer.stop()
      return this.getState()
    }

    this.service.status = 'running'
    this.service.startedAt = Date.now()
    this.emitState()

    const mode = this.options.settings.get().tunnelMode
    this.activeMode = mode
    await this.startTransport(mode)
    return this.getState()
  }

  async stopService(): Promise<AppRuntimeState> {
    if (this.service.status === 'stopped' || this.service.status === 'stopping') {
      return this.getState()
    }
    this.service.status = 'stopping'
    this.emitState()
    await this.stopTransport(this.activeMode)
    this.tunnelState = {
      status: 'disabled',
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.transport = { ...IDLE_TRANSPORT_STATE }
    this.options.shortUrl.reset()
    this.options.localServer.setPublicUrl(null)
    this.options.liveState.clear()
    await this.options.localServer.stop()
    await this.options.publicServer.stop()
    this.options.sessionToken.invalidate()
    this.qrCache = null
    this.service.status = 'stopped'
    this.service.startedAt = null
    this.service.error = null
    this.emitState()
    return this.getState()
  }

  async startTunnel(): Promise<AppRuntimeState> {
    if (this.service.status !== 'running') {
      return this.startService()
    }
    const mode = this.options.settings.get().tunnelMode
    this.activeMode = mode
    await this.startTransport(mode)
    return this.getState()
  }

  async restartTunnel(): Promise<AppRuntimeState> {
    if (this.service.status !== 'running') {
      return this.startService()
    }
    const mode = this.options.settings.get().tunnelMode
    this.activeMode = mode
    if (mode === 'quick') {
      this.options.shortUrl.reset()
      this.options.localServer.setPublicUrl(null)
      this.tunnelState = {
        status: 'starting',
        publicUrl: null,
        startedAt: null,
        error: null,
      }
      this.emitState()
      await this.options.quickTunnel.restart()
      return this.getState()
    }
    await this.stopTransport(mode)
    await this.startTransport(mode)
    return this.getState()
  }

  async setTunnelMode(mode: ConnectionMode): Promise<AppRuntimeState> {
    if (!isConnectionMode(mode)) {
      throw new Error('不支援的連線模式。')
    }
    const previous = this.options.settings.get().tunnelMode
    if (mode === previous) {
      return this.getState()
    }
    if (isVpsMode(mode) && !this.options.vps) {
      throw new Error('VPS 模式尚未設定 Relay 服務，請改用一般模式。')
    }
    if (this.service.status !== 'running') {
      await this.options.settings.save({ tunnelMode: mode })
      this.activeMode = mode
      return this.getState()
    }

    await this.stopTransport(this.activeMode)
    this.activeMode = mode
    try {
      const started = await this.startTransport(mode)
      if (!started) {
        throw new Error(this.tunnelState.error ?? '連線模式切換失敗。')
      }
      await this.options.settings.save({ tunnelMode: mode })
      return this.getState()
    }
    catch (error) {
      this.options.logger.warn('連線模式切換失敗，正在還原', {
        mode,
        message: toMessage(error),
      })
      await this.stopTransport(mode)
      await this.options.settings.save({ tunnelMode: previous })
      this.activeMode = previous
      await this.startTransport(previous)
      throw error instanceof Error
        ? error
        : new Error('連線模式切換失敗，已還原原本設定。')
    }
  }

  async generateShortUrl(force = false): Promise<ShortUrlState> {
    const target = this.options.localServer.getJoinUrl()
    const state = await this.options.shortUrl.ensure(target, { force })
    this.emitState()
    return state
  }

  clearDevices(): AppRuntimeState {
    this.options.liveState.clear()
    return this.getState()
  }

  getJoinUrl(): string | null {
    return this.options.localServer.getJoinUrl()
  }

  async getQrCode(): Promise<string | null> {
    const url = this.options.localServer.getJoinUrl()
    if (!url) {
      return null
    }
    if (this.qrCache?.url === url) {
      return this.qrCache.dataUrl
    }
    const dataUrl = await QRCode.toDataURL(url, {
      width: 512,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#2b2b27', light: '#f7f5ef' },
    })
    this.qrCache = { url, dataUrl }
    return dataUrl
  }

  resetSettings(): PublicSettings {
    const updated = this.options.settings.reset()
    this.emit('theme', updated.theme)
    this.options.wavingItems.notifyChanged()
    this.options.wavingItems.pruneUnused(null)
    return updated
  }

  handleTunnelUpdate(update: TunnelStateUpdateLike, mode: ConnectionMode = this.activeMode): void {
    if (mode !== this.activeMode) {
      return
    }
    const wasOnline = this.tunnelState.status === 'online'
    const previousUrl = this.tunnelState.publicUrl
    const pending = update.status === 'starting' || update.status === 'reconnecting'
    this.tunnelState = {
      status: update.status,
      publicUrl: pending
        ? previousUrl
        : update.publicUrl,
      error: update.error,
      startedAt: update.status === 'online'
        ? (wasOnline && previousUrl === update.publicUrl
            ? this.tunnelState.startedAt
            : (update.startedAt ?? Date.now()))
        : null,
    }
    if (update.status === 'online' && update.publicUrl) {
      if (previousUrl !== update.publicUrl) {
        this.options.shortUrl.reset()
        this.options.publicServer.notifyReconnect(update.publicUrl)
      }
      this.options.localServer.setPublicUrl(update.publicUrl)
    }
    else if (update.status === 'error' || update.status === 'disabled') {
      this.options.shortUrl.reset()
      this.options.localServer.setPublicUrl(null)
    }
    this.emitState()
  }

  get tunnelStatus(): TunnelState['status'] {
    return this.tunnelState.status
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) {
      return
    }
    this.shuttingDown = true
    clearInterval(this.cleanupTimer)
    if (this.stateTimer) {
      clearTimeout(this.stateTimer)
      this.stateTimer = null
    }
    if (this.liveTimer) {
      clearTimeout(this.liveTimer)
      this.liveTimer = null
    }
    this.pendingLive = null
    this.options.shortUrl.reset()
    this.removeAllListeners()
    await this.stopTransport(this.activeMode)
    this.options.liveState.clear()
    await this.options.localServer.stop()
    await this.options.publicServer.stop()
    this.options.sessionToken.invalidate()
  }

  private async startTransport(mode: ConnectionMode): Promise<boolean> {
    if (isVpsMode(mode)) {
      return this.startVps(mode)
    }
    return this.startQuick()
  }

  private async stopTransport(mode: ConnectionMode): Promise<void> {
    if (isVpsMode(mode)) {
      await this.options.vps?.stop()
      this.transport = { ...IDLE_TRANSPORT_STATE }
      return
    }
    await this.options.quickTunnel.stop()
  }

  private async startQuick(): Promise<boolean> {
    this.transport = { ...IDLE_TRANSPORT_STATE }
    this.options.sessionToken.rotate()
    this.options.shortUrl.reset()
    this.options.localServer.setPublicUrl(null)
    this.tunnelState = {
      status: 'starting',
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.emitState()
    try {
      await this.options.quickTunnel.start(this.options.publicPort)
    }
    catch (error) {
      this.tunnelState = {
        status: 'error',
        publicUrl: null,
        startedAt: null,
        error: toMessage(error),
      }
      this.emitState()
      return false
    }
    return this.tunnelState.status !== 'error'
  }

  private async startVps(mode: ConnectionMode): Promise<boolean> {
    if (!this.options.vps) {
      this.tunnelState = {
        status: 'error',
        publicUrl: null,
        startedAt: null,
        error: 'VPS 模式尚未設定 Relay 服務。',
      }
      this.emitState()
      return false
    }
    this.transport = {
      ...IDLE_TRANSPORT_STATE,
      vps: 'connecting',
    }
    this.options.shortUrl.reset()
    this.options.localServer.setPublicUrl(null)
    this.tunnelState = {
      status: 'starting',
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.emitState()
    try {
      await this.options.vps.start(mode)
      this.tunnelState = {
        status: 'online',
        publicUrl: this.options.localServer.getJoinUrl(),
        startedAt: this.tunnelState.startedAt ?? Date.now(),
        error: null,
      }
      this.emitState()
      return true
    }
    catch (error) {
      this.tunnelState = {
        status: 'error',
        publicUrl: null,
        startedAt: null,
        error: toMessage(error),
      }
      this.emitState()
      return false
    }
  }

  private handleVpsJoin(url: string | null): void {
    const previous = this.tunnelState.publicUrl
    if (!url) {
      this.tunnelState = {
        ...this.tunnelState,
        publicUrl: null,
        startedAt: null,
      }
      this.options.shortUrl.reset()
      this.emitState()
      return
    }
    const changed = previous !== url
    this.tunnelState = {
      status: 'online',
      publicUrl: url,
      startedAt: changed
        ? Date.now()
        : (this.tunnelState.startedAt ?? Date.now()),
      error: null,
    }
    if (changed) {
      this.options.shortUrl.reset()
      this.options.publicServer.notifyReconnect(url)
    }
    this.emitState()
  }

  private handleVpsState(state: TransportState): void {
    this.transport = { ...state }
    if (state.vps !== 'disabled') {
      const status = tunnelStatusForVps(state.vps)
      const url = this.options.localServer.getJoinUrl() ?? this.tunnelState.publicUrl
      this.tunnelState = {
        status,
        publicUrl: status === 'error'
          ? this.tunnelState.publicUrl
          : url,
        startedAt: status === 'online'
          ? (this.tunnelState.startedAt ?? Date.now())
          : null,
        error: state.error ?? (status === 'error'
          ? this.tunnelState.error
          : null),
      }
    }
    this.emitState()
  }

  private scheduleState(): void {
    if (this.stateTimer || this.shuttingDown) {
      return
    }
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null
      this.emitState()
    }, 200)
    this.stateTimer.unref?.()
  }

  private emitState(): void {
    this.emit('state', this.getState())
  }
}

interface TunnelStateUpdateLike {
  status: TunnelStatus
  publicUrl: string | null
  error: string | null
  startedAt?: number | null
}

function tunnelStatusForVps(status: VpsLinkStatus): TunnelStatus {
  if (status === 'connecting' || status === 'offline') {
    return 'starting'
  }
  if (status === 'reconnecting') {
    return 'reconnecting'
  }
  if (status === 'online') {
    return 'online'
  }
  if (status === 'disabled') {
    return 'disabled'
  }
  return 'error'
}

function portErrorMessage(error: unknown, port: number, label: string): string {
  const message = toMessage(error)
  if (message.includes('EADDRINUSE')) {
    return `連接埠 ${port} 已被其他程式占用，無法啟動${label}。請關閉占用該連接埠的程式後再試。`
  }
  if (message.includes('EACCES')) {
    return `沒有權限使用連接埠 ${port}，請嘗試重新啟動應用程式。`
  }
  return `${label}啟動失敗：${message.slice(0, 160)}`
}

function toMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}

export function createAppService(input: {
  db: AppDatabase
  settings: SettingsStore
  publicPort: number
  localPort: number
  audienceDir: string
  interactionDir: string
  wavingItemsDir: string
  simulatorDir?: string
  devMode?: boolean
  mockTunnel?: boolean
  cloudflaredPath: string
  relayPool?: RelayPool | null
  webrtc?: { preload: string, page: string } | null
  agent?: WebRtcHost | null
  shortUrlCreate?: (target: string) => Promise<CreatedShortUrl>
  logger: AppServiceOptions['logger']
}): AppService {
  const liveState = new LiveState()
  const sessionToken = new SessionTokenStore()
  const wavingItems = new WavingItemStore({
    publicDir: input.audienceDir,
    assetsDir: input.wavingItemsDir,
    getSettings: () => input.settings.get().wavingItem,
  })
  const publicServer = createPublicServer({
    port: input.publicPort,
    audienceDir: input.audienceDir,
    interactionDir: input.interactionDir,
    liveState,
    sessionToken,
    wavingItems,
    log: input.logger,
  })
  const localServer = createLocalServer({
    port: input.localPort,
    publicPort: input.publicPort,
    audienceDir: input.audienceDir,
    interactionDir: input.interactionDir,
    simulatorDir: input.simulatorDir,
    devMode: input.devMode,
    liveState,
    sessionToken,
    wavingItems,
    log: input.logger,
  })
  const shortUrl = new ShortUrlManager({
    create: input.shortUrlCreate,
    logger: input.logger,
  })
  let appService: AppService
  const quickTunnel: TunnelController = input.mockTunnel
    ? new MockTunnelManager({
        mode: 'quick',
        logger: input.logger,
        onState: update => appService?.handleTunnelUpdate(update, 'quick'),
      })
    : new TunnelManager({
        mode: 'quick',
        binaryPath: input.cloudflaredPath,
        logger: input.logger,
        onState: update => appService?.handleTunnelUpdate(update, 'quick'),
      })
  let vps: VpsTransport | null = null
  if (input.relayPool && input.relayPool.size > 0) {
    const agent = input.agent
      ?? (input.webrtc
        ? new WebRtcAgent({
            preload: input.webrtc.preload,
            page: input.webrtc.page,
            logger: input.logger,
            onEvent: event => vps?.handleAgentEvent(event),
            onCrash: () => vps?.handleAgentCrash(),
          })
        : null)
    if (agent) {
      vps = new VpsTransportImpl({
        relayPool: input.relayPool,
        localServer,
        sessionToken,
        liveState,
        wavingItems,
        getSettings: () => ({ wavingItem: input.settings.get().wavingItem }),
        agent,
        logger: input.logger,
      })
    }
  }
  appService = new AppService({
    settings: input.settings,
    liveState,
    publicServer,
    localServer,
    sessionToken,
    quickTunnel,
    vps,
    shortUrl,
    wavingItems,
    logger: input.logger,
    publicPort: input.publicPort,
    localPort: input.localPort,
  })
  return appService
}
