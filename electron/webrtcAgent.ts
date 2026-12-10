import type { BrowserWindow, IpcMainEvent } from 'electron'
import type { IceCandidatePayload } from '../types/protocol'
import type { WebRtcCommand, WebRtcEvent, WebRtcHost } from './webrtcProtocol'
import process from 'node:process'
import { BrowserWindow as ElectronBrowserWindow, ipcMain } from 'electron'
import { IceCandidateQueue } from './iceCandidateQueue'
import { WEBRTC_COMMAND_CHANNEL, WEBRTC_EVENT_CHANNEL } from './webrtcProtocol'

const MAX_PENDING_ICE = 200

export interface WebRtcAgentOptions {
  preload: string
  page: string
  onEvent: (event: WebRtcEvent) => void
  // Called when the agent renderer dies so the transport can move affected
  // peers to relay instead of leaving them waiting forever.
  onCrash?: () => void
  logger: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
  startTimeoutMs?: number
}

export class WebRtcAgent implements WebRtcHost {
  private window: BrowserWindow | null = null
  private ready = false
  private starting: Promise<void> | null = null
  private readonly queue: WebRtcCommand[] = []
  private readonly offered = new Set<string>()
  private readonly pendingIce = new Map<string, IceCandidateQueue<IceCandidatePayload>>()
  private handler: ((event: IpcMainEvent, payload: unknown) => void) | null = null
  private readyResolve: (() => void) | null = null
  private readyReject: ((error: Error) => void) | null = null

  constructor(private readonly options: WebRtcAgentOptions) {}

  async start(): Promise<void> {
    if (this.window && this.ready) {
      return
    }
    if (this.starting) {
      return this.starting
    }
    this.starting = this.startInternal()
    try {
      await this.starting
    }
    finally {
      this.starting = null
    }
  }

  async stop(): Promise<void> {
    if (this.handler) {
      ipcMain.removeListener(WEBRTC_EVENT_CHANNEL, this.handler)
      this.handler = null
    }
    this.ready = false
    this.queue.length = 0
    this.offered.clear()
    this.pendingIce.clear()
    this.readyReject?.(new Error('WebRTC agent stopped'))
    this.readyResolve = null
    this.readyReject = null
    const win = this.window
    this.window = null
    if (win && !win.isDestroyed()) {
      win.destroy()
    }
  }

  applyOffer(clientId: string, sdp: string): void {
    this.offered.add(clientId)
    this.post({ type: 'offer', clientId, sdp })
    // ICE can be relayed before the offer. Replay anything we buffered so the
    // preload sees it in order, after the offer, exactly once.
    const buffered = this.pendingIce.get(clientId)
    if (buffered) {
      this.pendingIce.delete(clientId)
      for (const candidate of buffered.drain()) {
        this.post({ type: 'ice', clientId, candidate })
      }
    }
  }

  addIce(clientId: string, candidate: IceCandidatePayload): void {
    if (!this.offered.has(clientId)) {
      const buffered = this.pendingIce.get(clientId) ?? new IceCandidateQueue<IceCandidatePayload>(MAX_PENDING_ICE)
      buffered.push(candidate)
      this.pendingIce.set(clientId, buffered)
      return
    }
    this.post({ type: 'ice', clientId, candidate })
  }

  closePeer(clientId: string): void {
    this.offered.delete(clientId)
    this.pendingIce.delete(clientId)
    this.post({ type: 'close', clientId })
  }

  private post(command: WebRtcCommand): void {
    if (!this.ready || !this.window || this.window.isDestroyed()) {
      this.queue.push(command)
      return
    }
    this.window.webContents.send(WEBRTC_COMMAND_CHANNEL, command)
  }

  private async startInternal(): Promise<void> {
    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    const timeout = setTimeout(() => {
      this.readyReject?.(new Error('WebRTC agent did not become ready'))
    }, this.options.startTimeoutMs ?? 10_000)
    timeout.unref?.()

    const win = new ElectronBrowserWindow({
      show: false,
      width: 1,
      height: 1,
      frame: false,
      skipTaskbar: true,
      webPreferences: {
        preload: this.options.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    win.setMenuBarVisibility(false)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('closed', () => {
      if (this.window === win) {
        this.window = null
        this.ready = false
      }
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      if (this.window !== win) {
        return
      }
      this.ready = false
      this.options.logger.warn('WebRTC agent process exited', details)
      this.options.onCrash?.()
      // Reload once so later peers have a working agent again. Existing peers
      // were already moved to relay by the crash callback.
      setTimeout(() => {
        if (this.window === win && !win.isDestroyed()) {
          win.reload()
        }
      }, 1_000).unref?.()
    })
    this.handler = (event, payload) => {
      if (event.sender !== win.webContents || !isWebRtcEvent(payload)) {
        return
      }
      if (payload.type === 'ready') {
        this.ready = true
        this.readyResolve?.()
        this.readyResolve = null
        this.readyReject = null
        const pending = this.queue.splice(0)
        for (const command of pending) {
          win.webContents.send(WEBRTC_COMMAND_CHANNEL, command)
        }
        return
      }
      this.options.onEvent(payload)
    }
    ipcMain.on(WEBRTC_EVENT_CHANNEL, this.handler)
    this.window = win

    try {
      await win.loadFile(this.options.page)
      await readyPromise
      this.options.logger.info('WebRTC agent ready', { pid: process.pid })
    }
    catch (error) {
      this.options.logger.error('WebRTC agent failed to start', {
        message: error instanceof Error
          ? error.message
          : String(error),
      })
      throw error
    }
    finally {
      clearTimeout(timeout)
    }
  }
}

function isWebRtcEvent(value: unknown): value is WebRtcEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.type === 'ready') {
    return true
  }
  if (typeof record.clientId !== 'string') {
    return false
  }
  if (record.type === 'answer') {
    return typeof record.sdp === 'string'
  }
  if (record.type === 'ice') {
    return typeof record.candidate === 'object' && record.candidate !== null
  }
  if (record.type === 'state') {
    return record.state === 'connected'
      || record.state === 'disconnected'
      || record.state === 'failed'
      || record.state === 'closed'
  }
  if (record.type === 'data') {
    return record.event !== undefined
  }
  if (record.type === 'error') {
    return typeof record.message === 'string'
  }
  return false
}
