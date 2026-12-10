import type { Buffer } from 'node:buffer'
import type { AppRuntimeState, ServiceState, TunnelState } from '../../types/ipc'
import type { PublicSettings, RendererWavingItemAsset, SettingsPatch } from '../../types/settings'
import type { ShortUrlState } from '../../types/shortUrl'
import type { AppDatabase } from './database'
import type { LocalServer } from './localServer'
import type { PublicServer } from './publicServer'
import type { SessionToken } from './sessionToken'
import type { SettingsStore } from './settings'
import type { CreatedShortUrl } from './shortUrl'
import type { TunnelController } from './tunnel'
import EventEmitter from 'node:events'
import QRCode from 'qrcode'
import { wavingItemEquals } from '../../types/settings'
import { LiveState } from './liveState'
import { createLocalServer } from './localServer'
import { createPublicServer } from './publicServer'
import { SessionToken as SessionTokenStore } from './sessionToken'
import { ShortUrlManager } from './shortUrl'
import { MockTunnelManager, TunnelManager } from './tunnel'
import { WavingItemStore } from './wavingItemStore'

export interface AppServiceOptions {
  settings: SettingsStore
  liveState: LiveState
  publicServer: PublicServer
  localServer: LocalServer
  sessionToken: SessionToken
  tunnel: TunnelController
  shortUrl: ShortUrlManager
  wavingItems: WavingItemStore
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
      shortUrl: this.options.shortUrl.getState(),
      deviceCount: this.deviceCount,
      updatedAt: Date.now(),
    }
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

    await this.startTunnel()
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
      publicUrl: null,
      startedAt: null,
      error: null,
    }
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
    this.tunnelState = {
      status: 'starting',
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.options.shortUrl.reset()
    this.options.localServer.setPublicUrl(null)
    this.emitState()
    await this.options.tunnel.start(this.options.publicPort)
    return this.getState()
  }

  async restartTunnel(): Promise<AppRuntimeState> {
    if (this.service.status !== 'running') {
      return this.startService()
    }
    this.tunnelState = {
      status: 'starting',
      publicUrl: null,
      startedAt: null,
      error: null,
    }
    this.options.shortUrl.reset()
    this.options.localServer.setPublicUrl(null)
    this.emitState()
    await this.options.tunnel.restart()
    return this.getState()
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
    const shortUrl = this.options.shortUrl.getState()
    const url = shortUrl.status === 'ready' && shortUrl.url
      ? shortUrl.url
      : this.options.localServer.getJoinUrl()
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

  handleTunnelUpdate(update: TunnelStateUpdateLike): void {
    const wasOnline = this.tunnelState.status === 'online'
    const previousUrl = this.tunnelState.publicUrl
    this.tunnelState = {
      status: update.status,
      publicUrl: update.publicUrl,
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
      }
      this.options.localServer.setPublicUrl(update.publicUrl)
    }
    else {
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
    this.options.shortUrl.reset()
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

interface TunnelStateUpdateLike {
  status: TunnelState['status']
  publicUrl: string | null
  error: string | null
  startedAt?: number | null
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
    shortUrl,
    wavingItems,
    db: input.db,
    logger: input.logger,
    publicPort: input.publicPort,
    localPort: input.localPort,
  })
  return appService
}
