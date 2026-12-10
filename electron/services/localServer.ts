import type { Request } from 'express'
import type { LiveSnapshot } from '../../types/live'
import type { LiveState } from './liveState'
import type { SessionToken } from './sessionToken'
import type { WavingItemStore } from './wavingItemStore'
import http from 'node:http'
import path from 'node:path'
import express from 'express'
import QRCode from 'qrcode'
import { WebSocket, WebSocketServer } from 'ws'
import { applySecurityHeaders, loopbackOriginAllowed } from './httpUtils'
import { buildJoinUrl } from './joinUrl'

export interface LocalServerOptions {
  port: number
  publicPort: number
  host?: string
  audienceDir: string
  interactionDir: string
  simulatorDir?: string
  devMode?: boolean
  liveState: LiveState
  sessionToken: SessionToken
  wavingItems: WavingItemStore
  log: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
}

export interface LocalServer {
  readonly port: number
  readonly localUrl: string
  start: () => Promise<void>
  stop: () => Promise<void>
  setPublicUrl: (url: string | null) => void
  getPublicUrl: () => string | null
  getJoinUrl: () => string | null
  isRunning: () => boolean
}

export function createLocalServer(options: LocalServerOptions): LocalServer {
  const host = options.host ?? '127.0.0.1'
  const app = express()
  app.disable('x-powered-by')
  app.set('strict routing', true)

  const httpServer = http.createServer(app)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  const clients = new Set<WebSocket>()

  let publicUrl: string | null = null
  let qrCache: { url: string, svg: string } | null = null
  let pendingBroadcast: NodeJS.Timeout | null = null
  let lastSnapshot: LiveSnapshot = options.liveState.snapshot()

  function joinUrl(): string | null {
    return buildJoinUrl(publicUrl, options.sessionToken.current())
  }

  function isLocalDevRequest(req: Request): boolean {
    const remote = req.socket.remoteAddress
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
    const forwarded = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for']
    return loopback && forwarded === undefined
  }

  let unsubscribeLive: (() => void) | null = null

  function startLiveSubscription(): void {
    if (unsubscribeLive) {
      return
    }
    lastSnapshot = options.liveState.snapshot()
    unsubscribeLive = options.liveState.subscribe((snapshot) => {
      lastSnapshot = snapshot
      if (pendingBroadcast) {
        return
      }
      pendingBroadcast = setTimeout(() => {
        pendingBroadcast = null
        broadcast({ type: 'devices', snapshot: lastSnapshot })
      }, 40)
    })
  }

  function send(socket: WebSocket, payload: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return
    }
    try {
      socket.send(JSON.stringify(payload))
    }
    catch {
      socket.terminate()
    }
  }

  function broadcast(payload: unknown): void {
    for (const client of clients) {
      send(client, payload)
    }
  }

  async function qrSvg(): Promise<string | null> {
    const target = joinUrl()
    if (!target) {
      return null
    }
    if (qrCache?.url === target) {
      return qrCache.svg
    }
    // Vector output: OBS can scale this to any browser-source size without
    // resampling. Margin 4 keeps the standard quiet zone for reliable scanning.
    const svg = await QRCode.toString(target, {
      type: 'svg',
      width: 512,
      margin: 4,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b1220', light: '#ffffff' },
    })
    qrCache = { url: target, svg }
    return svg
  }

  app.use(applySecurityHeaders)

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'fan-interactify-local',
      url: Boolean(publicUrl),
    })
  })

  app.get('/api/state', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ publicUrl, snapshot: lastSnapshot })
  })

  const simulatorDir = options.simulatorDir
  if (options.devMode && simulatorDir) {
    app.get('/api/dev/session', (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      if (!isLocalDevRequest(req)) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const token = options.sessionToken.current()
      if (!token) {
        res.status(503).json({ error: 'service_not_running' })
        return
      }
      res.json({
        token,
        joinUrl: joinUrl(),
        localJoinUrl: `http://127.0.0.1:${options.publicPort}/?t=${encodeURIComponent(token)}`,
        wsUrl: `ws://127.0.0.1:${options.publicPort}/ws`,
      })
    })

    app.get('/simulator', (_req, res) => {
      res.sendFile(path.join(simulatorDir, 'index.html'))
    })
    app.use('/simulator', express.static(simulatorDir, {
      index: 'index.html',
      maxAge: 'no-store',
    }))
  }

  app.get('/lightStick.png', (_req, res) => {
    res.sendFile(path.join(options.audienceDir, 'lightStick.png'))
  })

  app.get('/api/display-settings', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.json(options.wavingItems.snapshot())
  })

  app.get('/assets/waving-item', (_req, res) => {
    try {
      const asset = options.wavingItems.readCurrentAsset()
      res.setHeader('Cache-Control', 'private, max-age=86400')
      res.type(asset.contentType).send(asset.data)
    }
    catch (error) {
      options.log.error('無法讀取應援物圖片', {
        message: error instanceof Error
          ? error.message
          : String(error),
      })
      res.status(404).type('text/plain').send('Not found')
    }
  })

  app.get('/qr.svg', async (_req, res) => {
    try {
      const svg = await qrSvg()
      if (!svg) {
        res.status(404).type('text/plain').send('No public URL')
        return
      }
      res.setHeader('Cache-Control', 'no-store, max-age=0')
      res.type('image/svg+xml').send(svg)
    }
    catch (error) {
      options.log.error('QR Code 產生失敗', {
        message: error instanceof Error
          ? error.message
          : String(error),
      })
      res.status(500).type('text/plain').send('QR error')
    }
  })

  app.get('/interactionPage', (_req, res) => {
    res.redirect(308, '/interactionPage/')
  })
  app.use('/interactionPage', express.static(options.interactionDir, {
    index: 'index.html',
    maxAge: '1h',
  }))

  app.use((_req, res) => {
    res.status(404).type('text/plain').send('Not found')
  })

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    }
    catch {
      socket.destroy()
      return
    }
    if (pathname !== '/live' || !loopbackOriginAllowed(req.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  })

  wss.on('connection', (socket: WebSocket) => {
    clients.add(socket)
    send(socket, {
      type: 'init',
      url: publicUrl,
      snapshot: lastSnapshot,
      display: options.wavingItems.snapshot(),
      qrVersion: Date.now(),
    })
    socket.on('close', () => clients.delete(socket))
    socket.on('error', () => clients.delete(socket))
  })

  let unsubscribeDisplay: (() => void) | null = null
  let pingTimer: NodeJS.Timeout | null = null

  function startBackgroundTasks(): void {
    startLiveSubscription()
    if (!unsubscribeDisplay) {
      unsubscribeDisplay = options.wavingItems.subscribe((display) => {
        broadcast({ type: 'display', display })
      })
    }
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        for (const client of clients) {
          try {
            client.ping()
          }
          catch {
            client.terminate()
          }
        }
      }, 25_000)
      pingTimer.unref?.()
    }
  }

  function stopBackgroundTasks(): void {
    unsubscribeLive?.()
    unsubscribeLive = null
    unsubscribeDisplay?.()
    unsubscribeDisplay = null
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    if (pendingBroadcast) {
      clearTimeout(pendingBroadcast)
      pendingBroadcast = null
    }
  }

  return {
    port: options.port,
    localUrl: `http://${host}:${options.port}`,
    isRunning: () => httpServer.listening,
    setPublicUrl(url) {
      const changed = url !== publicUrl
      publicUrl = url
      qrCache = null
      if (changed) {
        broadcast({
          type: 'url',
          url,
          qrVersion: Date.now(),
        })
      }
    },
    getPublicUrl: () => publicUrl,
    getJoinUrl: () => joinUrl(),
    start: () => new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        startBackgroundTasks()
        options.log.info(`本機控制伺服器已啟動於 ${host}:${options.port}`)
        resolve()
      }
      const onError = (error: NodeJS.ErrnoException): void => {
        reject(error)
      }
      httpServer.once('error', onError)
      httpServer.once('listening', onListening)
      httpServer.listen(options.port, host)
    }),
    stop: () => new Promise<void>((resolve) => {
      stopBackgroundTasks()
      for (const client of clients) {
        try {
          client.close(1001, 'server shutting down')
        }
        catch {
          client.terminate()
        }
      }
      clients.clear()
      // Keep the WebSocketServer open so the service can be restarted in place.
      if (!httpServer.listening) {
        resolve()
        return
      }
      httpServer.close(() => resolve())
      httpServer.closeAllConnections?.()
    }),
  }
}
