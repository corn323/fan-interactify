import type { Buffer } from 'node:buffer'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { ManagedTunnelSessionCreated, TurnstileTokenProvider } from '../../types/managedTunnel'
import type { TunnelController, TunnelStateUpdate } from './tunnel'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'
import { isValidTurnstileToken } from '../../types/managedTunnel'
import { killProcessTree } from './tunnel'

export const MANAGED_TUNNEL_WORKER_URL_ENV = 'FAN_INTERACTIFY_MANAGED_TUNNEL_URL'
export const MANAGED_TUNNEL_DEFAULT_WORKER_URL = ''

const API_PREFIX = '/v1'
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
const DEFAULT_START_TIMEOUT_MS = 40_000
const DEFAULT_VERIFY_TIMEOUT_MS = 20_000
const DELETE_ATTEMPTS = 2

export function resolveManagedTunnelWorkerUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env[MANAGED_TUNNEL_WORKER_URL_ENV] ?? MANAGED_TUNNEL_DEFAULT_WORKER_URL).trim()
  if (!value) {
    return null
  }
  try {
    const url = new URL(value)
    const isLocal = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
      return null
    }
    if (url.username || url.password || url.search || url.hash) {
      return null
    }
    return url.toString().replace(/\/+$/, '')
  }
  catch {
    return null
  }
}

export function buildManagedCloudflaredArgs(): string[] {
  return ['tunnel', '--no-autoupdate', 'run']
}

export function buildManagedTunnelEnv(baseEnv: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    TUNNEL_TOKEN: token,
  }
}

export type ManagedTunnelErrorCode
  = | 'invalid_response'
    | 'network'
    | 'rate_limited'
    | 'service_unavailable'
    | 'turnstile'
    | 'turnstile_expired'
    | 'unauthorized'
    | 'unknown'

export class ManagedTunnelApiError extends Error {
  readonly code: ManagedTunnelErrorCode

  constructor(code: ManagedTunnelErrorCode, message: string) {
    super(message)
    this.name = 'ManagedTunnelApiError'
    this.code = code
  }
}

export interface ManagedTunnelClient {
  createSession: (options?: { turnstileToken?: string }) => Promise<ManagedTunnelSessionCreated>
  deleteSession: (id: string, secret: string) => Promise<void>
}

export interface ManagedTunnelClientOptions {
  workerUrl: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validHostname(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) {
    return false
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) || value === 'localhost' || value.endsWith('.localhost')) {
    return false
  }
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value)
}

const SERVER_ERROR_MESSAGES: Record<string, string> = {
  capacity_limit: '目前高人數連線已滿，請稍後再試。',
  daily_limit: '今日高人數連線額度已用完，請改用一般模式。',
  account_capacity: 'Cloudflare 帳號的 Tunnel 數量已接近安全上限，請稍後再試或改用一般模式。',
  capacity_unverified: '目前無法確認 Cloudflare 帳號容量，請稍後再試。',
  rate_limited: '管理服務忙碌中，請稍後再試。',
  worker_budget_exhausted: '管理服務今日請求額度已用完，請改用一般模式。',
  turnstile_failed: '人機驗證失敗，請重新嘗試。',
  turnstile_expired: '人機驗證已過期，請重新嘗試。',
  cleanup_failed: '遠端資源暫時無法刪除，會在到期後自動清理。',
  not_configured: '管理服務尚未完成設定。',
}

function serverErrorCode(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.error)) {
    return null
  }
  return typeof payload.error.code === 'string'
    ? payload.error.code
    : null
}

function apiError(status: number, payload?: unknown): ManagedTunnelApiError {
  const serverCode = serverErrorCode(payload)
  const serverMessage = serverCode
    ? SERVER_ERROR_MESSAGES[serverCode]
    : undefined
  if (serverCode === 'turnstile_expired') {
    return new ManagedTunnelApiError('turnstile_expired', serverMessage ?? '人機驗證已過期，請重新嘗試。')
  }
  if (serverCode === 'turnstile_failed') {
    return new ManagedTunnelApiError('turnstile', serverMessage ?? '人機驗證失敗，請重新嘗試。')
  }
  if (serverMessage) {
    if (status === 429) {
      return new ManagedTunnelApiError('rate_limited', serverMessage)
    }
    if (status >= 500) {
      return new ManagedTunnelApiError('service_unavailable', serverMessage)
    }
    return new ManagedTunnelApiError('unknown', serverMessage)
  }
  if (status === 401 || status === 403) {
    return new ManagedTunnelApiError('unauthorized', '管理服務拒絕了此次請求。')
  }
  if (status === 429) {
    return new ManagedTunnelApiError('rate_limited', '管理服務忙碌中，請稍後再試。')
  }
  if (status >= 500) {
    return new ManagedTunnelApiError('service_unavailable', '管理服務暫時無法使用，請稍後再試或改用一般模式。')
  }
  return new ManagedTunnelApiError('unknown', '管理服務無法完成此次請求，請稍後再試。')
}

export function createManagedTunnelClient(options: ManagedTunnelClientOptions): ManagedTunnelClient {
  const base = options.workerUrl.replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await fetchImpl(`${base}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          ...init.headers,
        },
      })
    }
    catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.message.includes('aborted'))) {
        throw new ManagedTunnelApiError('network', '管理服務回應逾時，請檢查網路後再試。')
      }
      throw new ManagedTunnelApiError('network', '無法連線到管理服務，請檢查網路後再試。')
    }
    finally {
      clearTimeout(timer)
    }
  }

  async function readJson(response: Response): Promise<unknown> {
    try {
      return await response.json()
    }
    catch {
      return null
    }
  }

  return {
    async createSession(options = {}) {
      const turnstileToken = options.turnstileToken
      const response = await request(`${API_PREFIX}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(turnstileToken
          ? { turnstileToken }
          : {}),
      })
      const payload = await readJson(response)
      if (!response.ok) {
        throw apiError(response.status, payload)
      }
      if (!isRecord(payload) || payload.ok !== true || !isRecord(payload.session)) {
        throw new ManagedTunnelApiError('invalid_response', '管理服務回傳的資料格式不正確。')
      }
      const session = payload.session
      if (
        typeof session.id !== 'string' || session.id.length === 0 || session.id.length > 64
        || !validHostname(session.hostname)
        || typeof session.token !== 'string' || session.token.length === 0 || session.token.length > 4096
        || typeof session.secret !== 'string' || !/^[\w-]{20,200}$/.test(session.secret)
        || typeof session.expiresAt !== 'number' || !Number.isFinite(session.expiresAt)
      ) {
        throw new ManagedTunnelApiError('invalid_response', '管理服務回傳的資料格式不正確。')
      }
      return {
        id: session.id,
        hostname: session.hostname.toLowerCase(),
        token: session.token,
        secret: session.secret,
        expiresAt: session.expiresAt,
      }
    },

    async deleteSession(id, secret) {
      const response = await request(`${API_PREFIX}/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${secret}` },
      })
      if (response.ok || response.status === 404) {
        return
      }
      throw apiError(response.status, await readJson(response))
    },
  }
}

interface ActiveManagedSession {
  id: string
  secret: string
  hostname: string
  token: string
  expiresAt: number
}

export interface ManagedTunnelManagerOptions {
  binaryPath: string
  client: ManagedTunnelClient
  turnstile?: TurnstileTokenProvider
  onState: (update: TunnelStateUpdate) => void
  logger: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
  startTimeoutMs?: number
  verifyTimeoutMs?: number
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  killProcess?: (child: ChildProcess) => Promise<void>
  fetchImpl?: typeof fetch
}

const READY_PATTERN = /Registered tunnel connection/i

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof ManagedTunnelApiError) {
    return error.message
  }
  return '無法建立高人數連線，請稍後再試。'
}

export class ManagedTunnelManager implements TunnelController {
  readonly mode = 'managed' as const
  private child: ChildProcess | null = null
  private desired = false
  private stopping = false
  private port = 0
  private currentUrl: string | null = null
  private session: ActiveManagedSession | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private connectorAttempts = 0
  private everOnline = false
  private verifying = false

  constructor(private readonly options: ManagedTunnelManagerOptions) {}

  get url(): string | null {
    return this.currentUrl
  }

  async start(port: number): Promise<void> {
    await this.stop(false)
    this.desired = true
    this.stopping = false
    this.port = port
    this.connectorAttempts = 0
    this.everOnline = false
    this.emit('starting', null, null)
    await this.openSession()
  }

  async restart(): Promise<void> {
    const port = this.port
    await this.stop(false)
    await this.start(port)
  }

  async stop(resetState = true): Promise<void> {
    this.desired = false
    this.stopping = true
    this.clearTimers()
    this.currentUrl = null

    if (this.child) {
      const child = this.child
      this.child = null
      if (this.options.killProcess) {
        await this.options.killProcess(child)
      }
      else {
        await killProcessTree(child)
      }
    }

    const session = this.session
    this.session = null
    if (session) {
      await this.deleteRemoteSession(session)
    }

    this.stopping = false
    if (resetState) {
      this.emit('disabled', null, null)
    }
  }

  private emit(status: TunnelStateUpdate['status'], url: string | null, error: string | null): void {
    this.currentUrl = url
    this.options.onState({ status, publicUrl: url, error })
  }

  private clearTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private async openSession(): Promise<void> {
    let created: ManagedTunnelSessionCreated | null = null
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let turnstileToken: string | undefined
      if (this.options.turnstile) {
        try {
          turnstileToken = await this.options.turnstile.acquireToken()
        }
        catch (error) {
          if (!this.desired) {
            return
          }
          this.desired = false
          this.emit('error', null, error instanceof Error
            ? error.message
            : '人機驗證未完成，請重新嘗試。')
          return
        }
        if (!this.desired) {
          return
        }
        if (!isValidTurnstileToken(turnstileToken)) {
          this.desired = false
          this.emit('error', null, '人機驗證未完成，請重新嘗試。')
          return
        }
      }

      try {
        created = await this.options.client.createSession(turnstileToken
          ? { turnstileToken }
          : {})
        break
      }
      catch (error) {
        const retry = attempt === 1
          && error instanceof ManagedTunnelApiError
          && error.code === 'turnstile_expired'
        if (retry) {
          continue
        }
        if (!this.desired) {
          return
        }
        this.desired = false
        this.options.logger.error('高人數 Tunnel 建立失敗', {
          code: error instanceof ManagedTunnelApiError
            ? error.code
            : 'unknown',
        })
        this.emit('error', null, safeErrorMessage(error))
        return
      }
    }

    if (!created) {
      this.desired = false
      this.emit('error', null, '無法建立高人數連線，請稍後再試。')
      return
    }

    if (!this.desired) {
      await this.deleteRemoteSession({
        id: created.id,
        secret: created.secret,
        hostname: created.hostname,
        token: created.token,
        expiresAt: created.expiresAt,
      })
      return
    }

    this.session = {
      id: created.id,
      secret: created.secret,
      hostname: created.hostname,
      token: created.token,
      expiresAt: created.expiresAt,
    }
    this.connect()
  }

  private connect(): void {
    if (!this.desired || !this.session) {
      return
    }
    if (!fs.existsSync(this.options.binaryPath)) {
      this.options.logger.error('找不到 cloudflared 執行檔', { path: this.options.binaryPath })
      this.desired = false
      this.emit('error', null, '找不到 Cloudflare Tunnel 元件，請重新安裝應用程式。')
      void this.stop(false)
      return
    }

    if (this.connectorAttempts > 0) {
      this.emit('reconnecting', null, '正在重新建立高人數連線…')
    }

    const child = (this.options.spawnProcess ?? spawn)(
      this.options.binaryPath,
      buildManagedCloudflaredArgs(),
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildManagedTunnelEnv(process.env, this.session.token),
      },
    )
    this.child = child

    const handleOutput = (chunk: Buffer): void => {
      if (READY_PATTERN.test(chunk.toString('utf8'))) {
        void this.verifyPublicUrl()
      }
    }
    child.stdout?.on('data', handleOutput)
    child.stderr?.on('data', handleOutput)

    this.startupTimer = setTimeout(() => {
      if (!this.desired || this.currentUrl) {
        return
      }
      this.options.logger.warn('高人數 Tunnel 啟動逾時，將重新建立 Connector')
      void this.killChild(child)
    }, this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS)
    this.startupTimer.unref?.()

    child.on('error', (error) => {
      if (this.child === child) {
        this.child = null
      }
      if (!this.desired || this.stopping) {
        return
      }
      this.options.logger.error('cloudflared 程序錯誤', { message: error.message })
      this.desired = false
      this.emit('error', null, '無法啟動 Cloudflare Tunnel 元件，請確認程式已正確安裝後再試。')
      void this.stop(false)
    })

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null
      }
      this.clearTimers()
      if (!this.desired || this.stopping) {
        return
      }
      if (this.session && Date.now() >= this.session.expiresAt) {
        this.desired = false
        this.emit('error', null, '高人數連線已到期，請重新建立連線。')
        void this.stop(false)
        return
      }
      this.connectorAttempts += 1
      if (!this.everOnline && this.connectorAttempts >= 5) {
        this.desired = false
        this.emit('error', null, '無法建立高人數公開連線，請稍後再試或改用一般模式。')
        void this.stop(false)
        return
      }
      const backoff = Math.min(30_000, 1_000 * 2 ** Math.min(this.connectorAttempts - 1, 5))
      this.options.logger.warn('cloudflared 已結束，準備重新連線', { code, signal, backoff })
      this.emit('reconnecting', null, '高人數公開連線中斷，正在重新連線。')
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        this.connect()
      }, backoff)
      this.restartTimer.unref?.()
    })
  }

  private async verifyPublicUrl(): Promise<void> {
    if (this.verifying || !this.desired || !this.session) {
      return
    }
    this.verifying = true
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    const session = this.session
    const url = `https://${session.hostname}`
    const fetchImpl = this.options.fetchImpl ?? fetch
    const deadline = Date.now() + (this.options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS)
    try {
      while (this.desired && Date.now() < deadline) {
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 4_000)
          try {
            const response = await fetchImpl(`${url}/health`, {
              signal: controller.signal,
              headers: { accept: 'application/json' },
            })
            if (response.ok) {
              const payload: unknown = await response.json().catch(() => null)
              if (
                isRecord(payload)
                && payload.ok === true
                && payload.service === 'fan-interactify'
              ) {
                this.connectorAttempts = 0
                this.everOnline = true
                this.options.logger.info('高人數 Cloudflare 公開網址已建立')
                this.emit('online', url, null)
                return
              }
            }
          }
          finally {
            clearTimeout(timer)
          }
        }
        catch {
          // The connector may need a few more seconds before the hostname responds.
        }
        await delay(750)
      }
      if (this.desired && this.child) {
        this.options.logger.warn('高人數 Tunnel 已連上，但公開網址尚未可用，將重新建立 Connector')
        await this.killChild(this.child)
      }
    }
    finally {
      this.verifying = false
    }
  }

  private async killChild(child: ChildProcess): Promise<void> {
    if (this.child === child) {
      this.child = null
    }
    if (this.options.killProcess) {
      await this.options.killProcess(child)
      return
    }
    await killProcessTree(child)
  }

  private async deleteRemoteSession(session: ActiveManagedSession): Promise<boolean> {
    for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt += 1) {
      try {
        await this.options.client.deleteSession(session.id, session.secret)
        return true
      }
      catch (error) {
        if (attempt < DELETE_ATTEMPTS) {
          await delay(500)
          continue
        }
        this.options.logger.warn('遠端 Tunnel 清理失敗，管理服務會在到期後自動清理', {
          sessionId: session.id,
          code: error instanceof ManagedTunnelApiError
            ? error.code
            : 'unknown',
        })
      }
    }
    return false
  }
}
