import type { NextFunction, Request, Response } from 'express'
import type { WebSocket } from 'ws'
import type { LiveState } from './liveState'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import express from 'express'
import { WebSocketServer } from 'ws'
import { z } from 'zod'
import {
  applySecurityHeaders,
  clientKey,
  createRateLimiter,
  publicOriginAllowed,
} from './httpUtils'

export interface PublicServerOptions {
  port: number
  host?: string
  audienceDir: string
  interactionDir: string
  liveState: LiveState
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

const rotationFallbackSchema = z.object({
  deviceId: z.string().min(8).max(64).regex(/^[\w-]+$/),
  gamma: z.number().min(-180).max(180),
})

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

  const httpLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 240,
    key: clientKey,
  })
  const rotationLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 120,
    key: clientKey,
  })

  app.use(applySecurityHeaders)
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'fan-interactify', devices: options.liveState.count })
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

  app.post(
    '/api/rotation',
    httpLimiter.middleware,
    rotationLimiter.middleware,
    express.json({ limit: '2kb' }),
    (req, res) => {
      const parsed = rotationFallbackSchema.safeParse(req.body)
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' })
        return
      }
      const { deviceId, gamma } = parsed.data
      if (!options.liveState.snapshot().devices.some(device => device.id === deviceId)) {
        const added = options.liveState.addDevice(deviceId)
        if (!added) {
          res.status(503).json({ error: 'device_limit_reached' })
          return
        }
      }
      options.liveState.update(deviceId, { gamma })
      res.status(204).end()
    },
  )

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
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    }
    catch {
      socket.destroy()
      return
    }
    if (pathname !== '/ws' || !publicOriginAllowed(req.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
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

  const pingTimer = setInterval(() => {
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

  return {
    port: options.port,
    localUrl: `http://${host}:${options.port}`,
    isRunning: () => httpServer.listening,
    start: () => new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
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
      clearInterval(pingTimer)
      httpLimiter.dispose()
      rotationLimiter.dispose()
      for (const socket of clients.keys()) {
        try {
          socket.close(1001, 'server shutting down')
        }
        catch {
          socket.terminate()
        }
      }
      wss.close()
      if (!httpServer.listening) {
        resolve()
        return
      }
      httpServer.close(() => resolve())
      httpServer.closeAllConnections?.()
    }),
  }
}
