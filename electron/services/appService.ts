import type { AppRuntimeState, ServiceState, TunnelState } from '../../types/ipc'
import type { PublicSettings, SettingsPatch, TunnelProvider } from '../../types/settings'
import type { AppDatabase } from './database'
import type { LocalServer } from './localServer'
import type { PublicServer } from './publicServer'
import type { SessionToken } from './sessionToken'
import type { SettingsStore } from './settings'
import type { TunnelController } from './tunnel'
import EventEmitter from 'node:events'
import QRCode from 'qrcode'
import { LiveState } from './liveState'
import { createLocalServer } from './localServer'
import { createPublicServer } from './publicServer'
import { SessionToken as SessionTokenStore } from './sessionToken'
import { MockTunnelManager, TunnelManager } from './tunnel'

export interface AppServiceOptions {
  settings: SettingsStore
  liveState: LiveState
  publicServer: PublicServer
  localServer: LocalServer
  sessionToken: SessionToken
  tunnel: TunnelController
  db: AppDatabase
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
  private deviceCount = 0
  private cleanupTimer: NodeJS.Timeout
  private stateTimer: NodeJS.Timeout | null = null
  private qrCache: { url: string, dataUrl: string } | null = null
  private shuttingDown = false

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
      provider: options.settings.get().tunnelProvider,
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.cleanupTimer = setInterval(() => this.options.liveState.cleanup(), options.cleanupIntervalMs ?? 5_000)
    this.cleanupTimer.unref?.()

    options.liveState.subscribe((snapshot) => {
      this.deviceCount = snapshot.devices.length
      if (this.listenerCount('live') > 0) {
        this.emit('live', snapshot)
      }
      this.scheduleState()
    })
  }

  getState(): AppRuntimeState {
    return {
      service: { ...this.service },
      tunnel: { ...this.tunnelState },
      deviceCount: this.deviceCount,
      updatedAt: Date.now(),
    }
  }

  getPublicSettings(): PublicSettings {
    return this.options.settings.getPublic()
  }

  async saveSettings(patch: SettingsPatch): Promise<PublicSettings> {
    const before = this.options.settings.get()
    const updated = await this.options.settings.save(patch)
    const providerChanged = before.tunnelProvider !== updated.tunnelProvider
    const tokenChanged = patch.ngrokToken !== undefined
    if (updated.theme !== before.theme) {
      this.emit('theme', updated.theme)
    }
    if ((providerChanged || tokenChanged) && (this.tunnelState.status !== 'disabled')) {
      void this.restartTunnel()
    }
    return updated
  }

  async initialize(): Promise<void> {
    const settings = this.options.settings.get()
    if (settings.autoStartService) {
      await this.startService(settings.autoStartTunnel)
    }
  }

  async startService(withTunnel = true): Promise<AppRuntimeState> {
    if (this.service.status === 'running' || this.service.status === 'starting') {
      return this.getState()
    }
    this.service.status = 'starting'
    this.service.error = null
    this.service.startedAt = null
    this.options.sessionToken.rotate()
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

    if (withTunnel) {
      await this.startTunnel()
    }
    return this.getState()
  }

  async stopService(): Promise<AppRuntimeState> {
    if (this.service.status === 'stopped' || this.service.status === 'stopping') {
      return this.getState()
    }
    this.service.status = 'stopping'
    this.emitState()
    await this.options.tunnel.stop()
    this.tunnelState = {
      status: 'disabled',
      provider: this.options.settings.get().tunnelProvider,
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.options.localServer.setPublicUrl(null)
    this.options.liveState.clear()
    await this.options.localServer.stop()
    await this.options.publicServer.stop()
    this.options.sessionToken.invalidate()
    this.service.status = 'stopped'
    this.service.startedAt = null
    this.service.error = null
    this.emitState()
    return this.getState()
  }

  async startTunnel(): Promise<AppRuntimeState> {
    if (this.service.status !== 'running') {
      return this.startService(true)
    }
    const settings = this.options.settings.get()
    const provider: TunnelProvider = settings.tunnelProvider
    this.tunnelState = {
      status: 'starting',
      provider,
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.emitState()
    await this.options.tunnel.start(provider, this.options.publicPort, settings.ngrokToken)
    return this.getState()
  }

  async restartTunnel(): Promise<AppRuntimeState> {
    if (this.service.status !== 'running') {
      return this.startService()
    }
    const settings = this.options.settings.get()
    this.tunnelState = {
      status: 'starting',
      provider: settings.tunnelProvider,
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.options.localServer.setPublicUrl(null)
    this.emitState()
    await this.options.tunnel.restart()
    return this.getState()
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
      color: { dark: '#0b1220', light: '#ffffff' },
    })
    this.qrCache = { url, dataUrl }
    return dataUrl
  }

  resetSettings(): PublicSettings {
    const updated = this.options.settings.reset()
    this.emit('theme', updated.theme)
    if (this.tunnelState.status !== 'disabled') {
      void this.restartTunnel()
    }
    return updated
  }

  handleTunnelUpdate(update: Omit<TunnelState, 'startedAt'> & { startedAt?: number | null }): void {
    const wasOnline = this.tunnelState.status === 'online'
    this.tunnelState = {
      status: update.status,
      provider: update.provider,
      publicUrl: update.publicUrl,
      error: update.error,
      startedAt: update.status === 'online'
        ? (wasOnline
            ? this.tunnelState.startedAt
            : (update.startedAt ?? Date.now()))
        : null,
    }
    if (update.status === 'online' && update.publicUrl) {
      this.options.settings.setLastPublicUrl(update.publicUrl)
      this.options.localServer.setPublicUrl(update.publicUrl)
    }
    else if (update.status !== 'online') {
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
    this.removeAllListeners()
    await this.options.tunnel.stop()
    this.options.liveState.clear()
    await this.options.localServer.stop()
    await this.options.publicServer.stop()
    this.options.sessionToken.invalidate()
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
  simulatorDir?: string
  devMode?: boolean
  mockTunnel?: boolean
  cloudflaredPath: string
  logger: AppServiceOptions['logger']
}): AppService {
  const liveState = new LiveState()
  const sessionToken = new SessionTokenStore()
  const publicServer = createPublicServer({
    port: input.publicPort,
    audienceDir: input.audienceDir,
    interactionDir: input.interactionDir,
    liveState,
    sessionToken,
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
    log: input.logger,
  })
  let appService: AppService
  const tunnel: TunnelController = input.mockTunnel
    ? new MockTunnelManager({
        logger: input.logger,
        onState: update => appService?.handleTunnelUpdate(update),
      })
    : new TunnelManager({
        binaryPath: input.cloudflaredPath,
        logger: input.logger,
        onState: update => appService?.handleTunnelUpdate(update),
      })
  appService = new AppService({
    settings: input.settings,
    liveState,
    publicServer,
    localServer,
    sessionToken,
    tunnel,
    db: input.db,
    logger: input.logger,
    publicPort: input.publicPort,
    localPort: input.localPort,
  })
  return appService
}
