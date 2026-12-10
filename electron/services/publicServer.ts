import type { NextFunction, Request, Response } from 'express'
import type { LiveState } from './liveState'
import type { SessionToken } from './sessionToken'
import type { WavingItemStore } from './wavingItemStore'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import express from 'express'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import {
  applySecurityHeaders,
  publicOriginAllowed,
} from './httpUtils'

export interface PublicServerOptions {
  port: number
  host?: string
  audienceDir: string
  interactionDir: string
  liveState: LiveState
  sessionToken: SessionToken
  wavingItems: WavingItemStore
  log: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
}

export interface PublicServer {
  readonly port: number
  readonly localUrl: string
  start: () => Promise<void>
  stop: () => Promise<void>
  notifyReconnect: (url: string) => number
  isRunning: () => boolean
}

interface ClientMeta {
  deviceId: string
  windowStart: number
  windowCount: number
  alive: boolean
}

const motionSchema = z.object({
  type: z.literal('motion'),
  gamma: z.number().min(-180).max(180),
})

const heartbeatSchema = z.object({
  type: z.literal('heartbeat'),
})

const byeSchema = z.object({
  type: z.literal('bye'),
})

const messageSchema = z.discriminatedUnion('type', [motionSchema, heartbeatSchema, byeSchema])

const DEVICE_MESSAGE_WINDOW_MS = 5_000
const DEVICE_MESSAGE_LIMIT = 60

function readFileOr404(res: Response, file: string): void {
  if (!fs.existsSync(file)) {
    res.status(404).type('text/plain').send('Not found')
    return
  }
  res.sendFile(file)
}

export function createPublicServer(options: PublicServerOptions): PublicServer {
  const host = options.host ?? '127.0.0.1'
  const app = express()
  app.disable('x-powered-by')
  app.set('strict routing', true)
  app.set('trust proxy', 'loopback')

  const httpServer = http.createServer(app)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2048 })
  const clients = new Map<WebSocket, ClientMeta>()

  app.use(applySecurityHeaders)
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'fan-interactify', devices: options.liveState.count })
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

  app.get('/', (_req, res) => {
    readFileOr404(res, path.join(options.audienceDir, 'index.html'))
  })

  app.use(express.static(options.audienceDir, { index: false, maxAge: '1h', fallthrough: true }))

  app.get('/interactionPage', (_req, res) => {
    res.redirect(308, '/interactionPage/')
  })
  app.use('/interactionPage', express.static(options.interactionDir, {
    index: 'index.html',
    maxAge: '1h',
  }))

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' })
  })

  app.use((req, res) => {
    res.status(404).type('text/plain').send('Not found')
  })

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    options.log.error('公開伺服器請求錯誤', { message: error.message })
    if (!res.headersSent) {
      res.status(500).json({ error: 'internal_error' })
    }
  })

  httpServer.on('upgrade', (req, socket, head) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    }
    catch {
      socket.destroy()
      return
    }
    if (url.pathname !== '/ws' || !publicOriginAllowed(req.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    if (!options.sessionToken.isValid(url.searchParams.get('t'))) {
      options.log.warn('已拒絕未授權的觀眾 WebSocket 連線')
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  })

  wss.on('connection', (socket: WebSocket) => {
    const device = options.liveState.addDevice()
    if (!device) {
      socket.close(1013, 'device limit reached')
      return
    }
    const meta: ClientMeta = {
      deviceId: device.id,
      windowStart: Date.now(),
      windowCount: 0,
      alive: true,
    }
    clients.set(socket, meta)
    socket.send(JSON.stringify({ type: 'welcome', id: device.id, heartbeatMs: 4_000 }))
    socket.send(JSON.stringify({
      type: 'display',
      display: options.wavingItems.snapshot(),
    }))

    socket.on('pong', () => {
      meta.alive = true
      options.liveState.touch(meta.deviceId)
    })

    socket.on('message', (raw) => {
      const now = Date.now()
      if (now - meta.windowStart > DEVICE_MESSAGE_WINDOW_MS) {
        meta.windowStart = now
        meta.windowCount = 0
      }
      meta.windowCount += 1
      if (meta.windowCount > DEVICE_MESSAGE_LIMIT) {
        socket.close(1008, 'message rate exceeded')
        return
      }

      let payload: unknown
      try {
        payload = JSON.parse(raw.toString())
      }
      catch {
        socket.close(1003, 'invalid payload')
        return
      }
      const parsed = messageSchema.safeParse(payload)
      if (!parsed.success) {
        return
      }
      if (parsed.data.type === 'motion') {
        options.liveState.update(meta.deviceId, { gamma: parsed.data.gamma })
        meta.alive = true
      }
      else if (parsed.data.type === 'heartbeat') {
        options.liveState.touch(meta.deviceId)
        meta.alive = true
      }
      else {
        socket.close(1000, 'bye')
      }
    })

    socket.on('close', () => {
      clients.delete(socket)
      options.liveState.remove(meta.deviceId)
    })

    socket.on('error', () => {
      // Close handler performs cleanup.
    })
  })

  let unsubscribeDisplay: (() => void) | null = null
  let pingTimer: NodeJS.Timeout | null = null

  function startBackgroundTasks(): void {
    if (!unsubscribeDisplay) {
      unsubscribeDisplay = options.wavingItems.subscribe((display) => {
        const payload = JSON.stringify({ type: 'display', display })
        for (const socket of clients.keys()) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(payload)
          }
        }
      })
    }
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        for (const [socket, meta] of clients) {
          if (!meta.alive) {
            socket.terminate()
            continue
          }
          meta.alive = false
          try {
            socket.ping()
          }
          catch {
            socket.terminate()
          }
        }
      }, 25_000)
      pingTimer.unref?.()
    }
  }

  function stopBackgroundTasks(): void {
    unsubscribeDisplay?.()
    unsubscribeDisplay = null
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
  }

  return {
    port: options.port,
    localUrl: `http://${host}:${options.port}`,
    isRunning: () => httpServer.listening,
    notifyReconnect(url) {
      const payload = JSON.stringify({ type: 'reconnect', url })
      let sent = 0
      for (const socket of clients.keys()) {
        if (socket.readyState !== WebSocket.OPEN) {
          continue
        }
        try {
          socket.send(payload)
          sent += 1
        }
        catch {
          socket.terminate()
        }
      }
      return sent
    },
    start: () => new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        startBackgroundTasks()
        options.log.info(`公開伺服器已啟動於 ${host}:${options.port}`)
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
      for (const socket of clients.keys()) {
        try {
          socket.close(1001, 'server shutting down')
        }
        catch {
          socket.terminate()
        }
      }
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
