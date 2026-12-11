import type { LocalServer } from '../electron/services/localServer'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import QRCode from 'qrcode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildJoinUrl } from '../electron/services/joinUrl'
import { LiveState } from '../electron/services/liveState'
import { createLocalServer } from '../electron/services/localServer'
import { SessionToken } from '../electron/services/sessionToken'
import { WavingItemStore } from '../electron/services/wavingItemStore'
import { TURNSTILE_TEST_SITE_KEY } from '../types/managedTunnel'
import { DEFAULT_WAVING_ITEM } from '../types/settings'

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address
        ? address.port
        : 0
      server.close(() => resolve(port))
    })
  })
}

const servers: LocalServer[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop()
  }
})

async function startServer(): Promise<{ server: LocalServer, port: number, session: SessionToken }> {
  const port = await freePort()
  const session = new SessionToken()
  session.rotate()
  const server = createLocalServer({
    port,
    publicPort: 3001,
    audienceDir: path.join(process.cwd(), 'audience'),
    interactionDir: path.join(process.cwd(), 'interactionPage'),
    liveState: new LiveState(),
    sessionToken: session,
    wavingItems: new WavingItemStore({
      publicDir: path.join(process.cwd(), 'audience'),
      assetsDir: path.join(os.tmpdir(), 'fan-interactify-test-local-qr'),
      getSettings: () => DEFAULT_WAVING_ITEM,
    }),
    log: silentLogger,
  })
  servers.push(server)
  await server.start()
  return { server, port, session }
}

interface ObsMessage {
  type: string
  url?: string | null
}

function connectObs(port: number, messages: ObsMessage[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/live`, {
      origin: `http://127.0.0.1:${port}`,
    })
    socket.on('message', (data) => {
      messages.push(JSON.parse(String(data)) as ObsMessage)
    })
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

describe('local OBS server QR', () => {
  it('serves the same canonical join payload that the settings QR encodes', async () => {
    const { server, port, session } = await startServer()
    server.setPublicUrl('https://demo.trycloudflare.com')

    const joinUrl = buildJoinUrl('https://demo.trycloudflare.com', session.current())
    expect(joinUrl).toBeTruthy()

    const response = await fetch(`http://127.0.0.1:${port}/qr.svg`)
    expect(response.status).toBe(200)
    const svg = await response.text()
    expect(svg).toBe(await QRCode.toString(joinUrl!, {
      type: 'svg',
      width: 256,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b1220', light: '#ffffff' },
    }))
  })

  it('serves the turnstile page only from loopback with a strict CSP', async () => {
    const { port } = await startServer()
    const requestId = 'a'.repeat(32)
    const pageUrl = `http://127.0.0.1:${port}/turnstile?request=${requestId}&sitekey=${TURNSTILE_TEST_SITE_KEY}`

    const response = await fetch(pageUrl)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain(TURNSTILE_TEST_SITE_KEY)
    expect(html).toContain('data-action="managed_tunnel"')
    expect(response.headers.get('content-security-policy')).toContain('https://challenges.cloudflare.com')

    const script = await fetch(`http://127.0.0.1:${port}/turnstile.js`)
    expect(script.status).toBe(200)
    expect(await script.text()).toContain('turnstileBridge.submit')

    const invalid = await fetch(`http://127.0.0.1:${port}/turnstile?request=bad&sitekey=${TURNSTILE_TEST_SITE_KEY}`)
    expect(invalid.status).toBe(400)

    const forwarded = await fetch(pageUrl, {
      headers: { 'x-forwarded-for': '203.0.113.1' },
    })
    expect(forwarded.status).toBe(404)
  })

  it('broadcasts a changed URL once to OBS and keeps it after reconnect', async () => {
    const { server, port } = await startServer()
    const messages: ObsMessage[] = []
    const socket = await connectObs(port, messages)
    await vi.waitFor(() => expect(messages.some(message => message.type === 'init')).toBe(true))

    server.setPublicUrl('https://demo.trycloudflare.com')
    await vi.waitFor(() => expect(messages.filter(message => message.type === 'url')).toHaveLength(1))
    expect(messages.find(message => message.type === 'url')?.url).toBe('https://demo.trycloudflare.com')

    server.setPublicUrl('https://demo.trycloudflare.com')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(messages.filter(message => message.type === 'url')).toHaveLength(1)

    socket.close()
    const reconnected = await connectObs(port, messages)
    await vi.waitFor(() => expect(messages.filter(message => message.type === 'init').length).toBe(2))
    expect(messages.filter(message => message.type === 'init').at(-1)?.url).toBe('https://demo.trycloudflare.com')
    reconnected.close()
  })
})
