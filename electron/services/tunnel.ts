import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import type { TunnelStatus } from '../../types/ipc'
import type { TunnelProvider } from '../../types/settings'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'

export interface TunnelStateUpdate {
  status: TunnelStatus
  provider: TunnelProvider
  publicUrl: string | null
  error: string | null
}

export interface TunnelController {
  readonly url: string | null
  start: (provider: TunnelProvider, port: number, ngrokToken?: string | null) => Promise<void>
  restart: () => Promise<void>
  stop: (resetState?: boolean) => Promise<void>
}

export interface TunnelManagerOptions {
  binaryPath: string
  onState: (update: TunnelStateUpdate) => void
  logger: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
  onUrl?: (url: string | null) => void
  startTimeoutMs?: number
  maxBackoffMs?: number
}

interface NgrokListenerLike {
  url: () => string | null
  close: () => Promise<void> | void
}

export function buildCloudflaredArgs(port: number): string[] {
  return [
    'tunnel',
    '--url',
    `http://127.0.0.1:${port}`,
    '--no-autoupdate',
  ]
}

const URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi

export function parseCloudflaredUrl(text: string): string | null {
  URL_PATTERN.lastIndex = 0
  const matches = text.match(URL_PATTERN)
  if (!matches || matches.length === 0) {
    return null
  }
  return matches[matches.length - 1]!.toLowerCase()
}

export class TunnelManager implements TunnelController {
  private child: ChildProcess | null = null
  private ngrokListener: NgrokListenerLike | null = null
  private desired = false
  private provider: TunnelProvider = 'cloudflare'
  private port = 0
  private ngrokToken: string | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private attempts = 0
  private currentUrl: string | null = null
  private stopping = false

  constructor(private readonly options: TunnelManagerOptions) {}

  get url(): string | null {
    return this.currentUrl
  }

  get activeProvider(): TunnelProvider {
    return this.provider
  }

  get isDesired(): boolean {
    return this.desired
  }

  async start(provider: TunnelProvider, port: number, ngrokToken?: string | null): Promise<void> {
    await this.stop(false)
    this.desired = true
    this.stopping = false
    this.provider = provider
    this.port = port
    this.ngrokToken = ngrokToken ?? null
    this.attempts = 0
    if (provider === 'ngrok') {
      await this.startNgrok()
      return
    }
    this.startCloudflared()
  }

  async restart(): Promise<void> {
    const provider = this.provider
    const port = this.port
    const token = this.ngrokToken
    await this.stop(false)
    await this.start(provider, port, token)
  }

  async stop(resetState = true): Promise<void> {
    this.desired = false
    this.stopping = true
    this.clearTimers()
    this.currentUrl = null
    this.options.onUrl?.(null)

    if (this.child) {
      await killProcessTree(this.child)
      this.child = null
    }
    if (this.ngrokListener) {
      try {
        await this.ngrokListener.close()
      }
      catch {
        // The listener may already be closed.
      }
      this.ngrokListener = null
    }
    this.stopping = false
    if (resetState) {
      this.emit('disabled', null, null)
    }
  }

  private emit(status: TunnelStatus, url: string | null, error: string | null): void {
    if (url !== this.currentUrl) {
      this.currentUrl = url
      this.options.onUrl?.(url)
    }
    this.options.onState({
      status,
      provider: this.provider,
      publicUrl: url,
      error,
    })
  }

  private clearTimers(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }

  private startCloudflared(): void {
    if (!this.desired) {
      return
    }
    this.emit(this.attempts === 0
      ? 'starting'
      : 'reconnecting', null, null)

    if (!fs.existsSync(this.options.binaryPath)) {
      this.options.logger.error('找不到 cloudflared 執行檔', { path: this.options.binaryPath })
      this.emit('error', null, '找不到 Cloudflare Tunnel 元件，請重新安裝應用程式。')
      return
    }

    let output = ''
    const child = spawn(this.options.binaryPath, buildCloudflaredArgs(this.port), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child

    const handleOutput = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      output = `${output}${text}`.slice(-16_384)
      const url = parseCloudflaredUrl(text) ?? parseCloudflaredUrl(output)
      if (url) {
        if (this.startupTimer) {
          clearTimeout(this.startupTimer)
          this.startupTimer = null
        }
        if (url !== this.currentUrl) {
          this.attempts = 0
          this.options.logger.info('Cloudflare 公開網址已建立', { url })
          this.emit('online', url, null)
        }
      }
    }

    child.stdout?.on('data', handleOutput)
    child.stderr?.on('data', handleOutput)

    this.startupTimer = setTimeout(() => {
      if (!this.desired || this.currentUrl) {
        return
      }
      this.options.logger.warn('Cloudflare Tunnel 啟動逾時，將重新嘗試')
      void killProcessTree(child)
    }, this.options.startTimeoutMs ?? 35_000)
    this.startupTimer.unref?.()

    child.on('error', (error) => {
      if (this.child === child) {
        this.child = null
      }
      if (this.startupTimer) {
        clearTimeout(this.startupTimer)
        this.startupTimer = null
      }
      if (!this.desired || this.stopping) {
        return
      }
      this.desired = false
      this.options.logger.error('Cloudflare Tunnel 程序錯誤', { message: error.message })
      this.emit('error', null, '無法啟動 Cloudflare Tunnel 元件，請確認程式已正確安裝後再試。')
    })

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null
      }
      if (this.startupTimer) {
        clearTimeout(this.startupTimer)
        this.startupTimer = null
      }
      if (!this.desired || this.stopping) {
        return
      }
      this.attempts += 1
      const delay = Math.min(this.options.maxBackoffMs ?? 30_000, 1_000 * 2 ** Math.min(this.attempts - 1, 5))
      const message = this.attempts >= 3
        ? '公開連線中斷，正在重新連線。若持續失敗，請檢查網路或防火牆。'
        : '正在重新建立公開連線…'
      this.options.logger.warn('Cloudflare Tunnel 已結束，準備重試', { code, signal, delay })
      this.emit('reconnecting', null, message)
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        this.startCloudflared()
      }, delay)
      this.restartTimer.unref?.()
    })
  }

  private async startNgrok(): Promise<void> {
    if (!this.desired) {
      return
    }
    if (!this.ngrokToken) {
      this.emit('error', null, '尚未設定 Ngrok Token。請到設定頁填入 Token，或改用免設定的 Cloudflare 快速通道。')
      return
    }
    this.emit('starting', null, null)
    try {
      const ngrok = await import('@ngrok/ngrok')
      const listener = await ngrok.forward({
        addr: this.port,
        authtoken: this.ngrokToken,
        proto: 'http',
      }) as unknown as NgrokListenerLike
      if (!this.desired) {
        await listener.close()
        return
      }
      const url = listener.url()
      if (!url) {
        throw new Error('Ngrok 未回傳公開網址')
      }
      this.ngrokListener = listener
      this.options.logger.info('Ngrok 公開網址已建立', { url })
      this.emit('online', url, null)
    }
    catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error)
      this.options.logger.error('Ngrok 啟動失敗', { message })
      this.emit('error', null, `Ngrok 啟動失敗：${friendlyNgrokError(message)}`)
    }
  }
}

export interface MockTunnelOptions {
  onState: (update: TunnelStateUpdate) => void
  logger: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
}

export class MockTunnelManager implements TunnelController {
  private provider: TunnelProvider = 'cloudflare'
  private currentUrl: string | null = null
  private timer: NodeJS.Timeout | null = null
  private sequence = 0

  constructor(private readonly options: MockTunnelOptions) {}

  get url(): string | null {
    return this.currentUrl
  }

  async start(provider: TunnelProvider): Promise<void> {
    await this.stop(false)
    this.provider = provider
    this.options.logger.info('使用測試用 Mock Tunnel')
    this.options.onState({
      status: 'starting',
      provider,
      publicUrl: null,
      error: null,
    })
    this.timer = setTimeout(() => {
      this.timer = null
      this.sequence += 1
      this.currentUrl = `https://mock-${this.sequence}.trycloudflare.test`
      this.options.onState({
        status: 'online',
        provider: this.provider,
        publicUrl: this.currentUrl,
        error: null,
      })
    }, 30)
    this.timer.unref?.()
  }

  async restart(): Promise<void> {
    await this.start(this.provider)
  }

  async stop(resetState = true): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.currentUrl = null
    if (resetState) {
      this.options.onState({
        status: 'disabled',
        provider: this.provider,
        publicUrl: null,
        error: null,
      })
    }
  }
}

function friendlyNgrokError(message: string): string {
  const lower = message.toLowerCase()
  if (lower.includes('authentication') || lower.includes('token') || lower.includes('401')) {
    return 'Token 無效，請確認後重新輸入。'
  }
  if (lower.includes('enotfound') || lower.includes('network') || lower.includes('econn')) {
    return '無法連線到 Ngrok，請檢查網路。'
  }
  return message.slice(0, 200)
}

export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (!pid || child.exitCode !== null) {
    return
  }
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', [
        '/pid',
        String(pid),
        '/T',
        '/F',
      ], { windowsHide: true })
      killer.on('exit', () => resolve())
      killer.on('error', () => resolve())
    })
    return
  }
  try {
    child.kill('SIGTERM')
  }
  catch {
    return
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      }
      catch {
        // Already gone.
      }
      resolve()
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}
