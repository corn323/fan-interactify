import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'
import WebSocket from 'ws'

interface DevSession {
  token: string
  joinUrl: string
  wsUrl: string
}

function waitForSocket(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
}

async function devSession(): Promise<DevSession> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch('http://127.0.0.1:3002/api/dev/session')
      if (response.ok) {
        return await response.json() as DevSession
      }
    }
    catch {
      // The service is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Dev session endpoint did not become ready')
}

async function capturePage(
  electronApp: Awaited<ReturnType<typeof electron.launch>>,
  url: string,
  file: string,
  width: number,
  height: number,
): Promise<void> {
  const base64 = await electronApp.evaluate(async ({ BrowserWindow }, options) => {
    const win = new BrowserWindow({
      width: options.width,
      height: options.height,
      show: false,
      backgroundColor: '#0b1220',
      webPreferences: {
        offscreen: true,
      },
    })
    await win.loadURL(options.url)
    await new Promise(resolve => setTimeout(resolve, 1_200))
    const image = await win.webContents.capturePage()
    const png = image.toPNG().toString('base64')
    win.destroy()
    return png
  }, { url, width, height })
  fs.writeFileSync(file, Buffer.from(base64, 'base64'))
}

test('serves audience and OBS pages and rejects unauthorized sockets', async () => {
  test.setTimeout(120_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-pages-'))
  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_MOCK_TUNNEL: '1',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
    },
  })

  let socket: WebSocket | null = null
  try {
    const window = await app.firstWindow()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/')
    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/settings')
    await expect(window.locator('.page-title')).toHaveText('設定')
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })

    const session = await devSession()
    expect(session.joinUrl).toContain('?t=')

    const simulator = await fetch('http://127.0.0.1:3002/simulator')
    expect(await simulator.text()).toContain('/simulator/simulator.js')
    const simulatorScript = await fetch('http://127.0.0.1:3002/simulator/simulator.js')
    expect(simulatorScript.status).toBe(200)

    await expect.poll(async () => {
      return new Promise<number>((resolve, reject) => {
        const unauthorized = new WebSocket('ws://127.0.0.1:3001/ws')
        unauthorized.once('unexpected-response', (_request, response) => {
          resolve(response.statusCode ?? 0)
          response.destroy()
        })
        unauthorized.once('open', () => {
          unauthorized.close()
          reject(new Error('Unauthorized socket was accepted'))
        })
        unauthorized.once('error', () => {
          // The 401 response is reported through unexpected-response.
        })
      })
    }).toBe(401)

    socket = new WebSocket(`${session.wsUrl}?t=${encodeURIComponent(session.token)}`)
    await waitForSocket(socket)
    socket.send(JSON.stringify({ type: 'motion', gamma: 44 }))

    await expect.poll(async () => {
      const response = await fetch('http://127.0.0.1:3002/api/state')
      const state = await response.json() as { snapshot: { devices: Array<{ rotation: number }> } }
      return state.snapshot.devices[0]?.rotation
    }).toBe(1)

    const audience = await fetch('http://127.0.0.1:3001/')
    expect(await audience.text()).toContain('揮舞螢光棒')

    const obs = await fetch('http://127.0.0.1:3001/interactionPage')
    expect(await obs.text()).toContain('obs.js')

    for (const origin of ['http://127.0.0.1:3001', 'http://127.0.0.1:3002']) {
      const displayResponse = await fetch(`${origin}/api/display-settings`)
      expect(displayResponse.status).toBe(200)
      const display = await displayResponse.json() as {
        preset: string
        color: string
        imageUrl: string
        version: number
      }
      expect(display.preset).toBe('classic')
      expect(display.color).toMatch(/^#[0-9a-f]{6}$/i)
      expect(display.imageUrl).toMatch(/^\/assets\/waving-item\?v=\d+$/)
      expect(JSON.stringify(display)).not.toContain(':\\')

      const asset = await fetch(`${origin}/assets/waving-item`)
      expect(asset.status).toBe(200)
      expect(asset.headers.get('content-type')).toContain('image/png')
      expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(0)

      const legacy = await fetch(`${origin}/lightStick.png`)
      expect(legacy.status).toBe(200)
    }

    const publicState = await fetch('http://127.0.0.1:3001/api/state')
    expect(publicState.status).toBe(404)

    const rotation = await fetch('http://127.0.0.1:3001/api/rotation', { method: 'POST' })
    expect(rotation.status).toBe(404)

    await capturePage(app, 'http://127.0.0.1:3001/interactionPage', 'test-results/obs.png', 1280, 720)
    await capturePage(app, 'http://127.0.0.1:3001/', 'test-results/audience.png', 390, 844)
  }
  finally {
    socket?.close()
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
